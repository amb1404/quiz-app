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
    safeCompareStrings,
    parseCookieFromString,
    getStudentCookieOptions,
    verifyAuthToken
} = require('../middleware/security');

const {
    normalizePhoneNumber,
    normalizeFullName,
    generateStudentId,
    getRegisteredStudentProfile,
    getEmailByPhone,
    saveRegisteredStudentProfile
} = require('../services/storage');

let evaluateAccess = null;
try {
    ({ evaluateAccess } = require('../services/accessControl'));
} catch {}

const OTP_TTL_SEC = 10 * 60;
const OTP_RESEND_COOLDOWN_SEC = 60;
const OTP_WINDOW_SEC = 15 * 60;
const OTP_EMAIL_MAX_SENDS = 3;
const OTP_PHONE_MAX_SENDS = 3;
const OTP_EMAIL_DAILY_MAX = 10;
const OTP_VERIFY_EMAIL_MAX_ATTEMPTS = 10;
const OTP_LOCKOUT_SEC = 15 * 60;
const OTP_MAX_WRONG_CODES = 5;

function hashKey(prefix, rawValue) {
    return crypto.createHash('sha256')
        .update(`${prefix}:${String(rawValue || '').trim().toLowerCase()}:${SECRET}`)
        .digest('hex')
        .slice(0, 24);
}

async function isGloballyBannedByPolicy(cleanEmail) {
    if (typeof evaluateAccess !== 'function') return { banned: false, reason: '' };
    try {
        const verdict = await evaluateAccess({ email: cleanEmail, resourceType: 'quiz' });
        if (verdict && verdict.tier === 'global' && !verdict.allowed) {
            return { banned: true, reason: verdict.reason || 'Your account has been restricted by the administrator.' };
        }
    } catch {}
    return { banned: false, reason: '' };
}

