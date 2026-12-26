// src/middleware/security.js
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { URL } = require('url');

const {
    SECRET,
    APPS_SECRET,
    ADMIN_SECRET,
    TOKEN_MAX_AGE_MS,
    TOKEN_MAX_AGE_SEC,
    AUTH_COOKIE_NAME
} = require('../config');

const {
    stateStore,
    setBoundedMap,
    getClientIp
} = require('../services/stateStore');

const { logSecurityEvent } = require('../services/securityLogger');

// ============================================================================
// 1. STRING SANITIZATION & CONSTANT-TIME COMPARISONS
// ============================================================================
function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function maskEmail(email) {
    if (!email || typeof email !== 'string' || !email.includes('@')) return 'unknown';
    const [user, domain] = email.split('@');
    return `${user.slice(0, 2)}***@${domain}`;
}

function safeCompareHex(sigA, sigB) {
    if (typeof sigA !== 'string' || typeof sigB !== 'string') return false;
    if (sigA.length !== sigB.length) return false;
    try {
        const bufA = Buffer.from(sigA, 'hex');
        const bufB = Buffer.from(sigB, 'hex');
        if (bufA.length !== bufB.length || bufA.length === 0) return false;
        return crypto.timingSafeEqual(bufA, bufB);
    } catch { return false; }
}

