// src/routes/auth.js
const crypto = require('crypto');

const {
    SECRET,
    APPS_SECRET,
    TOKEN_MAX_AGE_SEC,
    AUTH_COOKIE_NAME
} = require('../config');

const {
    stateStore,
    getClientIp
} = require('../services/stateStore');

const { logSecurityEvent } = require('../services/securityLogger');

const {
    escapeHtml,
    safeCompareHex,
    safeCompareStrings,
    parseCookieFromString,
    getStudentCookieOptions,
    verifyAuthToken
} = require('../middleware/security');

const {
    getRegisteredStudentProfile,
    saveRegisteredStudentProfile
} = require('../services/storage');

const OTP_RESEND_COOLDOWN_SEC = 60;
const OTP_EMAIL_WINDOW_SEC = 15 * 60;
const OTP_EMAIL_MAX_SENDS = 3;
const OTP_VERIFY_EMAIL_MAX_ATTEMPTS = 10;
const OTP_LOCKOUT_SEC = 15 * 60;
const OTP_MAX_WRONG_CODES = 5;

function hashEmailKey(email) {
    return crypto.createHash('sha256')
        .update(`${String(email || '').trim().toLowerCase()}:${SECRET}`)
        .digest('hex')
        .slice(0, 24);
}

function registerAuthRoutes(app) {
    // 1. Google Sign-In (Access Token & One Tap ID Token) with single-use replay lock
    app.post('/api/auth/google', async (req, res) => {
        try {
            const clientIp = getClientIp(req);
            const allowed = await stateStore.checkRateLimit('verify', clientIp, 20, 15 * 60);
            if (!allowed) {
                logSecurityEvent({ event: 'GOOGLE_AUTH_RATE_LIMIT', severity: 'warn', req });
                return res.status(429).json({ success: false, error: 'Too many sign-in attempts. Please wait 15 minutes.' });
            }

            const expectedClientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
            if (!expectedClientId) {
                return res.status(500).json({ success: false, error: 'Server missing GOOGLE_CLIENT_ID configuration.' });
            }

            const { accessToken, credential } = req.body || {};
            let email = '';
            let googleFirstName = '';
            let googleLastName = '';

            if (accessToken && typeof accessToken === 'string') {
                const tokenInfoRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`);
                if (!tokenInfoRes.ok) {
                    logSecurityEvent({ event: 'GOOGLE_AUTH_INVALID_ACCESS_TOKEN', severity: 'warn', req });
                    return res.status(401).json({ success: false, error: 'Invalid Google access token.' });
                }
                const tokenInfo = await tokenInfoRes.json();
                if (tokenInfo.aud !== expectedClientId && tokenInfo.azp !== expectedClientId) {
                    logSecurityEvent({ event: 'GOOGLE_AUTH_CLIENT_MISMATCH', severity: 'critical', req, details: { mode: 'accessToken' } });
                    return res.status(403).json({ success: false, error: 'Security Alert: Client ID mismatch.' });
                }

                const profileRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
                    headers: { 'Authorization': `Bearer ${accessToken}` }
                });
                if (!profileRes.ok) {
                    logSecurityEvent({ event: 'GOOGLE_AUTH_USERINFO_FAILED', severity: 'warn', req });
                    return res.status(401).json({ success: false, error: 'Could not retrieve Google profile.' });
                }
                const profile = await profileRes.json();
                if (!profile.email || !profile.email_verified) {
                    logSecurityEvent({ event: 'GOOGLE_AUTH_UNVERIFIED_EMAIL', severity: 'warn', req });
                    return res.status(400).json({ success: false, error: 'Google account email is not verified.' });
                }

                email = String(profile.email).trim().toLowerCase();
                googleFirstName = String(profile.given_name || (profile.name ? profile.name.split(' ')[0] : 'STUDENT')).trim().toUpperCase().slice(0, 60);
                googleLastName = String(profile.family_name || (profile.name && profile.name.split(' ').length > 1 ? profile.name.split(' ').slice(1).join(' ') : '.')).trim().toUpperCase().slice(0, 60);
            } else if (credential && typeof credential === 'string') {
                const idRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
                if (!idRes.ok) {
                    logSecurityEvent({ event: 'GOOGLE_AUTH_INVALID_ID_TOKEN', severity: 'warn', req });
                    return res.status(401).json({ success: false, error: 'Invalid Google ID token.' });
                }
                const idInfo = await idRes.json();
                if (idInfo.aud !== expectedClientId) {
                    logSecurityEvent({ event: 'GOOGLE_AUTH_CLIENT_MISMATCH', severity: 'critical', req, details: { mode: 'idToken' } });
                    return res.status(403).json({ success: false, error: 'Security Alert: Client ID mismatch.' });
                }
                if (!idInfo.email || String(idInfo.email_verified) !== 'true') {
                    logSecurityEvent({ event: 'GOOGLE_AUTH_UNVERIFIED_EMAIL', severity: 'warn', req });
                    return res.status(400).json({ success: false, error: 'Google account email is not verified.' });
                }

                email = String(idInfo.email).trim().toLowerCase();
                googleFirstName = String(idInfo.given_name || (idInfo.name ? idInfo.name.split(' ')[0] : 'STUDENT')).trim().toUpperCase().slice(0, 60);
                googleLastName = String(idInfo.family_name || (idInfo.name && idInfo.name.split(' ').length > 1 ? idInfo.name.split(' ').slice(1).join(' ') : '.')).trim().toUpperCase().slice(0, 60);
            } else {
                return res.status(400).json({ success: false, error: 'Missing Google authentication token.' });
            }

            // Single-use replay lock: burn this Google token in Redis for 1 hour so it can never be reused
            const rawGoogleToken = String(accessToken || credential || '');
            const googleTokenHash = crypto.createHash('sha256').update(rawGoogleToken).digest('hex');
            const isFreshGoogleToken = await stateStore.setNx(`used:gtoken:${googleTokenHash}`, '1', 3600);
            if (!isFreshGoogleToken) {
                logSecurityEvent({ event: 'GOOGLE_TOKEN_REPLAY_BLOCKED', severity: 'critical', req, actor: email });
                return res.status(401).json({ success: false, error: 'Security Alert: This Google sign-in token has already been used.' });
            }

            const finalFirstName = googleFirstName || 'STUDENT';
            const finalLastName = googleLastName || '.';
            await stateStore.del(`blacklist:email:${email}`);
            await saveRegisteredStudentProfile(email, finalFirstName, finalLastName);

            const tokenData = `${email}|${encodeURIComponent(finalFirstName)}|${encodeURIComponent(finalLastName)}|${Date.now()}|G2_${crypto.randomBytes(8).toString('hex')}`;
            const signature = crypto.createHmac('sha256', SECRET).update(tokenData).digest('hex');
            const authToken = `${tokenData}|||${signature}`;

            await stateStore.set(`ip:verified:${clientIp}`, '1', TOKEN_MAX_AGE_SEC);

            res.cookie(AUTH_COOKIE_NAME, authToken, getStudentCookieOptions(req));
            res.setHeader('Cache-Control', 'no-store');
            logSecurityEvent({ event: 'STUDENT_LOGIN_SUCCESS', severity: 'info', req, actor: email, details: { provider: 'google' } });

            res.json({
                success: true,
                firstName: finalFirstName,
                lastName: finalLastName,
                email
            });
        } catch (err) {
            console.error('Google Auth Error:', err);
            res.status(500).json({ success: false, error: 'Google authentication failed.' });
        }
    });

    // 2. Spam-Proof 6-Digit Verification Code Sender (IP + Per-Email Quota + 60s Resend Cooldown)
    app.post('/api/auth/mail-app/send', async (req, res) => {
        let cooldownKey = '';
        let cooldownAcquired = false;
        try {
            const clientIp = getClientIp(req);
            const ipAllowed = await stateStore.checkRateLimit('mail_send', clientIp, 6, 10 * 60);
            if (!ipAllowed) {
                logSecurityEvent({ event: 'OTP_SEND_IP_RATE_LIMIT', severity: 'warn', req });
                return res.status(429).json({ success: false, error: 'Too many requests. Please wait a few minutes.' });
            }

            const rawEmail = String(req.body?.email || '').trim().toLowerCase();
            if (!rawEmail || rawEmail.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
                return res.status(400).json({ success: false, error: 'Please enter a valid email address.' });
            }

            const emailHash = hashEmailKey(rawEmail);

            // Block OTP sends while account is locked from failed verification brute-force
            const isEmailLocked = await stateStore.get(`mailauth:lock:${emailHash}`);
            if (isEmailLocked) {
                logSecurityEvent({ event: 'OTP_SEND_BLOCKED_LOCKED_EMAIL', severity: 'warn', req, actor: rawEmail });
                return res.status(429).json({ success: false, error: 'Too many failed attempts for this email. Please wait 15 minutes.' });
            }

            // Enforce 60-second per-email resend cooldown
            cooldownKey = `mailauth:cooldown:${emailHash}`;
            cooldownAcquired = await stateStore.setNx(cooldownKey, '1', OTP_RESEND_COOLDOWN_SEC);
            if (!cooldownAcquired) {
                logSecurityEvent({ event: 'OTP_SEND_COOLDOWN', severity: 'info', req, actor: rawEmail });
                return res.status(429).json({ success: false, error: 'Please wait 60 seconds before requesting another verification code.' });
            }

            // Enforce per-email 15-minute quota (stops multi-IP email bombing & quota drain)
            const emailAllowed = await stateStore.checkRateLimit('mail_send_email', emailHash, OTP_EMAIL_MAX_SENDS, OTP_EMAIL_WINDOW_SEC);
            if (!emailAllowed) {
                await stateStore.del(cooldownKey).catch(() => {});
                cooldownAcquired = false;
                logSecurityEvent({ event: 'OTP_SEND_EMAIL_RATE_LIMIT', severity: 'warn', req, actor: rawEmail });
                return res.status(429).json({ success: false, error: 'Maximum verification codes sent for this email. Please wait 15 minutes.' });
            }

            await getRegisteredStudentProfile(rawEmail);
            const code = String(crypto.randomInt(100000, 999999));

            const scriptURL = process.env.APP_SCRIPT_URL;
            if (!scriptURL || !APPS_SECRET) {
                await stateStore.del(cooldownKey).catch(() => {});
                cooldownAcquired = false;
                return res.status(500).json({ success: false, error: 'Mail service not configured on server.' });
            }

            await stateStore.set(`mailauth:otp:${rawEmail}`, code, 600);
            await stateStore.del(`mailauth:fails:${rawEmail}`);

            const mailRes = await fetch(scriptURL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'send_otp',
                    type: 'otp',
                    email: rawEmail,
                    targetEmail: rawEmail,
                    otp: code,
                    code: code,
                    subject: `Pioneers Prep Verification Code: ${code}`,
                    plainBody: `Your Pioneers Prep verification code is ${code}. This code is valid for 10 minutes. Do not share this code with anyone.`,
                    breakdown: `<div style="font-family:Arial,sans-serif;padding:20px;border:1px solid #e2e8f0;border-radius:8px;max-width:440px;color:#0f172a;">
                    <h3 style="margin:0 0 12px 0;color:#1e3a8a;">Pioneers Prep Account Verification</h3>
                    <p style="font-size:14px;color:#334155;margin:0 0 14px 0;">Use the 6-digit verification code below to complete your sign-in:</p>
                    <div style="font-size:28px;font-weight:bold;letter-spacing:6px;color:#0f172a;background:#f8fafc;border:1px solid #cbd5e1;padding:12px;text-align:center;border-radius:6px;margin:14px 0;">${code}</div>
                    <p style="font-size:12px;color:#64748b;margin:14px 0 0 0;">This code is valid for 10 minutes. If you did not request this code, you can safely ignore this email.</p>
                </div>`,
                    secretKey: APPS_SECRET
                })
            });

            if (!mailRes.ok) {
                await stateStore.del(cooldownKey).catch(() => {});
                cooldownAcquired = false;
                logSecurityEvent({ event: 'OTP_MAIL_GATEWAY_ERROR', severity: 'warn', req, actor: rawEmail, details: { status: mailRes.status } });
                return res.status(502).json({ success: false, error: 'Could not send verification email. Please try again.' });
            }

            res.json({ success: true });
        } catch (err) {
            if (cooldownAcquired && cooldownKey) {
                await stateStore.del(cooldownKey).catch(() => {});
            }
            res.status(500).json({ success: false, error: 'Could not send verification email.' });
        }
    });

    // 3. 1-Tap Magic Link Handler (Rate-Limited + Single-Use Replay Lock)
    app.get('/api/auth/mail-app/magic', async (req, res) => {
        try {
            const clientIp = getClientIp(req);
            const allowed = await stateStore.checkRateLimit('mail_magic', clientIp, 15, 15 * 60);
            if (!allowed) {
                logSecurityEvent({ event: 'MAGIC_LINK_RATE_LIMIT', severity: 'warn', req });
                return res.status(429).send('Too many sign-in link requests. Please wait.');
            }

            const rawT = String(req.query.t || '');
            if (!rawT || rawT.length > 512) return res.status(400).send('Invalid sign-in link.');

            const decoded = Buffer.from(rawT, 'base64url').toString('utf8');
            if (!decoded.includes('|||')) return res.status(400).send('Malformed sign-in link.');

            const [magicPayload, sig] = decoded.split('|||');
            const expectedSig = crypto.createHmac('sha256', SECRET).update(`MAGIC:${magicPayload}`).digest('hex');
            if (!safeCompareHex(sig, expectedSig)) {
                logSecurityEvent({ event: 'MAGIC_LINK_INVALID_SIGNATURE', severity: 'critical', req });
                return res.status(403).send('Invalid or expired sign-in link.');
            }

            const [cleanEmail, pollId, issuedAtStr] = magicPayload.split('|');
            const issuedAt = parseInt(issuedAtStr, 10);
            if (!cleanEmail || isNaN(issuedAt) || (Date.now() - issuedAt) > 10 * 60 * 1000) {
                logSecurityEvent({ event: 'MAGIC_LINK_EXPIRED', severity: 'info', req, actor: cleanEmail || '' });
                return res.status(403).send('This sign-in link has expired. Please request a new one.');
            }

            // Single-use magic link redemption lock
            const isFreshLink = await stateStore.setNx(`used:magic:${sig}`, '1', 600);
            if (!isFreshLink) {
                logSecurityEvent({ event: 'MAGIC_LINK_REPLAY_BLOCKED', severity: 'warn', req, actor: cleanEmail });
                return res.status(403).send('This sign-in link has already been used. Please request a new one.');
            }

            const existingProfile = await getRegisteredStudentProfile(cleanEmail);
            const finalFirstName = (existingProfile && existingProfile.firstName) ? existingProfile.firstName : cleanEmail.split('@')[0].toUpperCase().slice(0, 60);
            const finalLastName = (existingProfile && existingProfile.lastName) ? existingProfile.lastName : '.';

            await stateStore.del(`blacklist:email:${cleanEmail}`);
            await saveRegisteredStudentProfile(cleanEmail, finalFirstName, finalLastName);

            const tokenData = `${cleanEmail}|${encodeURIComponent(finalFirstName)}|${encodeURIComponent(finalLastName)}|${Date.now()}|G2_${crypto.randomBytes(8).toString('hex')}`;
            const signature = crypto.createHmac('sha256', SECRET).update(tokenData).digest('hex');
            const authToken = `${tokenData}|||${signature}`;

            await stateStore.set(`ip:verified:${clientIp}`, '1', TOKEN_MAX_AGE_SEC);

            if (pollId) {
                await stateStore.set(`mailauth:poll:${pollId}`, JSON.stringify({
                    status: 'approved',
                    token: authToken,
                    firstName: finalFirstName,
                    lastName: finalLastName,
                    email: cleanEmail
                }), 300);
            }

            res.cookie(AUTH_COOKIE_NAME, authToken, getStudentCookieOptions(req));
            logSecurityEvent({ event: 'STUDENT_LOGIN_SUCCESS', severity: 'info', req, actor: cleanEmail, details: { provider: 'magic_link' } });

            const nonce = res.locals.cspNonce;
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            res.setHeader('Cache-Control', 'no-store');
            res.send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>Signed In — Pioneers Prep</title></head>
        <body style="font-family:-apple-system,sans-serif;background:#f8fafc;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px;text-align:center;">
            <div style="background:#fff;padding:28px;border-radius:16px;max-width:380px;width:100%;box-shadow:0 10px 25px rgba(0,0,0,0.08);border:1px solid #e2e8f0;">
                <div style="font-size:44px;margin-bottom:10px;">✅</div>
                <h2 style="color:#0f172a;margin:0 0 8px 0;">Signed In Successfully!</h2>
                <p style="color:#475569;font-size:14px;margin:0 0 18px 0;">Welcome, <strong>${escapeHtml(finalFirstName)}</strong>. Your session is now active.</p>
                <a href="/" style="display:block;background:#2563eb;color:#fff;text-decoration:none;padding:12px;border-radius:10px;font-weight:bold;font-size:15px;">Continue to Pioneers Prep &rarr;</a>
            </div>
            <script nonce="${nonce}">
                try {
                    localStorage.removeItem('pp_id_token');
                    localStorage.removeItem('pp_auth_provider');
                    localStorage.setItem('pp_fname', ${JSON.stringify(finalFirstName)});
                    localStorage.setItem('pp_lname', ${JSON.stringify(finalLastName)});
                    localStorage.setItem('pp_email', ${JSON.stringify(cleanEmail)});
                    var target = sessionStorage.getItem('pp_post_login_redirect') || '/';
                    sessionStorage.removeItem('pp_post_login_redirect');
                    setTimeout(function() { window.location.replace(target); }, 600);
                } catch (e) {}
            </script>
        </body></html>`);
        } catch (err) {
            res.status(500).send('Sign-in failed. Please try again.');
        }
    });

    // 4. Cross-App Magic Link Polling
    app.get('/api/auth/mail-app/poll', async (req, res) => {
        try {
            const pollId = String(req.query.pollId || '').trim();
            if (!pollId || pollId.length > 80) return res.json({ approved: false });

            const raw = await stateStore.get(`mailauth:poll:${pollId}`);
            if (!raw) return res.json({ approved: false });

            const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (data && data.status === 'approved' && data.token) {
                await stateStore.del(`mailauth:poll:${pollId}`);
                res.cookie(AUTH_COOKIE_NAME, data.token, getStudentCookieOptions(req));
                res.setHeader('Cache-Control', 'no-store');
                return res.json({
                    approved: true,
                    success: true,
                    firstName: data.firstName,
                    lastName: data.lastName,
                    email: data.email
                });
            }
            res.json({ approved: false });
        } catch (err) {
            res.json({ approved: false });
        }
    });

    // 5. 6-Digit Email Code Verification (IP + Per-Email Rate Limit + 15-Min Account Lockout)
    app.post('/api/auth/mail-app/verify', async (req, res) => {
        try {
            const clientIp = getClientIp(req);
            const ipAllowed = await stateStore.checkRateLimit('mail_verify', clientIp, 15, 15 * 60);
            if (!ipAllowed) {
                logSecurityEvent({ event: 'OTP_VERIFY_IP_RATE_LIMIT', severity: 'warn', req });
                return res.status(429).json({ success: false, error: 'Too many attempts. Please wait.' });
            }

            const cleanEmail = String(req.body?.email || '').trim().toLowerCase();
            const code = String(req.body?.code || '').trim();
            const inputFirst = String(req.body?.firstName || '').trim().toUpperCase().slice(0, 60);
            const inputLast = String(req.body?.lastName || '').trim().toUpperCase().slice(0, 60);

            if (!cleanEmail || cleanEmail.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail) || !code) {
                return res.status(400).json({ success: false, error: 'Valid email and verification code are required.' });
            }

            const emailHash = hashEmailKey(cleanEmail);

            // Check per-email lockout (blocks distributed multi-IP brute-force)
            const isEmailLocked = await stateStore.get(`mailauth:lock:${emailHash}`);
            if (isEmailLocked) {
                logSecurityEvent({ event: 'OTP_VERIFY_EMAIL_LOCKED', severity: 'warn', req, actor: cleanEmail });
                return res.status(429).json({ success: false, error: 'Too many wrong codes for this account. Please wait 15 minutes.' });
            }

            const emailAllowed = await stateStore.checkRateLimit('mail_verify_email', emailHash, OTP_VERIFY_EMAIL_MAX_ATTEMPTS, OTP_LOCKOUT_SEC);
            if (!emailAllowed) {
                await stateStore.set(`mailauth:lock:${emailHash}`, '1', OTP_LOCKOUT_SEC);
                await stateStore.del(`mailauth:otp:${cleanEmail}`);
                logSecurityEvent({ event: 'OTP_VERIFY_EMAIL_RATE_LIMIT', severity: 'critical', req, actor: cleanEmail });
                return res.status(429).json({ success: false, error: 'Too many verification attempts for this email. Please wait 15 minutes.' });
            }

            const savedCode = await stateStore.get(`mailauth:otp:${cleanEmail}`);
            if (!savedCode || !/^\d{6}$/.test(code) || !safeCompareStrings(String(savedCode), code)) {
                const failKey = `mailauth:fails:${cleanEmail}`;
                const failCount = Number(await stateStore.get(failKey) || 0) + 1;
                if (failCount >= OTP_MAX_WRONG_CODES) {
                    await stateStore.del(`mailauth:otp:${cleanEmail}`);
                    await stateStore.del(failKey);
                    await stateStore.set(`mailauth:lock:${emailHash}`, '1', OTP_LOCKOUT_SEC);
                    logSecurityEvent({
                        event: 'OTP_VERIFY_LOCKOUT_TRIGGERED',
                        severity: 'critical',
                        req,
                        actor: cleanEmail,
                        details: { failCount }
                    });
                    return res.status(429).json({ success: false, error: 'Too many wrong codes. Please wait 15 minutes and request a new OTP.' });
                }
                await stateStore.set(failKey, String(failCount), 600);
                logSecurityEvent({
                    event: 'OTP_VERIFY_FAILED',
                    severity: 'warn',
                    req,
                    actor: cleanEmail,
                    details: { failCount }
                });
                return res.status(401).json({ success: false, error: 'Invalid or expired code. Please check your Gmail / Mail app.' });
            }

            await stateStore.del(`mailauth:otp:${cleanEmail}`);
            await stateStore.del(`mailauth:fails:${cleanEmail}`);
            await stateStore.del(`mailauth:cooldown:${emailHash}`);
            await stateStore.del(`mailauth:lock:${emailHash}`);

            const existingProfile = await getRegisteredStudentProfile(cleanEmail);
            const finalFirstName = inputFirst || (existingProfile ? existingProfile.firstName : cleanEmail.split('@')[0].toUpperCase());
            const finalLastName = inputLast || (existingProfile ? existingProfile.lastName : '.');

            await stateStore.del(`blacklist:email:${cleanEmail}`);
            await saveRegisteredStudentProfile(cleanEmail, finalFirstName, finalLastName);

            const tokenData = `${cleanEmail}|${encodeURIComponent(finalFirstName)}|${encodeURIComponent(finalLastName)}|${Date.now()}|G2_${crypto.randomBytes(8).toString('hex')}`;
            const signature = crypto.createHmac('sha256', SECRET).update(tokenData).digest('hex');
            const authToken = `${tokenData}|||${signature}`;

            await stateStore.set(`ip:verified:${clientIp}`, '1', TOKEN_MAX_AGE_SEC);

            res.cookie(AUTH_COOKIE_NAME, authToken, getStudentCookieOptions(req));
            res.setHeader('Cache-Control', 'no-store');
            logSecurityEvent({ event: 'STUDENT_LOGIN_SUCCESS', severity: 'info', req, actor: cleanEmail, details: { provider: 'email_otp' } });

            res.json({
                success: true,
                firstName: finalFirstName,
                lastName: finalLastName,
                email: cleanEmail
            });
        } catch (err) {
            res.status(500).json({ success: false, error: 'Verification failed.' });
        }
    });

    // 6. Safe Session Status Endpoint (Returns non-secret UI metadata from HttpOnly cookie)
    app.get('/api/auth/session', async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        try {
            const cookieToken = parseCookieFromString(req.headers['cookie'], AUTH_COOKIE_NAME);
            if (!cookieToken) return res.json({ authenticated: false });
            const authCheck = await verifyAuthToken(cookieToken, null, false);
            if (!authCheck || !authCheck.valid) {
                res.clearCookie(AUTH_COOKIE_NAME, getStudentCookieOptions(req, true));
                return res.json({ authenticated: false });
            }
            return res.json({
                authenticated: true,
                firstName: authCheck.firstName || '',
                lastName: authCheck.lastName || '',
                email: authCheck.email || ''
            });
        } catch {
            return res.json({ authenticated: false });
        }
    });

    // 7. Secure Logout Endpoint (Token Revocation)
    app.post('/api/logout', async (req, res) => {
        try {
            const token = parseCookieFromString(req.headers['cookie'], AUTH_COOKIE_NAME);
            let actorEmail = '';
            if (token) {
                const parts = token.split('|||');
                if (parts.length === 2) {
                    actorEmail = String(parts[0].split('|')[0] || '');
                    const signature = parts[1];
                    await stateStore.set(`blacklist:token:${signature}`, '1', TOKEN_MAX_AGE_SEC);
                }
            }
            res.clearCookie(AUTH_COOKIE_NAME, getStudentCookieOptions(req, true));
            logSecurityEvent({ event: 'STUDENT_LOGOUT', severity: 'info', req, actor: actorEmail });
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ success: false });
        }
    });
}

module.exports = { registerAuthRoutes };