function registerAuthRoutes(app) {
    // 1. Send 6-Digit Email OTP (Requires Full Name [UPPERCASE], Email [lowercase], Phone Number)
    app.post('/api/auth/otp/send', async (req, res) => {
        let emailCooldownKey = '';
        let phoneCooldownKey = '';
        let emailCooldownAcquired = false;
        let phoneCooldownAcquired = false;

        const releaseCooldowns = async () => {
            if (emailCooldownAcquired && emailCooldownKey) {
                await stateStore.del(emailCooldownKey).catch(() => {});
                emailCooldownAcquired = false;
            }
            if (phoneCooldownAcquired && phoneCooldownKey) {
                await stateStore.del(phoneCooldownKey).catch(() => {});
                phoneCooldownAcquired = false;
            }
        };

        try {
            const clientIp = getClientIp(req);
            const ipAllowed = await stateStore.checkRateLimit('otp_send_ip', clientIp, 6, 10 * 60);
            if (!ipAllowed) {
                logSecurityEvent({ event: 'OTP_SEND_IP_RATE_LIMIT', severity: 'warn', req });
                return res.status(429).json({ success: false, error: 'Too many OTP requests. Please wait 10 minutes.' });
            }

            const nameInfo = normalizeFullName(req.body?.fullName);
            if (!nameInfo) {
                return res.status(400).json({ success: false, error: 'Please enter your valid full name (letters only).' });
            }

            const cleanEmail = String(req.body?.email || '').trim().toLowerCase();
            if (!cleanEmail || cleanEmail.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
                return res.status(400).json({ success: false, error: 'Please enter a valid email address.' });
            }

            const cleanPhone = normalizePhoneNumber(req.body?.phone);
            if (!cleanPhone) {
                return res.status(400).json({ success: false, error: 'Please enter a valid 10-digit mobile number.' });
            }

            // Respect Access Control global account bans before sending OTP
            const banStatus = await isGloballyBannedByPolicy(cleanEmail);
            if (banStatus.banned) {
                logSecurityEvent({ event: 'AUTH_GLOBAL_BAN_BLOCKED', severity: 'warn', req, actor: cleanEmail });
                return res.status(403).json({ success: false, error: banStatus.reason });
            }

            const emailHash = hashKey('email', cleanEmail);
            const phoneHash = hashKey('phone', cleanPhone);

            // Check per-email and per-phone brute-force lockouts
            const [isEmailLocked, isPhoneLocked] = await Promise.all([
                stateStore.get(`otpauth:lock:email:${emailHash}`),
                stateStore.get(`otpauth:lock:phone:${phoneHash}`)
            ]);
            if (isEmailLocked || isPhoneLocked) {
                logSecurityEvent({ event: 'OTP_SEND_BLOCKED_LOCKED', severity: 'warn', req, actor: cleanEmail });
                return res.status(429).json({ success: false, error: 'Too many failed attempts. Please wait 15 minutes.' });
            }

            // Enforce 1-to-1 Email <-> Phone Binding BEFORE sending OTP (prevents account hijacking & quota abuse)
            const existingProfile = await getRegisteredStudentProfile(cleanEmail);
            if (existingProfile && existingProfile.phone && existingProfile.phone !== cleanPhone) {
                logSecurityEvent({
                    event: 'AUTH_EMAIL_PHONE_MISMATCH',
                    severity: 'warn',
                    req,
                    actor: cleanEmail,
                    details: { reason: 'Entered phone does not match permanently bound phone' }
                });
                return res.status(403).json({
                    success: false,
                    error: 'This email is already registered with a different phone number. Contact the administrator if you changed your number.'
                });
            }

            const existingPhoneOwner = await getEmailByPhone(cleanPhone);
            if (existingPhoneOwner && existingPhoneOwner !== cleanEmail) {
                logSecurityEvent({
                    event: 'AUTH_PHONE_ALREADY_BOUND',
                    severity: 'warn',
                    req,
                    actor: cleanEmail,
                    details: { reason: 'Phone already linked to another account' }
                });
                return res.status(403).json({
                    success: false,
                    error: 'This phone number is already registered with another student email.'
                });
            }

            // Enforce 60-second resend cooldown on both email and phone
            emailCooldownKey = `otpauth:cooldown:email:${emailHash}`;
            phoneCooldownKey = `otpauth:cooldown:phone:${phoneHash}`;

            emailCooldownAcquired = await stateStore.setNx(emailCooldownKey, '1', OTP_RESEND_COOLDOWN_SEC);
            if (!emailCooldownAcquired) {
                logSecurityEvent({ event: 'OTP_SEND_COOLDOWN', severity: 'info', req, actor: cleanEmail });
                return res.status(429).json({ success: false, error: 'Please wait 60 seconds before requesting another OTP.' });
            }

            phoneCooldownAcquired = await stateStore.setNx(phoneCooldownKey, '1', OTP_RESEND_COOLDOWN_SEC);
            if (!phoneCooldownAcquired) {
                await releaseCooldowns();
                logSecurityEvent({ event: 'OTP_SEND_PHONE_COOLDOWN', severity: 'info', req, actor: cleanEmail });
                return res.status(429).json({ success: false, error: 'Please wait 60 seconds before requesting another OTP.' });
            }

            // Enforce 15-min quotas (per-email & per-phone) and 24-hour per-email quota
            const emailAllowed = await stateStore.checkRateLimit('otp_send_email', emailHash, OTP_EMAIL_MAX_SENDS, OTP_WINDOW_SEC);
            if (!emailAllowed) {
                await releaseCooldowns();
                logSecurityEvent({ event: 'OTP_SEND_EMAIL_RATE_LIMIT', severity: 'warn', req, actor: cleanEmail });
                return res.status(429).json({ success: false, error: 'Maximum OTPs sent for this email. Please wait 15 minutes.' });
            }

            const phoneAllowed = await stateStore.checkRateLimit('otp_send_phone', phoneHash, OTP_PHONE_MAX_SENDS, OTP_WINDOW_SEC);
            if (!phoneAllowed) {
                await releaseCooldowns();
                logSecurityEvent({ event: 'OTP_SEND_PHONE_RATE_LIMIT', severity: 'warn', req, actor: cleanEmail });
                return res.status(429).json({ success: false, error: 'Too many OTP requests for this phone number. Please wait 15 minutes.' });
            }

            const dailyAllowed = await stateStore.checkRateLimit('otp_send_daily', emailHash, OTP_EMAIL_DAILY_MAX, 24 * 60 * 60);
            if (!dailyAllowed) {
                await releaseCooldowns();
                logSecurityEvent({ event: 'OTP_SEND_DAILY_LIMIT', severity: 'warn', req, actor: cleanEmail });
                return res.status(429).json({ success: false, error: 'Daily OTP limit reached for this email. Please try again tomorrow.' });
            }

            const scriptURL = process.env.APP_SCRIPT_URL;
            if (!scriptURL || !APPS_SECRET) {
                await releaseCooldowns();
                return res.status(500).json({ success: false, error: 'Mail service not configured on server.' });
            }

            const code = String(crypto.randomInt(100000, 999999));
            const pendingPayload = {
                code,
                email: cleanEmail,
                phone: cleanPhone,
                fullName: nameInfo.fullName,
                firstName: nameInfo.firstName,
                lastName: nameInfo.lastName,
                issuedAt: Date.now()
            };

            await stateStore.set(`otpauth:pending:${emailHash}`, pendingPayload, OTP_TTL_SEC);
            await stateStore.del(`otpauth:fails:${emailHash}`);

            const safeDisplayName = escapeHtml(nameInfo.fullName);
            const mailRes = await fetch(scriptURL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action: 'send_otp',
                    type: 'otp',
                    email: cleanEmail,
                    targetEmail: cleanEmail,
                    otp: code,
                    code: code,
                    subject: `Pioneers Prep Verification Code: ${code}`,
                    plainBody: `Hello ${nameInfo.fullName},\n\nYour Pioneers Prep verification code is ${code}. This code is valid for 10 minutes. Do not share this code with anyone.\n\n— Pioneers Prep`,
                    breakdown: `<div style="font-family:Arial,sans-serif;padding:20px;border:1px solid #e2e8f0;border-radius:8px;max-width:440px;color:#0f172a;">
                    <h3 style="margin:0 0 12px 0;color:#1e3a8a;">Pioneers Prep Account Verification</h3>
                    <p style="font-size:14px;color:#334155;margin:0 0 10px 0;">Hello <strong>${safeDisplayName}</strong>,</p>
                    <p style="font-size:14px;color:#334155;margin:0 0 14px 0;">Use the 6-digit verification code below to complete your sign-in:</p>
                    <div style="font-size:28px;font-weight:bold;letter-spacing:6px;color:#0f172a;background:#f8fafc;border:1px solid #cbd5e1;padding:12px;text-align:center;border-radius:6px;margin:14px 0;">${code}</div>
                    <p style="font-size:12px;color:#64748b;margin:14px 0 0 0;">This code is valid for 10 minutes. If you did not request this code, you can safely ignore this email.</p>
                </div>`,
                    secretKey: APPS_SECRET
                })
            });

            let mailJson = null;
            try {
                mailJson = await mailRes.json();
            } catch {}

            if (!mailRes.ok || (mailJson && mailJson.success === false)) {
                await stateStore.del(`otpauth:pending:${emailHash}`).catch(() => {});
                await releaseCooldowns();
                logSecurityEvent({
                    event: 'OTP_MAIL_GATEWAY_ERROR',
                    severity: 'warn',
                    req,
                    actor: cleanEmail,
                    details: { status: mailRes.status, gatewayError: mailJson?.error || '' }
                });
                return res.status(502).json({ success: false, error: 'Could not send verification email. Please try again.' });
            }

            res.setHeader('Cache-Control', 'no-store');
            return res.json({ success: true, cooldownSec: OTP_RESEND_COOLDOWN_SEC });
        } catch (err) {
            await releaseCooldowns();
            return res.status(500).json({ success: false, error: 'Could not send verification email.' });
        }
    });

    // 2. Verify 6-Digit Email OTP, Bind Email <-> Phone, Allot Unique Student ID & Mint HttpOnly Session
    app.post('/api/auth/otp/verify', async (req, res) => {
        try {
            const clientIp = getClientIp(req);
            const ipAllowed = await stateStore.checkRateLimit('otp_verify_ip', clientIp, 15, OTP_LOCKOUT_SEC);
            if (!ipAllowed) {
                logSecurityEvent({ event: 'OTP_VERIFY_IP_RATE_LIMIT', severity: 'warn', req });
                return res.status(429).json({ success: false, error: 'Too many verification attempts. Please wait 15 minutes.' });
            }

            const cleanEmail = String(req.body?.email || '').trim().toLowerCase();
            const code = String(req.body?.code || '').trim();
            const submittedPhone = req.body?.phone ? normalizePhoneNumber(req.body.phone) : '';

            if (!cleanEmail || cleanEmail.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail) || !/^\d{6}$/.test(code)) {
                return res.status(400).json({ success: false, error: 'Valid email and 6-digit OTP code are required.' });
            }

            const banStatus = await isGloballyBannedByPolicy(cleanEmail);
            if (banStatus.banned) {
                logSecurityEvent({ event: 'AUTH_GLOBAL_BAN_BLOCKED', severity: 'warn', req, actor: cleanEmail });
                return res.status(403).json({ success: false, error: banStatus.reason });
            }

            const emailHash = hashKey('email', cleanEmail);
            const isEmailLocked = await stateStore.get(`otpauth:lock:email:${emailHash}`);
            if (isEmailLocked) {
                logSecurityEvent({ event: 'OTP_VERIFY_EMAIL_LOCKED', severity: 'warn', req, actor: cleanEmail });
                return res.status(429).json({ success: false, error: 'Too many wrong OTP attempts. Please wait 15 minutes.' });
            }

            const emailAllowed = await stateStore.checkRateLimit('otp_verify_email', emailHash, OTP_VERIFY_EMAIL_MAX_ATTEMPTS, OTP_LOCKOUT_SEC);
            if (!emailAllowed) {
                await stateStore.set(`otpauth:lock:email:${emailHash}`, '1', OTP_LOCKOUT_SEC);
                await stateStore.del(`otpauth:pending:${emailHash}`);
                logSecurityEvent({ event: 'OTP_VERIFY_EMAIL_RATE_LIMIT', severity: 'critical', req, actor: cleanEmail });
                return res.status(429).json({ success: false, error: 'Too many verification attempts. Please wait 15 minutes.' });
            }

            const rawPending = await stateStore.get(`otpauth:pending:${emailHash}`);
            const pending = rawPending ? (typeof rawPending === 'string' ? JSON.parse(rawPending) : rawPending) : null;

            const phoneMismatch = Boolean(pending && submittedPhone && pending.phone !== submittedPhone);
            if (!pending || !pending.code || phoneMismatch || !safeCompareStrings(String(pending.code), code)) {
                const failKey = `otpauth:fails:${emailHash}`;
                const failCount = Number(await stateStore.get(failKey) || 0) + 1;
                if (failCount >= OTP_MAX_WRONG_CODES) {
                    await stateStore.del(`otpauth:pending:${emailHash}`);
                    await stateStore.del(failKey);
                    await stateStore.set(`otpauth:lock:email:${emailHash}`, '1', OTP_LOCKOUT_SEC);
                    if (pending && pending.phone) {
                        await stateStore.set(`otpauth:lock:phone:${hashKey('phone', pending.phone)}`, '1', OTP_LOCKOUT_SEC);
                    }
                    logSecurityEvent({
                        event: 'OTP_VERIFY_LOCKOUT_TRIGGERED',
                        severity: 'critical',
                        req,
                        actor: cleanEmail,
                        details: { failCount }
                    });
                    return res.status(429).json({ success: false, error: 'Too many wrong codes. Please wait 15 minutes and request a new OTP.' });
                }
                await stateStore.set(failKey, String(failCount), OTP_TTL_SEC);
                logSecurityEvent({
                    event: 'OTP_VERIFY_FAILED',
                    severity: 'warn',
                    req,
                    actor: cleanEmail,
                    details: { failCount }
                });
                return res.status(401).json({ success: false, error: 'Invalid or expired OTP code. Please check your email.' });
            }

            // Re-verify 1-to-1 Email <-> Phone binding to prevent race-condition takeovers
            const existingProfile = await getRegisteredStudentProfile(cleanEmail);
            if (existingProfile && existingProfile.phone && existingProfile.phone !== pending.phone) {
                await stateStore.del(`otpauth:pending:${emailHash}`);
                logSecurityEvent({ event: 'AUTH_EMAIL_PHONE_MISMATCH_VERIFY', severity: 'critical', req, actor: cleanEmail });
                return res.status(403).json({ success: false, error: 'Phone number does not match the registered account for this email.' });
            }
            const existingPhoneOwner = await getEmailByPhone(pending.phone);
            if (existingPhoneOwner && existingPhoneOwner !== cleanEmail) {
                await stateStore.del(`otpauth:pending:${emailHash}`);
                logSecurityEvent({ event: 'AUTH_PHONE_ALREADY_BOUND_VERIFY', severity: 'critical', req, actor: cleanEmail });
                return res.status(403).json({ success: false, error: 'This phone number is already registered with another student email.' });
            }

            // Single-use OTP consumption & cleanup
            const phoneHash = hashKey('phone', pending.phone);
            await Promise.all([
                stateStore.del(`otpauth:pending:${emailHash}`),
                stateStore.del(`otpauth:fails:${emailHash}`),
                stateStore.del(`otpauth:cooldown:email:${emailHash}`),
                stateStore.del(`otpauth:cooldown:phone:${phoneHash}`),
                stateStore.del(`otpauth:lock:email:${emailHash}`),
                stateStore.del(`otpauth:lock:phone:${phoneHash}`)
            ]);

            const finalFirstName = pending.firstName || (existingProfile ? existingProfile.firstName : cleanEmail.split('@')[0].toUpperCase());
            const finalLastName = pending.lastName || (existingProfile ? existingProfile.lastName : '.');
            const canonicalFullName = finalLastName === '.' ? finalFirstName : `${finalFirstName} ${finalLastName}`;
            const studentId = (existingProfile && existingProfile.studentId)
                ? existingProfile.studentId
                : generateStudentId(canonicalFullName, cleanEmail);

            await stateStore.del(`blacklist:email:${cleanEmail}`);
            await saveRegisteredStudentProfile(cleanEmail, finalFirstName, finalLastName, {
                phone: pending.phone,
                studentId
            });

            // Preserve exact G2_ token format (indices 0..4 unchanged) + append studentId at index 5
            const tokenData = `${cleanEmail}|${encodeURIComponent(finalFirstName)}|${encodeURIComponent(finalLastName)}|${Date.now()}|G2_${crypto.randomBytes(8).toString('hex')}|${encodeURIComponent(studentId)}`;
            const signature = crypto.createHmac('sha256', SECRET).update(tokenData).digest('hex');
            const authToken = `${tokenData}|||${signature}`;

            await stateStore.set(`ip:verified:${clientIp}`, '1', TOKEN_MAX_AGE_SEC);

            res.cookie(AUTH_COOKIE_NAME, authToken, getStudentCookieOptions(req));
            res.setHeader('Cache-Control', 'no-store');
            logSecurityEvent({
                event: 'STUDENT_LOGIN_SUCCESS',
                severity: 'info',
                req,
                actor: cleanEmail,
                details: { provider: 'email_otp_v2', studentId }
            });

            return res.json({
                success: true,
                firstName: finalFirstName,
                lastName: finalLastName,
                email: cleanEmail,
                studentId
            });
        } catch (err) {
            console.error('OTP Verify Error:', err);
            return res.status(500).json({ success: false, error: 'Verification failed.' });
        }
    });

    // 3. Safe Session Status Endpoint (Returns non-secret UI metadata from HttpOnly cookie)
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
            let studentId = authCheck.studentId || '';
            if (!studentId && authCheck.email) {
                const prof = await getRegisteredStudentProfile(authCheck.email);
                if (prof && prof.studentId) {
                    studentId = prof.studentId;
                } else {
                    const full = authCheck.lastName && authCheck.lastName !== '.'
                        ? `${authCheck.firstName} ${authCheck.lastName}`
                        : authCheck.firstName;
                    studentId = generateStudentId(full, authCheck.email);
                }
            }
            return res.json({
                authenticated: true,
                firstName: authCheck.firstName || '',
                lastName: authCheck.lastName || '',
                email: authCheck.email || '',
                studentId
            });
        } catch {
            return res.json({ authenticated: false });
        }
    });

    // 4. Secure Logout Endpoint (Token Revocation)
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
            return res.json({ success: true });
        } catch (err) {
            return res.status(500).json({ success: false });
        }
    });
}

module.exports = { registerAuthRoutes };