function safeCompareStrings(strA, strB) {
    if (typeof strA !== 'string' || typeof strB !== 'string') return false;
    const bufA = Buffer.from(strA, 'utf8');
    const bufB = Buffer.from(strB, 'utf8');
    if (bufA.length !== bufB.length || bufA.length === 0) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

// ============================================================================
// 2. JSON DEPTH GUARD & PARSERS
// ============================================================================
function verifyJsonComplexity(req, res, buf) {
    if (!buf || buf.length === 0) return;
    if (req.path === '/api/razorpay-webhook') {
        req.rawBody = Buffer.from(buf);
    }
    let depth = 0;
    let maxDepth = 0;
    let inString = false;
    let escaped = false;

    for (let i = 0; i < buf.length; i++) {
        const byte = buf[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (byte === 0x5c) {
            escaped = true;
            continue;
        }
        if (byte === 0x22) {
            inString = !inString;
            continue;
        }
        if (!inString) {
            if (byte === 0x7b || byte === 0x5b) {
                depth++;
                if (depth > maxDepth) maxDepth = depth;
                if (maxDepth > 12) {
                    throw new Error('JSON nesting depth exceeded security limit.');
                }
            } else if (byte === 0x7d || byte === 0x5d) {
                depth--;
            }
        }
    }
}

const defaultJsonParser = express.json({ limit: '50kb', verify: verifyJsonComplexity });
const submitJsonParser = express.json({ limit: '15mb', verify: verifyJsonComplexity });

// ============================================================================
// 3. COOKIE, STUDENT SSO TOKEN & SIGNED ADMIN SESSION HELPERS
// ============================================================================
function isSecureConnection(req) {
    return Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https' || process.env.NODE_ENV === 'production');
}

const ADMIN_COOKIE_NAME = 'pioneers_admin_session_v1';
const ADMIN_SESSION_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const ADMIN_SESSION_MAX_AGE_SEC = Math.ceil(ADMIN_SESSION_MAX_AGE_MS / 1000);

function parseCookieFromString(cookieHeader, cookieName) {
    if (typeof cookieHeader !== 'string' || !cookieHeader) return null;
    const prefix = `${cookieName}=`;
    const pairs = cookieHeader.split(';');
    for (let i = 0; i < pairs.length; i++) {
        const pair = pairs[i].trim();
        if (pair.startsWith(prefix)) {
            const rawVal = pair.slice(prefix.length);
            try {
                return decodeURIComponent(rawVal).trim();
            } catch {
                return rawVal.trim();
            }
        }
    }
    return null;
}

function getStudentCookieOptions(req, forClear = false) {
    const opts = {
        httpOnly: true,
        secure: isSecureConnection(req),
        sameSite: 'lax',
        path: '/'
    };
    if (!forClear) opts.maxAge = TOKEN_MAX_AGE_MS;
    return opts;
}

function getAdminCookieOptions(req, forClear = false) {
    const opts = {
        httpOnly: true,
        secure: isSecureConnection(req),
        sameSite: 'strict',
        path: '/'
    };
    if (!forClear) opts.maxAge = ADMIN_SESSION_MAX_AGE_MS;
    return opts;
}

// Student SSO tokens are read strictly from HttpOnly cookies; short-lived LIVE| room tokens remain supported via Bearer header
function extractAuthToken(req) {
    const headerToken = req.get('Authorization')?.replace(/^Bearer\s+/i, '').trim();
    if (headerToken && headerToken.startsWith('LIVE|') && headerToken.includes('|||')) {
        return headerToken;
    }
    const cookieToken = parseCookieFromString(req.headers['cookie'], AUTH_COOKIE_NAME);
    if (cookieToken && cookieToken.includes('|||')) {
        return cookieToken;
    }
    return null;
}

// No-op: Student SSO now lives exclusively in the HttpOnly cookie
function syncAuthCookieIfNeeded() {}

function signAdminSessionData(tokenData) {
    return crypto.createHmac('sha256', `${SECRET}:${ADMIN_SECRET}`).update(tokenData).digest('hex');
}

function createAdminSessionToken() {
    const tokenData = `ADMIN|${Date.now()}|${crypto.randomBytes(12).toString('hex')}`;
    return `${tokenData}|||${signAdminSessionData(tokenData)}`;
}

async function verifyAdminSessionToken(rawToken) {
    if (!ADMIN_SECRET || !rawToken || typeof rawToken !== 'string' || !rawToken.includes('|||')) return null;
    const parts = rawToken.split('|||');
    if (parts.length !== 2) return null;
    const [tokenData, sig] = parts;
    if (!safeCompareHex(sig, signAdminSessionData(tokenData))) return null;

    const isRevoked = await stateStore.get(`blacklist:admin:${sig}`);
    if (isRevoked) return null;

    const fields = tokenData.split('|');
    if (fields.length !== 3 || fields[0] !== 'ADMIN') return null;
    const issuedAt = parseInt(fields[1], 10);
    if (isNaN(issuedAt) || (Date.now() - issuedAt) > ADMIN_SESSION_MAX_AGE_MS) return null;

    return { valid: true, issuedAt, signature: sig };
}

async function verifyAdminSessionCookieFromHeader(cookieHeader) {
    const rawToken = parseCookieFromString(cookieHeader, ADMIN_COOKIE_NAME);
    return await verifyAdminSessionToken(rawToken);
}

// Global SSO Token Verification
async function verifyAuthToken(authToken, expectedEmail = null, checkReplay = false) {
    if (!authToken || typeof authToken !== 'string' || !authToken.includes('|||')) {
        return { valid: false, error: 'Security Alert: Invalid submission token.' };
    }
    const parts = authToken.split('|||');
    if (parts.length !== 2) return { valid: false, error: 'Security Alert: Malformed token.' };

    const [tokenData, authSignature] = parts;

    const isBlacklisted = await stateStore.get(`blacklist:token:${authSignature}`);
    if (isBlacklisted) return { valid: false, error: 'Security Alert: Token revoked. Please sign in again.' };

    const expectedAuthSig = crypto.createHmac('sha256', SECRET).update(tokenData).digest('hex');

    if (!safeCompareHex(authSignature, expectedAuthSig)) {
        return { valid: false, error: 'Security Alert: Unauthorized or tampered session.' };
    }

    const dataParts = tokenData.split('|');
    if (dataParts.length < 5 || !String(dataParts[4]).startsWith('G2_')) {
        return { valid: false, error: 'Session expired. Please sign in again.' };
    }

    const tokenEmail = dataParts[0];

    // Check deregistration & live admin-edited profile in parallel (same single round-trip)
    const [isEmailBlacklisted, rawProfile] = await Promise.all([
        stateStore.get(`blacklist:email:${tokenEmail}`),
        stateStore.get(`user:profile:${tokenEmail}`)
    ]);
    if (isEmailBlacklisted) return { valid: false, error: 'Your account has been deregistered. Please sign in again.' };

    let firstName = decodeURIComponent(dataParts[1] || '');
    let lastName = decodeURIComponent(dataParts[2] || '');
    const issuedAt = parseInt(dataParts[3], 10);
    let studentId = dataParts.length >= 6 ? decodeURIComponent(dataParts[5] || '') : '';

    if (rawProfile) {
        try {
            const prof = typeof rawProfile === 'string' ? JSON.parse(rawProfile) : rawProfile;
            if (prof && prof.firstName) {
                firstName = String(prof.firstName).trim().toUpperCase();
                lastName = String(prof.lastName || '.').trim().toUpperCase();
            }
            if (prof && prof.studentId) {
                studentId = String(prof.studentId).trim().toUpperCase();
            }
        } catch {}
    }

    if (isNaN(issuedAt) || (Date.now() - issuedAt) > TOKEN_MAX_AGE_MS) {
        return { valid: false, error: 'Session expired. Please verify your email again.' };
    }
    if (expectedEmail && tokenEmail !== expectedEmail.trim().toLowerCase()) {
        return { valid: false, error: 'Security Alert: Token email mismatch.' };
    }

    return { valid: true, email: tokenEmail, firstName, lastName, studentId, signature: authSignature };
}

// Pre-submit security guard requires verified identity before parsing 15 MB payloads
async function preSubmitSecurityGuard(req, res, next) {
    try {
        const clientIp = getClientIp(req);
        const allowed = await stateStore.checkRateLimit('submit', clientIp, 15, 15 * 60);
        if (!allowed) {
            return res.status(429).json({ success: false, error: 'Too many submission attempts. Please wait.' });
        }

        const token = extractAuthToken(req);
        if (!token) {
            return res.status(401).json({ success: false, error: 'Unauthorized submission request.' });
        }

        const preCheck = await verifyAuthToken(token, null, false);
        if (!preCheck.valid) {
            return res.status(401).json({ success: false, error: preCheck.error });
        }
        req.preVerifiedAuth = preCheck;
        next();
    } catch (err) {
        return res.status(500).json({ success: false, error: 'Security verification failed.' });
    }
}

// ============================================================================
// 4. RAM VELOCITY WALL, PROTOTYPE POLLUTION, DEVICE LOCK & WATERMARKING
// ============================================================================
const ramRateBuckets = new Map();

function checkRamVelocity(clientKey, bucketName, maxRequests, windowMs) {
    const now = Date.now();
    if (ramRateBuckets.size > 5000) {
        for (const [k, v] of ramRateBuckets.entries()) {
            if (now > v.resetAt) ramRateBuckets.delete(k);
        }
    }
    const key = `${bucketName}:${clientKey}`;
    let entry = ramRateBuckets.get(key);
    if (!entry || now > entry.resetAt) {
        entry = { count: 1, resetAt: now + windowMs };
        ramRateBuckets.set(key, entry);
        return true;
    }
    entry.count += 1;
    return entry.count <= maxRequests;
}

function hasPrototypePollutionKeys(obj, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 6) return false;
    for (const key of Object.keys(obj)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') return true;
        if (typeof obj[key] === 'object' && hasPrototypePollutionKeys(obj[key], depth + 1)) return true;
    }
    return false;
}

function getCoarseDeviceSignature(req) {
    const ua = String(req.headers['user-agent'] || '').toLowerCase();
    const os = ua.includes('android') ? 'android'
        : ua.includes('iphone') || ua.includes('ipad') ? 'ios'
        : ua.includes('win') ? 'windows'
        : ua.includes('mac') ? 'mac'
        : ua.includes('linux') ? 'linux' : 'other-os';
    const browser = ua.includes('edg/') ? 'edge'
        : ua.includes('chrome') && !ua.includes('edg/') ? 'chrome'
        : ua.includes('firefox') ? 'firefox'
        : ua.includes('safari') && !ua.includes('chrome') ? 'safari' : 'other-browser';
    return `${os}:${browser}`;
}

function getStudentWatermarkBits(email) {
    const clean = String(email || '').trim().toLowerCase();
    const hex = crypto.createHash('sha256').update(`${clean}:${APPS_SECRET || 'pp_salt'}`).digest('hex').slice(0, 8);
    return parseInt(hex, 16).toString(2).padStart(32, '0');
}

function embedInvisibleWatermark(text, email) {
    if (!text || !email) return text;
    const bits = getStudentWatermarkBits(email);
    const zwTag = '\u2060' + bits.split('').map(b => (b === '1' ? '\u200B' : '\u200C')).join('') + '\u2060';
    const str = String(text);
    const firstSpace = str.indexOf(' ');
    if (firstSpace !== -1) {
        return str.slice(0, firstSpace) + zwTag + str.slice(firstSpace);
    }
    return str + zwTag;
}

function extractInvisibleWatermarkBits(leakedText) {
    const str = String(leakedText || '');
    const match = str.match(/\u2060([\u200B\u200C]{32})\u2060/);
    const rawSeq = match ? match[1] : (str.match(/[\u200B\u200C]{32}/) || [])[0];
    if (!rawSeq) return null;
    return rawSeq.split('').map(ch => (ch === '\u200B' ? '1' : '0')).join('');
}

// ============================================================================
// 5. ADMIN BRUTE-FORCE PROTECTION, AUTH MIDDLEWARE & LIVE PAYLOAD VALIDATORS
// ============================================================================
const ADMIN_FAIL_MAX = 10;
const ADMIN_FAIL_WINDOW_MS = 15 * 60 * 1000;
const adminAuthFailures = new Map();

function isAdminAuthLocked(ip) {
    const entry = adminAuthFailures.get(ip);
    if (!entry) return false;
    if (Date.now() > entry.resetAt) {
        adminAuthFailures.delete(ip);
        return false;
    }
    return entry.count >= ADMIN_FAIL_MAX;
}

function recordAdminAuthFailure(ip) {
    const now = Date.now();
    const existing = adminAuthFailures.get(ip);
    if (!existing || now > existing.resetAt) {
        setBoundedMap(adminAuthFailures, ip, { count: 1, resetAt: now + ADMIN_FAIL_WINDOW_MS });
    } else {
        existing.count += 1;
        adminAuthFailures.set(ip, existing);
    }
}

function clearAdminAuthFailures(ip) {
    adminAuthFailures.delete(ip);
}

function extractAdminKey(req) {
    const headerKey = req.get('X-Admin-Key');
    if (typeof headerKey === 'string' && headerKey.trim()) {
        return headerKey.trim();
    }
    if (req.body && typeof req.body.adminKey === 'string' && req.body.adminKey.trim()) {
        return req.body.adminKey.trim();
    }
    return '';
}

async function requireAdminAuth(req, res, next) {
    const clientIp = getClientIp(req);
    if (isAdminAuthLocked(clientIp)) {
        return res.status(429).json({ success: false, error: 'Too many failed admin attempts. Please wait 15 minutes.' });
    }
    const adminSession = await verifyAdminSessionCookieFromHeader(req.headers['cookie']);
    if (!adminSession || !adminSession.valid) {
        return res.status(403).json({ success: false, error: 'Admin session required. Please unlock with your Admin Secret Key.' });
    }
    res.setHeader('Cache-Control', 'no-store');
    req.adminSession = adminSession;
    next();
}

function validateRoomId(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (trimmed.length < 1 || trimmed.length > 80) return null;
    if (trimmed.includes('..') || /[\/\\\x00-\x1f\x7f]/.test(trimmed)) return null;
    if (/^admin-/i.test(trimmed)) return null;
    if (!/^[a-zA-Z0-9_\-\s\(\)\.\+&:,]+$/.test(trimmed)) return null;
    return path.basename(trimmed).trim();
}

function validateScreenNumber(raw) {
    if (raw === undefined || raw === null || raw === '') return 1;
    const n = Number(raw);
    if (n === 1 || n === 2) return n;
    return null;
}

function validateNonNegativeInt(raw, max = 500) {
    if (raw === undefined || raw === null || String(raw).trim() === '') return null;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0 || n > max) return null;
    return n;
}

function validateQuestionFile(raw) {
    if (raw === undefined || raw === null || raw === '') return '';
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (trimmed.length > 200) return null;
    if (trimmed.includes('..') || trimmed.startsWith('/') || /[\x00-\x1f\x7f\\]/.test(trimmed)) return null;
    if (!/^[a-zA-Z0-9_\-\s\(\)\.\+\/]+$/.test(trimmed)) return null;
    return trimmed;
}

function validateStudentName(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (trimmed.length < 1 || trimmed.length > 120) return null;
    if (/[\x00-\x1f\x7f]/.test(trimmed)) return null;
    return trimmed;
}

function validateModerationAction(raw) {
    return (raw === 'mute' || raw === 'unmute' || raw === 'kick') ? raw : null;
}

function validateBroadcastMode(raw) {
    return (raw === 'question' || raw === 'presentation' || raw === 'both') ? raw : null;
}

// ============================================================================
// 6. EXPRESS MIDDLEWARE REGISTRARS (PRESERVES EXACT PIPELINE ORDER)
// ============================================================================
const ALLOWED_CSRF_HOSTS = new Set(['pioneersprep.in', 'www.pioneersprep.in']);

function applyCoreSecurityMiddleware(app) {
    // 1. Strict Nonce CSP & Security Headers
    app.use((req, res, next) => {
        const nonce = crypto.randomBytes(16).toString('base64');
        res.locals.cspNonce = nonce;

        const cspPolicy = [
            "default-src 'self'",
            `script-src 'self' 'nonce-${nonce}' https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://checkout.razorpay.com https://*.razorpay.com`,
            "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://*.razorpay.com",
            "font-src 'self' https://fonts.gstatic.com https://*.razorpay.com data:",
            "img-src 'self' data: blob: https://*.razorpay.com",
            "media-src 'self' blob:",
            "worker-src 'self' blob:",
            "connect-src 'self' wss: https://*.livekit.cloud wss://*.livekit.cloud https://cdn.jsdelivr.net https://*.razorpay.com",
            "frame-src 'self' https://*.razorpay.com",
            "object-src 'none'",
            "base-uri 'self'",
            "frame-ancestors 'none'",
            "form-action 'self' https://*.razorpay.com"
        ].join('; ');

        res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
        res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
        res.setHeader('X-XSS-Protection', '1; mode=block');
        res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(self), camera=(self)');
        res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
        res.setHeader('Content-Security-Policy', cspPolicy);
        next();
    });

    // 2. Default 50 KB JSON Parser with Nesting Depth Protection
    app.use((req, res, next) => {
        if (req.path === '/api/submit' || req.path === '/api/pause-quiz' || req.path === '/api/admin/live-reports/publish-result') return next();
        return defaultJsonParser(req, res, (err) => {
            if (err) return res.status(400).json({ success: false, error: 'Malformed or oversized JSON payload.' });
            next();
        });
    });

    // 3. Strict Same-Origin CSRF Guard (Exempts Server-to-Server Razorpay Webhook)
    app.use((req, res, next) => {
        if (!req.path.startsWith('/api/')) return next();
        if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
        if (req.path === '/api/razorpay-webhook') return next();

        const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
        if (fetchSite === 'cross-site') {
            logSecurityEvent({ event: 'CSRF_CROSS_SITE_BLOCKED', severity: 'warn', req, details: { fetchSite } });
            return res.status(403).json({ success: false, error: 'Cross-site request blocked.' });
        }

        const reqHost = String(req.get('host') || '').toLowerCase();
        const isTrustedSource = (rawUrl) => {
            try {
                const h = new URL(rawUrl).host.toLowerCase();
                return h === reqHost || ALLOWED_CSRF_HOSTS.has(h);
            } catch {
                return false;
            }
        };

        const origin = req.headers['origin'];
        if (typeof origin === 'string' && origin.trim() !== '') {
            if (!isTrustedSource(origin)) {
                logSecurityEvent({ event: 'CSRF_ORIGIN_BLOCKED', severity: 'warn', req, details: { origin } });
                return res.status(403).json({ success: false, error: 'Untrusted request origin.' });
            }
            return next();
        }

        const referer = req.headers['referer'];
        if (typeof referer === 'string' && referer.trim() !== '') {
            if (!isTrustedSource(referer)) {
                logSecurityEvent({ event: 'CSRF_REFERER_BLOCKED', severity: 'warn', req, details: { referer } });
                return res.status(403).json({ success: false, error: 'Untrusted request referer.' });
            }
            return next();
        }

        if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
            logSecurityEvent({ event: 'CSRF_FETCH_SITE_BLOCKED', severity: 'warn', req, details: { fetchSite } });
            return res.status(403).json({ success: false, error: 'Forbidden request source.' });
        }
        next();
    });
}

function applyHardeningAndAdminAuth(app) {
    // 1. RAM-First Velocity Wall & Payload Hardening
    app.use((req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

        // Never allow secrets or admin keys in URL query parameters
        if (req.path.startsWith('/api/') && req.query) {
            const forbiddenQueryKeys = ['adminKey', 'adminkey', 'secretKey', 'secretkey', 'timerSecret', 'livekitSecret'];
            for (const fk of forbiddenQueryKeys) {
                if (Object.prototype.hasOwnProperty.call(req.query, fk)) {
                    logSecurityEvent({ event: 'SECRET_IN_QUERY_BLOCKED', severity: 'critical', req, details: { param: fk } });
                    return res.status(400).json({ success: false, error: 'Secrets must not be passed in URL query parameters.' });
                }
            }
        }

        // Block Prototype Pollution payloads across body, query, and params
        if (hasPrototypePollutionKeys(req.body) || hasPrototypePollutionKeys(req.query) || hasPrototypePollutionKeys(req.params)) {
            logSecurityEvent({ event: 'PROTOTYPE_POLLUTION_BLOCKED', severity: 'critical', req });
            return res.status(400).json({ error: 'Malformed request payload rejected.' });
        }

        // Enforce strict payload size cap on non-diagram endpoints (100 KB max)
        if (req.method === 'POST' && req.path !== '/api/submit' && req.path !== '/api/pause-quiz' && req.path !== '/api/admin/live-reports/publish-result') {
            const contentLength = parseInt(req.headers['content-length'] || '0', 10);
            if (contentLength > 102400) {
                logSecurityEvent({ event: 'OVERSIZED_PAYLOAD_BLOCKED', severity: 'warn', req, details: { contentLength } });
                return res.status(413).json({ error: 'Payload too large.' });
            }
        }

        // RAM-First Quota Protection for sensitive API routes
        const clientIp = getClientIp(req);
        if (req.path === '/api/auth/otp/send' || req.path === '/api/send-otp' || req.path === '/api/request-otp' || req.path === '/api/auth/mail-app/send') {
            if (!checkRamVelocity(clientIp, 'otp_send', 6, 10 * 60 * 1000)) {
                logSecurityEvent({ event: 'OTP_VELOCITY_LIMIT', severity: 'warn', req });
                return res.status(429).json({ success: false, error: 'Too many OTP requests. Please wait 10 minutes.' });
            }
        } else if (req.path === '/api/auth/otp/verify' || req.path === '/api/auth/mail-app/verify') {
            if (!checkRamVelocity(clientIp, 'auth_verify', 20, 15 * 60 * 1000)) {
                logSecurityEvent({ event: 'AUTH_VERIFY_VELOCITY_LIMIT', severity: 'warn', req });
                return res.status(429).json({ success: false, error: 'Too many sign-in attempts. Please wait 15 minutes.' });
            }
        } else if (req.path.startsWith('/api/')) {
            if (!checkRamVelocity(clientIp, 'api_global', 120, 60 * 1000)) {
                logSecurityEvent({ event: 'API_GLOBAL_VELOCITY_LIMIT', severity: 'warn', req });
                return res.status(429).json({ error: 'Rate limit exceeded. Please slow down.' });
            }
        }
        next();
    });

    // 2. Admin Session Endpoints (Registered before requireAdminAuth)
    app.post('/api/admin/login', async (req, res) => {
        const clientIp = getClientIp(req);
        res.setHeader('Cache-Control', 'no-store');
        if (isAdminAuthLocked(clientIp)) {
            logSecurityEvent({ event: 'ADMIN_LOGIN_LOCKED', severity: 'critical', req, actor: 'admin' });
            return res.status(429).json({ success: false, error: 'Too many failed admin attempts. Please wait 15 minutes.' });
        }
        const providedKey = extractAdminKey(req);
        if (!ADMIN_SECRET || !providedKey || !safeCompareStrings(providedKey, ADMIN_SECRET)) {
            recordAdminAuthFailure(clientIp);
            logSecurityEvent({ event: 'ADMIN_LOGIN_FAILED', severity: 'critical', req, actor: 'admin' });
            return res.status(403).json({ success: false, error: 'Unauthorized Admin Key.' });
        }
        clearAdminAuthFailures(clientIp);
        const sessionToken = createAdminSessionToken();
        res.cookie(ADMIN_COOKIE_NAME, sessionToken, getAdminCookieOptions(req));
        logSecurityEvent({ event: 'ADMIN_LOGIN_SUCCESS', severity: 'info', req, actor: 'admin' });
        return res.json({ success: true, authenticated: true });
    });

    app.get('/api/admin/session', async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        const session = await verifyAdminSessionCookieFromHeader(req.headers['cookie']);
        if (!session) {
            if (parseCookieFromString(req.headers['cookie'], ADMIN_COOKIE_NAME)) {
                res.clearCookie(ADMIN_COOKIE_NAME, getAdminCookieOptions(req, true));
            }
            return res.json({ authenticated: false });
        }
        return res.json({ authenticated: true });
    });

    app.post('/api/admin/logout', async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        try {
            const session = await verifyAdminSessionCookieFromHeader(req.headers['cookie']);
            if (session && session.signature) {
                await stateStore.set(`blacklist:admin:${session.signature}`, '1', ADMIN_SESSION_MAX_AGE_SEC);
            }
        } catch {}
        res.clearCookie(ADMIN_COOKIE_NAME, getAdminCookieOptions(req, true));
        logSecurityEvent({ event: 'ADMIN_LOGOUT', severity: 'info', req, actor: 'admin' });
        return res.json({ success: true });
    });

    // 3. Protect every admin HTTP endpoint with signed HttpOnly admin cookie
    app.use(['/api/admin', '/api/live/admin', '/api/live/rtc/admin'], requireAdminAuth);
}

module.exports = {
    escapeHtml,
    maskEmail,
    safeCompareHex,
    safeCompareStrings,
    verifyJsonComplexity,
    defaultJsonParser,
    submitJsonParser,
    isSecureConnection,
    ADMIN_COOKIE_NAME,
    ADMIN_SESSION_MAX_AGE_MS,
    ADMIN_SESSION_MAX_AGE_SEC,
    parseCookieFromString,
    getStudentCookieOptions,
    getAdminCookieOptions,
    extractAuthToken,
    syncAuthCookieIfNeeded,
    signAdminSessionData,
    createAdminSessionToken,
    verifyAdminSessionToken,
    verifyAdminSessionCookieFromHeader,
    verifyAuthToken,
    preSubmitSecurityGuard,
    checkRamVelocity,
    hasPrototypePollutionKeys,
    getCoarseDeviceSignature,
    getStudentWatermarkBits,
    embedInvisibleWatermark,
    extractInvisibleWatermarkBits,
    isAdminAuthLocked,
    recordAdminAuthFailure,
    clearAdminAuthFailures,
    extractAdminKey,
    requireAdminAuth,
    validateRoomId,
    validateScreenNumber,
    validateNonNegativeInt,
    validateQuestionFile,
    validateStudentName,
    validateModerationAction,
    validateBroadcastMode,
    applyCoreSecurityMiddleware,
    applyHardeningAndAdminAuth
};