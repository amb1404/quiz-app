// server.js
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const net = require('net');
const tls = require('tls');
const { URL } = require('url');
const Razorpay = require('razorpay');

const app = express();
const PORT = process.env.PORT || 3000;
const SITE_URL = 'https://pioneersprep.in';

const APP_VERSION = Date.now();

// ============================================================================
// 1. HARDENED PROXY CONFIGURATION, CRYPTOGRAPHIC SECRETS & RAZORPAY
// ============================================================================
const TRUST_PROXY_DEPTH = process.env.TRUST_PROXY !== undefined
    ? (isNaN(Number(process.env.TRUST_PROXY)) ? process.env.TRUST_PROXY : Number(process.env.TRUST_PROXY))
    : 1;
app.set('trust proxy', TRUST_PROXY_DEPTH);

function loadOrGenerateMasterSecret() {
    if (process.env.TIMER_SECRET && process.env.TIMER_SECRET.trim().length >= 16) {
        return process.env.TIMER_SECRET.trim();
    }
    const persistentSeed = [
        process.env.APPS_SCRIPT_SECRET,
        process.env.LIVEKIT_API_SECRET,
        process.env.RAZORPAY_KEY_SECRET,
        process.env.UPSTASH_REDIS_REST_TOKEN,
        process.env.REDIS_URL
    ].filter(Boolean).join('|');
    if (persistentSeed.length >= 8) {
        return crypto.createHmac('sha512', 'pioneers-prep-master-secret-v1').update(persistentSeed).digest('hex');
    }
    const secretFilePath = path.join(__dirname, '.runtime_secret');
    try {
        if (fs.existsSync(secretFilePath)) {
            const existing = fs.readFileSync(secretFilePath, 'utf8').trim();
            if (existing.length >= 64) return existing;
        }
        const generated = crypto.randomBytes(64).toString('hex');
        fs.writeFileSync(secretFilePath, generated, { mode: 0o600 });
        return generated;
    } catch {
        return crypto.randomBytes(64).toString('hex');
    }
}

const SECRET = loadOrGenerateMasterSecret();
const APPS_SECRET = (process.env.APPS_SCRIPT_SECRET || '').trim();
const ADMIN_SECRET = (process.env.ADMIN_SECRET || APPS_SECRET).trim();
const ADMIN_EMAIL = process.env.TARGET_EMAIL || 'anibanerjee699@gmail.com';

if (!process.env.TIMER_SECRET || !APPS_SECRET) {
    console.warn('[Security Notice] Missing TIMER_SECRET or APPS_SCRIPT_SECRET in environment variables. Ensure both are set in Render dashboard.');
}
if (!process.env.ADMIN_SECRET) {
    console.warn('[Security Notice] ADMIN_SECRET is not set separately; falling back to APPS_SCRIPT_SECRET. Set a dedicated ADMIN_SECRET in Render for full secret isolation.');
}

let razorpay = null;
const CLEAN_RAZORPAY_KEY_ID = (process.env.RAZORPAY_KEY_ID || '').trim();
const CLEAN_RAZORPAY_KEY_SECRET = (process.env.RAZORPAY_KEY_SECRET || '').trim();
if (CLEAN_RAZORPAY_KEY_ID && CLEAN_RAZORPAY_KEY_SECRET) {
    razorpay = new Razorpay({
        key_id: CLEAN_RAZORPAY_KEY_ID,
        key_secret: CLEAN_RAZORPAY_KEY_SECRET
    });
    console.log('[Finance] Razorpay SDK initialized successfully.');
} else {
    console.warn('[Finance Warning] Razorpay credentials missing in environment variables. Payments will be unavailable.');
}

// ============================================================================
// 2. REDIS DISTRIBUTED STATE ENGINE (WITH ZERO-DEPENDENCY RESP & REST CLIENTS)
// ============================================================================
const MAX_MAP_SIZE = 5000;
const TOKEN_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // Implementation 1: Extended to 30 Days
const TOKEN_MAX_AGE_SEC = Math.ceil(TOKEN_MAX_AGE_MS / 1000);
const CACHE_TTL_MS = 60 * 1000;
const AUTH_COOKIE_NAME = 'pioneers_google_auth_v2';
const SUBMISSIONS_REDIS_KEY = 'global:submissions:history';

class NativeRedisClient {
    constructor(redisUrl) {
        this.url = new URL(redisUrl);
        this.isTls = this.url.protocol === 'rediss:';
        this.host = this.url.hostname || '127.0.0.1';
        this.port = Number(this.url.port) || 6379;
        this.username = this.url.username ? decodeURIComponent(this.url.username) : '';
        this.password = this.url.password ? decodeURIComponent(this.url.password) : '';
        this.db = this.url.pathname && this.url.pathname.length > 1 ? Number(this.url.pathname.slice(1)) : 0;
        this.socket = null;
        this.connected = false;
        this.queue = [];
        this.buffer = Buffer.alloc(0);
        this.connect();
    }

    connect() {
        const opts = { host: this.host, port: this.port, rejectUnauthorized: false };
        this.socket = this.isTls ? tls.connect(opts) : net.createConnection(opts);

        this.socket.on('connect', () => {
            this.connected = true;
            if (this.password) {
                const authArgs = this.username ? ['AUTH', this.username, this.password] : ['AUTH', this.password];
                this.sendRaw(authArgs).catch(err => console.error('[Redis Auth Error]:', err.message));
            }
            if (this.db > 0) {
                this.sendRaw(['SELECT', String(this.db)]).catch(() => {});
            }
        });

        this.socket.on('data', (chunk) => {
            this.buffer = Buffer.concat([this.buffer, chunk]);
            this.processBuffer();
        });

        this.socket.on('error', (err) => {
            this.connected = false;
            this.buffer = Buffer.alloc(0);
            while (this.queue.length > 0) {
                this.queue.shift().reject(err);
            }
        });

        this.socket.on('close', () => {
            this.connected = false;
            this.buffer = Buffer.alloc(0);
            const closeErr = new Error('Redis socket closed');
            while (this.queue.length > 0) {
                this.queue.shift().reject(closeErr);
            }
            setTimeout(() => this.connect(), 3000);
        });
    }

    encodeCommand(args) {
        let str = `*${args.length}\r\n`;
        for (const arg of args) {
            const val = String(arg);
            str += `$${Buffer.byteLength(val, 'utf8')}\r\n${val}\r\n`;
        }
        return str;
    }

    parseResp(buf, offset = 0) {
        if (offset >= buf.length) return null;
        const type = String.fromCharCode(buf[offset]);
        const lineEnd = buf.indexOf('\r\n', offset);
        if (lineEnd === -1) return null;
        const line = buf.slice(offset + 1, lineEnd).toString('utf8');

        if (type === '+') return { value: line, nextOffset: lineEnd + 2 };
        if (type === '-') return { error: new Error(line), nextOffset: lineEnd + 2 };
        if (type === ':') return { value: parseInt(line, 10), nextOffset: lineEnd + 2 };
        if (type === '$') {
            const len = parseInt(line, 10);
            if (len === -1) return { value: null, nextOffset: lineEnd + 2 };
            const start = lineEnd + 2;
            const end = start + len;
            if (end + 2 > buf.length) return null;
            return { value: buf.slice(start, end).toString('utf8'), nextOffset: end + 2 };
        }
        if (type === '*') {
            const count = parseInt(line, 10);
            if (count === -1) return { value: null, nextOffset: lineEnd + 2 };
            const arr = [];
            let cur = lineEnd + 2;
            for (let i = 0; i < count; i++) {
                const parsed = this.parseResp(buf, cur);
                if (!parsed) return null;
                arr.push(parsed.value);
                cur = parsed.nextOffset;
            }
            return { value: arr, nextOffset: cur };
        }
        return null;
    }

    processBuffer() {
        while (this.queue.length > 0) {
            const parsed = this.parseResp(this.buffer, 0);
            if (!parsed) break;
            this.buffer = this.buffer.slice(parsed.nextOffset);
            const req = this.queue.shift();
            if (parsed.error) req.reject(parsed.error);
            else req.resolve(parsed.value);
        }
    }

    sendRaw(args) {
        return new Promise((resolve, reject) => {
            if (!this.socket || !this.connected) {
                return reject(new Error('Redis socket not connected'));
            }
            this.queue.push({ resolve, reject });
            this.socket.write(this.encodeCommand(args));
        });
    }
}

class StateStore {
    constructor() {
        this.upstashUrl = process.env.UPSTASH_REDIS_REST_URL ? process.env.UPSTASH_REDIS_REST_URL.replace(/\/$/, '') : '';
        this.upstashToken = process.env.UPSTASH_REDIS_REST_TOKEN || '';
        this.redisClient = null;
        this.fallbackMap = new Map();

        if (this.upstashUrl && this.upstashToken) {
            console.log('[StateStore] Connected to Upstash Redis REST API.');
        } else if (process.env.REDIS_URL) {
            try {
                this.redisClient = new NativeRedisClient(process.env.REDIS_URL);
                console.log('[StateStore] Initialized native Redis RESP client via REDIS_URL.');
            } catch (e) {
                console.warn('[StateStore] Failed to parse REDIS_URL, using fallback memory store:', e.message);
            }
        } else {
            console.warn('[StateStore Notice] Set REDIS_URL or UPSTASH_REDIS_REST_URL in Render Environment Variables for persistent multi-instance state.');
        }
    }

    setFallback(key, value, ttlSec) {
        if (!this.fallbackMap.has(key) && this.fallbackMap.size >= MAX_MAP_SIZE) {
            const oldestKey = this.fallbackMap.keys().next().value;
            if (oldestKey !== undefined) this.fallbackMap.delete(oldestKey);
        }
        this.fallbackMap.set(key, {
            value,
            expiresAt: Date.now() + (ttlSec * 1000)
        });
    }

    getFallback(key) {
        const entry = this.fallbackMap.get(key);
        if (!entry) return null;
        if (Date.now() > entry.expiresAt) {
            this.fallbackMap.delete(key);
            return null;
        }
        return entry.value;
    }

    async execCommand(args) {
        if (this.upstashUrl && this.upstashToken) {
            const res = await fetch(this.upstashUrl, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${this.upstashToken}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(args)
            });
            if (!res.ok) throw new Error(`Upstash HTTP ${res.status}`);
            const data = await res.json();
            return data.result;
        }
        if (this.redisClient && this.redisClient.connected) {
            return await this.redisClient.sendRaw(args);
        }
        throw new Error('No external Redis active');
    }

    async get(key) {
        try {
            const val = await this.execCommand(['GET', key]);
            return val;
        } catch {
            return this.getFallback(key);
        }
    }

    async set(key, value, ttlSec) {
        const strVal = typeof value === 'string' ? value : JSON.stringify(value);
        this.setFallback(key, strVal, ttlSec);
        try {
            await this.execCommand(['SET', key, strVal, 'EX', String(ttlSec)]);
        } catch {}
    }

    async sismember(key, member) {
        try {
            const res = await this.execCommand(['SISMEMBER', key, String(member)]);
            return Number(res) === 1;
        } catch {
            return false;
        }
    }

    async sadd(key, member) {
        try {
            await this.execCommand(['SADD', key, String(member)]);
        } catch {}
    }

    async setNx(key, value, ttlSec) {
        try {
            const res = await this.execCommand(['SET', key, String(value), 'EX', String(ttlSec), 'NX']);
            return res === 'OK';
        } catch {
            const existing = this.getFallback(key);
            if (existing !== null) return false;
            this.setFallback(key, String(value), ttlSec);
            return true;
        }
    }

    async del(key) {
        this.fallbackMap.delete(key);
        try {
            await this.execCommand(['DEL', key]);
        } catch {}
    }

    async checkRateLimit(bucket, ip, maxRequests, windowSec) {
        const key = `rl:${bucket}:${ip}`;
        try {
            const count = Number(await this.execCommand(['INCR', key]));
            if (count === 1) {
                await this.execCommand(['EXPIRE', key, String(windowSec)]);
            }
            return count <= maxRequests;
        } catch {
            const existing = this.getFallback(key);
            const count = existing ? Number(existing) + 1 : 1;
            const entry = this.fallbackMap.get(key);
            const remainingSec = entry ? Math.max(1, Math.ceil((entry.expiresAt - Date.now()) / 1000)) : windowSec;
            this.setFallback(key, String(count), remainingSec);
            return count <= maxRequests;
        }
    }
}

const stateStore = new StateStore();
const localRoomBoardQueues = new Map();

async function updateBoardSecurely(cleanId, updateFn) {
    const prev = localRoomBoardQueues.get(cleanId) || Promise.resolve();
    let releaseLocal;
    const current = new Promise(resolve => { releaseLocal = resolve; });
    const chained = prev.then(() => current);
    localRoomBoardQueues.set(cleanId, chained);

    await prev;
    const lockKey = `live:lock:${cleanId}`;
    let acquired = false;
    try {
        for (let i = 0; i < 80; i++) {
            acquired = await stateStore.setNx(lockKey, '1', 5);
            if (acquired) break;
            await new Promise(r => setTimeout(r, 40 + Math.floor(Math.random() * 50)));
        }
        if (!acquired) throw new Error('Data collision lock timeout');

        const rawBoard = await stateStore.get(`live:board:${cleanId}`);
        let board = rawBoard ? (typeof rawBoard === 'string' ? JSON.parse(rawBoard) : rawBoard) : {};
        const newBoard = updateFn(board);
        if (newBoard) await stateStore.set(`live:board:${cleanId}`, newBoard, 60 * 60 * 8);
    } finally {
        if (acquired) await stateStore.del(lockKey).catch(() => {});
        releaseLocal();
        if (localRoomBoardQueues.get(cleanId) === chained) {
            localRoomBoardQueues.delete(cleanId);
        }
    }
}
// ============================================================================
// ZERO-TRUST UNIVERSAL ACCESS GATE (ENFORCES GLOBAL WHITELIST & ULTRA PAYWALL)
// ============================================================================
async function checkContentAccess(email, itemID, isPremium, isUltra = false) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail) return false;

    // Requirement 6 Exception: ULTRA items ALWAYS require a specific purchase
    if (isUltra) {
        const inPurchaseSet = await stateStore.sismember(`user:purchases:${cleanEmail}`, itemID);
        if (inPurchaseSet) return true;
        const inPurchaseKey = await stateStore.get(`user:purchases:${cleanEmail}:${itemID}`);
        if (inPurchaseKey) return true;
        return false; 
    }

    // If content is NOT premium, any signed-in user can access it
    if (!isPremium) return true;

    // For Premium content, enforce the Whitelist
    const isVip = await stateStore.get(`whitelist:vip:${cleanEmail}`);
    if (isVip) return true;

    const inWhitelistSet = await stateStore.sismember(`whitelist:item:${itemID}`, cleanEmail);
    if (inWhitelistSet) return true;
    const inWhitelistKey = await stateStore.get(`whitelist:item:${itemID}:${cleanEmail}`);
    if (inWhitelistKey) return true;

    // If it is Premium, also check if they bought it specifically
    const inPurchaseSet = await stateStore.sismember(`user:purchases:${cleanEmail}`, itemID);
    if (inPurchaseSet) return true;
    const inPurchaseKey = await stateStore.get(`user:purchases:${cleanEmail}:${itemID}`);
    if (inPurchaseKey) return true;

    return false; // Not whitelisted and not purchased
}

function setBoundedMap(map, key, value) {
    if (!map.has(key) && map.size >= MAX_MAP_SIZE) {
        const oldestKey = map.keys().next().value;
        if (oldestKey !== undefined) map.delete(oldestKey);
    }
    map.set(key, value);
}

function getClientIp(req) {
    const cfIp = req.headers['cf-connecting-ip'];
    if (typeof cfIp === 'string' && cfIp.trim()) {
        return cfIp.trim().slice(0, 64);
    }
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
        const ips = xff.split(',').map(s => s.trim()).filter(Boolean);
        if (ips.length > 0) {
            const trustedIndex = Math.max(0, ips.length - (Number(TRUST_PROXY_DEPTH) || 1));
            return ips[trustedIndex].slice(0, 64);
        }
    }
    const rawIp = req.ip || req.socket?.remoteAddress || req.connection?.remoteAddress || 'unknown';
    return String(rawIp).trim().slice(0, 64);
}

const fsCache = {
    quizzesList: { data: null, expiresAt: 0 },
    quizPaths: { data: null, expiresAt: 0 },
    quizContentByPath: new Map(),
    notesList: { data: null, expiresAt: 0 },
    notePaths: { data: null, expiresAt: 0 },
    descList: { data: null, expiresAt: 0 },
    descPaths: { data: null, expiresAt: 0 }
};

// ============================================================================
// 3. PRE-AUTH PAYLOAD GUARD, JSON DoS PROTECTION & STRICT NONCE CSP HEADERS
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

app.use((req, res, next) => {
    const nonce = crypto.randomBytes(16).toString('base64');
    res.locals.cspNonce = nonce;

    const cspPolicy = [
        "default-src 'self'",
        `script-src 'self' 'nonce-${nonce}' https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://checkout.razorpay.com https://*.razorpay.com https://accounts.google.com https://apis.google.com`,
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://accounts.google.com https://*.razorpay.com",
        "font-src 'self' https://fonts.gstatic.com https://*.razorpay.com data:",
        "img-src 'self' data: blob: https://*.razorpay.com https://*.googleusercontent.com https://*.google.com https://*.gstatic.com",
        "media-src 'self' blob:",
        "worker-src 'self' blob:",
        "connect-src 'self' wss: https://*.livekit.cloud wss://*.livekit.cloud https://cdn.jsdelivr.net https://*.razorpay.com https://accounts.google.com https://*.google.com https://oauth2.googleapis.com https://www.googleapis.com",
        "frame-src 'self' https://*.razorpay.com https://accounts.google.com https://*.google.com",
        "object-src 'none'",
        "base-uri 'self'",
        "frame-ancestors 'none'",
        "form-action 'self' https://accounts.google.com https://*.razorpay.com"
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

app.use((req, res, next) => {
    if (req.path === '/api/submit' || req.path === '/api/pause-quiz' || req.path === '/api/admin/live-reports/publish-result') return next();
    return defaultJsonParser(req, res, (err) => {
        if (err) return res.status(400).json({ success: false, error: 'Malformed or oversized JSON payload.' });
        next();
    });
});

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

// Strict Same-Origin CSRF Guard for all state-changing API routes (exempts server-to-server Razorpay webhook)
const ALLOWED_CSRF_HOSTS = new Set(['pioneersprep.in', 'www.pioneersprep.in']);

app.use((req, res, next) => {
    if (!req.path.startsWith('/api/')) return next();
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    if (req.path === '/api/razorpay-webhook') return next();

    const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (fetchSite === 'cross-site') {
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
            return res.status(403).json({ success: false, error: 'Untrusted request origin.' });
        }
        return next();
    }

    const referer = req.headers['referer'];
    if (typeof referer === 'string' && referer.trim() !== '') {
        if (!isTrustedSource(referer)) {
            return res.status(403).json({ success: false, error: 'Untrusted request referer.' });
        }
        return next();
    }

    if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
        return res.status(403).json({ success: false, error: 'Forbidden request source.' });
    }
    next();
});

// Implementation 3A: Pre-submit security guard requires verified identity before parsing 15 MB payloads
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
// 4. DYNAMIC HTML INTERCEPTOR (CLEAN URLS, NONCE INJECTION & EVENT DELEGATION)
// ============================================================================
async function serveDynamicHtml(req, res, fileName, canonicalBaseRoute) {
    const isHome = canonicalBaseRoute === '/';
    const nonce = res.locals.cspNonce;

    // Validate 30-day HttpOnly auth cookie (never expose raw token to client HTML or JS)
    let serverRestoredSession = null;
    try {
        const cookieToken = extractAuthToken(req);
        if (cookieToken) {
            const authCheck = await verifyAuthToken(cookieToken, null, false);
            if (authCheck && authCheck.valid) {
                serverRestoredSession = {
                    firstName: authCheck.firstName || '',
                    lastName: authCheck.lastName || '',
                    email: authCheck.email || ''
                };
            } else {
                res.clearCookie(AUTH_COOKIE_NAME, getStudentCookieOptions(req, true));
            }
        }
    } catch (e) {}

    const filePath = path.join(__dirname, 'public', fileName);
    fs.readFile(filePath, 'utf8', (err, data) => {
        if (err) return res.status(500).send("Page not found");

        const isTests = canonicalBaseRoute === '/mock-tests';
        const isNotes = canonicalBaseRoute === '/study-notes';
        const isDesc = canonicalBaseRoute === '/descriptive-papers';

        const headerHTML = `
            <style>
                @media (max-width: 768px) {
                    .site-header { padding: 8px 10px !important; }
                    .nav-container {
                        flex-direction: column !important;
                        align-items: center !important;
                        padding: 0 !important;
                        gap: 8px !important;
                    }
                    .brand-title { font-size: 22px !important; line-height: 1 !important; }
                    .brand-subtitle { display: none !important; /* Hides subtitle on mobile to save space */ }
                    .site-nav {
                        flex-wrap: wrap !important;
                        justify-content: center !important;
                        gap: 6px !important;
                        margin-top: 0 !important;
                    }
                    .nav-link {
                        padding: 6px 10px !important;
                        font-size: 13px !important;
                        margin: 0 !important;
                    }
                    #auth-ui-container {
                        margin-left: 0 !important;
                        padding-left: 0 !important;
                        border-left: none !important;
                        margin-top: 4px !important;
                        width: 100% !important;
                        justify-content: center !important;
                    }
                    #nav-profile-badge { gap: 8px !important; }
                    #nav-avatar { width: 26px !important; height: 26px !important; font-size: 11px !important; }
                    #nav-name { font-size: 12px !important; }
                    #nav-logout-btn { font-size: 12px !important; }
                    #pwa-download-btn { padding: 6px 10px !important; font-size: 12px !important; }
                }
            </style>
            <div class="nav-container">
                <a href="/" class="brand-logo" data-action="clear-session">
                    <span class="brand-title">PIONEERS PREP</span>
                    <span class="brand-subtitle">Guided by <strong>Aniruddha Banerjee</strong>, with an experience of 8+ years in coaching.</span>
                </a>
                <nav class="site-nav" aria-label="Main Navigation">
                    <a href="/" class="nav-link ${isHome ? 'active' : ''}" data-action="clear-session">Home</a>
                    <a href="/mock-tests" class="nav-link ${isTests ? 'active' : ''}" data-action="clear-session">Mock Tests</a>
                    <a href="/study-notes" class="nav-link ${isNotes ? 'active' : ''}" data-action="clear-session">Study Notes</a>
                    <a href="/descriptive-papers" class="nav-link nav-link-yellow ${isDesc ? 'active' : ''}" data-action="clear-session">Descriptive Papers</a>
                    <button id="pwa-download-btn" type="button" style="background: linear-gradient(135deg, #059669, #10b981); color: #ffffff; border: none; padding: 8px 14px; border-radius: 6px; font-weight: 700; font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; box-shadow: 0 2px 6px rgba(16, 185, 129, 0.25);">
                        📲 Download App
                    </button>
                    
                    <!-- Global Auth UI (Pre-Rendered From HttpOnly Cookie) -->
                    <div id="auth-ui-container" style="margin-left: 15px; padding-left: 15px; border-left: 2px solid #e2e8f0; display: flex; align-items: center;">
                        <button id="nav-signin-btn" style="background: #2563eb; color: white; border: none; padding: 8px 16px; border-radius: 6px; font-weight: bold; cursor: pointer; display: ${serverRestoredSession ? 'none' : 'block'};">Sign In</button>
                        <div id="nav-profile-badge" style="display: ${serverRestoredSession ? 'flex' : 'none'}; align-items: center; gap: 10px;">
                            <div id="nav-avatar" style="width: 32px; height: 32px; background: #1e3a8a; color: white; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-weight: bold; font-size: 13px;">${serverRestoredSession ? escapeHtml(((serverRestoredSession.firstName || 'S').charAt(0) + (serverRestoredSession.lastName || '').charAt(0)).toUpperCase()) : ''}</div>
                            <span id="nav-name" style="font-weight: bold; color: #1e293b; font-size: 13px;">${serverRestoredSession ? escapeHtml(`${serverRestoredSession.firstName || ''} ${serverRestoredSession.lastName || ''}`.trim().toUpperCase()) : ''}</span>
                            <button id="nav-logout-btn" style="background: none; border: none; color: #ef4444; font-size: 12px; cursor: pointer; text-decoration: underline; padding: 0;">Logout</button>
                        </div>
                    </div>
                </nav>
            </div>
        `;

        const footerHTML = `
            <div class="footer-profile-container">
                <div class="footer-brand-info">
                    <h3>Pioneers Prep</h3>
                    <p>Founded and managed by <strong>Aniruddha Banerjee</strong>. We deliver specialized online tutoring, custom study notes, and secure mock examination portals for secondary and higher secondary science students.</p>
                </div>
                <div class="footer-contact">
                    <h4>Educator Profile & Contact</h4>
                    <a href="tel:+917407191899" class="contact-item">
                        <svg class="contact-icon" viewBox="0 0 24 24"><path d="M6.62 10.79c1.44 2.83 3.76 5.14 6.59 6.59l2.2-2.2c.27-.27.67-.36 1.02-.24 1.12.37 2.33.57 3.57.57.55 0 1 .45 1 1V20c0 .55-.45 1-1 1-9.39 0-17-7.61-17-17 0-.55.45-1 1-1h3.5c.55 0 1 .45 1 1 0 1.25.2 2.45.57 3.57.11.35.03.74-.25 1.02l-2.2 2.2z"/></svg>
                        <span>+91 74071 91899 (Call)</span>
                    </a>
                    <a href="https://wa.me/917407191899" target="_blank" class="contact-item">
                        <svg class="contact-icon" viewBox="0 0 24 24"><path d="M12.012 2c-5.506 0-9.989 4.478-9.99 9.984a9.964 9.964 0 0 0 1.333 4.976L1.92 22.07l5.244-1.376a9.972 9.972 0 0 0 4.847 1.259h.004c5.505 0 9.988-4.478 9.989-9.984 0-2.669-1.037-5.176-2.924-7.063A9.925 9.925 0 0 0 12.012 2zm0 18.283h-.003a8.272 8.272 0 0 1-4.22-1.155l-.303-.179-3.136.822.84-3.056-.197-.313a8.28 8.28 0 0 1-1.267-4.418c.001-4.57 3.72-8.288 8.293-8.288 2.215 0 4.298.863 5.864 2.428a8.236 8.236 0 0 1 2.426 5.866c-.002 4.568-3.721 8.286-8.297 8.288zm4.544-6.196c-.249-.125-1.474-.728-1.703-.811-.23-.083-.398-.124-.564.124-.167.249-.644.811-.79.77-.145-.164-.291-.207-.54-.332-1.398-.698-3.328-1.545-4.226-3.1-.096-.164-.011-.253.113-.377.111-.11.249-.29.373-.435.124-.146.166-.249.249-.415.083-.166.042-.311-.021-.436-.062-.124-.564-1.36-.773-1.865-.203-.49-.408-.424-.564-.432l-.481-.007c-.166 0-.435.062-.663.311s-.871.851-.871 2.074c0 1.223.892 2.405 1.016 2.571.124.166 1.753 2.676 4.246 3.753 1.54.665 2.112.72 2.871.603.861-.131 2.671-1.092 3.045-2.149.373-1.058.373-1.966.262-2.149-.112-.185-.415-.291-.664-.415z"/></svg>
                        <span>+91 74071 91899 (WhatsApp)</span>
                    </a>
                    <a href="mailto:anibanerjee5@gmail.com" class="contact-item">
                        <svg class="contact-icon" viewBox="0 0 24 24"><path d="M20 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 4l-8 5-8-5V6l8 5 8-5v2z"/></svg>
                        <span>anibanerjee5@gmail.com</span>
                    </a>
                    <div class="contact-item no-hover" style="cursor: default;">
                        <svg class="contact-icon" viewBox="0 0 24 24"><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z"/></svg>
                        <span>Berhampore, Murshidabad, West Bengal</span>
                    </div>
                </div>
            </div>
            <div class="footer-bottom">
                <div class="footer-bottom-text">
                    <strong style="font-size: 15px;">Pioneers Prep</strong> — Mentored by <strong>Aniruddha Banerjee</strong><br>
                    Online Mock Tests, Study Notes & Descriptive Worksheets for NEET, ICSE & WBCHSE.
                </div>
                <div class="footer-links" style="display: flex; gap: 14px; flex-wrap: wrap; align-items: center;">
                    <a href="/privacy-policy">Privacy Policy</a>
                    <span style="color: #64748b;">|</span>
                    <a href="/terms-of-service">Terms of Service</a>
                    <span style="color: #64748b;">|</span>
                    <a href="/sitemap.xml">Sitemap</a>
                </div>
            </div>
        `;

        const safeClientSessionJson = JSON.stringify(
            serverRestoredSession
                ? {
                    authenticated: true,
                    firstName: serverRestoredSession.firstName,
                    lastName: serverRestoredSession.lastName,
                    email: serverRestoredSession.email
                }
                : { authenticated: false, firstName: '', lastName: '', email: '' }
        ).replace(/</g, '\\u003c');

        const headRouteGuardScript = `<base href="/">
        <link rel="preconnect" href="https://accounts.google.com">
        <script nonce="${nonce}" src="https://accounts.google.com/gsi/client" async></script>
        <script nonce="${nonce}" src="https://cdnjs.cloudflare.com/ajax/libs/dompurify/3.0.6/purify.min.js" defer></script>
        <script nonce="${nonce}" src="https://checkout.razorpay.com/v1/checkout.js" defer></script>
        <script nonce="${nonce}">
            (function() {
                var baseRoute = '${canonicalBaseRoute}';
                var isHome = (baseRoute === '/');
                window.__PP_USER = ${safeClientSessionJson};
                try {
                    // Purge any legacy token from localStorage; auth lives strictly in HttpOnly cookies
                    localStorage.removeItem('pp_id_token');
                    localStorage.removeItem('pp_auth_provider');

                    var isAuthed = Boolean(window.__PP_USER && window.__PP_USER.authenticated);
                    if (isAuthed) {
                        localStorage.setItem('pp_fname', window.__PP_USER.firstName || '');
                        localStorage.setItem('pp_lname', window.__PP_USER.lastName || '');
                        localStorage.setItem('pp_email', window.__PP_USER.email || '');
                        sessionStorage.removeItem('force_login_open');
                        sessionStorage.removeItem('pp_open_google_auth');
                    } else {
                        localStorage.removeItem('pp_fname');
                        localStorage.removeItem('pp_lname');
                        localStorage.removeItem('pp_email');
                        if (sessionStorage.getItem('force_login_open') === 'true') {
                            sessionStorage.removeItem('force_login_open');
                            sessionStorage.setItem('pp_open_google_auth', 'true');
                        }
                    }

                    // GLOBAL SSO GUARD: Save target deep URL and send unauthenticated users to Sign-In
                    var isExemptAdmin = (baseRoute === '/admin-live');
                    if (!isHome && !isExemptAdmin && !isAuthed) {
                        sessionStorage.setItem('pp_post_login_redirect', window.location.pathname + window.location.search);
                        sessionStorage.removeItem('force_login_open');
                        sessionStorage.setItem('pp_open_google_auth', 'true');
                        window.location.replace('/');
                        return;
                    }

                    if (isHome) {
                        sessionStorage.setItem('pioneers_active_route', '/');
                        if (window.location.pathname !== '/') {
                            history.replaceState({ app: 'pioneers' }, document.title, '/' + window.location.search + window.location.hash);
                        }
                    } else {
                        sessionStorage.setItem('pioneers_active_route', baseRoute);
                        // Preserve valid sub-routes (e.g. /descriptive-papers/question-papers), only rewrite raw .html paths
                        if (window.location.pathname.indexOf(baseRoute) !== 0) {
                            history.replaceState({ app: 'pioneers' }, document.title, baseRoute + window.location.search);
                        }
                    }
                } catch (e) {}
            })();
        </script>`;

        const clientIntegrationScript = `<script nonce="${nonce}">
            (function() {
                var baseRoute = '${canonicalBaseRoute}';
                if (typeof MainNav !== 'undefined') {
                    MainNav.normalizeRoute = function(route) {
                        if (!route) return '/';
                        var r = String(route).toLowerCase();
                        if (r.indexOf('/mock-tests') === 0 || r.indexOf('test-portal') !== -1) return '/test-portal.html';
                        if (r.indexOf('/study-notes') === 0 || r.indexOf('/notes') !== -1) return '/notes.html';
                        if (r.indexOf('/descriptive') === 0 || r.indexOf('descriptive') !== -1) return '/descriptive.html';
                        return '/';
                    };
                }

                function ensureRazorpaySdkLoaded() {
                    if (typeof window.Razorpay === 'function') return Promise.resolve(true);
                    return new Promise(function(resolve) {
                        var injectFresh = function() {
                            var s = document.createElement('script');
                            s.src = 'https://checkout.razorpay.com/v1/checkout.js';
                            s.setAttribute('nonce', '${nonce}');
                            s.onload = function() { resolve(typeof window.Razorpay === 'function'); };
                            s.onerror = function() { resolve(false); };
                            document.head.appendChild(s);
                        };
                        var existing = document.querySelector('script[src*="checkout.razorpay.com/v1/checkout.js"]');
                        if (!existing) return injectFresh();
                        var waited = 0;
                        var timer = setInterval(function() {
                            waited += 100;
                            if (typeof window.Razorpay === 'function') {
                                clearInterval(timer);
                                resolve(true);
                            } else if (waited >= 3000) {
                                clearInterval(timer);
                                injectFresh();
                            }
                        }, 100);
                    });
                }

                // Clean Fetch Intercept (Preserves headers & auth without forcing unwanted screen replays)
                var originalFetch = window.fetch;
                if (originalFetch) {
                    window.fetch = function(input, init) {
                        var url = '';
                        try {
                            url = (typeof input === 'string') ? input : (input && input.url ? input.url : '');
                            if (url.indexOf('/api/') !== -1) {
                                init = init || {};
                                init.credentials = 'same-origin';
                                if (init.headers) {
                                    var h = new Headers(init.headers);
                                    var authVal = h.get('Authorization');
                                    if (authVal && authVal.indexOf('|||') === -1) {
                                        h.delete('Authorization');
                                    }
                                    init.headers = h;
                                }
                            }
                        } catch (e) {}
                        var p = originalFetch.call(this, input, init);

                        if (url.indexOf('/api/create-order') !== -1) {
                            return Promise.all([p, ensureRazorpaySdkLoaded()]).then(function(results) {
                                var response = results[0];
                                var sdkReady = results[1];
                                if (!sdkReady) {
                                    return new Response(JSON.stringify({
                                        success: false,
                                        error: 'Payment gateway script was blocked or failed to load. Please disable ad-blocker / tracking prevention or try Chrome.'
                                    }), { status: 503, headers: { 'Content-Type': 'application/json' } });
                                }
                                return response;
                            });
                        }

                        if (url.indexOf('/api/start-quiz') !== -1 || (url.indexOf('/api/quiz/') !== -1 && url.indexOf('/question/') === -1)) {
                            return p.then(async function(response) {
                                try {
                                    var clone = response.clone();
                                    var data = await clone.json();
                                    if (data && data.alreadyAttempted) {
                                        if (data.evaluationType === 'administrator') {
                                            if (data.resultPublished && data.publishedPdfUrl) {
                                                renderAdminPublishedResultScreen(data);
                                            } else {
                                                renderAdminPendingThankYouScreen(data, true);
                                            }
                                        } else {
                                            renderComprehensiveResultScreen(data, true);
                                        }
                                        return new Promise(function() {}); 
                                    }
                                } catch (e) {}
                                return response;
                            });
                        }

                        if (url.indexOf('/api/submit') !== -1) {
                            p.then(function(response) {
                                return response.clone().json();
                            }).then(function(data) {
                                if (data && data.success && data.evaluationType === 'administrator') {
                                    setTimeout(function() {
                                        renderAdminPendingThankYouScreen(data, false);
                                    }, 120);
                                } else if (data && data.success && Array.isArray(data.breakdownItems)) {
                                    setTimeout(function() {
                                        renderComprehensiveResultScreen(data, false);
                                    }, 120);
                                }
                            }).catch(function() {});
                        }
                        return p;
                    };
                }

            function escHtml(str) {
                var d = document.createElement('div');
                d.textContent = String(str === null || str === undefined ? '' : str);
                return d.innerHTML;
            }

            function renderAdminPendingThankYouScreen(data, isSavedAttempt) {
                try {
                    document.body.classList.remove('exam-mode');
                    var pageIntro = document.querySelector('.page-intro');
                    if (pageIntro) pageIntro.style.display = 'none';
                    var resultScreen = document.getElementById('result-screen');
                    if (!resultScreen) {
                        var mainEl = document.querySelector('main.site-main') || document.body;
                        resultScreen = document.createElement('div');
                        resultScreen.id = 'result-screen';
                        resultScreen.className = 'app-screen hidden';
                        mainEl.appendChild(resultScreen);
                    }

                    document.querySelectorAll('.app-screen').forEach(function(scr) {
                        if (scr.id === 'result-screen') scr.classList.remove('hidden');
                        else scr.classList.add('hidden');
                    });

                    var total = Number(data.total) || 0;
                    var attempted = Number(data.attemptedCount !== undefined ? data.attemptedCount : 0);
                    var submittedOn = data.timestamp ? new Date(data.timestamp).toLocaleString('en-IN') : new Date().toLocaleString('en-IN');
                    var statusBadge = isSavedAttempt
                        ? '📌 Submission Already Recorded'
                        : '✅ Submitted Successfully';

                    resultScreen.innerHTML =
                        '<div style="max-width:620px;margin:24px auto;padding:34px 26px;font-family:sans-serif;background:#ffffff;border:1px solid #e2e8f0;border-radius:14px;box-shadow:0 8px 24px rgba(15,23,42,0.08);text-align:center;">' +
                            '<div style="display:inline-block;background:#dcfce7;color:#15803d;border:1px solid #bbf7d0;padding:6px 16px;border-radius:20px;font-size:13px;font-weight:700;margin-bottom:16px;">' + statusBadge + '</div>' +
                            '<div style="font-size:52px;line-height:1;margin-bottom:12px;">🎉</div>' +
                            '<h2 style="margin:0 0 8px 0;color:#1e3a8a;font-size:26px;">Thank You for Submitting!</h2>' +
                            '<p style="margin:0 0 18px 0;color:#0f172a;font-weight:700;font-size:16px;">' + escHtml(data.chapterTitle || 'Assessment') + '</p>' +
                            '<div style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:10px;padding:18px;margin-bottom:22px;color:#334155;font-size:15px;line-height:1.6;">' +
                                'Your answers have been safely received.<br>' +
                                '<strong>Your result will be available soon once the administrator reviews and releases the results.</strong>' +
                            '</div>' +
                            '<div style="display:flex;justify-content:center;gap:14px;flex-wrap:wrap;margin-bottom:24px;font-size:13px;color:#475569;">' +
                                '<span style="background:#eff6ff;color:#1d4ed8;padding:6px 14px;border-radius:20px;font-weight:600;">Answered: ' + attempted + ' / ' + total + '</span>' +
                                '<span style="background:#f1f5f9;color:#475569;padding:6px 14px;border-radius:20px;font-weight:600;">Submitted: ' + escHtml(submittedOn) + '</span>' +
                            '</div>' +
                            '<button id="btn-admin-thankyou-home" type="button" style="padding:12px 24px;background:#2563eb;color:#ffffff;border:none;border-radius:8px;cursor:pointer;font-weight:700;font-size:15px;box-shadow:0 4px 10px rgba(37,99,235,0.22);">&larr; Return to Homepage</button>' +
                        '</div>';

                    var homeBtn = document.getElementById('btn-admin-thankyou-home');
                    if (homeBtn) {
                        homeBtn.addEventListener('click', function() {
                            try { sessionStorage.removeItem('pioneers_prep_state'); } catch (e) {}
                            window.location.href = '/';
                        });
                    }

                    window.scrollTo({ top: 0, behavior: 'smooth' });
                } catch (e) {}
            }

            function ensureStudentPdfJsLoaded() {
                if (window.pdfjsLib || window['pdfjs-dist/build/pdf']) return Promise.resolve(window.pdfjsLib || window['pdfjs-dist/build/pdf']);
                function loadScript(src) {
                    return new Promise(function(resolve, reject) {
                        var s = document.createElement('script');
                        s.src = src;
                        s.setAttribute('nonce', '${nonce}');
                        s.onload = resolve;
                        s.onerror = reject;
                        document.head.appendChild(s);
                    });
                }
                return loadScript('https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js')
                    .then(function() {
                        return loadScript('https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js');
                    })
                    .then(function() {
                        return window.pdfjsLib || window['pdfjs-dist/build/pdf'] || null;
                    })
                    .catch(function() { return null; });
            }

            function renderAdminPublishedResultScreen(data) {
                try {
                    document.body.classList.remove('exam-mode');
                    var pageIntro = document.querySelector('.page-intro');
                    if (pageIntro) pageIntro.style.display = 'none';
                    var resultScreen = document.getElementById('result-screen');
                    if (!resultScreen) {
                        var mainEl = document.querySelector('main.site-main') || document.body;
                        resultScreen = document.createElement('div');
                        resultScreen.id = 'result-screen';
                        resultScreen.className = 'app-screen hidden';
                        mainEl.appendChild(resultScreen);
                    }

                    document.querySelectorAll('.app-screen').forEach(function(scr) {
                        if (scr.id === 'result-screen') scr.classList.remove('hidden');
                        else scr.classList.add('hidden');
                    });

                    var publishedOn = data.publishedAt ? new Date(data.publishedAt).toLocaleString('en-IN') : '';
                    var submittedOn = data.timestamp ? new Date(data.timestamp).toLocaleString('en-IN') : '';
                    var safeFileName = String(data.publishedFileName || 'Checked_Result.pdf');

                    resultScreen.innerHTML =
                        '<div style="max-width:940px;margin:0 auto;padding:20px;font-family:sans-serif;background:#ffffff;border-radius:12px;text-align:left;">' +
                            '<div class="no-print" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:18px;">' +
                                '<button id="btn-pub-return-home" type="button" style="padding:10px 18px;background:#1e293b;color:#ffffff;border:none;border-radius:6px;cursor:pointer;font-weight:bold;font-size:14px;">&larr; Return to Homepage</button>' +
                                '<div style="display:flex;gap:8px;flex-wrap:wrap;">' +
                                    '<button id="btn-pub-open-pdf" type="button" disabled style="padding:10px 16px;background:#2563eb;color:#ffffff;border:none;border-radius:6px;cursor:pointer;font-weight:bold;font-size:14px;opacity:0.7;">🔍 Open Full PDF</button>' +
                                    '<button id="btn-pub-download-pdf" type="button" disabled style="padding:10px 18px;background:#059669;color:#ffffff;border:none;border-radius:6px;cursor:pointer;font-weight:bold;font-size:14px;opacity:0.7;">⬇️ Download Checked PDF</button>' +
                                '</div>' +
                            '</div>' +
                            '<div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:12px;padding:18px 20px;text-align:center;margin-bottom:18px;">' +
                                '<div style="display:inline-block;background:#dcfce7;color:#15803d;padding:5px 14px;border-radius:20px;font-size:12px;font-weight:800;margin-bottom:8px;">✅ Result Published by Administrator</div>' +
                                '<h2 style="margin:0 0 6px 0;color:#1e3a8a;font-size:21px;">' + escHtml(data.chapterTitle || 'Evaluated Assessment') + '</h2>' +
                                '<div style="font-size:13px;color:#475569;">' +
                                    (publishedOn ? 'Published: <strong>' + escHtml(publishedOn) + '</strong>' : '') +
                                    (publishedOn && submittedOn ? ' &nbsp;•&nbsp; ' : '') +
                                    (submittedOn ? 'Submitted: ' + escHtml(submittedOn) : '') +
                                '</div>' +
                            '</div>' +
                            '<div id="pub-pdf-toolbar" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:10px;">' +
                                '<span id="pub-pdf-page-info" style="font-size:13px;font-weight:700;color:#334155;">Loading your checked result PDF...</span>' +
                                '<div style="display:flex;align-items:center;gap:6px;">' +
                                    '<button id="btn-pub-zoom-out" type="button" style="padding:4px 10px;border:1px solid #cbd5e1;border-radius:6px;background:#f8fafc;color:#0f172a;font-weight:bold;cursor:pointer;">−</button>' +
                                    '<button id="btn-pub-zoom-reset" type="button" style="padding:4px 10px;border:1px solid #cbd5e1;border-radius:6px;background:#ffffff;color:#1e3a8a;font-weight:bold;font-size:12px;cursor:pointer;min-width:52px;">100%</button>' +
                                    '<button id="btn-pub-zoom-in" type="button" style="padding:4px 10px;border:1px solid #cbd5e1;border-radius:6px;background:#f8fafc;color:#0f172a;font-weight:bold;cursor:pointer;">+</button>' +
                                '</div>' +
                            '</div>' +
                            '<div id="pub-pdf-viewer" style="width:100%;max-height:78vh;overflow:auto;-webkit-overflow-scrolling:touch;background:#e2e8f0;border:1px solid #cbd5e1;border-radius:10px;padding:12px;box-sizing:border-box;text-align:center;">' +
                                '<div id="pub-pdf-pages" style="width:100%;margin:0 auto;"></div>' +
                            '</div>' +
                        '</div>';

                    var homeBtn = document.getElementById('btn-pub-return-home');
                    if (homeBtn) {
                        homeBtn.addEventListener('click', function() {
                            try { sessionStorage.removeItem('pioneers_prep_state'); } catch (e) {}
                            window.location.href = '/';
                        });
                    }

                    var zoomLevel = 1;
                    var pagesWrap = document.getElementById('pub-pdf-pages');
                    var zoomResetBtn = document.getElementById('btn-pub-zoom-reset');
                    function setPubZoom(next) {
                        zoomLevel = Math.max(1, Math.min(2.5, Math.round(next * 100) / 100));
                        if (pagesWrap) pagesWrap.style.width = (zoomLevel * 100) + '%';
                        if (zoomResetBtn) zoomResetBtn.textContent = Math.round(zoomLevel * 100) + '%';
                    }
                    document.getElementById('btn-pub-zoom-out')?.addEventListener('click', function() { setPubZoom(zoomLevel - 0.25); });
                    document.getElementById('btn-pub-zoom-reset')?.addEventListener('click', function() { setPubZoom(1); });
                    document.getElementById('btn-pub-zoom-in')?.addEventListener('click', function() { setPubZoom(zoomLevel + 0.25); });

                    var pdfBlobUrl = null;
                    var pageInfoEl = document.getElementById('pub-pdf-page-info');
                    var dlBtn = document.getElementById('btn-pub-download-pdf');
                    var openBtn = document.getElementById('btn-pub-open-pdf');

                    fetch(data.publishedPdfUrl, {
                        credentials: 'same-origin'
                    })
                    .then(function(r) {
                        if (!r.ok) throw new Error('HTTP ' + r.status);
                        return r.arrayBuffer();
                    })
                    .then(async function(arrayBuf) {
                        var blob = new Blob([arrayBuf], { type: 'application/pdf' });
                        pdfBlobUrl = URL.createObjectURL(blob);

                        if (dlBtn) {
                            dlBtn.disabled = false;
                            dlBtn.style.opacity = '1';
                            dlBtn.addEventListener('click', function() {
                                var a = document.createElement('a');
                                a.href = pdfBlobUrl;
                                a.download = safeFileName;
                                document.body.appendChild(a);
                                a.click();
                                a.remove();
                            });
                        }
                        if (openBtn) {
                            openBtn.disabled = false;
                            openBtn.style.opacity = '1';
                            openBtn.addEventListener('click', function() {
                                window.open(pdfBlobUrl, '_blank', 'noopener');
                            });
                        }

                        var pdfLib = await ensureStudentPdfJsLoaded();
                        if (!pdfLib) {
                            if (pageInfoEl) pageInfoEl.textContent = 'Checked PDF ready — click Download or Open Full PDF above.';
                            return;
                        }
                        if (pdfLib.GlobalWorkerOptions && !pdfLib.GlobalWorkerOptions.workerSrc) {
                            pdfLib.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
                        }

                        var pdfDoc = await pdfLib.getDocument({
                            data: new Uint8Array(arrayBuf),
                            isEvalSupported: false,
                            useSystemFonts: true
                        }).promise;

                        if (pageInfoEl) {
                            pageInfoEl.textContent = '📄 Checked Answer Sheet (' + pdfDoc.numPages + ' Page' + (pdfDoc.numPages === 1 ? '' : 's') + ')';
                        }

                        var viewerEl = document.getElementById('pub-pdf-viewer');
                        var dpr = Math.min(window.devicePixelRatio || 1, 2.5);
                        var targetCssW = Math.max(280, ((viewerEl && viewerEl.clientWidth > 120) ? (viewerEl.clientWidth - 28) : Math.min(window.innerWidth - 48, 860)));

                        for (var pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
                            var page = await pdfDoc.getPage(pageNum);
                            var baseVp = page.getViewport({ scale: 1 });
                            var scale = Math.min((targetCssW / baseVp.width) * dpr, 2400 / baseVp.width, 3400 / baseVp.height);
                            var vp = page.getViewport({ scale: Math.max(0.75, scale) });

                            var canvas = document.createElement('canvas');
                            canvas.width = Math.round(vp.width);
                            canvas.height = Math.round(vp.height);
                            canvas.style.cssText = 'width:100%;height:auto;display:block;margin:0 auto 14px auto;border-radius:6px;background:#ffffff;box-shadow:0 2px 10px rgba(15,23,42,0.14);';
                            if (pagesWrap) pagesWrap.appendChild(canvas);

                            await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
                        }
                    })
                    .catch(function() {
                        if (pageInfoEl) {
                            pageInfoEl.style.color = '#dc2626';
                            pageInfoEl.textContent = 'Could not load the checked PDF. Please refresh and try again.';
                        }
                    });

                    window.scrollTo({ top: 0, behavior: 'smooth' });
                } catch (e) {}
            }

            function renderComprehensiveResultScreen(data, isSavedAttempt) {
                try {
                    document.body.classList.remove('exam-mode');
                    var pageIntro = document.querySelector('.page-intro');
                    if (pageIntro) pageIntro.style.display = 'none';
                    var resultScreen = document.getElementById('result-screen');
                    if (!resultScreen) {
                        var mainEl = document.querySelector('main.site-main') || document.body;
                        resultScreen = document.createElement('div');
                        resultScreen.id = 'result-screen';
                        resultScreen.className = 'app-screen hidden';
                        mainEl.appendChild(resultScreen);
                    }

                    document.querySelectorAll('.app-screen').forEach(function(scr) {
                        if (scr.id === 'result-screen') scr.classList.remove('hidden');
                        else scr.classList.add('hidden');
                    });

                    var total = Number(data.total) || 0;
                    var correct = Number(data.correct !== undefined ? data.correct : data.score) || 0;
                    var attempted = Number(data.attemptedCount !== undefined ? data.attemptedCount : (total - (Number(data.skipped) || 0)));
                    var incorrect = Number(data.incorrect !== undefined ? data.incorrect : Math.max(0, attempted - correct));
                    var skipped = Number(data.skipped !== undefined ? data.skipped : Math.max(0, total - attempted));

                    var scorePct = data.scorePercentage !== undefined
                        ? Number(data.scorePercentage).toFixed(1)
                        : (total > 0 ? ((correct / total) * 100).toFixed(1) : '0.0');
                    var accuracyPct = data.accuracyPercentage !== undefined
                        ? Number(data.accuracyPercentage).toFixed(1)
                        : (attempted > 0 ? ((correct / attempted) * 100).toFixed(1) : '0.0');
                    var percentile = data.percentile !== undefined ? Number(data.percentile).toFixed(1) : '100.0';
                    var dateBanner = isSavedAttempt && data.timestamp
                        ? '<div style="display:inline-block;background:#eff6ff;color:#1d4ed8;border:1px solid #bfdbfe;padding:5px 14px;border-radius:20px;font-size:12px;font-weight:bold;margin-bottom:12px;">📌 Completed Attempt Record (' + new Date(data.timestamp).toLocaleDateString('en-IN') + ')</div>'
                        : '<div style="display:inline-block;background:#dcfce7;color:#15803d;border:1px solid #bbf7d0;padding:5px 14px;border-radius:20px;font-size:12px;font-weight:bold;margin-bottom:12px;">✅ Assessment Submitted Successfully</div>';

                    var leaderboardRows = '';
                    if (Array.isArray(data.leaderboard) && data.leaderboard.length > 0) {
                        leaderboardRows = data.leaderboard.map(function(row, idx) {
                            var rankBadge = idx === 0 ? '🥇 1' : (idx === 1 ? '🥈 2' : (idx === 2 ? '🥉 3' : (idx + 1)));
                            var rTotal = Number(row.total) || total || 1;
                            var rScorePct = row.scorePercentage !== undefined ? Number(row.scorePercentage).toFixed(1) + '%' : ((Number(row.score) / rTotal) * 100).toFixed(1) + '%';
                            var rAccPct = row.accuracyPercentage !== undefined ? Number(row.accuracyPercentage).toFixed(1) + '%' : '-';
                            return '<tr style="border-bottom:1px solid #e2e8f0;">' +
                                '<td style="padding:10px 12px;font-weight:bold;color:#1e3a8a;">' + rankBadge + '</td>' +
                                '<td style="padding:10px 12px;font-weight:600;color:#0f172a;">' + escHtml(row.name) + '</td>' +
                                '<td style="padding:10px 12px;font-weight:bold;color:#2563eb;">' + row.score + ' / ' + rTotal + '</td>' +
                                '<td style="padding:10px 12px;color:#059669;font-weight:600;">' + rScorePct + '</td>' +
                                '<td style="padding:10px 12px;color:#7c3aed;font-weight:600;">' + rAccPct + '</td>' +
                            '</tr>';
                        }).join('');
                    } else {
                        leaderboardRows = '<tr><td colspan="5" style="padding:14px;text-align:center;color:#64748b;">First submission recorded for this test!</td></tr>';
                    }

                    var breakdownRows = '';
                    if (Array.isArray(data.breakdownItems)) {
                        breakdownRows = data.breakdownItems.map(function(item) {
                            var statusColor = item.status === 'Correct' ? '#10b981' : (item.status === 'Incorrect' ? '#ef4444' : '#eab308');
                            var statusBg = item.status === 'Correct' ? '#dcfce7' : (item.status === 'Incorrect' ? '#fee2e2' : '#fef9c3');
                            var selColor = item.status === 'Correct' ? '#15803d' : (item.status === 'Incorrect' ? '#991b1b' : '#64748b');
                            var expHtml = item.explanation
                                ? '<div style="margin-top:8px;font-size:13px;color:#15803d;background:#f0fdf4;padding:10px;border-radius:6px;border-left:4px solid #16a34a;"><strong>Explanation:</strong> ' + escHtml(item.explanation) + '</div>'
                                : '';

                            return '<tr style="border-bottom:1px solid #e2e8f0;">' +
                                '<td style="padding:14px;vertical-align:top;font-weight:bold;color:#475569;">' + item.qNum + '</td>' +
                                '<td style="padding:14px;vertical-align:top;"><div style="color:#1e293b;font-weight:500;font-size:15px;">' + escHtml(item.question) + '</div>' + expHtml + '</td>' +
                                '<td style="padding:14px;vertical-align:top;color:' + selColor + ';font-weight:600;">' + escHtml(item.selectedText) + '</td>' +
                                '<td style="padding:14px;vertical-align:top;color:#15803d;font-weight:600;">' + escHtml(item.correctText) + '</td>' +
                                '<td style="padding:14px;vertical-align:top;text-align:center;"><span style="background:' + statusBg + ';color:' + statusColor + ';padding:5px 10px;border-radius:6px;font-weight:bold;font-size:12px;">' + escHtml(item.status) + '</span></td>' +
                            '</tr>';
                        }).join('');
                    }

                    resultScreen.innerHTML =
                        '<div style="max-width:920px;margin:0 auto;padding:20px;font-family:sans-serif;background:#fff;border-radius:12px;text-align:left;">' +
                            '<div class="print-only-header" style="display:none;text-align:center;margin-bottom:20px;">' +
                                '<h1 style="color:#1e3a8a;margin:0;">Pioneers Prep — Official Performance Report</h1>' +
                                '<p style="color:#475569;margin-top:4px;">' + escHtml(data.chapterTitle || 'Mock Assessment') + '</p>' +
                            '</div>' +
                            '<div class="no-print" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:22px;">' +
                                '<button id="btn-return-home" type="button" style="padding:10px 18px;background:#1e293b;color:#ffffff;border:none;border-radius:6px;cursor:pointer;font-weight:bold;font-size:14px;">&larr; Return to Homepage</button>' +
                                '<button id="btn-print-report" type="button" style="padding:10px 20px;background:#2563eb;color:#ffffff;border:none;border-radius:6px;cursor:pointer;font-weight:bold;font-size:14px;box-shadow:0 4px 6px rgba(37,99,235,0.2);">🖨️ Print / Save as PDF</button>' +
                            '</div>' +
                            '<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:26px;text-align:center;margin-bottom:28px;">' +
                                dateBanner +
                                '<h2 style="margin:0 0 6px 0;color:#1e293b;font-size:22px;">' + escHtml(data.chapterTitle || 'Final Scorecard') + '</h2>' +
                                '<div style="font-size:50px;font-weight:800;color:#2563eb;line-height:1.1;margin:8px 0;">' + scorePct + '%</div>' +
                                '<div style="font-size:17px;font-weight:bold;color:#0f172a;margin-bottom:18px;">Score: ' + correct + ' / ' + total + '</div>' +
                                '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;max-width:680px;margin:0 auto 18px auto;">' +
                                    '<div style="background:#ffffff;border:1px solid #cbd5e1;border-radius:8px;padding:12px;"><div style="font-size:12px;color:#64748b;font-weight:bold;text-transform:uppercase;">Score Percentage</div><div style="font-size:22px;font-weight:800;color:#2563eb;margin-top:4px;">' + scorePct + '%</div></div>' +
                                    '<div style="background:#ffffff;border:1px solid #cbd5e1;border-radius:8px;padding:12px;"><div style="font-size:12px;color:#64748b;font-weight:bold;text-transform:uppercase;">Accuracy</div><div style="font-size:22px;font-weight:800;color:#059669;margin-top:4px;">' + accuracyPct + '%</div></div>' +
                                    '<div style="background:#ffffff;border:1px solid #cbd5e1;border-radius:8px;padding:12px;"><div style="font-size:12px;color:#64748b;font-weight:bold;text-transform:uppercase;">Percentile</div><div style="font-size:22px;font-weight:800;color:#7c3aed;margin-top:4px;">' + percentile + '%ile</div></div>' +
                                '</div>' +
                                '<div style="display:flex;justify-content:center;gap:12px;flex-wrap:wrap;">' +
                                    '<span style="background:#dcfce7;color:#166534;padding:7px 14px;border-radius:20px;font-weight:bold;font-size:14px;">✅ Correct: ' + correct + '</span>' +
                                    '<span style="background:#fee2e2;color:#991b1b;padding:7px 14px;border-radius:20px;font-weight:bold;font-size:14px;">❌ Incorrect: ' + incorrect + '</span>' +
                                    '<span style="background:#fef9c3;color:#854d0e;padding:7px 14px;border-radius:20px;font-weight:bold;font-size:14px;">⚠️ Skipped: ' + skipped + '</span>' +
                                '</div>' +
                            '</div>' +
                            '<h3 style="color:#1e293b;border-bottom:2px solid #e2e8f0;padding-bottom:10px;margin-bottom:12px;">🏆 Top Performers Leaderboard</h3>' +
                            '<div style="overflow-x:auto;margin-bottom:30px;">' +
                                '<table style="width:100%;border-collapse:collapse;font-size:14px;text-align:left;">' +
                                    '<tr style="background:#1e3a8a;color:white;">' +
                                        '<th style="padding:10px 12px;border-radius:6px 0 0 0;">Rank</th>' +
                                        '<th style="padding:10px 12px;">Student Name</th>' +
                                        '<th style="padding:10px 12px;">Score</th>' +
                                        '<th style="padding:10px 12px;">Score %</th>' +
                                        '<th style="padding:10px 12px;border-radius:0 6px 0 0;">Accuracy %</th>' +
                                    '</tr>' +
                                    leaderboardRows +
                                '</table>' +
                            '</div>' +
                            '<h3 style="color:#1e293b;border-bottom:2px solid #e2e8f0;padding-bottom:10px;margin-bottom:12px;">📋 Detailed Question-by-Question Breakdown</h3>' +
                            '<div style="overflow-x:auto;">' +
                                '<table style="width:100%;border-collapse:collapse;font-size:14px;text-align:left;">' +
                                    '<tr style="background:#1e293b;color:white;">' +
                                        '<th style="padding:12px;width:6%;">#</th>' +
                                        '<th style="padding:12px;width:44%;">Question & Explanation</th>' +
                                        '<th style="padding:12px;width:20%;">Your Answer</th>' +
                                        '<th style="padding:12px;width:20%;">Correct Answer</th>' +
                                        '<th style="padding:12px;width:10%;text-align:center;">Status</th>' +
                                    '</tr>' +
                                    breakdownRows +
                                '</table>' +
                            '</div>' +
                        '</div>' +
                        '<style>' +
                            '@media print {' +
                                '.site-header, .site-footer, .no-print { display: none !important; }' +
                                '.print-only-header { display: block !important; }' +
                                'body, main, #result-screen { background: #fff !important; margin: 0 !important; padding: 0 !important; box-shadow: none !important; }' +
                                'table { page-break-inside: auto; }' +
                                'tr { page-break-inside: avoid; page-break-after: auto; }' +
                                '* { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }' +
                            '}' +
                        '</style>';

                    var homeBtn = document.getElementById('btn-return-home');
                    if (homeBtn) {
                        homeBtn.addEventListener('click', function() {
                            try {
                                sessionStorage.removeItem('pioneers_prep_state');
                            } catch (e) {}
                            window.location.href = '/';
                        });
                    }

                    var printBtn = document.getElementById('btn-print-report');
                    if (printBtn) {
                        printBtn.addEventListener('click', function() {
                            window.print();
                        });
                    }

                    window.scrollTo({ top: 0, behavior: 'smooth' });
                } catch (e) {}
            }

            (function initTamperProofWatermark() {
                var wmEl = null;
                var posTick = 0;

                function getWatermarkLabel() {
                    var fn = (localStorage.getItem('pp_fname') || '').trim();
                    var ln = (localStorage.getItem('pp_lname') || '').trim();
                    var em = (localStorage.getItem('pp_email') || '').trim();
                    if (!em && !fn) return '';
                    return (fn + ' ' + ln).trim() + ' • ' + em + ' • Pioneers Prep';
                }

                function getTargetStage() {
                    if (baseRoute === '/live-room' || baseRoute === '/live-test') {
                        return document.getElementById('video-container') ||
                               document.getElementById('live-stage') ||
                               document.querySelector('.live-container') ||
                               document.body;
                    }
                    var quizScr = document.getElementById('quiz-screen');
                    if (quizScr && !quizScr.classList.contains('hidden')) {
                        return quizScr;
                    }
                    return null;
                }

                function enforceWatermark() {
                    try {
                        var stage = getTargetStage();
                        var label = getWatermarkLabel();
                        if (!stage || !label) {
                            if (wmEl && wmEl.parentNode) wmEl.parentNode.removeChild(wmEl);
                            return;
                        }

                        if (stage !== document.body && window.getComputedStyle(stage).position === 'static') {
                            stage.style.position = 'relative';
                        }

                        if (!wmEl || !stage.contains(wmEl)) {
                            if (wmEl && wmEl.parentNode) wmEl.parentNode.removeChild(wmEl);
                            wmEl = document.createElement('div');
                            wmEl.setAttribute('data-pp-security-wm', '1');
                            stage.appendChild(wmEl);
                        }

                        wmEl.textContent = label;
                        var positions = [
                            { top: '18%', left: '12%' },
                            { top: '68%', left: '48%' },
                            { top: '32%', left: '52%' },
                            { top: '74%', left: '15%' },
                            { top: '45%', left: '28%' }
                        ];
                        var pos = positions[posTick % positions.length];
                        posTick++;

                        wmEl.style.cssText = [
                            'position:' + (stage === document.body ? 'fixed' : 'absolute') + ' !important',
                            'top:' + pos.top + ' !important',
                            'left:' + pos.left + ' !important',
                            'pointer-events:none !important',
                            'z-index:2147483640 !important',
                            'opacity:0.20 !important',
                            'color:#64748b !important',
                            'font-family:monospace,sans-serif !important',
                            'font-size:13px !important',
                            'font-weight:700 !important',
                            'transform:rotate(-14deg) !important',
                            'user-select:none !important',
                            '-webkit-user-select:none !important',
                            'white-space:nowrap !important',
                            'display:block !important',
                            'visibility:visible !important'
                        ].join(';');
                    } catch (e) {}
                }

                setInterval(enforceWatermark, 3500);
                document.addEventListener('DOMContentLoaded', function() {
                    setTimeout(enforceWatermark, 600);
                });
            })();

                // Global Event Delegation for static data-actions (Home, Back, Select Class buttons)
                document.addEventListener('click', function(e) {
                    var target = e.target ? e.target.closest('[data-action]') : null;
                    if (!target) return;

                    var action = target.getAttribute('data-action');
                    var arg = target.getAttribute('data-arg');
                    if (action) {
                        if (action === 'clear-session') {
                            try { sessionStorage.removeItem('pioneers_prep_state'); } catch (err) {}
                        } else if (action === 'select-class' && typeof selectClass === 'function') {
                            selectClass(arg);
                        } else if (action === 'select-subject' && typeof selectSubject === 'function') {
                            selectSubject(arg);
                        } else if (action === 'select-notes-class' && typeof selectNotesClass === 'function') {
                            selectNotesClass(arg);
                        } else if (action === 'select-descriptive-class' && typeof selectDescriptiveClass === 'function') {
                            selectDescriptiveClass(arg);
                        } else if (action === 'go-back' && typeof goBack === 'function') {
                            e.preventDefault();
                            goBack();
                        } else if (action === 'go-home' && typeof goHome === 'function') {
                            e.preventDefault();
                            goHome();
                        } else if (action === 'start-quiz' && typeof startQuiz === 'function') {
                            startQuiz();
                        } else if (action === 'submit-quiz' && typeof submitQuiz === 'function') {
                            submitQuiz(false);
                        } else if (action === 'prev-question' && typeof prevQuestion === 'function') {
                            prevQuestion();
                        } else if (action === 'clear-response' && typeof clearResponse === 'function') {
                            clearResponse();
                        } else if (action === 'next-question' && typeof nextQuestion === 'function') {
                            nextQuestion();
                        }
                    }
                }, true);

                window.addEventListener('DOMContentLoaded', function() {
                    var backEventTriggered = false;
                    var screenSlugMap = {
                        'home-dashboard': '',
                        'subject-screen': '/select-subject',
                        'subject-select-screen': '/select-subject',
                        'ix-x-chapter-screen': '/select-chapter',
                        'unit-screen': '/select-unit',
                        'neet-unit-screen': '/select-unit',
                        'chapter-screen': '/select-chapter',
                        'neet-chapter-screen': '/select-chapter',
                        'topic-screen': '/select-topic',
                        'neet-topic-screen': '/select-topic',
                        'user-info-screen': '/candidate-verification',
                        'name-screen': '/candidate-verification',
                        'quiz-screen': '/live-assessment',
                        'result-screen': '/scorecard',
                        'notes-display-screen': '/study-materials',
                        'notes-subject-screen': '/select-subject',
                        'notes-list-screen': '/study-materials',
                        'descriptive-subject-screen': '/select-subject',
                        'descriptive-list-screen': '/question-papers'
                    };

                    function toUrlSlug(str) {
                        return String(str || '')
                            .toLowerCase()
                            .replace(/[^a-z0-9]+/g, '-')
                            .replace(/^-+|-+$/g, '')
                            .slice(0, 80);
                    }

                    function classToUrlSlug(rawClass, route) {
                        var c = String(rawClass || '').trim().toUpperCase();
                        if (!c) return '';
                        if (c === 'IX') return 'class-ix';
                        if (c === 'X') return 'class-x';
                        if (route === '/mock-tests') {
                            if (c === 'XI') return 'neet-xi';
                            if (c === 'XII') return 'neet-xii';
                            if (c === 'WB XI') return 'wb-xi';
                            if (c === 'WB XII') return 'wb-xii';
                            if (c === 'ISC XI') return 'isc-xi';
                            if (c === 'ISC XII') return 'isc-xii';
                            if (c.indexOf('FULL') !== -1) return 'neet-full-length';
                        } else {
                            if (c === 'XI') return 'class-xi';
                            if (c === 'XII') return 'class-xii';
                        }
                        return toUrlSlug(c);
                    }

                    function readPortalContext() {
                        var ctx = { cls: '', sub: '', unit: '', chap: '' };
                        try {
                            if (baseRoute === '/study-notes') {
                                ctx.cls = typeof selectedNotesClass !== 'undefined' ? selectedNotesClass : '';
                                ctx.sub = typeof selectedNotesSubject !== 'undefined' ? selectedNotesSubject : '';
                            } else if (baseRoute === '/descriptive-papers') {
                                ctx.cls = typeof selectedDescriptiveClass !== 'undefined' ? selectedDescriptiveClass : '';
                                ctx.sub = typeof selectedDescriptiveSubject !== 'undefined' ? selectedDescriptiveSubject : '';
                            } else if (baseRoute === '/mock-tests') {
                                ctx.cls = typeof selectedClassName !== 'undefined' ? selectedClassName : '';
                                ctx.sub = typeof selectedSubjectName !== 'undefined' ? selectedSubjectName : '';
                                ctx.unit = typeof selectedNeetUnit !== 'undefined' ? selectedNeetUnit : '';
                                ctx.chap = typeof selectedNeetChapter !== 'undefined' ? selectedNeetChapter : '';
                            }
                        } catch (e) {}
                        return ctx;
                    }

                    function getCleanUrlForScreen(screenId) {
                        if (baseRoute === '/') return '/';
                        if (!screenId || screenId === 'home-dashboard') return baseRoute;

                        var ctx = readPortalContext();
                        var clsSlug = classToUrlSlug(ctx.cls, baseRoute);
                        var subSlug = toUrlSlug(ctx.sub);
                        var unitSlug = toUrlSlug(ctx.unit);
                        var chapSlug = toUrlSlug(ctx.chap);

                        if (baseRoute === '/mock-tests') {
                            if (screenId === 'subject-select-screen') {
                                return clsSlug ? (baseRoute + '/' + clsSlug + '/select-subject') : (baseRoute + '/select-subject');
                            }
                            if (screenId === 'ix-x-chapter-screen') {
                                var isFoundation = (String(ctx.cls || '').trim().toUpperCase() === 'IX' || String(ctx.cls || '').trim().toUpperCase() === 'X');
                                if (clsSlug && isFoundation && subSlug) {
                                    return baseRoute + '/' + clsSlug + '/' + subSlug + '/select-chapter';
                                }
                                return clsSlug ? (baseRoute + '/' + clsSlug + '/select-chapter') : (baseRoute + '/select-chapter');
                            }
                            if (screenId === 'neet-unit-screen') {
                                return clsSlug ? (baseRoute + '/' + clsSlug + '/select-unit') : (baseRoute + '/select-unit');
                            }
                            if (screenId === 'neet-chapter-screen') {
                                if (clsSlug && unitSlug) return baseRoute + '/' + clsSlug + '/' + unitSlug + '/select-chapter';
                                return clsSlug ? (baseRoute + '/' + clsSlug + '/select-chapter') : (baseRoute + '/select-chapter');
                            }
                            if (screenId === 'neet-topic-screen') {
                                if (clsSlug && unitSlug && chapSlug) return baseRoute + '/' + clsSlug + '/' + unitSlug + '/' + chapSlug + '/select-topic';
                                if (clsSlug && chapSlug) return baseRoute + '/' + clsSlug + '/' + chapSlug + '/select-topic';
                                return clsSlug ? (baseRoute + '/' + clsSlug + '/select-topic') : (baseRoute + '/select-topic');
                            }
                        } else if (baseRoute === '/study-notes') {
                            if (screenId === 'notes-subject-screen') {
                                return clsSlug ? (baseRoute + '/' + clsSlug + '/select-subject') : (baseRoute + '/select-subject');
                            }
                            if (screenId === 'notes-list-screen') {
                                if (clsSlug && subSlug) return baseRoute + '/' + clsSlug + '/' + subSlug + '/study-materials';
                                return clsSlug ? (baseRoute + '/' + clsSlug + '/study-materials') : (baseRoute + '/study-materials');
                            }
                        } else if (baseRoute === '/descriptive-papers') {
                            if (screenId === 'descriptive-subject-screen') {
                                return clsSlug ? (baseRoute + '/' + clsSlug + '/select-subject') : (baseRoute + '/select-subject');
                            }
                            if (screenId === 'descriptive-list-screen') {
                                if (clsSlug && subSlug) return baseRoute + '/' + clsSlug + '/' + subSlug + '/question-papers';
                                return clsSlug ? (baseRoute + '/' + clsSlug + '/question-papers') : (baseRoute + '/question-papers');
                            }
                        }

                        if (screenId === 'quiz-screen') {
                            return clsSlug ? (baseRoute + '/' + clsSlug + '/live-assessment') : (baseRoute + '/live-assessment');
                        }
                        if (screenId === 'result-screen') {
                            return clsSlug ? (baseRoute + '/' + clsSlug + '/scorecard') : (baseRoute + '/scorecard');
                        }

                        var slug = screenSlugMap[screenId];
                        if (slug === undefined) {
                            slug = '/' + screenId.replace(/-screen$/i, '');
                        }
                        return baseRoute + slug;
                    }

                    var observer = new MutationObserver(function(mutations) {
                        mutations.forEach(function(m) {
                            var el = m.target;
                            if (el.classList.contains('app-screen') && !el.classList.contains('hidden')) {
                                var introEl = document.querySelector('.page-intro');
                                if (introEl && baseRoute !== '/') {
                                    introEl.style.display = (el.id === 'result-screen' || el.id === 'quiz-screen') ? 'none' : '';
                                }
                                var cleanPath = getCleanUrlForScreen(el.id);
                                if (window.location.pathname === cleanPath) {
                                    history.replaceState({ app: 'pioneers', screen: el.id }, document.title, cleanPath);
                                } else if (backEventTriggered) {
                                    backEventTriggered = false;
                                    history.replaceState({ app: 'pioneers', screen: el.id }, document.title, cleanPath);
                                } else if (el.id !== 'home-dashboard' && el.id !== 'result-screen') {
                                    history.pushState({ app: 'pioneers', screen: el.id }, document.title, cleanPath);
                                } else {
                                    history.replaceState({ app: 'pioneers', screen: el.id }, document.title, cleanPath);
                                }
                            }
                        });
                    });

                    document.querySelectorAll('.app-screen').forEach(function(s) {
                        observer.observe(s, { attributes: true, attributeFilter: ['class'] });
                    });

                    // Normalize shorthand direct URLs (e.g. /study-notes/class-x/physics -> /study-notes/class-x/physics/study-materials)
                    var initialActive = document.querySelector('.app-screen:not(.hidden)');
                    if (initialActive && baseRoute !== '/') {
                        var initCleanPath = getCleanUrlForScreen(initialActive.id);
                        if (initCleanPath && window.location.pathname !== initCleanPath) {
                            history.replaceState({ app: 'pioneers', screen: initialActive.id }, document.title, initCleanPath);
                        }
                    }

                    window.addEventListener('popstate', function() {
                        var activeScreen = document.querySelector('.app-screen:not(.hidden)');
                        if (activeScreen && (activeScreen.id === 'quiz-screen' || activeScreen.id === 'result-screen')) {
                            history.pushState({ app: 'pioneers', screen: activeScreen.id }, document.title, getCleanUrlForScreen(activeScreen.id));
                            alert("Please use the 'Submit Quiz' button to exit.");
                            return;
                        }
                        if (typeof window.__ppHandleUrlNavigation === 'function') {
                            backEventTriggered = true;
                            window.__ppHandleUrlNavigation();
                            return;
                        }
                        if (activeScreen && activeScreen.id !== 'home-dashboard') {
                            var backBtn = activeScreen.querySelector('.back-btn');
                            if (backBtn) {
                                backEventTriggered = true;
                                backBtn.click();
                            }
                        }
                    });

                    document.addEventListener('click', function(e) {
                        if (e.target && e.target.classList && e.target.classList.contains('back-btn')) {
                            backEventTriggered = true;
                        }
                    }, true);
                });

                // ============================================================
                // INSTANT PWA DOWNLOAD BUTTON & FALLBACK INSTALL MODAL
                // ============================================================
                (function initPwaDownloadButton() {
                    var deferredPrompt = null;

                    function isRunningStandalone() {
                        return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
                               window.navigator.standalone === true;
                    }

                    function updateInstallButtonVisibility() {
                        var btn = document.getElementById('pwa-download-btn');
                        if (!btn) return;
                        if (isRunningStandalone()) {
                            btn.style.display = 'none';
                        }
                    }

                    if ('serviceWorker' in navigator) {
                        window.addEventListener('load', function() {
                            navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' })
                                .then(function(reg) { reg.update(); })
                                .catch(function() {});
                        });
                    }

                    window.addEventListener('beforeinstallprompt', function(e) {
                        e.preventDefault();
                        deferredPrompt = e;
                        updateInstallButtonVisibility();
                    });

                    window.addEventListener('appinstalled', function() {
                        deferredPrompt = null;
                        var btn = document.getElementById('pwa-download-btn');
                        if (btn) btn.style.display = 'none';
                        var modal = document.getElementById('pwa-install-helper-modal');
                        if (modal) modal.remove();
                    });

                    function showInstantInstallGuide() {
                        var existing = document.getElementById('pwa-install-helper-modal');
                        if (existing) existing.remove();

                        var ua = navigator.userAgent || '';
                        var isIos = /iphone|ipad|ipod/i.test(ua);
                        var stepsHtml = isIos
                            ? '<ol style="text-align:left;color:#334155;font-size:14px;line-height:1.7;margin:12px 0;padding-left:20px;">' +
                                '<li>Tap the <strong>Share</strong> button (<strong>⬆️</strong>) at the bottom of Safari.</li>' +
                                '<li>Scroll down and tap <strong>"Add to Home Screen"</strong>.</li>' +
                                '<li>Tap <strong>Add</strong> in the top-right corner.</li>' +
                              '</ol>'
                            : '<ol style="text-align:left;color:#334155;font-size:14px;line-height:1.7;margin:12px 0;padding-left:20px;">' +
                                '<li>Tap the browser menu icon (<strong>⋮</strong> or <strong>⋯</strong>) in the corner of your screen (or the install icon in the address bar).</li>' +
                                '<li>Select <strong>"Install app"</strong> or <strong>"Add to Home screen"</strong>.</li>' +
                                '<li>Tap <strong>Install</strong> to place Pioneers Prep on your home screen.</li>' +
                              '</ol>';

                        var overlay = document.createElement('div');
                        overlay.id = 'pwa-install-helper-modal';
                        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,0.65);z-index:2147483645;display:flex;align-items:center;justify-content:center;padding:16px;font-family:sans-serif;';
                        overlay.innerHTML =
                            '<div style="background:#ffffff;max-width:400px;width:100%;border-radius:12px;padding:22px;box-shadow:0 20px 35px rgba(0,0,0,0.25);text-align:center;">' +
                                '<img src="/favicon.png?v=${APP_VERSION}" alt="Pioneers Prep" style="width:56px;height:56px;border-radius:12px;margin-bottom:10px;object-fit:contain;">' +
                                '<h3 style="margin:0 0 6px 0;color:#1e293b;font-size:18px;">Install Pioneers Prep App</h3>' +
                                '<p style="margin:0 0 10px 0;color:#64748b;font-size:13px;">Install the official app for full-screen mock tests and live classes:</p>' +
                                stepsHtml +
                                '<button id="pwa-modal-close-btn" type="button" style="margin-top:10px;width:100%;padding:10px;background:#2563eb;color:#ffffff;border:none;border-radius:8px;font-weight:bold;font-size:14px;cursor:pointer;">Got It</button>' +
                            '</div>';

                        document.body.appendChild(overlay);
                        overlay.addEventListener('click', function(ev) {
                            if (ev.target === overlay || ev.target.id === 'pwa-modal-close-btn') {
                                overlay.remove();
                            }
                        });
                    }

                    document.addEventListener('click', async function(e) {
                        var btn = e.target ? e.target.closest('#pwa-download-btn') : null;
                        if (!btn) return;
                        e.preventDefault();

                        if (deferredPrompt) {
                            try {
                                deferredPrompt.prompt();
                                var choice = await deferredPrompt.userChoice;
                                if (choice && choice.outcome === 'accepted') {
                                    btn.style.display = 'none';
                                }
                            } catch (err) {}
                            deferredPrompt = null;
                        } else {
                            showInstantInstallGuide();
                        }
                    });

                    document.addEventListener('DOMContentLoaded', updateInstallButtonVisibility);
                    updateInstallButtonVisibility();
                })();

                // ============================================================
                // UNIVERSAL GOOGLE SIGN-IN (ANDROID CHROME INTENT, iOS ZERO-PASSWORD & 30-DAY SESSION)
                // ============================================================
                (function initGoogleAccountSignIn() {
                    var GOOGLE_CLIENT_ID = '${process.env.GOOGLE_CLIENT_ID || ''}';
                    var googleTokenClient = null;
                    var googleIdInitialized = false;
                    var gsiLoadPromise = null;
                    var activePollTimer = null;

                    function isIosDevice() {
                        var ua = (navigator.userAgent || '').toLowerCase();
                        return ua.indexOf('iphone') !== -1 || ua.indexOf('ipad') !== -1 || ua.indexOf('ipod') !== -1 ||
                               (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
                    }

                    function isAndroidDevice() {
                        var ua = navigator.userAgent || '';
                        return ua.indexOf('Android') !== -1;
                    }

                    function isAndroidNonChromeBrowser() {
                        var ua = navigator.userAgent || '';
                        if (ua.indexOf('Android') === -1) return false;
                        var altTokens = ['SamsungBrowser', 'EdgA', 'Firefox', 'FxiOS', 'OPR', 'Opera', 'MiuiBrowser', 'HeyTapBrowser', 'VivoBrowser', 'UCBrowser', 'Brave', 'wv', 'FBAN', 'FBAV', 'Instagram', 'WhatsApp'];
                        for (var i = 0; i < altTokens.length; i++) {
                            if (ua.indexOf(altTokens[i]) !== -1) return true;
                        }
                        return false;
                    }

                    function isUserSignedIn() {
                        return Boolean(window.__PP_USER && window.__PP_USER.authenticated);
                    }

                    function syncNavAuthBadge() {
                        var signinBtn = document.getElementById('nav-signin-btn');
                        var badge = document.getElementById('nav-profile-badge');
                        var avatar = document.getElementById('nav-avatar');
                        var nameEl = document.getElementById('nav-name');
                        if (isUserSignedIn()) {
                            var fn = (window.__PP_USER.firstName || 'S').trim();
                            var ln = (window.__PP_USER.lastName || '').trim();
                            if (signinBtn) signinBtn.style.display = 'none';
                            if (badge) badge.style.display = 'flex';
                            if (avatar) avatar.textContent = (fn.charAt(0) + ln.charAt(0)).toUpperCase();
                            if (nameEl) nameEl.textContent = (fn + ' ' + ln).trim().toUpperCase();
                        } else {
                            if (signinBtn) signinBtn.style.display = 'block';
                            if (badge) badge.style.display = 'none';
                        }
                    }

                    function completePortalLogin(data) {
                        if (activePollTimer) {
                            clearInterval(activePollTimer);
                            activePollTimer = null;
                        }
                        if (!data || !data.success) {
                            var statusEl = document.getElementById('pp-google-auth-status');
                            if (statusEl) {
                                statusEl.style.color = '#dc2626';
                                statusEl.textContent = (data && data.error) ? data.error : 'Sign-In failed. Please try again.';
                            } else {
                                alert((data && data.error) ? data.error : 'Google Sign-In failed. Please try again.');
                            }
                            return;
                        }
                        window.__PP_USER = {
                            authenticated: true,
                            firstName: data.firstName || '',
                            lastName: data.lastName || '',
                            email: data.email || ''
                        };
                        localStorage.removeItem('pp_id_token');
                        localStorage.removeItem('pp_auth_provider');
                        localStorage.setItem('pp_fname', data.firstName || '');
                        localStorage.setItem('pp_lname', data.lastName || '');
                        localStorage.setItem('pp_email', data.email || '');
                        sessionStorage.removeItem('force_login_open');
                        sessionStorage.removeItem('pp_open_google_auth');

                        var modal = document.getElementById('pp-universal-auth-modal');
                        if (modal) modal.remove();

                        var savedTarget = sessionStorage.getItem('pp_post_login_redirect');
                        sessionStorage.removeItem('pp_post_login_redirect');
                        if (savedTarget && savedTarget.indexOf('/') === 0 && savedTarget !== window.location.pathname) {
                            window.location.replace(savedTarget);
                        } else {
                            window.location.reload();
                        }
                    }

                    function verifyGoogleWithServer(payload) {
                        var statusEl = document.getElementById('pp-google-auth-status');
                        if (statusEl) {
                            statusEl.style.color = '#2563eb';
                            statusEl.textContent = 'Verifying your Google account...';
                        }
                        fetch('/api/auth/google', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify(payload)
                        })
                        .then(function(r) { return r.json(); })
                        .then(completePortalLogin)
                        .catch(function() {
                            if (statusEl) {
                                statusEl.style.color = '#dc2626';
                                statusEl.textContent = 'Network error while verifying account. Please try again.';
                            } else {
                                alert('Network error while verifying Google account.');
                            }
                        });
                    }

                    function buildGoogleOAuthUrl() {
                        if (!GOOGLE_CLIENT_ID) return '';
                        var csrfState = '';
                        try {
                            var randArr = new Uint32Array(4);
                            window.crypto.getRandomValues(randArr);
                            csrfState = Array.from(randArr, function(n) { return n.toString(16); }).join('');
                            sessionStorage.setItem('pp_oauth_csrf_state', csrfState);
                            if (!sessionStorage.getItem('pp_post_login_redirect')) {
                                sessionStorage.setItem('pp_post_login_redirect', window.location.pathname + window.location.search);
                            }
                        } catch (e) {}
                        var redirectUri = window.location.origin;
                        return 'https://accounts.google.com/o/oauth2/v2/auth' +
                            '?client_id=' + encodeURIComponent(GOOGLE_CLIENT_ID) +
                            '&redirect_uri=' + encodeURIComponent(redirectUri) +
                            '&response_type=token' +
                            '&scope=' + encodeURIComponent('openid email profile') +
                            '&state=' + encodeURIComponent(csrfState) +
                            '&prompt=select_account' +
                            '&include_granted_scopes=true';
                    }

                    function redirectToGoogleOAuthPage() {
                        var oauthUrl = buildGoogleOAuthUrl();
                        if (!oauthUrl) {
                            alert('Google Sign-In is not configured yet (Missing GOOGLE_CLIENT_ID).');
                            return;
                        }
                        window.location.href = oauthUrl;
                    }

                    // 1. Handle OAuth Redirect Hash (#access_token=...) OR Android Chrome Intent Arrival (?auto_google_login=1)
                    (function handleStartupAuthTriggers() {
                        try {
                            var hash = window.location.hash || '';
                            if (hash.indexOf('access_token=') !== -1) {
                                var cleanHash = hash.charAt(0) === '#' ? hash.substring(1) : hash;
                                var params = new URLSearchParams(cleanHash);
                                var accessToken = params.get('access_token');
                                var returnedState = params.get('state');
                                var expectedState = sessionStorage.getItem('pp_oauth_csrf_state');
                                sessionStorage.removeItem('pp_oauth_csrf_state');
                                history.replaceState(null, document.title, window.location.pathname + window.location.search);

                                if (accessToken && (!expectedState || returnedState === expectedState)) {
                                    window.addEventListener('DOMContentLoaded', function() {
                                        verifyGoogleWithServer({ accessToken: accessToken });
                                    });
                                }
                                return;
                            }

                            var searchParams = new URLSearchParams(window.location.search);
                            if (searchParams.get('auto_google_login') === '1') {
                                var nextRoute = searchParams.get('next') || '';
                                if (nextRoute && nextRoute.indexOf('/') === 0) {
                                    sessionStorage.setItem('pp_post_login_redirect', nextRoute);
                                }
                                searchParams.delete('auto_google_login');
                                searchParams.delete('next');
                                var cleanSearch = searchParams.toString();
                                history.replaceState(null, document.title, window.location.pathname + (cleanSearch ? '?' + cleanSearch : ''));

                                window.addEventListener('DOMContentLoaded', function() {
                                    // If Chrome is ALREADY signed in, skip popup and go straight to destination
                                    if (isUserSignedIn()) {
                                        var target = sessionStorage.getItem('pp_post_login_redirect');
                                        sessionStorage.removeItem('pp_post_login_redirect');
                                        if (target && target.indexOf('/') === 0 && target !== window.location.pathname) {
                                            window.location.replace(target);
                                        }
                                        return;
                                    }
                                    openUniversalSignInModal(true);
                                });
                            }
                        } catch (e) {}
                    })();

                    function waitForGoogleLibrary(maxWaitMs) {
                        var limit = Math.ceil((maxWaitMs || 2500) / 100);
                        if (window.google && window.google.accounts) return Promise.resolve(true);
                        if (gsiLoadPromise) return gsiLoadPromise;

                        gsiLoadPromise = new Promise(function(resolve) {
                            var attempts = 0;
                            var timer = setInterval(function() {
                                attempts++;
                                if (window.google && window.google.accounts) {
                                    clearInterval(timer);
                                    gsiLoadPromise = null;
                                    resolve(true);
                                } else if (attempts >= limit) {
                                    clearInterval(timer);
                                    gsiLoadPromise = null;
                                    resolve(false);
                                }
                            }, 100);
                        });
                        return gsiLoadPromise;
                    }

                    function setupGoogleClients() {
                        if (!GOOGLE_CLIENT_ID || !window.google || !window.google.accounts) return false;

                        if (!googleIdInitialized && window.google.accounts.id) {
                            window.google.accounts.id.initialize({
                                client_id: GOOGLE_CLIENT_ID,
                                callback: function(response) {
                                    if (response && response.credential) {
                                        verifyGoogleWithServer({ credential: response.credential });
                                    }
                                },
                                auto_select: false,
                                cancel_on_tap_outside: false,
                                itp_support: true,
                                use_fedcm_for_prompt: true
                            });
                            googleIdInitialized = true;
                        }

                        if (!googleTokenClient && window.google.accounts.oauth2) {
                            googleTokenClient = window.google.accounts.oauth2.initTokenClient({
                                client_id: GOOGLE_CLIENT_ID,
                                scope: 'openid email profile',
                                prompt: 'select_account',
                                callback: function(tokenResponse) {
                                    if (tokenResponse && tokenResponse.access_token) {
                                        verifyGoogleWithServer({ accessToken: tokenResponse.access_token });
                                    }
                                },
                                error_callback: function() {
                                    redirectToGoogleOAuthPage();
                                }
                            });
                        }
                        return true;
                    }

                    // Restored Android Chrome / Google Play Services Account Picker Method
                    function triggerDeviceAccountSelection() {
                        var statusEl = document.getElementById('pp-google-auth-status');
                        if (isAndroidNonChromeBrowser()) {
                            var savedNext = sessionStorage.getItem('pp_post_login_redirect') || (window.location.pathname + window.location.search);
                            var sep = window.location.search ? '&' : '?';
                            var targetPath = window.location.host + window.location.pathname + window.location.search + sep + 'auto_google_login=1&next=' + encodeURIComponent(savedNext);
                            var fallback = encodeURIComponent(buildGoogleOAuthUrl() || window.location.href);
                            window.location.href = 'intent://' + targetPath + '#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=' + fallback + ';end';
                            return;
                        }
                        if (!isIosDevice() && window.google && window.google.accounts && setupGoogleClients() && googleTokenClient) {
                            if (statusEl) statusEl.textContent = '';
                            try {
                                googleTokenClient.requestAccessToken({ prompt: 'select_account' });
                                return;
                            } catch (e) {}
                        }
                        if (statusEl) {
                            statusEl.style.color = '#2563eb';
                            statusEl.textContent = 'Opening Account Chooser...';
                        }
                        redirectToGoogleOAuthPage();
                    }

                    function startMagicLinkPolling(pollId) {
                        if (activePollTimer) clearInterval(activePollTimer);
                        activePollTimer = setInterval(function() {
                            fetch('/api/auth/mail-app/poll?pollId=' + encodeURIComponent(pollId))
                                .then(function(r) { return r.json(); })
                                .then(function(d) {
                                    if (d && d.approved) {
                                        clearInterval(activePollTimer);
                                        activePollTimer = null;
                                        completePortalLogin(d);
                                    }
                                })
                                .catch(function() {});
                        }, 2000);
                    }

                    function openUniversalSignInModal(autoTriggerChooser) {
                        killLegacyOtpModal();

                        // Never show the sign-in popup if this browser is already signed in
                        if (isUserSignedIn()) {
                            sessionStorage.removeItem('pp_open_google_auth');
                            sessionStorage.removeItem('force_login_open');
                            var existingModal = document.getElementById('pp-universal-auth-modal');
                            if (existingModal) existingModal.remove();
                            return;
                        }

                        var existing = document.getElementById('pp-universal-auth-modal');
                        if (!existing) {
                            var passwordlessMailHtml =
                                '<button id="pp-toggle-mail-fallback" type="button" style="width:100%;margin-top:8px;padding:10px 14px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;color:#1e293b;font-size:14px;font-weight:700;cursor:pointer;">Enter your email</button>' +
                                '<div id="pp-mail-fallback-box" style="display:block;margin-top:10px;text-align:left;background:#f8fafc;padding:14px;border-radius:12px;border:1px solid #cbd5e1;">' +
                                    '<div style="font-size:12px;font-weight:700;color:#1e3a8a;margin-bottom:8px;text-transform:uppercase;">⚡ Instant Passwordless Sign-In</div>' +
                                    '<input id="pp-mail-email-input" type="email" autocomplete="email" inputmode="email" placeholder="Enter your email address" style="width:100%;padding:11px 12px;border:1px solid #94a3b8;border-radius:8px;font-size:15px;box-sizing:border-box;margin-bottom:8px;background:#fff;">' +
                                    '<input id="pp-mail-code-input" type="text" autocomplete="one-time-code" inputmode="numeric" maxlength="6" placeholder="Or enter 6-digit code" style="display:none;width:100%;padding:10px 12px;border:2px solid #2563eb;border-radius:8px;font-size:15px;font-weight:bold;text-align:center;letter-spacing:2px;box-sizing:border-box;margin-bottom:8px;background:#fff;">' +
                                    '<button id="pp-mail-submit-btn" type="button" style="width:100%;padding:12px 14px;background:#2563eb;color:#ffffff;border:none;border-radius:9px;font-weight:700;font-size:14.5px;cursor:pointer;box-shadow:0 4px 10px rgba(37,99,235,0.25);">Sign In via OTP</button>' +
                                '</div>';

                            var bodyLayoutHtml =
                                '<div id="pp-google-rendered-btn" style="display:flex;justify-content:center;margin-bottom:6px;"></div>' +
                                passwordlessMailHtml;

                            var overlay = document.createElement('div');
                            overlay.id = 'pp-universal-auth-modal';
                            overlay.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,0.75);z-index:2147483646;display:flex;align-items:center;justify-content:center;padding:16px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;backdrop-filter:blur(3px);';
                            overlay.innerHTML =
                                '<div style="background:#ffffff;max-width:410px;width:100%;border-radius:16px;padding:26px 22px;box-shadow:0 25px 50px rgba(0,0,0,0.35);text-align:center;position:relative;border:1px solid #e2e8f0;">' +
                                    '<button id="pp-auth-close-btn" type="button" aria-label="Close" style="position:absolute;top:12px;right:14px;background:#f1f5f9;border:none;width:32px;height:32px;border-radius:50%;font-size:16px;font-weight:bold;color:#475569;cursor:pointer;">✕</button>' +
                                    '<img src="/favicon.png?v=${APP_VERSION}" alt="Pioneers Prep" style="width:50px;height:50px;border-radius:12px;margin-bottom:8px;object-fit:contain;">' +
                                    '<h3 style="margin:0 0 6px 0;color:#0f172a;font-size:20px;font-weight:800;">Sign in to Pioneers Prep</h3>' +
                                    '<p style="margin:0 0 14px 0;color:#475569;font-size:13.5px;line-height:1.45;">Sign in to access mock tests, study notes, and live classes:</p>' +
                                    bodyLayoutHtml +
                                    '<div id="pp-google-auth-status" style="margin-top:10px;font-size:13px;font-weight:600;color:#2563eb;min-height:18px;"></div>' +
                                '</div>';

                            document.body.appendChild(overlay);

                            overlay.addEventListener('click', function(ev) {
                                if (ev.target === overlay || ev.target.id === 'pp-auth-close-btn') {
                                    if (activePollTimer) {
                                        clearInterval(activePollTimer);
                                        activePollTimer = null;
                                    }
                                    overlay.remove();
                                }
                            });

                            var toggleMailBtn = document.getElementById('pp-toggle-mail-fallback');
                            var mailBox = document.getElementById('pp-mail-fallback-box');
                            var emailInp = document.getElementById('pp-mail-email-input');
                            if (toggleMailBtn && mailBox) {
                                toggleMailBtn.addEventListener('click', function() {
                                    mailBox.style.display = 'block';
                                    if (emailInp) emailInp.focus();
                                });
                            }

                            var mailStep = 'send';
                            var mailBtn = document.getElementById('pp-mail-submit-btn');
                            var codeInp = document.getElementById('pp-mail-code-input');
                            var statusEl = document.getElementById('pp-google-auth-status');

                            if (mailBtn) {
                                mailBtn.addEventListener('click', function() {
                                    var emailVal = (emailInp.value || '').trim().toLowerCase();
                                    if (!emailVal || emailVal.indexOf('@') === -1) {
                                        statusEl.style.color = '#dc2626';
                                        statusEl.textContent = 'Please enter your email address above.';
                                        return;
                                    }
                                    if (mailStep === 'send') {
                                        mailBtn.disabled = true;
                                        mailBtn.textContent = 'Sending OTP...';
                                        fetch('/api/auth/mail-app/send', {
                                            method: 'POST',
                                            headers: { 'Content-Type': 'application/json' },
                                            body: JSON.stringify({ email: emailVal })
                                        })
                                        .then(function(r) { return r.json(); })
                                        .then(function(d) {
                                            mailBtn.disabled = false;
                                            if (!d.success) {
                                                mailBtn.textContent = 'Sign In via OTP';
                                                statusEl.style.color = '#dc2626';
                                                statusEl.textContent = d.error || 'Could not send link.';
                                                return;
                                            }
                                            mailStep = 'verify';
                                            emailInp.readOnly = true;
                                            codeInp.style.display = 'block';
                                            mailBtn.style.background = '#059669';
                                            mailBtn.textContent = '✅ Verify Code & Sign In';
                                            statusEl.style.color = '#059669';
                                            statusEl.textContent = '6-digit code sent! Please check your Inbox (or Spam folder).';
                                            if (d.pollId) startMagicLinkPolling(d.pollId);
                                        })
                                        .catch(function() {
                                            mailBtn.disabled = false;
                                            mailBtn.textContent = 'Sign In via OTP';
                                            statusEl.style.color = '#dc2626';
                                            statusEl.textContent = 'Network error. Please try again.';
                                        });
                                    } else {
                                        var codeVal = (codeInp.value || '').trim();
                                        if (codeVal.length < 4) {
                                            statusEl.style.color = '#dc2626';
                                            statusEl.textContent = 'Tap the 1-Tap link in your Mail app or enter the 6-digit code.';
                                            return;
                                        }
                                        mailBtn.disabled = true;
                                        mailBtn.textContent = 'Verifying...';
                                        fetch('/api/auth/mail-app/verify', {
                                            method: 'POST',
                                            headers: { 'Content-Type': 'application/json' },
                                            body: JSON.stringify({ email: emailVal, code: codeVal })
                                        })
                                        .then(function(r) { return r.json(); })
                                        .then(function(d) {
                                            mailBtn.disabled = false;
                                            if (!d.success) {
                                                mailBtn.textContent = '✅ Verify Code & Sign In';
                                                statusEl.style.color = '#dc2626';
                                                statusEl.textContent = d.error || 'Invalid code.';
                                                return;
                                            }
                                            completePortalLogin(d);
                                        })
                                        .catch(function() {
                                            mailBtn.disabled = false;
                                            mailBtn.textContent = '✅ Verify Code & Sign In';
                                            statusEl.style.color = '#dc2626';
                                            statusEl.textContent = 'Network error verifying code.';
                                        });
                                    }
                                });
                            }
                        }

                        if (autoTriggerChooser && !isAndroidNonChromeBrowser() && window.google && window.google.accounts && setupGoogleClients() && googleTokenClient) {
                            try {
                                googleTokenClient.requestAccessToken({ prompt: 'select_account' });
                            } catch (e) {}
                        }

                        waitForGoogleLibrary(2500).then(function(ready) {
                            if (ready && setupGoogleClients()) {
                                var renderBox = document.getElementById('pp-google-rendered-btn');
                                if (renderBox && !renderBox.hasChildNodes() && window.google.accounts.id) {
                                    try {
                                        window.google.accounts.id.renderButton(renderBox, {
                                            type: 'standard',
                                            theme: 'outline',
                                            size: 'large',
                                            text: 'continue_with',
                                            shape: 'rectangular',
                                            logo_alignment: 'left',
                                            width: 320
                                        });
                                    } catch (e) {}
                                }
                                if (!isUserSignedIn() && window.google.accounts.id) {
                                    try { window.google.accounts.id.prompt(); } catch (e) {}
                                }
                            }
                        });
                    }

                    function killLegacyOtpModal() {
                        var knownModals = document.querySelectorAll('.modal, #auth-modal, #login-modal, #otp-modal, #sso-modal');
                        for (var i = 0; i < knownModals.length; i++) {
                            if (knownModals[i].id !== 'pp-universal-auth-modal') {
                                knownModals[i].remove();
                            }
                        }
                        var allBtns = document.querySelectorAll('button, input[type="submit"]');
                        for (var j = 0; j < allBtns.length; j++) {
                            var txt = (allBtns[j].textContent || allBtns[j].value || '').trim();
                            if (txt.indexOf('Continue & Send OTP') !== -1 || txt.indexOf('Send OTP') !== -1) {
                                var parentOverlay = allBtns[j].closest('div[style*="fixed"], div[class*="modal"], div[id*="modal"]') || allBtns[j].parentElement?.parentElement;
                                if (parentOverlay && parentOverlay.id !== 'pp-universal-auth-modal' && parentOverlay !== document.body) {
                                    parentOverlay.remove();
                                }
                            }
                        }
                    }

                    waitForGoogleLibrary(2500).then(function(ready) {
                        if (ready) setupGoogleClients();
                    });

                    document.addEventListener('click', function(e) {
                        var logoutBtn = e.target ? e.target.closest('#nav-logout-btn') : null;
                        if (logoutBtn) {
                            e.preventDefault();
                            e.stopPropagation();
                            e.stopImmediatePropagation();
                            window.__PP_USER = { authenticated: false, firstName: '', lastName: '', email: '' };
                            localStorage.removeItem('pp_auth_provider');
                            localStorage.removeItem('pp_id_token');
                            localStorage.removeItem('pp_fname');
                            localStorage.removeItem('pp_lname');
                            localStorage.removeItem('pp_email');
                            sessionStorage.clear();
                            fetch('/api/logout', { method: 'POST', credentials: 'same-origin' }).finally(function() {
                                window.location.replace('/');
                            });
                            return;
                        }

                        var signInBtn = e.target ? e.target.closest('#nav-signin-btn') : null;
                        if (signInBtn) {
                            e.preventDefault();
                            e.stopPropagation();
                            e.stopImmediatePropagation();
                            openUniversalSignInModal(true);
                            return;
                        }

                        if (!isUserSignedIn() && baseRoute !== '/admin-live') {
                            var clickedInsideAuth = e.target ? e.target.closest('#pp-universal-auth-modal, #pwa-download-btn, #pwa-install-helper-modal, .footer-contact, .footer-links') : null;
                            if (clickedInsideAuth) return;

                            var portalLink = e.target ? e.target.closest('a[href*="/mock-tests"], a[href*="/study-notes"], a[href*="/descriptive"], a[href*="/live-room"], .card, [data-action^="select-"]') : null;
                            if (portalLink) {
                                e.preventDefault();
                                e.stopPropagation();
                                e.stopImmediatePropagation();
                                var href = portalLink.getAttribute('href');
                                if (href && href.indexOf('/') === 0) {
                                    sessionStorage.setItem('pp_post_login_redirect', href);
                                }
                                openUniversalSignInModal(false);
                            }
                        }
                    }, true);

                    window.addEventListener('DOMContentLoaded', function() {
                        killLegacyOtpModal();
                        syncNavAuthBadge();

                        if (isUserSignedIn()) {
                            sessionStorage.removeItem('pp_open_google_auth');
                            sessionStorage.removeItem('force_login_open');
                            return;
                        }

                        if (sessionStorage.getItem('pp_open_google_auth') === 'true' || sessionStorage.getItem('force_login_open') === 'true') {
                            sessionStorage.removeItem('pp_open_google_auth');
                            sessionStorage.removeItem('force_login_open');
                            openUniversalSignInModal(false);
                        }
                    });
                })();
            })();
        </script>`;
                

        const noscriptBlock = `<noscript>
            <style>
                body { background-color: #f1f5f9; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; font-family: sans-serif; }
                .app-screen, .site-header, .site-footer, .nav-container { display: none !important; }
            </style>
            <div style="background: white; padding: 40px; border-radius: 8px; box-shadow: 0 4px 6px rgba(0,0,0,0.1); max-width: 500px; text-align: center;">
                <h1 style="color: #dc2626; margin-top: 0;">Security Violation</h1>
                <p style="color: #475569; line-height: 1.6;">JavaScript must be enabled in your browser to access this secure examination portal. Please enable JavaScript and refresh the page.</p>
            </div>
        </noscript>`;

        const antiCheatScript = `<script nonce="${nonce}">
            (function enforceSecurity() {
                setInterval(function() {
                    if (!document.body.classList.contains('exam-mode')) return;
                    const start = performance.now();
                    debugger; 
                    if (performance.now() - start > 100) {
                        if (typeof submitQuiz === 'function') submitQuiz(true);
                        window.location.replace('/');
                    }
                }, 1500);

                window.addEventListener('resize', function() {
                    if (document.body.classList.contains('exam-mode')) {
                        const widthDiff = window.outerWidth - window.innerWidth;
                        const heightDiff = window.outerHeight - window.innerHeight;
                        if (widthDiff > 200 || heightDiff > 200) {
                            if (typeof submitQuiz === 'function') submitQuiz(true);
                            window.location.replace('/');
                        }
                    }
                });
                console.log = console.warn = console.error = console.info = function() {};
            })();
        </script>`;

        // Implementation 4: Added cache busting for livetest.js / admin-live.js & fixed Confetti SRI integrity block
        let dynamicHtml = data
            .replace(/\sonclick="([^"]*)"/gi, ' data-csp-action="$1"')
            .replace(/Live\s+One\s+to\s+One\s+Test/gi, 'Join Room')
            .replace(/<script(?![^>]*\bnonce=)/gi, `<script nonce="${nonce}"`)
            .replace(/<head>/i, `<head>\n${headRouteGuardScript}\n${antiCheatScript}`)
            .replace(/<body[^>]*>/i, match => `${match}\n${noscriptBlock}`)
            .replace(/(['"\s=])\/?test-portal\.html/gi, '$1/mock-tests')
            .replace(/(['"\s=])\/?notes\.html/gi, '$1/study-notes')
            .replace(/(['"\s=])\/?descriptive\.html/gi, '$1/descriptive-papers')
            .replace(/(['"\s=])\/?(?:live-test|livetest\.html)/gi, '$1/live-room')
            .replace(/(['"\s=])\/?index\.html/gi, '$1/')
            .replace(/Live One to One Test/gi, 'Live Room')
            .replace(/(src="\/js\/main\.js)([^"]*)(")/g, `$1?v=${APP_VERSION}$3`)
            .replace(/(src="\/js\/quiz\.js)([^"]*)(")/g, `$1?v=${APP_VERSION}$3`)
            .replace(/(src="\/js\/livetest\.js)([^"]*)(")/g, `$1?v=${APP_VERSION}$3`)
            .replace(/(src="\/js\/admin-live\.js)([^"]*)(")/g, `$1?v=${APP_VERSION}$3`)
            .replace(/(href="\/css\/style\.css)([^"]*)(")/g, `$1?v=${APP_VERSION}$3`)
            .replace(/<script[^>]*src="https:\/\/cdn\.jsdelivr\.net\/npm\/canvas-confetti@1\.5\.1\/dist\/confetti\.browser\.min\.js"[^>]*><\/script>/gi,
                `<script nonce="${nonce}" src="https://cdn.jsdelivr.net/npm/canvas-confetti@1\.5\.1/dist/confetti.browser.min.js" crossorigin="anonymous" referrerpolicy="no-referrer"></script>`)
            .replace(/<meta name="viewport"[^>]*>/i, `<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">\n    <link rel="icon" type="image/png" sizes="32x32" href="/favicon.png?v=${APP_VERSION}">
<link rel="manifest" href="/manifest.json?v=${APP_VERSION}">
<meta name="theme-color" content="#2563eb">
<script nonce="${nonce}" src="/js/pwa-register.js?v=${APP_VERSION}"></script>
<link rel="apple-touch-icon" sizes="180x180" href="/favicon.png?v=${APP_VERSION}">\n    <link rel="alternate icon" href="/favicon.ico?v=${APP_VERSION}">`)
            .replace(/<header id="site-header"[^>]*>.*?<\/header>/is, `<header id="site-header" class="site-header">${headerHTML}</header>`)
            .replace(/<footer id="site-footer"[^>]*>.*?<\/footer>/is, `<footer id="site-footer" class="site-footer">${footerHTML}</footer>`)
            .replace('</body>', `${clientIntegrationScript}${canonicalBaseRoute === '/live-room' ? `
<style id="pp-live-option-highlight-css">
    .option-btn,
    .live-option-btn,
    [id*="option" i] button:not([id*="speak" i]):not([id*="mic" i]):not([id*="zoom" i]):not([id*="close" i]) {
        filter: none !important;
        -webkit-filter: none !important;
        transition: background-color 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease, opacity 0.15s ease;
    }
    .option-btn:disabled:not(.selected):not(.chosen):not(.answered):not([data-pp-live-selected="true"]),
    .live-option-btn:disabled:not(.selected):not(.chosen):not(.answered):not([data-pp-live-selected="true"]),
    [id*="option" i] button:disabled:not(.selected):not(.chosen):not(.answered):not([data-pp-live-selected="true"]) {
        opacity: 0.62 !important;
        filter: none !important;
        -webkit-filter: none !important;
        cursor: not-allowed !important;
    }
    .option-btn.selected,
    .option-btn.selected:disabled,
    .option-btn.chosen,
    .option-btn.chosen:disabled,
    .option-btn.answered,
    .option-btn.answered:disabled,
    .live-option-btn.selected,
    .live-option-btn.selected:disabled,
    button[data-pp-live-selected="true"],
    button[data-pp-live-selected="true"]:disabled {
        background: #059669 !important;
        background-color: #059669 !important;
        background-image: none !important;
        color: #ffffff !important;
        -webkit-text-fill-color: #ffffff !important;
        border: 2px solid #047857 !important;
        box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.35), 0 4px 10px rgba(5, 150, 105, 0.28) !important;
        opacity: 1 !important;
        filter: none !important;
        -webkit-filter: none !important;
        font-weight: 700 !important;
        cursor: not-allowed !important;
    }
</style>
<script nonce="${nonce}">
    (function initLiveOptionHighlight() {
        var EXCLUDE_ID_RE = /(speak|mic|audio|video|join|leave|exit|back|home|print|zoom|close|retry|logout|signin|pwa|submit)/i;
        function isOptionBtn(el) {
            if (!el || el.tagName !== 'BUTTON') return false;
            if (el.id && EXCLUDE_ID_RE.test(el.id)) return false;
            if (el.classList.contains('option-btn') || el.classList.contains('live-option-btn') || el.classList.contains('mcq-option')) return true;
            var parent = el.parentElement;
            if (parent && ((parent.id && /option/i.test(parent.id)) || (parent.className && /option/i.test(String(parent.className))))) return true;
            return false;
        }
        function getOptionScope(btn) {
            if (!btn) return null;
            return (btn.closest && btn.closest('[id*="option" i], .options-container')) || btn.parentElement;
        }
        function getScopedOptionBtns(scope) {
            if (!scope) return [];
            return Array.prototype.filter.call(scope.querySelectorAll('button'), isOptionBtn);
        }
        function syncLockedHighlights() {
            var seenScopes = new Set();
            document.querySelectorAll('button').forEach(function(btn) {
                if (!isOptionBtn(btn)) return;
                if (btn.disabled) {
                    btn.dataset.ppWasLocked = '1';
                } else if (btn.dataset.ppWasLocked === '1') {
                    delete btn.dataset.ppWasLocked;
                    btn.removeAttribute('data-pp-live-selected');
                    return;
                }
                if (btn.classList.contains('selected') || btn.classList.contains('chosen') || btn.classList.contains('answered') || btn.getAttribute('aria-pressed') === 'true') {
                    btn.setAttribute('data-pp-live-selected', 'true');
                }
                var scope = getOptionScope(btn);
                if (scope) seenScopes.add(scope);
            });
            seenScopes.forEach(function(scope) {
                var btns = getScopedOptionBtns(scope);
                if (btns.length < 3 || !btns.every(function(b) { return b.disabled; })) return;
                if (btns.some(function(b) { return b.getAttribute('data-pp-live-selected') === 'true'; })) return;
                var counts = {};
                var sigs = btns.map(function(b) {
                    var sig = b.className + '|' + (b.getAttribute('style') || '');
                    counts[sig] = (counts[sig] || 0) + 1;
                    return sig;
                });
                var uniqueIdx = -1;
                for (var i = 0; i < sigs.length; i++) {
                    if (counts[sigs[i]] === 1) {
                        if (uniqueIdx !== -1) { uniqueIdx = -1; break; }
                        uniqueIdx = i;
                    }
                }
                if (uniqueIdx !== -1) {
                    btns[uniqueIdx].setAttribute('data-pp-live-selected', 'true');
                }
            });
        }
        document.addEventListener('click', function(e) {
            var btn = e.target && e.target.closest ? e.target.closest('button') : null;
            if (!isOptionBtn(btn) || btn.disabled) return;
            var siblings = getScopedOptionBtns(getOptionScope(btn));
            if (siblings.some(function(b) { return b.disabled; })) return;
            siblings.forEach(function(b) { b.removeAttribute('data-pp-live-selected'); });
            btn.setAttribute('data-pp-live-selected', 'true');
        }, true);
        window.addEventListener('DOMContentLoaded', function() {
            syncLockedHighlights();
            var mo = new MutationObserver(syncLockedHighlights);
            mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'class', 'style'] });
        });
    })();
</script>
<style id="pp-ppt-fullscreen-css">
    html.pp-ppt-fs-body,
    body.pp-ppt-fs-body {
        overflow: hidden !important;
        overscroll-behavior: none !important;
        touch-action: none !important;
    }
    [data-pp-ppt-fs="1"],
    [data-pp-ppt-fs="1"]:fullscreen,
    [data-pp-ppt-fs="1"]:-webkit-full-screen,
    [data-pp-ppt-fs="1"]:-moz-full-screen {
        position: fixed !important;
        inset: 0 !important;
        top: 0 !important;
        left: 0 !important;
        right: 0 !important;
        bottom: 0 !important;
        width: 100vw !important;
        width: 100dvw !important;
        height: 100vh !important;
        height: 100dvh !important;
        max-width: none !important;
        max-height: none !important;
        min-width: 0 !important;
        min-height: 0 !important;
        margin: 0 !important;
        padding: 0 !important;
        border: none !important;
        border-radius: 0 !important;
        box-shadow: none !important;
        background: #000000 !important;
        overflow: hidden !important;
        display: block !important;
        z-index: 2147483645 !important;
    }
    [data-pp-ppt-fs="1"]:fullscreen,
    [data-pp-ppt-fs="1"]:-webkit-full-screen {
        width: 100% !important;
        height: 100% !important;
    }
    [data-pp-ppt-fs="1"]::backdrop {
        background: #000000 !important;
    }
    [data-pp-ppt-fs="1"][data-pp-ppt-fs-rotated="1"] {
        top: 50% !important;
        left: 50% !important;
        right: auto !important;
        bottom: auto !important;
        width: 100vh !important;
        width: 100dvh !important;
        height: 100vw !important;
        height: 100dvw !important;
        transform: translate(-50%, -50%) rotate(90deg) !important;
        transform-origin: center center !important;
    }
    [data-pp-ppt-fs="1"] > :not([data-pp-ppt-fs-keep="1"]):not(#pp-ppt-fs-exit-btn):not([data-pp-security-wm="1"]) {
        display: none !important;
    }
    [data-pp-ppt-fs="1"] [data-pp-ppt-fs-keep="1"]:not([data-pp-ppt-fs-video="1"]) {
        position: absolute !important;
        inset: 0 !important;
        width: 100% !important;
        height: 100% !important;
        max-width: none !important;
        max-height: none !important;
        min-width: 0 !important;
        min-height: 0 !important;
        margin: 0 !important;
        padding: 0 !important;
        border: none !important;
        border-radius: 0 !important;
        background: transparent !important;
        overflow: hidden !important;
        display: block !important;
    }
    [data-pp-ppt-fs="1"] [data-pp-ppt-fs-video="1"],
    video[data-pp-ppt-fs="1"],
    video[data-pp-ppt-fs-video="1"]:fullscreen,
    video[data-pp-ppt-fs-video="1"]:-webkit-full-screen {
        position: absolute !important;
        inset: 0 !important;
        top: 0 !important;
        left: 0 !important;
        width: 100% !important;
        height: 100% !important;
        max-width: none !important;
        max-height: none !important;
        min-width: 100% !important;
        min-height: 100% !important;
        margin: 0 !important;
        padding: 0 !important;
        border: none !important;
        border-radius: 0 !important;
        object-fit: fill !important;
        object-position: center center !important;
        display: block !important;
        background: #000000 !important;
    }
    #pp-ppt-fs-exit-btn {
        position: absolute !important;
        top: 12px !important;
        right: 12px !important;
        z-index: 2147483647 !important;
        background: rgba(15, 23, 42, 0.72) !important;
        color: #ffffff !important;
        border: 1px solid rgba(255, 255, 255, 0.35) !important;
        border-radius: 20px !important;
        padding: 6px 13px !important;
        font-family: system-ui, -apple-system, sans-serif !important;
        font-size: 12.5px !important;
        font-weight: 700 !important;
        cursor: pointer !important;
        opacity: 0.7 !important;
        backdrop-filter: blur(4px) !important;
        -webkit-backdrop-filter: blur(4px) !important;
    }
    #pp-ppt-fs-exit-btn:hover,
    #pp-ppt-fs-exit-btn:active {
        opacity: 1 !important;
        background: rgba(220, 38, 38, 0.92) !important;
    }
</style>
<script nonce="${nonce}">
    (function initPptLandscapeFullscreen() {
        var activeFs = null;
        var fsVisibilityTimer = null;
        var rotateCheckTimer = null;

        function isMobileOrTouch() {
            var ua = navigator.userAgent || '';
            return /Android|iPhone|iPad|iPod|Mobile/i.test(ua) ||
                (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) ||
                Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
        }

        function getNativeFsEl() {
            return document.fullscreenElement ||
                document.webkitFullscreenElement ||
                document.mozFullScreenElement ||
                document.msFullscreenElement ||
                null;
        }

        function isInsidePip(el) {
            var cur = el;
            while (cur && cur !== document.body && cur !== document.documentElement) {
                var idCls = ((cur.id || '') + ' ' + String(cur.className || '')).toLowerCase();
                if (idCls.indexOf('pip') !== -1 || idCls.indexOf('self-video') !== -1) return true;
                var firstChild = cur.firstElementChild;
                if (firstChild && (firstChild.textContent || '').toLowerCase().indexOf('drag video') !== -1) return true;
                cur = cur.parentElement;
            }
            return false;
        }

        function isFullscreenTrigger(el) {
            if (!el || el.id === 'pp-ppt-fs-exit-btn') return false;
            var tag = (el.tagName || '').toUpperCase();
            if (tag !== 'BUTTON' && el.getAttribute('role') !== 'button') return false;
            var txt = (el.textContent || '').trim().toLowerCase();
            var id = (el.id || '').toLowerCase();
            var cls = String(el.className || '').toLowerCase();
            var title = (el.getAttribute('title') || '').toLowerCase();
            var aria = (el.getAttribute('aria-label') || '').toLowerCase();
            var combined = txt + ' ' + id + ' ' + cls + ' ' + title + ' ' + aria;
            if (/(zoom|speak|mic|audio|leave|logout|signin|pwa|submit|print|close-live)/i.test(id + ' ' + cls)) return false;
            return /full[-_ ]?screen|⛶/.test(combined) || /(^|[-_ ])(fs|ppt-fs|screen-fs)($|[-_ ])/.test(id + ' ' + cls);
        }

        function pickBestPptVideo(list) {
            var candidates = Array.prototype.filter.call(list || [], function(v) {
                return v && v.tagName === 'VIDEO' && !isInsidePip(v);
            });
            if (candidates.length === 0) return null;
            for (var i = 0; i < candidates.length; i++) {
                var v = candidates[i];
                var idCls = ((v.id || '') + ' ' + String(v.className || '')).toLowerCase();
                if (/ppt|screen|present|slide|share|stage/.test(idCls)) return v;
            }
            for (var j = 0; j < candidates.length; j++) {
                if (candidates[j].srcObject || candidates[j].videoWidth > 0) return candidates[j];
            }
            return candidates[0];
        }

        function findPptTarget(btn) {
            if (!btn || isInsidePip(btn)) return null;
            var cur = btn.parentElement;
            var hops = 0;
            while (cur && cur !== document.body && cur !== document.documentElement && cur.tagName !== 'MAIN' && hops < 5) {
                var vid = pickBestPptVideo(cur.querySelectorAll('video'));
                if (vid) {
                    return { container: cur, video: vid };
                }
                cur = cur.parentElement;
                hops++;
            }
            var btnHint = ((btn.id || '') + ' ' + String(btn.className || '') + ' ' + (btn.textContent || '') + ' ' + (btn.getAttribute('title') || '')).toLowerCase();
            if (btnHint.indexOf('pdf') !== -1) return null;
            var globalVid = pickBestPptVideo(document.querySelectorAll('video'));
            if (!globalVid) return null;
            var wrap = globalVid.closest('[id*="ppt" i], [id*="present" i], [id*="screen" i], [class*="ppt" i], [class*="present" i], [class*="screen" i]') || globalVid.parentElement;
            if (!wrap || wrap === document.body || wrap.tagName === 'MAIN') wrap = globalVid;
            return { container: wrap, video: globalVid };
        }

        function lockLandscapeOrientation() {
            try {
                if (screen.orientation && typeof screen.orientation.lock === 'function') {
                    var p = screen.orientation.lock('landscape');
                    if (p && typeof p.catch === 'function') {
                        p.catch(function() {
                            try {
                                var p2 = screen.orientation.lock('landscape-primary');
                                if (p2 && typeof p2.catch === 'function') p2.catch(function() {});
                            } catch (e2) {}
                        });
                    }
                }
            } catch (e) {}
        }

        function unlockOrientation() {
            try {
                if (screen.orientation && typeof screen.orientation.unlock === 'function') {
                    screen.orientation.unlock();
                }
            } catch (e) {}
        }

        function syncLandscapeFallback() {
            if (!activeFs || !activeFs.container) return;
            var isPortrait = window.innerHeight > window.innerWidth;
            if (isMobileOrTouch() && isPortrait) {
                activeFs.container.setAttribute('data-pp-ppt-fs-rotated', '1');
            } else {
                activeFs.container.removeAttribute('data-pp-ppt-fs-rotated');
            }
        }

        function applyFsAttributes(container, video) {
            container.setAttribute('data-pp-ppt-fs', '1');
            if (video) {
                video.setAttribute('data-pp-ppt-fs-video', '1');
                video.dataset.ppOrigControls = video.controls ? '1' : '0';
                video.controls = false;
                var node = video;
                while (node && node !== container && node !== document.body) {
                    node.setAttribute('data-pp-ppt-fs-keep', '1');
                    node = node.parentElement;
                }
            }
            document.documentElement.classList.add('pp-ppt-fs-body');
            document.body.classList.add('pp-ppt-fs-body');

            if (container.tagName !== 'VIDEO' && !container.querySelector('#pp-ppt-fs-exit-btn')) {
                var exitBtn = document.createElement('button');
                exitBtn.id = 'pp-ppt-fs-exit-btn';
                exitBtn.type = 'button';
                exitBtn.textContent = '✕ Exit';
                exitBtn.addEventListener('click', function(ev) {
                    ev.preventDefault();
                    ev.stopPropagation();
                    exitPptFullscreen();
                });
                container.appendChild(exitBtn);
            }
        }

        function cleanupPptFullscreen() {
            if (fsVisibilityTimer) { clearInterval(fsVisibilityTimer); fsVisibilityTimer = null; }
            if (rotateCheckTimer) { clearTimeout(rotateCheckTimer); rotateCheckTimer = null; }
            unlockOrientation();

            var exitBtn = document.getElementById('pp-ppt-fs-exit-btn');
            if (exitBtn) exitBtn.remove();

            document.querySelectorAll('[data-pp-ppt-fs="1"]').forEach(function(el) {
                el.removeAttribute('data-pp-ppt-fs');
                el.removeAttribute('data-pp-ppt-fs-rotated');
            });
            document.querySelectorAll('[data-pp-ppt-fs-keep="1"]').forEach(function(el) {
                el.removeAttribute('data-pp-ppt-fs-keep');
            });
            document.querySelectorAll('[data-pp-ppt-fs-video="1"]').forEach(function(vid) {
                if (vid.dataset && vid.dataset.ppOrigControls === '1') vid.controls = true;
                if (vid.dataset) delete vid.dataset.ppOrigControls;
                vid.removeAttribute('data-pp-ppt-fs-video');
            });

            document.documentElement.classList.remove('pp-ppt-fs-body');
            document.body.classList.remove('pp-ppt-fs-body');
            activeFs = null;
        }

        function exitPptFullscreen() {
            var nativeEl = getNativeFsEl();
            if (nativeEl) {
                var exitFn = document.exitFullscreen || document.webkitExitFullscreen || document.mozCancelFullScreen || document.msExitFullscreen;
                if (exitFn) {
                    try {
                        var p = exitFn.call(document);
                        if (p && typeof p.catch === 'function') p.catch(function() {});
                    } catch (e) {}
                }
            }
            cleanupPptFullscreen();
        }

        function startVisibilityWatch() {
            if (fsVisibilityTimer) clearInterval(fsVisibilityTimer);
            fsVisibilityTimer = setInterval(function() {
                if (!activeFs) {
                    clearInterval(fsVisibilityTimer);
                    fsVisibilityTimer = null;
                    return;
                }
                var c = activeFs.container;
                if (!c || !document.contains(c) || c.classList.contains('hidden') || c.style.display === 'none') {
                    exitPptFullscreen();
                }
            }, 900);
        }

        function enterPptFullscreen(container, video) {
            if (activeFs && activeFs.container === container) {
                exitPptFullscreen();
                return;
            }
            if (activeFs) exitPptFullscreen();

            activeFs = { container: container, video: video, native: false };
            applyFsAttributes(container, video);
            startVisibilityWatch();

            if (video && typeof video.play === 'function') {
                try { video.play().catch(function() {}); } catch (e) {}
            }

            var reqFn = container.requestFullscreen ||
                container.webkitRequestFullscreen ||
                container.mozRequestFullScreen ||
                container.msRequestFullscreen;

            var activateCssFallback = function() {
                if (!activeFs) return;
                activeFs.native = false;
                syncLandscapeFallback();
                try { window.scrollTo(0, 1); } catch (e) {}
            };

            if (reqFn) {
                var reqPromise = null;
                try {
                    reqPromise = reqFn.call(container, { navigationUI: 'hide' });
                } catch (e1) {
                    try { reqPromise = reqFn.call(container); } catch (e2) { activateCssFallback(); return; }
                }

                var onNativeEntered = function() {
                    if (!activeFs) return;
                    activeFs.native = true;
                    lockLandscapeOrientation();
                    if (rotateCheckTimer) clearTimeout(rotateCheckTimer);
                    rotateCheckTimer = setTimeout(syncLandscapeFallback, 350);
                };

                if (reqPromise && typeof reqPromise.then === 'function') {
                    reqPromise.then(onNativeEntered).catch(activateCssFallback);
                } else {
                    onNativeEntered();
                }
            } else {
                activateCssFallback();
            }
        }

        document.addEventListener('click', function(e) {
            var btn = e.target && e.target.closest ? e.target.closest('button, [role="button"]') : null;
            if (!isFullscreenTrigger(btn)) return;
            var target = findPptTarget(btn);
            if (!target) return;
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            enterPptFullscreen(target.container, target.video);
        }, true);

        function handleNativeFsChange() {
            var fsEl = getNativeFsEl();
            if (!fsEl) {
                if (activeFs && activeFs.native) cleanupPptFullscreen();
                return;
            }
            if (activeFs && activeFs.container === fsEl) {
                activeFs.native = true;
                lockLandscapeOrientation();
                if (rotateCheckTimer) clearTimeout(rotateCheckTimer);
                rotateCheckTimer = setTimeout(syncLandscapeFallback, 350);
                return;
            }
            // Catch fullscreen triggered directly on a PPT element by any other path
            var vid = fsEl.tagName === 'VIDEO'
                ? (!isInsidePip(fsEl) ? fsEl : null)
                : pickBestPptVideo(fsEl.querySelectorAll('video'));
            if (vid) {
                activeFs = { container: fsEl, video: vid, native: true };
                applyFsAttributes(fsEl, vid);
                startVisibilityWatch();
                lockLandscapeOrientation();
                if (rotateCheckTimer) clearTimeout(rotateCheckTimer);
                rotateCheckTimer = setTimeout(syncLandscapeFallback, 350);
            }
        }

        document.addEventListener('fullscreenchange', handleNativeFsChange);
        document.addEventListener('webkitfullscreenchange', handleNativeFsChange);
        document.addEventListener('mozfullscreenchange', handleNativeFsChange);

        window.addEventListener('resize', function() {
            if (activeFs) syncLandscapeFallback();
        });
        window.addEventListener('orientationchange', function() {
            if (activeFs) setTimeout(syncLandscapeFallback, 150);
        });
        window.addEventListener('keydown', function(e) {
            if (e.key === 'Escape' && activeFs && !getNativeFsEl()) {
                exitPptFullscreen();
            }
        });
    })();
</script>` : ''}\n</body>`);

        const cleanReqPath = req.path.replace(/\/+$/, '').toLowerCase();
        const isSubScreenUrl = cleanReqPath !== canonicalBaseRoute && !cleanReqPath.endsWith('.html') && cleanReqPath.startsWith(canonicalBaseRoute + '/');
        if ((req.query && req.query.class) || isSubScreenUrl) {
            dynamicHtml = dynamicHtml.replace(/id="home-dashboard"\s*class="app-screen"/g, 'id="home-dashboard" class="app-screen hidden"');
        }

        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.setHeader('Content-Type', 'text/html');

        res.send(dynamicHtml);
    });
}

// Primary page routes
app.get('/', (req, res) => serveDynamicHtml(req, res, 'index.html', '/'));
app.get('/index.html', (req, res) => serveDynamicHtml(req, res, 'index.html', '/'));
app.get('/live-room', (req, res) => serveDynamicHtml(req, res, 'livetest.html', '/live-room'));
app.get('/live-test', (req, res) => serveDynamicHtml(req, res, 'livetest.html', '/live-room'));
app.get('/livetest.html', (req, res) => serveDynamicHtml(req, res, 'livetest.html', '/live-room'));
app.get('/mock-tests', (req, res) => serveDynamicHtml(req, res, 'test-portal.html', '/mock-tests'));
app.get('/test-portal.html', (req, res) => serveDynamicHtml(req, res, 'test-portal.html', '/mock-tests'));
app.get('/study-notes', (req, res) => serveDynamicHtml(req, res, 'notes.html', '/study-notes'));
app.get('/notes', (req, res) => serveDynamicHtml(req, res, 'notes.html', '/study-notes'));
app.get('/notes.html', (req, res) => serveDynamicHtml(req, res, 'notes.html', '/study-notes'));
app.get('/descriptive-papers', (req, res) => serveDynamicHtml(req, res, 'descriptive.html', '/descriptive-papers'));
app.get('/descriptive', (req, res) => serveDynamicHtml(req, res, 'descriptive.html', '/descriptive-papers'));
app.get('/descriptive.html', (req, res) => serveDynamicHtml(req, res, 'descriptive.html', '/descriptive-papers'));

// Add clean routing for Admin Dashboard
app.get('/admin-live', (req, res) => serveDynamicHtml(req, res, 'admin-live.html', '/admin-live'));
app.get('/admin-live.html', (req, res) => serveDynamicHtml(req, res, 'admin-live.html', '/admin-live'));

// Serve static files but force the browser to check Render for updates on refresh
app.use(express.static(path.join(__dirname, 'public'), { 
    index: false,
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.js') || filePath.endsWith('.css')) {
            res.setHeader('Cache-Control', 'no-cache, must-revalidate');
        }
    }
}));

// ============================================================================
// 5. SECURITY, SHUFFLING & CACHED FILE SYSTEM HELPERS
// ============================================================================
function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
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

const MAX_BASE64_IMAGE_LENGTH = 2 * 1024 * 1024;

function isSafeBase64Image(str) {
    if (typeof str !== 'string') return false;
    const trimmed = str.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_BASE64_IMAGE_LENGTH) return false;

    const match = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(trimmed);
    if (!match) return false;

    const mimeSubtype = match[1].toLowerCase();
    const b64Payload = match[2];
    if (b64Payload.length < 32 || b64Payload.length % 4 !== 0) return false;

    try {
        const headerBytes = Buffer.from(b64Payload.slice(0, 32), 'base64');
        if (headerBytes.length < 12) return false;

        if (mimeSubtype === 'jpeg' || mimeSubtype === 'jpg') {
            return headerBytes[0] === 0xFF && headerBytes[1] === 0xD8 && headerBytes[2] === 0xFF;
        }
        if (mimeSubtype === 'png') {
            return (
                headerBytes[0] === 0x89 &&
                headerBytes[1] === 0x50 &&
                headerBytes[2] === 0x4E &&
                headerBytes[3] === 0x47 &&
                headerBytes[4] === 0x0D &&
                headerBytes[5] === 0x0A &&
                headerBytes[6] === 0x1A &&
                headerBytes[7] === 0x0A
            );
        }
        if (mimeSubtype === 'webp') {
            const isRiff = headerBytes[0] === 0x52 && headerBytes[1] === 0x49 && headerBytes[2] === 0x46 && headerBytes[3] === 0x46;
            const isWebp = headerBytes[8] === 0x57 && headerBytes[9] === 0x45 && headerBytes[10] === 0x42 && headerBytes[11] === 0x50;
            return isRiff && isWebp;
        }
        return false;
    } catch {
        return false;
    }
}

function getDeterministicPermutation(length, seedString) {
    const indices = Array.from({ length }, (_, i) => i);
    if (length <= 1) return indices;

    // Group mixed-type papers into Section A (MCQ), Section B (Fill-in-the-Blanks),
    // and Section C (Descriptive / Other), shuffling deterministically within each section.
    if (typeof seedString === 'string' && seedString.endsWith(':q')) {
        const parts = seedString.split(':');
        if (parts.length === 3 && parts[1]) {
            try {
                const quizPath = resolveSafeQuizPath(parts[1]);
                const content = quizPath ? getCachedQuizContent(quizPath) : null;
                if (content && Array.isArray(content.questions) && content.questions.length === length) {
                    const mcqIdx = [];
                    const fibIdx = [];
                    const descIdx = [];

                    for (let i = 0; i < length; i++) {
                        const qType = String(content.questions[i]?.type || 'mcq').trim().toLowerCase();
                        if (qType === 'mcq') mcqIdx.push(i);
                        else if (qType === 'fill_in_the_blanks' || qType === 'fib') fibIdx.push(i);
                        else descIdx.push(i);
                    }

                    const sections = [mcqIdx, fibIdx, descIdx].filter(arr => arr.length > 0);
                    // Only apply section grouping on mixed papers; single-type quizzes keep exact legacy order
                    if (sections.length > 1) {
                        const groupedOrder = [];
                        sections.forEach((secArr, secPos) => {
                            for (let i = secArr.length - 1; i > 0; i--) {
                                const randInt = crypto
                                    .createHmac('sha256', SECRET)
                                    .update(`${seedString}:sec:${secPos}:${i}`)
                                    .digest()
                                    .readUInt32BE(0);
                                const j = randInt % (i + 1);
                                const temp = secArr[i];
                                secArr[i] = secArr[j];
                                secArr[j] = temp;
                            }
                            groupedOrder.push(...secArr);
                        });
                        return groupedOrder;
                    }
                }
            } catch {}
        }
    }

    const hash = crypto.createHmac('sha256', SECRET).update(seedString).digest();
    for (let i = length - 1; i > 0; i--) {
        const byteOffset = (i * 4) % (hash.length - 4);
        const randInt = hash.readUInt32BE(byteOffset);
        const j = randInt % (i + 1);
        const temp = indices[i];
        indices[i] = indices[j];
        indices[j] = temp;
    }
    return indices;
}

function getSafeOptionPermutation(options, seedString) {
    if (!Array.isArray(options) || options.length <= 1) return [];
    const hasPositionalRef = options.some(opt =>
        /all of the|none of the|both\s*\(?[a-d1-4]|option\s*[a-d1-4]|\([a-d]\)\s*and\s*\([a-d]\)/i.test(String(opt))
    );
    if (hasPositionalRef) {
        return Array.from({ length: options.length }, (_, i) => i);
    }
    return getDeterministicPermutation(options.length, seedString);
}

// ANTI-SCRAPING: Dynamic Server-Side XOR Cipher
function xorCipher(text, key) {
    const textBuf = Buffer.from(text, 'utf8');
    const keyBuf = Buffer.from(key, 'utf8');
    const out = Buffer.alloc(textBuf.length);
    for (let i = 0; i < textBuf.length; i++) {
        out[i] = textBuf[i] ^ keyBuf[i % keyBuf.length];
    }
    return out.toString('base64');
}

const RESERVED_JSON_NAMES = new Set(['submissions', 'package', 'package-lock', 'quizzes', 'notes', 'descriptive']);

function getAllJsonFiles(dir, fileList = []) {
    if (!fs.existsSync(dir)) return fileList;
    const files = fs.readdirSync(dir);
    for (const file of files) {
        const filePath = path.join(dir, file);
        if (fs.statSync(filePath).isDirectory()) getAllJsonFiles(filePath, fileList);
        else if (file.toLowerCase().endsWith('.json')) fileList.push(filePath);
    }
    return fileList;
}

function getCachedQuizFiles() {
    const now = Date.now();
    if (fsCache.quizPaths.data && now < fsCache.quizPaths.expiresAt) return fsCache.quizPaths.data;
    
    const quizzesDir = path.join(__dirname, 'quizzes');
    if (!fs.existsSync(quizzesDir)) fs.mkdirSync(quizzesDir, { recursive: true });
    let files = getAllJsonFiles(quizzesDir);

    // Recursively scan the descriptive folder for JSON tests so they can be executed by the quiz engine
    const descDir = path.join(__dirname, 'descriptive');
    if (fs.existsSync(descDir)) {
        files = files.concat(getAllJsonFiles(descDir));
    }

    fsCache.quizPaths = { data: files, expiresAt: now + CACHE_TTL_MS };
    return files;
}

function getCachedQuizContent(filePath) {
    if (!filePath) return null;
    const now = Date.now();
    const cached = fsCache.quizContentByPath.get(filePath);
    if (cached && now < cached.expiresAt) return cached.content;

    const raw = fs.readFileSync(filePath, 'utf8');
    const content = JSON.parse(raw);
    setBoundedMap(fsCache.quizContentByPath, filePath, { content, expiresAt: now + CACHE_TTL_MS });
    return content;
}

function resolveSafeQuizPath(rawId) {
    if (!rawId || typeof rawId !== 'string') return null;
    const cleanId = path.basename(rawId.trim());
    if (!/^[a-zA-Z0-9_\-\s\(\)\.]+$/.test(cleanId)) return null;
    if (RESERVED_JSON_NAMES.has(cleanId.toLowerCase())) return null;

    const allJsonFiles = getCachedQuizFiles();
    const target1 = cleanId + '.json';
    const target2 = cleanId + '-questions.json';
    const target3 = cleanId;

    const matchedPath = allJsonFiles.find(filePath => {
        const fileName = path.basename(filePath);
        return fileName === target1 || fileName === target2 || fileName === target3;
    });
    return matchedPath || null;
}

function getOfficialQuizDuration(quizId, clientFallback) {
    const cleanId = path.basename(String(quizId || '')).trim();
    const filePath = resolveSafeQuizPath(cleanId);
    if (filePath) {
        try {
            const quizContent = getCachedQuizContent(filePath);
            if (quizContent && Number(quizContent.duration) > 0) return Number(quizContent.duration);
        } catch (err) { console.error('Error reading quiz duration:', err); }
    }
    const parsed = parseInt(clientFallback, 10);
    if (!isNaN(parsed) && parsed >= 60 && parsed <= 10800) return parsed;
    return 900;
}

const UPLOADED_ANSWERS_DIR = path.join(__dirname, 'uploaded_answers');
const PAUSED_EXAMS_FILE_PATH = path.join(__dirname, 'paused_exams_db.json');
const PAUSED_EXAM_TTL_SEC = 7 * 24 * 60 * 60; // 7 days

function getQuizEvaluationType(content) {
    return String(content?.type || 'student').trim().toLowerCase() === 'administrator'
        ? 'administrator'
        : 'student';
}

function getNormalizedQuestionType(q) {
    return String(q?.type || 'mcq').trim().toLowerCase();
}

async function saveAnswerImage(email, cleanQuizId, dataUrl) {
    if (!isSafeBase64Image(dataUrl)) return null;
    const cleanEmail = String(email || '').trim().toLowerCase();
    const imgId = `img_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const record = {
        email: cleanEmail,
        quizId: cleanQuizId,
        dataUrl: dataUrl.trim(),
        savedAt: new Date().toISOString()
    };
    const tenYearsSec = 60 * 60 * 24 * 365 * 10;
    await stateStore.set(`attempt:img:v1:${imgId}`, record, tenYearsSec);
    try {
        if (!fs.existsSync(UPLOADED_ANSWERS_DIR)) {
            fs.mkdirSync(UPLOADED_ANSWERS_DIR, { recursive: true, mode: 0o700 });
        }
        await fs.promises.writeFile(
            path.join(UPLOADED_ANSWERS_DIR, `${imgId}.json`),
            JSON.stringify(record),
            { mode: 0o600 }
        );
    } catch {}
    return `IMG_REF::${imgId}`;
}

async function loadAnswerImage(imgRef, expectedEmail = null, expectedQuizId = null) {
    if (typeof imgRef !== 'string' || !imgRef.startsWith('IMG_REF::')) return null;
    const imgId = path.basename(imgRef.slice('IMG_REF::'.length).trim());
    if (!/^img_[0-9]+_[a-f0-9]+$/i.test(imgId)) return null;

    let record = null;
    try {
        const raw = await stateStore.get(`attempt:img:v1:${imgId}`);
        if (raw) record = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {}

    if (!record) {
        try {
            const fp = path.join(UPLOADED_ANSWERS_DIR, `${imgId}.json`);
            if (fs.existsSync(fp)) {
                record = JSON.parse(await fs.promises.readFile(fp, 'utf8'));
            }
        } catch {}
    }

    if (!record || !isSafeBase64Image(record.dataUrl)) return null;
    if (expectedEmail && record.email !== String(expectedEmail).trim().toLowerCase()) return null;
    if (expectedQuizId && record.quizId !== expectedQuizId) return null;
    return record.dataUrl;
}

async function deleteAnswerImage(imgRef) {
    if (typeof imgRef !== 'string' || !imgRef.startsWith('IMG_REF::')) return;
    const imgId = path.basename(imgRef.slice('IMG_REF::'.length).trim());
    if (!/^img_[0-9]+_[a-f0-9]+$/i.test(imgId)) return;
    await stateStore.del(`attempt:img:v1:${imgId}`).catch(() => {});
    try {
        const fp = path.join(UPLOADED_ANSWERS_DIR, `${imgId}.json`);
        if (fs.existsSync(fp)) await fs.promises.unlink(fp);
    } catch {}
}

const PUBLISHED_RESULTS_DIR = path.join(__dirname, 'published_results');
const MAX_PUBLISHED_PDF_BYTES = 10 * 1024 * 1024; // 10 MB max checked PDF
const PDF_REDIS_CHUNK_CHARS = 350000; // Safe under 1 MB Upstash REST request cap

function parseSafeBase64Pdf(rawBase64) {
    if (typeof rawBase64 !== 'string' || rawBase64.trim().length === 0) return null;
    const cleaned = rawBase64.trim().replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/=]+$/.test(cleaned)) return null;
    const buf = Buffer.from(cleaned, 'base64');
    if (buf.length < 16 || buf.length > MAX_PUBLISHED_PDF_BYTES) return null;
    // Verify authentic PDF magic header (%PDF-)
    if (buf.subarray(0, 5).toString('ascii') !== '%PDF-') return null;
    return { buffer: buf, base64: cleaned };
}

async function savePublishedResultPdf(email, cleanQuizId, rawFileName, pdfBuffer, pdfBase64) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const pdfId = `res_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const safeFileName = path.basename(String(rawFileName || 'Checked_Result.pdf')).replace(/[^a-zA-Z0-9._\-\s()]/g, '_').slice(0, 100) || 'Checked_Result.pdf';
    const finalFileName = safeFileName.toLowerCase().endsWith('.pdf') ? safeFileName : `${safeFileName}.pdf`;
    const tenYearsSec = 60 * 60 * 24 * 365 * 10;

    const totalChunks = Math.ceil(pdfBase64.length / PDF_REDIS_CHUNK_CHARS);
    for (let i = 0; i < totalChunks; i++) {
        const chunk = pdfBase64.slice(i * PDF_REDIS_CHUNK_CHARS, (i + 1) * PDF_REDIS_CHUNK_CHARS);
        await stateStore.set(`published:pdf:chunk:v1:${pdfId}:${i}`, chunk, tenYearsSec);
    }

    const meta = {
        pdfId,
        email: cleanEmail,
        quizId: cleanQuizId,
        fileName: finalFileName,
        totalChunks,
        byteSize: pdfBuffer.length,
        publishedAt: new Date().toISOString()
    };
    await stateStore.set(`published:pdf:meta:v1:${pdfId}`, meta, tenYearsSec);

    try {
        if (!fs.existsSync(PUBLISHED_RESULTS_DIR)) {
            fs.mkdirSync(PUBLISHED_RESULTS_DIR, { recursive: true, mode: 0o700 });
        }
        await fs.promises.writeFile(path.join(PUBLISHED_RESULTS_DIR, `${pdfId}.pdf`), pdfBuffer, { mode: 0o600 });
    } catch {}

    return {
        pdfId,
        fileName: finalFileName,
        byteSize: pdfBuffer.length,
        publishedAt: meta.publishedAt
    };
}

async function loadPublishedResultPdf(pdfId, expectedEmail = null) {
    const cleanPdfId = path.basename(String(pdfId || '').trim());
    if (!/^res_[0-9]+_[a-f0-9]+$/i.test(cleanPdfId)) return null;

    let meta = null;
    try {
        const rawMeta = await stateStore.get(`published:pdf:meta:v1:${cleanPdfId}`);
        if (rawMeta) meta = typeof rawMeta === 'string' ? JSON.parse(rawMeta) : rawMeta;
    } catch {}

    if (expectedEmail && meta && meta.email !== String(expectedEmail).trim().toLowerCase()) {
        return null;
    }

    const localPath = path.join(PUBLISHED_RESULTS_DIR, `${cleanPdfId}.pdf`);
    try {
        if (fs.existsSync(localPath)) {
            const buf = await fs.promises.readFile(localPath);
            if (buf.length >= 16 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
                return { buffer: buf, fileName: (meta && meta.fileName) || 'Checked_Result.pdf' };
            }
        }
    } catch {}

    if (!meta || !Number(meta.totalChunks)) return null;
    const chunks = [];
    for (let i = 0; i < Number(meta.totalChunks); i++) {
        const part = await stateStore.get(`published:pdf:chunk:v1:${cleanPdfId}:${i}`);
        if (typeof part !== 'string') return null;
        chunks.push(part);
    }
    const buf = Buffer.from(chunks.join(''), 'base64');
    if (buf.length < 16 || buf.subarray(0, 5).toString('ascii') !== '%PDF-') return null;

    try {
        if (!fs.existsSync(PUBLISHED_RESULTS_DIR)) {
            fs.mkdirSync(PUBLISHED_RESULTS_DIR, { recursive: true, mode: 0o700 });
        }
        await fs.promises.writeFile(localPath, buf, { mode: 0o600 });
    } catch {}

    return { buffer: buf, fileName: meta.fileName || 'Checked_Result.pdf' };
}

async function deletePublishedResultPdf(pdfId) {
    const cleanPdfId = path.basename(String(pdfId || '').trim());
    if (!/^res_[0-9]+_[a-f0-9]+$/i.test(cleanPdfId)) return;

    try {
        const rawMeta = await stateStore.get(`published:pdf:meta:v1:${cleanPdfId}`);
        const meta = rawMeta ? (typeof rawMeta === 'string' ? JSON.parse(rawMeta) : rawMeta) : null;
        const count = Number(meta?.totalChunks) || 0;
        for (let i = 0; i < count; i++) {
            await stateStore.del(`published:pdf:chunk:v1:${cleanPdfId}:${i}`).catch(() => {});
        }
        await stateStore.del(`published:pdf:meta:v1:${cleanPdfId}`).catch(() => {});
    } catch {}

    try {
        const fp = path.join(PUBLISHED_RESULTS_DIR, `${cleanPdfId}.pdf`);
        if (fs.existsSync(fp)) await fs.promises.unlink(fp);
    } catch {}
}

async function persistAnswersWithImageRefs(email, cleanQuizId, rawAnswers = {}) {
    const out = {};
    const resolvedImagesByKey = {};
    if (!rawAnswers || typeof rawAnswers !== 'object') return { storedAnswers: out, resolvedImagesByKey };

    for (const [k, v] of Object.entries(rawAnswers)) {
        if (typeof v === 'string' && v.startsWith('data:image/')) {
            if (isSafeBase64Image(v)) {
                const ref = await saveAnswerImage(email, cleanQuizId, v);
                if (ref) {
                    out[k] = ref;
                    resolvedImagesByKey[k] = v.trim();
                }
            }
        } else if (typeof v === 'string' && v.startsWith('IMG_REF::')) {
            const dataUrl = await loadAnswerImage(v, email, cleanQuizId);
            if (dataUrl) {
                out[k] = v;
                resolvedImagesByKey[k] = dataUrl;
            }
        } else if (v !== undefined && v !== null && v !== '') {
            out[k] = v;
        }
    }
    return { storedAnswers: out, resolvedImagesByKey };
}

async function savePausedExam(email, cleanQuizId, pausedRecord) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const key = `exam:paused:v1:${cleanEmail}:${cleanQuizId}`;
    await stateStore.set(key, pausedRecord, PAUSED_EXAM_TTL_SEC);
    try {
        let db = {};
        if (fs.existsSync(PAUSED_EXAMS_FILE_PATH)) {
            db = JSON.parse(await fs.promises.readFile(PAUSED_EXAMS_FILE_PATH, 'utf8')) || {};
        }
        db[`${cleanEmail}__${cleanQuizId}`] = pausedRecord;
        await fs.promises.writeFile(PAUSED_EXAMS_FILE_PATH, JSON.stringify(db, null, 2), { mode: 0o600 });
    } catch {}
}

async function getPausedExam(email, cleanQuizId) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const key = `exam:paused:v1:${cleanEmail}:${cleanQuizId}`;
    try {
        const raw = await stateStore.get(key);
        if (raw) return typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {}
    try {
        if (fs.existsSync(PAUSED_EXAMS_FILE_PATH)) {
            const db = JSON.parse(await fs.promises.readFile(PAUSED_EXAMS_FILE_PATH, 'utf8')) || {};
            if (db[`${cleanEmail}__${cleanQuizId}`]) return db[`${cleanEmail}__${cleanQuizId}`];
        }
    } catch {}
    return null;
}

async function deletePausedExam(email, cleanQuizId) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const key = `exam:paused:v1:${cleanEmail}:${cleanQuizId}`;
    await stateStore.del(key);
    try {
        if (fs.existsSync(PAUSED_EXAMS_FILE_PATH)) {
            const db = JSON.parse(await fs.promises.readFile(PAUSED_EXAMS_FILE_PATH, 'utf8')) || {};
            if (db[`${cleanEmail}__${cleanQuizId}`]) {
                delete db[`${cleanEmail}__${cleanQuizId}`];
                await fs.promises.writeFile(PAUSED_EXAMS_FILE_PATH, JSON.stringify(db, null, 2), { mode: 0o600 });
            }
        }
    } catch {}
}

function getSessionRemainingSeconds(session) {
    if (!session) return 0;
    const segStart = Number(session.activeSegmentStartTime || session.startTime) || Date.now();
    const segBudget = Number(session.segmentRemainingSeconds !== undefined ? session.segmentRemainingSeconds : session.duration) || 0;
    const elapsed = Math.max(0, Math.floor((Date.now() - segStart) / 1000));
    return Math.max(0, segBudget - elapsed);
}

// Implementation 5: Allow starting, resuming from pause, or switching chapters cleanly in the same global session
async function getOrCreateExamSession(authSignature, cleanQuizId, clientDurationFallback, forceNew = false, pausedRecord = null) {
    const sessionKey = `exam:session:${authSignature}`;
    if (!forceNew && !pausedRecord) {
        const rawExisting = await stateStore.get(sessionKey);
        if (rawExisting) {
            try {
                const existing = typeof rawExisting === 'string' ? JSON.parse(rawExisting) : rawExisting;
                if (existing.quizId === cleanQuizId) {
                    const isAlreadySubmitted = await stateStore.get(`exam:used:${existing.signature}`);
                    const rem = getSessionRemainingSeconds(existing);
                    if (!isAlreadySubmitted && rem > 0) {
                        return existing;
                    }
                }
            } catch {}
        }
    }

    const now = Date.now();
    let officialDuration = getOfficialQuizDuration(cleanQuizId, clientDurationFallback);
    let startTime = now;
    let signature = '';
    let segmentRemainingSeconds = officialDuration;

    if (pausedRecord && pausedRecord.seedKey && pausedRecord.originalStartTime) {
        officialDuration = Number(pausedRecord.duration) || officialDuration;
        startTime = Number(pausedRecord.originalStartTime);
        signature = pausedRecord.seedKey;
        segmentRemainingSeconds = Math.max(1, Math.min(officialDuration, Number(pausedRecord.remainingSeconds) || officialDuration));
    } else {
        const dataToSign = `${cleanQuizId}:${officialDuration}:${startTime}`;
        signature = crypto.createHmac('sha256', SECRET).update(dataToSign).digest('hex');
    }

    const xorKey = crypto.randomBytes(16).toString('hex');
    const session = {
        quizId: cleanQuizId,
        startTime,
        activeSegmentStartTime: now,
        duration: officialDuration,
        segmentRemainingSeconds,
        signature,
        xorKey,
        expiresAt: now + TOKEN_MAX_AGE_MS
    };
    await stateStore.set(sessionKey, session, TOKEN_MAX_AGE_SEC);
    return session;
}

function getAllPdfFiles(dir, fileList = []) {
    if (!fs.existsSync(dir)) return fileList;
    const files = fs.readdirSync(dir);
    for (const file of files) {
        const filePath = path.join(dir, file);
        if (fs.statSync(filePath).isDirectory()) getAllPdfFiles(filePath, fileList);
        else if (file.toLowerCase().endsWith('.pdf')) fileList.push(filePath);
    }
    return fileList;
}

function getCachedNoteFiles() {
    const now = Date.now();
    if (fsCache.notePaths.data && now < fsCache.notePaths.expiresAt) return fsCache.notePaths.data;
    const notesDir = path.join(__dirname, 'notes');
    if (!fs.existsSync(notesDir)) fs.mkdirSync(notesDir, { recursive: true });
    const files = getAllPdfFiles(notesDir);
    fsCache.notePaths = { data: files, expiresAt: now + CACHE_TTL_MS };
    return files;
}

function getCachedDescFiles() {
    const now = Date.now();
    if (fsCache.descPaths.data && now < fsCache.descPaths.expiresAt) return fsCache.descPaths.data;
    const descDir = path.join(__dirname, 'descriptive');
    if (!fs.existsSync(descDir)) fs.mkdirSync(descDir, { recursive: true });
    ['IX', 'X', 'XI', 'XII'].forEach(c => {
        const cDir = path.join(descDir, c);
        if (!fs.existsSync(cDir)) fs.mkdirSync(cDir, { recursive: true });
    });
    let files = getAllPdfFiles(descDir);
    files = files.concat(getAllJsonFiles(descDir));
    fsCache.descPaths = { data: files, expiresAt: now + CACHE_TTL_MS };
    return files;
}

function resolveSafeNotePath(rawFileName) {
    if (!rawFileName || typeof rawFileName !== 'string') return null;
    const cleanName = path.basename(rawFileName.trim());
    const allPdfFiles = getCachedNoteFiles();
    return allPdfFiles.find(filePath => path.basename(filePath).toLowerCase() === cleanName.toLowerCase()) || null;
}

function resolveSafeDescriptivePath(rawFileName) {
    if (!rawFileName || typeof rawFileName !== 'string') return null;
    const cleanName = path.basename(rawFileName.trim());
    const allPdfFiles = getCachedDescFiles();
    return allPdfFiles.find(filePath => path.basename(filePath).toLowerCase() === cleanName.toLowerCase()) || null;
}

// Implementation 3B: Global SSO Token Verification (does not block after 1 quiz submission)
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
    return { valid: false, error: 'Session upgraded to Google Sign-In. Please sign in with Google.' };
}

    const tokenEmail = dataParts[0];
    
    // Check if the account was deregistered by the admin
    const isEmailBlacklisted = await stateStore.get(`blacklist:email:${tokenEmail}`);
    if (isEmailBlacklisted) return { valid: false, error: 'Your account has been deregistered. Please sign in again.' };

    let issuedAt, firstName = '', lastName = '';

    if (dataParts.length >= 5) {
        firstName = decodeURIComponent(dataParts[1] || '');
        lastName = decodeURIComponent(dataParts[2] || '');
        issuedAt = parseInt(dataParts[3], 10);
    } else {
        issuedAt = parseInt(dataParts[1], 10);
    }

    if (isNaN(issuedAt) || (Date.now() - issuedAt) > TOKEN_MAX_AGE_MS) {
        return { valid: false, error: 'Session expired. Please verify your email again.' };
    }
    if (expectedEmail && tokenEmail !== expectedEmail.trim().toLowerCase()) {
        return { valid: false, error: 'Security Alert: Token email mismatch.' };
    }

    return { valid: true, email: tokenEmail, firstName, lastName, signature: authSignature };
}

// Implementation 6: Dual Redis + File Persistence for Submissions & Leaderboard History (With 30s RAM Cache)
let historicalSubmissionsRamCache = { data: null, expiresAt: 0 };

async function getHistoricalSubmissions(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && historicalSubmissionsRamCache.data && now < historicalSubmissionsRamCache.expiresAt) {
        return historicalSubmissionsRamCache.data;
    }

    let redisList = [];
    let fileList = [];

    try {
        const rawRedis = await stateStore.get(SUBMISSIONS_REDIS_KEY);
        if (rawRedis) {
            const parsed = typeof rawRedis === 'string' ? JSON.parse(rawRedis) : rawRedis;
            if (Array.isArray(parsed)) redisList = parsed;
        }
    } catch {}

    try {
        const submissionsFile = path.join(__dirname, 'submissions.json');
        if (fs.existsSync(submissionsFile)) {
            const fileData = await fs.promises.readFile(submissionsFile, 'utf8');
            const parsed = JSON.parse(fileData);
            if (Array.isArray(parsed)) fileList = parsed;
        }
    } catch {}

    let finalMerged;
    if (redisList.length === 0) {
        finalMerged = fileList;
    } else if (fileList.length === 0) {
        finalMerged = redisList;
    } else {
        const merged = [...redisList];
        const seenKeys = new Set(redisList.map(s => `${s.timestamp || ''}|${s.email || ''}|${s.quizId || s.chapterTitle || ''}|${s.score}`));
        for (const item of fileList) {
            const key = `${item.timestamp || ''}|${item.email || ''}|${item.quizId || item.chapterTitle || ''}|${item.score}`;
            if (!seenKeys.has(key)) {
                seenKeys.add(key);
                merged.push(item);
            }
        }
        finalMerged = merged.slice(-5000);
    }

    historicalSubmissionsRamCache = { data: finalMerged, expiresAt: now + 30000 };
    return finalMerged;
}

let submissionWritePromise = Promise.resolve();
function queueSubmissionBackup(entry) {
    submissionWritePromise = submissionWritePromise.then(async () => {
        try {
            let allSubmissions = [...(await getHistoricalSubmissions(true))];
            const { secretKey, breakdown, ...safeMetadata } = entry;
            allSubmissions.push(safeMetadata);
            if (allSubmissions.length > 5000) {
                allSubmissions = allSubmissions.slice(-5000);
            }
            historicalSubmissionsRamCache = { data: allSubmissions, expiresAt: Date.now() + 30000 };

            const tenYearsSec = 60 * 60 * 24 * 365 * 10;
            await stateStore.set(SUBMISSIONS_REDIS_KEY, allSubmissions, tenYearsSec);

            const submissionsFile = path.join(__dirname, 'submissions.json');
            await fs.promises.writeFile(submissionsFile, JSON.stringify(allSubmissions, null, 2), { mode: 0o600 });
            return allSubmissions;
        } catch (err) {
            console.error('Local backup failed:', err);
            return [];
        }
    });
    return submissionWritePromise;
}

const ATTEMPTS_FILE_PATH = path.join(__dirname, 'attempts_db.json');

async function savePermanentStudentAttempt(email, cleanQuizId, attemptRecord) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const tenYearsSec = 60 * 60 * 24 * 365 * 10;
    const key = `attempt:v1:${cleanEmail}:${cleanQuizId}`;
    await stateStore.set(key, attemptRecord, tenYearsSec);

    try {
        let db = {};
        if (fs.existsSync(ATTEMPTS_FILE_PATH)) {
            db = JSON.parse(await fs.promises.readFile(ATTEMPTS_FILE_PATH, 'utf8')) || {};
        }
        db[`${cleanEmail}__${cleanQuizId}`] = attemptRecord;
        await fs.promises.writeFile(ATTEMPTS_FILE_PATH, JSON.stringify(db, null, 2), { mode: 0o600 });
    } catch {}
}

async function getPermanentStudentAttempt(email, cleanQuizId) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const key = `attempt:v1:${cleanEmail}:${cleanQuizId}`;
    try {
        const raw = await stateStore.get(key);
        if (raw) return typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {}

    try {
        if (fs.existsSync(ATTEMPTS_FILE_PATH)) {
            const db = JSON.parse(await fs.promises.readFile(ATTEMPTS_FILE_PATH, 'utf8')) || {};
            if (db[`${cleanEmail}__${cleanQuizId}`]) return db[`${cleanEmail}__${cleanQuizId}`];
        }
    } catch {}
    return null;
}

async function computeQuizCompetitiveStats(cleanQuizId, fullTitle, cleanChapterTitle, studentEmail, studentScore, totalCount) {
    const historical = await getHistoricalSubmissions();
    const norm = str => String(str || '').trim().toLowerCase();

    let quizSubmissions = historical.filter(s => {
        if (s.quizId && norm(s.quizId) === norm(cleanQuizId)) return true;
        if (!s.quizId && s.chapterTitle) {
            const sTitle = norm(s.chapterTitle);
            return sTitle === norm(fullTitle) || sTitle === norm(cleanChapterTitle) || sTitle.endsWith(norm(cleanChapterTitle));
        }
        return false;
    });

    const bestAttemptsMap = new Map();
    quizSubmissions.forEach(s => {
        const k = norm(s.email || `${s.firstName}_${s.lastName}`);
        const existing = bestAttemptsMap.get(k);
        if (!existing || Number(s.score) > Number(existing.score)) {
            bestAttemptsMap.set(k, s);
        }
    });

    const uniqueSubmissions = Array.from(bestAttemptsMap.values());
    uniqueSubmissions.sort((a, b) => Number(b.score) - Number(a.score));

    const totalAttempts = uniqueSubmissions.length;
    const lowerScores = uniqueSubmissions.filter(s => Number(s.score) < Number(studentScore)).length;
    const equalScores = uniqueSubmissions.filter(s => Number(s.score) === Number(studentScore)).length;

    const percentile = totalAttempts > 0
        ? Number((((lowerScores + (0.5 * equalScores)) / totalAttempts) * 100).toFixed(1))
        : 100.0;

    const avgScore = totalAttempts > 0
        ? (uniqueSubmissions.reduce((acc, s) => acc + Number(s.score || 0), 0) / totalAttempts).toFixed(1)
        : Number(studentScore).toFixed(1);

    const leaderboard = uniqueSubmissions.slice(0, 100).map((s, idx) => {
        const sTotal = Number(s.total) || Number(totalCount) || 1;
        const sCorr = Number(s.score) || 0;
        const sAtt = s.attempted !== undefined ? Number(s.attempted) : sCorr;
        return {
            rank: idx + 1,
            name: `${s.firstName || ''} ${s.lastName || ''}`.trim() || 'Student',
            score: sCorr,
            total: sTotal,
            scorePercentage: Number(((sCorr / sTotal) * 100).toFixed(1)),
            accuracyPercentage: sAtt > 0 ? Number(((sCorr / sAtt) * 100).toFixed(1)) : 0.0
        };
    });

    return { percentile, average: avgScore, totalAttempts, leaderboard };
}

async function buildDetailedQuizBreakdownList(realQuestions, safeUserAnswers, seedKey, cleanQuizId, options = {}) {
    const isAdminEval = options.evaluationType === 'administrator';
    const includeImages = Boolean(options.includeImages);
    const totalCount = realQuestions.length;
    const qOrder = getDeterministicPermutation(totalCount, `${seedKey}:${cleanQuizId}:q`);
    const origToClientIndex = new Array(totalCount);
    qOrder.forEach((origIdx, clientIdx) => {
        origToClientIndex[origIdx] = clientIdx;
    });

    const breakdownItems = [];
    for (let origIndex = 0; origIndex < realQuestions.length; origIndex++) {
        const q = realQuestions[origIndex];
        const clientIdx = origToClientIndex[origIndex];
        const response = safeUserAnswers[clientIdx.toString()] !== undefined ? safeUserAnswers[clientIdx.toString()] : safeUserAnswers[clientIdx];
        const attempted = response !== undefined && response !== null && response !== "";
        const qType = getNormalizedQuestionType(q);

        let status = "Skipped";
        let selectedText = "Skipped";
        let selectedImage = null;
        let correctText = "N/A";

        if (qType === 'fill_in_the_blanks' || qType === 'fib') {
            selectedText = attempted ? String(response).slice(0, 500) : "Skipped";
            correctText = q.answer_text || q.model_answer || "Refer to marking scheme";
            if (isAdminEval) {
                status = attempted ? "Pending Review" : "Skipped";
            } else {
                const isCorrect = attempted && String(response).trim().toLowerCase() === String(q.answer_text || q.model_answer || '').trim().toLowerCase();
                status = isCorrect ? "Correct" : (attempted ? "Incorrect" : "Skipped");
            }
        } else if (qType === 'mcq') {
            const clientOptIdx = parseInt(response, 10);
            const optOrder = getSafeOptionPermutation(q.options || [], `${seedKey}:${cleanQuizId}:opt:${origIndex}`);
            const actualOptIdx = (attempted && !isNaN(clientOptIdx) && optOrder[clientOptIdx] !== undefined) ? optOrder[clientOptIdx] : clientOptIdx;
            selectedText = attempted ? (q.options?.[actualOptIdx] || "Unknown") : "Skipped";
            correctText = q.options?.[q.answer] !== undefined ? q.options[q.answer] : "N/A";
            if (isAdminEval) {
                status = attempted ? "Pending Review" : "Skipped";
            } else {
                const isCorrect = attempted && actualOptIdx === q.answer;
                status = isCorrect ? "Correct" : (attempted ? "Incorrect" : "Skipped");
            }
        } else {
            // All other non-MCQ types (descriptive, diagram, numerical, reasoning, etc.)
            if (attempted) {
                if (typeof response === 'string' && response.startsWith('IMG_REF::')) {
                    selectedText = "[Uploaded Answer Image]";
                    if (includeImages) {
                        selectedImage = await loadAnswerImage(response);
                    }
                } else if (isSafeBase64Image(response)) {
                    selectedText = "[Uploaded Answer Image]";
                    if (includeImages) selectedImage = response.trim();
                } else {
                    selectedText = String(response).slice(0, 2000);
                }
                status = isAdminEval ? "Pending Review" : "Needs Review";
            }
            correctText = q.model_answer || "Refer to marking scheme";
        }

        let rawExp = q.explanation || q.Explanation || q.exp || q.solution || q.Solution || q.rationale || q.reason || '';
        breakdownItems.push({
            qNum: origIndex + 1,
            question: q.question || "N/A",
            selectedText: String(selectedText),
            selectedImage,
            correctText: String(correctText),
            status,
            explanation: String(rawExp || '').trim()
        });
    }

    return breakdownItems;
}

async function buildSavedAttemptResponse(email, cleanId, content) {
    const savedAttempt = await getPermanentStudentAttempt(email, cleanId);
    if (!savedAttempt) return null;
    const realQuestions = content.questions || [];
    const evalType = savedAttempt.evaluationType || getQuizEvaluationType(content);

    // Administrator-evaluated tests show the published checked PDF once released, or the Thank You screen until then
    if (evalType === 'administrator') {
        const pub = savedAttempt.publishedResult && savedAttempt.publishedResult.pdfId
            ? savedAttempt.publishedResult
            : null;
        return {
            alreadyAttempted: true,
            evaluationType: 'administrator',
            resultPublished: Boolean(pub),
            publishedAt: pub ? pub.publishedAt : null,
            publishedFileName: pub ? pub.fileName : null,
            publishedPdfUrl: pub ? `/api/published-result/${encodeURIComponent(cleanId)}?v=${encodeURIComponent(pub.publishedAt || Date.now())}` : null,
            quizId: cleanId,
            chapterTitle: savedAttempt.chapterTitle || content.title || cleanId,
            attemptedCount: Number(savedAttempt.attempted) || 0,
            skipped: Number(savedAttempt.skipped) || 0,
            total: realQuestions.length,
            timestamp: savedAttempt.timestamp
        };
    }

    const breakdownItems = await buildDetailedQuizBreakdownList(
        realQuestions,
        savedAttempt.userAnswers || {},
        savedAttempt.seedKey || '',
        cleanId,
        { evaluationType: 'student', includeImages: false }
    );
    const stats = await computeQuizCompetitiveStats(
        cleanId,
        savedAttempt.chapterTitle || content.title || cleanId,
        content.title || cleanId,
        email,
        savedAttempt.score,
        realQuestions.length
    );
    return {
        alreadyAttempted: true,
        evaluationType: 'student',
        quizId: cleanId,
        chapterTitle: savedAttempt.chapterTitle || content.title || cleanId,
        score: savedAttempt.score,
        total: realQuestions.length,
        correct: savedAttempt.correct,
        incorrect: savedAttempt.incorrect,
        attemptedCount: savedAttempt.attempted,
        skipped: savedAttempt.skipped,
        scorePercentage: savedAttempt.scorePercentage,
        accuracyPercentage: savedAttempt.accuracyPercentage,
        percentile: stats.percentile,
        average: stats.average,
        totalAttempts: stats.totalAttempts,
        leaderboard: stats.leaderboard,
        breakdownItems,
        timestamp: savedAttempt.timestamp
    };
}

app.get('/robots.txt', (req, res) => {
    res.type('text/plain');
    res.send(`User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${SITE_URL}/sitemap.xml\n`);
});

app.get('/sitemap.xml', (req, res) => {
    const today = new Date().toISOString().split('T')[0];
    const urls = [
        { loc: '/', priority: '1.0' },
        { loc: '/mock-tests', priority: '0.9' },
        { loc: '/study-notes', priority: '0.9' },
        { loc: '/descriptive-papers', priority: '0.8' },
        { loc: '/privacy-policy', priority: '0.5' },
        { loc: '/terms-of-service', priority: '0.5' }
    ];
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
        urls.map(u => `  <url>\n    <loc>${SITE_URL}${u.loc}</loc>\n    <lastmod>${today}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>${u.priority}</priority>\n  </url>`).join('\n') +
        `\n</urlset>`;
    res.header('Content-Type', 'application/xml');
    res.send(xml);
});

app.get('/privacy-policy', (req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Privacy Policy — Pioneers Prep</title>
    <link rel="icon" type="image/png" sizes="32x32" href="/favicon.png?v=${APP_VERSION}">
    <link rel="stylesheet" href="/css/style.css?v=${APP_VERSION}">
    <style>
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8fafc; color: #1e293b; margin: 0; padding: 0; line-height: 1.7; }
        .legal-wrap { max-width: 820px; margin: 40px auto; background: #ffffff; padding: 36px; border-radius: 12px; box-shadow: 0 4px 12px rgba(0,0,0,0.06); border: 1px solid #e2e8f0; }
        h1 { color: #1e3a8a; margin-top: 0; }
        h2 { color: #0f172a; margin-top: 24px; font-size: 18px; }
        a.back-home { display: inline-block; margin-bottom: 20px; color: #2563eb; font-weight: 700; text-decoration: none; }
    </style>
</head>
<body>
    <div class="legal-wrap">
        <a href="/" class="back-home">&larr; Back to Pioneers Prep Home</a>
        <h1>Privacy Policy</h1>
        <p><strong>Effective Date:</strong> November 15, 2026</p>
        <p>Welcome to <strong>Pioneers Prep</strong> (<a href="https://pioneersprep.in">https://pioneersprep.in</a>), founded and managed by <strong>Aniruddha Banerjee</strong> in Berhampore, Murshidabad, West Bengal. We respect your privacy and are committed to protecting the personal information of our students and users.</p>

        <h2>1. Information We Collect</h2>
        <p>When you sign in using Google Sign-In or register on Pioneers Prep, we collect only your basic profile details provided by Google: your <strong>full name</strong> and <strong>verified email address</strong>. We also record your mock test submissions, scores, and live classroom participation to generate performance scorecards and leaderboards.</p>

        <h2>2. How We Use Your Information</h2>
        <ul>
            <li>To authenticate your student account and maintain secure session access across mock tests, study notes, and live classes.</li>
            <li>To generate personalized assessment scorecards, question-by-question breakdowns, and competitive leaderboards.</li>
            <li>To verify access to purchased or whitelisted study materials via Razorpay.</li>
        </ul>

        <h2>3. Data Protection & Third-Party Sharing</h2>
        <p>We do <strong>not</strong> sell, rent, or trade your personal data or Google user data to any third parties. Payment transactions are processed securely through Razorpay, and live classroom audio/video streams are transmitted securely over encrypted WebRTC connections.</p>

        <h2>4. Data Retention & Deletion Requests</h2>
        <p>Your account profile and test records are retained to provide continuous access to your academic progress. You may request complete deletion of your account data at any time by contacting us at <a href="mailto:anibanerjee5@gmail.com">anibanerjee5@gmail.com</a>.</p>

        <h2>5. Contact Us</h2>
        <p>If you have any questions about this Privacy Policy, please contact:<br>
        <strong>Aniruddha Banerjee</strong> — Pioneers Prep<br>
        Email: <a href="mailto:anibanerjee5@gmail.com">anibanerjee5@gmail.com</a><br>
        Location: Berhampore, Murshidabad, West Bengal, India</p>
    </div>
</body>
</html>`);
});

app.get('/terms-of-service', (req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Terms of Service — Pioneers Prep</title>
    <link rel="icon" type="image/png" sizes="32x32" href="/favicon.png?v=${APP_VERSION}">
    <link rel="stylesheet" href="/css/style.css?v=${APP_VERSION}">
    <style>
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8fafc; color: #1e293b; margin: 0; padding: 0; line-height: 1.7; }
        .legal-wrap { max-width: 820px; margin: 40px auto; background: #ffffff; padding: 36px; border-radius: 12px; box-shadow: 0 4px 12px rgba(0,0,0,0.06); border: 1px solid #e2e8f0; }
        h1 { color: #1e3a8a; margin-top: 0; }
        h2 { color: #0f172a; margin-top: 24px; font-size: 18px; }
        a.back-home { display: inline-block; margin-bottom: 20px; color: #2563eb; font-weight: 700; text-decoration: none; }
    </style>
</head>
<body>
    <div class="legal-wrap">
        <a href="/" class="back-home">&larr; Back to Pioneers Prep Home</a>
        <h1>Terms of Service</h1>
        <p><strong>Effective Date:</strong> November 15, 2026</p>
        <p>By accessing or using <strong>Pioneers Prep</strong> (<a href="https://pioneersprep.in">https://pioneersprep.in</a>), operated by <strong>Aniruddha Banerjee</strong>, you agree to comply with and be bound by the following Terms of Service.</p>

        <h2>1. Use of Educational Portal & Intellectual Property</h2>
        <p>All mock tests, questions, explanations, study notes (PDFs), descriptive worksheets, and live classroom broadcasts on Pioneers Prep are the exclusive intellectual property of Pioneers Prep and Aniruddha Banerjee. Copying, scraping, screen-recording, redistributing, or sharing portal content is strictly prohibited and protected by forensic watermarking.</p>

        <h2>2. Student Accounts & Conduct</h2>
        <p>You agree to sign in using your own authentic Google account. Sharing account access across multiple users or attempting to tamper with exam timers, client scripts, or live classroom sessions will result in immediate account suspension.</p>

        <h2>3. Premium Content & Payments</h2>
        <p>Certain mock tests, study notes, and worksheets require whitelisting or a one-time purchase via Razorpay. Once digital study materials or tests are unlocked or downloaded, fees are non-refundable except in cases of duplicate technical charges.</p>

        <h2>4. Limitation of Liability</h2>
        <p>Pioneers Prep provides educational preparation materials for ICSE, CBSE, WBCHSE, and NEET students on an "as-is" basis. While we strive for 100% accuracy and uptime, we are not liable for external network interruptions on a user's device during online assessments.</p>

        <h2>5. Contact Information</h2>
        <p>For support or inquiries regarding these Terms:<br>
        <strong>Aniruddha Banerjee</strong> — Pioneers Prep<br>
        Email: <a href="mailto:anibanerjee5@gmail.com">anibanerjee5@gmail.com</a><br>
        Location: Berhampore, Murshidabad, West Bengal, India</p>
    </div>
</body>
</html>`);
});

app.get('/ping', (req, res) => res.status(200).send('Awake'));

// Global Favicon Handler (Serves custom public/favicon.png if present, or crisp 'PP' SVG badge)
const PP_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <defs>
    <linearGradient id="ppGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#1e3a8a"/>
      <stop offset="100%" stop-color="#2563eb"/>
    </linearGradient>
  </defs>
  <rect width="64" height="64" rx="14" fill="url(#ppGrad)"/>
  <rect x="3" y="3" width="58" height="58" rx="11" fill="none" stroke="#f59e0b" stroke-width="2.5" stroke-opacity="0.85"/>
  <text x="32" y="42" font-family="Arial, sans-serif" font-size="28" font-weight="900" fill="#ffffff" text-anchor="middle" letter-spacing="1">PP</text>
</svg>`;

app.get(['/favicon.ico', '/favicon.svg'], (req, res) => {
    const customPng = path.join(__dirname, 'public', 'favicon.png');
    const customIco = path.join(__dirname, 'public', 'favicon.ico');
    if (fs.existsSync(customPng)) {
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return res.sendFile(customPng);
    }
    if (fs.existsSync(customIco)) {
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return res.sendFile(customIco);
    }
    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.status(200).send(PP_FAVICON_SVG);
});

// ============================================================================
// LAYER 1 & LAYER 5: RAM-FIRST VELOCITY WALL & PAYLOAD HARDENING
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

// Invisible Zero-Width Steganographic Watermarking Helpers (Layer 2)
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

app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

    // 0. Never allow secrets or admin keys in URL query parameters
    if (req.path.startsWith('/api/') && req.query) {
        const forbiddenQueryKeys = ['adminKey', 'adminkey', 'secretKey', 'secretkey', 'timerSecret', 'livekitSecret'];
        for (const fk of forbiddenQueryKeys) {
            if (Object.prototype.hasOwnProperty.call(req.query, fk)) {
                return res.status(400).json({ success: false, error: 'Secrets must not be passed in URL query parameters.' });
            }
        }
    }

    // 1. Block Prototype Pollution payloads across body, query, and params
    if (hasPrototypePollutionKeys(req.body) || hasPrototypePollutionKeys(req.query) || hasPrototypePollutionKeys(req.params)) {
        return res.status(400).json({ error: 'Malformed request payload rejected.' });
    }

    // 2. Enforce strict payload size cap on non-diagram endpoints (100 KB max)
    if (req.method === 'POST' && req.path !== '/api/submit' && req.path !== '/api/pause-quiz' && req.path !== '/api/admin/live-reports/publish-result') {
        const contentLength = parseInt(req.headers['content-length'] || '0', 10);
        if (contentLength > 102400) {
            return res.status(413).json({ error: 'Payload too large.' });
        }
    }

    // 3. RAM-First Quota Protection for sensitive API routes
    const clientIp = getClientIp(req);
    if (req.path === '/api/send-otp' || req.path === '/api/request-otp') {
        if (!checkRamVelocity(clientIp, 'otp_send', 4, 10 * 60 * 1000)) {
            return res.status(429).json({ error: 'Too many OTP requests. Please wait 10 minutes.' });
        }
    } else if (req.path.startsWith('/api/')) {
        if (!checkRamVelocity(clientIp, 'api_global', 120, 60 * 1000)) {
            return res.status(429).json({ error: 'Rate limit exceeded. Please slow down.' });
        }
    }
    next();
});

// ============================================================================
// HARDENED ADMIN AUTH, BRUTE-FORCE PROTECTION & LIVE PAYLOAD VALIDATORS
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

// Admin Session Endpoints (Registered before requireAdminAuth so login/session/logout operate cleanly)
app.post('/api/admin/login', async (req, res) => {
    const clientIp = getClientIp(req);
    res.setHeader('Cache-Control', 'no-store');
    if (isAdminAuthLocked(clientIp)) {
        return res.status(429).json({ success: false, error: 'Too many failed admin attempts. Please wait 15 minutes.' });
    }
    const providedKey = extractAdminKey(req);
    if (!ADMIN_SECRET || !providedKey || !safeCompareStrings(providedKey, ADMIN_SECRET)) {
        recordAdminAuthFailure(clientIp);
        return res.status(403).json({ success: false, error: 'Unauthorized Admin Key.' });
    }
    clearAdminAuthFailures(clientIp);
    const sessionToken = createAdminSessionToken();
    res.cookie(ADMIN_COOKIE_NAME, sessionToken, getAdminCookieOptions(req));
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
    return res.json({ success: true });
});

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

// Protect every admin HTTP endpoint with signed HttpOnly admin cookie + Cache-Control: no-store
app.use(['/api/admin', '/api/live/admin', '/api/live/rtc/admin'], requireAdminAuth);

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

// Admin Endpoint: Decode Invisible Steganographic Watermark from Leaked Text
app.post('/api/admin/decode-leak', requireAdminAuth, async (req, res) => {
    try {
        const { leakedText } = req.body;
        const bits = extractInvisibleWatermarkBits(leakedText);
        if (!bits) {
            return res.json({ success: false, message: 'No invisible watermark detected in the pasted text.' });
        }

        const candidateEmails = new Set();
        const history = await getHistoricalSubmissions();
        history.forEach(s => { if (s.email) candidateEmails.add(String(s.email).trim().toLowerCase()); });

        try {
            const attFile = path.join(__dirname, 'attempts_db.json');
            if (fs.existsSync(attFile)) {
                const db = JSON.parse(await fs.promises.readFile(attFile, 'utf8')) || {};
                Object.keys(db).forEach(k => candidateEmails.add(k.split('__')[0]));
            }
        } catch {}

        try {
            const profileKeys = await stateStore.execCommand(['KEYS', 'user:profile:*']);
            if (Array.isArray(profileKeys)) {
                profileKeys.forEach(k => candidateEmails.add(k.replace(/^user:profile:/i, '').toLowerCase()));
            }
        } catch {}

        for (const email of candidateEmails) {
            if (getStudentWatermarkBits(email) === bits) {
                return res.json({
                    success: true,
                    leakerEmail: email,
                    fingerprintHex: parseInt(bits, 2).toString(16).toUpperCase().padStart(8, '0'),
                    message: `Match found! Leaked by registered student: ${email}`
                });
            }
        }

        return res.json({
            success: false,
            message: `Watermark signature extracted (${parseInt(bits, 2).toString(16).toUpperCase()}), but no matching email was found in current records.`
        });
    } catch {
        return res.status(500).json({ success: false, error: 'Failed to decode watermark.' });
    }
});

// ============================================================================
// 6. RAZORPAY ORDER & PAYMENT VERIFICATION ENDPOINTS
// ============================================================================
app.post('/api/create-order', async (req, res) => {
    try {
        if (!razorpay) return res.status(503).json({ error: 'Payments are currently unavailable.' });
        const token = extractAuthToken(req);
        const authCheck = await verifyAuthToken(token);
        if (!authCheck.valid) return res.status(401).json({ error: authCheck.error });
        syncAuthCookieIfNeeded(req, res, token);

        const { itemId } = req.body;
        if (!itemId) return res.status(400).json({ error: 'Missing item ID.' });

        const cleanId = path.basename(String(itemId)).trim();
        let canonicalItemId = cleanId;
        let actualPrice = 49;

        // Verify the item actually exists on disk and read its authoritative server-side price
        if (cleanId.toUpperCase().endsWith('.PDF')) {
            const pdfPath = resolveSafeNotePath(cleanId) || resolveSafeDescriptivePath(cleanId);
            if (!pdfPath) return res.status(404).json({ error: 'Item not found.' });
            canonicalItemId = path.basename(pdfPath);
            actualPrice = parsePdfMetadata(canonicalItemId).price || 49;
        } else {
            const quizPath = resolveSafeQuizPath(cleanId);
            if (!quizPath) return res.status(404).json({ error: 'Item not found.' });
            const content = getCachedQuizContent(quizPath);
            actualPrice = Number(content.price) > 0 ? Number(content.price) : 49;
        }

        const order = await razorpay.orders.create({
            amount: Math.round(actualPrice * 100),
            currency: "INR",
            receipt: `rcpt_${Date.now().toString().slice(-8)}`,
            notes: {
                itemId: canonicalItemId,
                email: authCheck.email
            }
        });

        // Bind this Razorpay order ID strictly to this student email and item ID on the server
        await stateStore.set(`rzp:order:${order.id}`, {
            email: authCheck.email,
            itemId: canonicalItemId,
            amount: order.amount
        }, 60 * 60 * 24);

        res.json({ success: true, orderId: order.id, amount: order.amount, keyId: CLEAN_RAZORPAY_KEY_ID });
    } catch (err) {
        console.error('Order creation error:', err);
        const rzpErr = err?.error?.description || err?.message || 'Order creation failed.';
        res.status(500).json({ error: rzpErr });
    }
});

app.post('/api/verify-payment', async (req, res) => {
    try {
        const token = extractAuthToken(req);
        const authCheck = await verifyAuthToken(token);
        if (!authCheck.valid) return res.status(401).json({ error: authCheck.error });
        syncAuthCookieIfNeeded(req, res, token);

        const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
        if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
            return res.status(400).json({ error: 'Missing payment verification details.' });
        }

        const cleanOrderId = String(razorpay_order_id).trim();
        const body = `${cleanOrderId}|${String(razorpay_payment_id).trim()}`;
        const expectedSignature = crypto
            .createHmac('sha256', CLEAN_RAZORPAY_KEY_SECRET)
            .update(body)
            .digest('hex');

        if (!safeCompareHex(expectedSignature, razorpay_signature)) {
            return res.status(400).json({ error: 'Invalid payment signature.' });
        }

        // Look up the authoritative (email, itemId) bound to this order on the server — NEVER trust req.body.itemId
        let orderBinding = null;
        try {
            const rawBinding = await stateStore.get(`rzp:order:${cleanOrderId}`);
            if (rawBinding) {
                orderBinding = typeof rawBinding === 'string' ? JSON.parse(rawBinding) : rawBinding;
            }
        } catch {}

        // Fallback to Razorpay Orders API if Redis cache expired or server restarted mid-checkout
        if ((!orderBinding || !orderBinding.itemId || !orderBinding.email) && razorpay) {
            try {
                const fetchedOrder = await razorpay.orders.fetch(cleanOrderId);
                if (fetchedOrder && fetchedOrder.notes && fetchedOrder.notes.itemId && fetchedOrder.notes.email) {
                    orderBinding = {
                        email: String(fetchedOrder.notes.email).trim().toLowerCase(),
                        itemId: String(fetchedOrder.notes.itemId).trim(),
                        amount: fetchedOrder.amount
                    };
                }
            } catch {}
        }

        if (!orderBinding || !orderBinding.itemId || !orderBinding.email) {
            return res.status(400).json({ error: 'Order record not found or expired.' });
        }

        if (orderBinding.email !== authCheck.email) {
            return res.status(403).json({ error: 'Security Alert: This payment order belongs to a different account.' });
        }

        const verifiedItemId = orderBinding.itemId;
        const tenYearsSec = 60 * 60 * 24 * 365 * 10;
        const claimValue = `${authCheck.email}::${verifiedItemId}`;

        // Single-use redemption lock (prevents replaying one payment across multiple items)
        const claimed = await stateStore.setNx(`rzp:used:${cleanOrderId}`, claimValue, tenYearsSec);
        if (!claimed) {
            const existingClaim = await stateStore.get(`rzp:used:${cleanOrderId}`);
            if (existingClaim === claimValue) {
                return res.json({ success: true });
            }
            return res.status(409).json({ error: 'This payment order has already been redeemed.' });
        }

        await stateStore.set(`user:purchases:${authCheck.email}:${verifiedItemId}`, '1', tenYearsSec);
        await stateStore.sadd(`user:purchases:${authCheck.email}`, verifiedItemId);
        await stateStore.del(`rzp:order:${cleanOrderId}`);

        res.json({ success: true });
    } catch (err) {
        console.error('Payment verification error:', err);
        res.status(500).json({ error: 'Payment verification failed.' });
    }
});
// Server-Side Webhook to catch dropped connections during payment
app.post('/api/razorpay-webhook', async (req, res) => {
    try {
        const webhookSecret = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
        if (!webhookSecret) {
            return res.status(503).json({ error: 'Webhook verification not configured.' });
        }
        const signature = req.get('X-Razorpay-Signature') || '';
        const rawPayload = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
        const expectedSig = crypto.createHmac('sha256', webhookSecret).update(rawPayload).digest('hex');
        if (!safeCompareHex(signature, expectedSig)) {
            return res.status(400).json({ error: 'Invalid webhook signature' });
        }

        const event = req.body?.event;
        if (event === 'payment.captured') {
            const payment = req.body?.payload?.payment?.entity;
            const cleanEmail = String(payment?.notes?.email || payment?.email || '').trim().toLowerCase();
            const rawItemId = String(payment?.notes?.itemId || '').trim();
            const cleanId = rawItemId ? path.basename(rawItemId).trim() : '';

            if (cleanEmail && cleanId) {
                let canonicalItemId = null;
                let expectedPrice = 49;

                if (cleanId.toUpperCase().endsWith('.PDF')) {
                    const pdfPath = resolveSafeNotePath(cleanId) || resolveSafeDescriptivePath(cleanId);
                    if (pdfPath) {
                        canonicalItemId = path.basename(pdfPath);
                        expectedPrice = parsePdfMetadata(canonicalItemId).price || 49;
                    }
                } else {
                    const quizPath = resolveSafeQuizPath(cleanId);
                    if (quizPath) {
                        canonicalItemId = cleanId;
                        const content = getCachedQuizContent(quizPath);
                        expectedPrice = Number(content.price) > 0 ? Number(content.price) : 49;
                    }
                }

                const paidAmount = Number(payment?.amount) || 0;
                if (canonicalItemId && paidAmount >= Math.round(expectedPrice * 100)) {
                    const tenYearsSec = 60 * 60 * 24 * 365 * 10;
                    const orderId = String(payment?.order_id || '').trim();
                    if (orderId) {
                        await stateStore.setNx(`rzp:used:${orderId}`, `${cleanEmail}::${canonicalItemId}`, tenYearsSec);
                        await stateStore.del(`rzp:order:${orderId}`);
                    }
                    await stateStore.set(`user:purchases:${cleanEmail}:${canonicalItemId}`, '1', tenYearsSec);
                    await stateStore.sadd(`user:purchases:${cleanEmail}`, canonicalItemId);
                    console.log(`[Webhook] Verified & unlocked purchase for ${maskEmail(cleanEmail)} -> ${canonicalItemId}`);
                }
            }
        }
        res.json({ status: 'ok' });
    } catch (err) {
        res.status(500).json({ error: 'Webhook processing failed.' });
    }
});

// ============================================================================
// 7. CONTENT & EXAM API ENDPOINTS
// ============================================================================
function parsePdfMetadata(fileName) {
    let isAvailable = true;
    let isPremium = false;
    let isUltra = false;
    let price = 0;
    let cleanFileName = fileName;

    if (cleanFileName.toUpperCase().startsWith('SOON_')) {
        isAvailable = false;
        cleanFileName = cleanFileName.replace(/^SOON_/i, '');
    } else if (cleanFileName.toUpperCase().startsWith('ULTRA_') || cleanFileName.toUpperCase().startsWith('PRO_')) {
        isPremium = true;
        if (cleanFileName.toUpperCase().startsWith('ULTRA_')) {
            isUltra = true;
        }
        const priceMatch = cleanFileName.match(/^(?:PRO|ULTRA)_(\d+)_/i);
        if (priceMatch) {
            price = parseInt(priceMatch[1], 10);
            cleanFileName = cleanFileName.replace(/^(?:PRO|ULTRA)_\d+_/i, '');
        } else {
            price = 49;
            cleanFileName = cleanFileName.replace(/^(?:PRO|ULTRA)_/i, '');
        }
    }

    const title = path.basename(cleanFileName, '.pdf')
        .replace(/[_]/g, ' ')
        .replace(/-/g, ' ')
        .replace(/class\s*(9|10|11|12|ix|x|xi|xii)/gi, '')
        .replace(/(physics|chemistry|biology)/gi, '')
        .trim()
        .replace(/\b\w/g, c => c.toUpperCase());

    return {
        name: title || cleanFileName,
        fileName,
        isAvailable,
        isPremium,
        isUltra,
        price
    };
}

app.get('/api/descriptive-questions', async (req, res) => {
    try {
        const token = extractAuthToken(req);
        const authCheck = await verifyAuthToken(token);
        if (!authCheck.valid) return res.status(401).json({ error: authCheck.error });
        syncAuthCookieIfNeeded(req, res, token);

        const now = Date.now();
        if (fsCache.descList.data && now < fsCache.descList.expiresAt) return res.json(fsCache.descList.data);

        const files = getCachedDescFiles();
        const grouped = {
            'IX': { Physics: [], Chemistry: [], Biology: [] },
            'X': { Physics: [], Chemistry: [], Biology: [] },
            'XI': { Biology: [] },
            'XII': { Biology: [] }
        };

        files.forEach(fullPath => {
            const fileName = path.basename(fullPath);
            const lowerPath = fullPath.toLowerCase().replace(/\\/g, '/');
            let cls = 'XI';
            if (lowerPath.includes('/ix/') || lowerPath.includes('class9') || lowerPath.includes('class_9') || lowerPath.includes('class-9')) cls = 'IX';
            else if (lowerPath.includes('/x/') || lowerPath.includes('class10') || lowerPath.includes('class_10') || lowerPath.includes('class-10')) cls = 'X';
            else if (lowerPath.includes('/xi/') || lowerPath.includes('class11') || lowerPath.includes('class_11') || lowerPath.includes('class-11')) cls = 'XI';
            else if (lowerPath.includes('/xii/') || lowerPath.includes('class12') || lowerPath.includes('class_12') || lowerPath.includes('class-12')) cls = 'XII';

            let subject = 'Biology';
            if (lowerPath.includes('physics')) subject = 'Physics';
            else if (lowerPath.includes('chemistry')) subject = 'Chemistry';

            let itemMeta;
            if (fileName.toLowerCase().endsWith('.json')) {
                const c = getCachedQuizContent(fullPath);
                const fileBase = fileName.replace(/\.json$/i, '');
                const isUltra = c.isUltra === true || fileBase.toUpperCase().startsWith('ULTRA_');
                const isPremium = isUltra || c.isPremium === true || fileBase.toUpperCase().startsWith('PRO_');
                const isAvailable = c.isAvailable !== false && !fileBase.toUpperCase().startsWith('SOON_');
                itemMeta = {
                    id: fileBase,
                    title: c.title || fileBase,
                    name: c.title || fileBase,
                    fileName: fileName,
                    isJsonQuiz: true,
                    duration: c.duration || 900,
                    isAvailable,
                    isPremium,
                    isUltra,
                    price: Number(c.price) > 0 ? Number(c.price) : 49
                };
            } else {
                itemMeta = parsePdfMetadata(fileName);
            }

            if (grouped[cls] && grouped[cls][subject]) {
                grouped[cls][subject].push(itemMeta);
            }
        });

        const formatted = [];
        for (const [cls, subjects] of Object.entries(grouped)) {
            for (const [sub, list] of Object.entries(subjects)) {
                if (list.length > 0) formatted.push({ class: cls, subject: sub, papers: list });
            }
        }

        fsCache.descList = { data: formatted, expiresAt: now + CACHE_TTL_MS };
        res.json(formatted);
    } catch (err) {
        console.error('Error reading descriptive questions:', err);
        res.status(500).json([]);
    }
});

// Protected Download Route for Descriptive Papers
app.get('/api/download-descriptive/:fileName', async (req, res) => {
    const rawFileName = String(req.params.fileName || '');
    const upperName = rawFileName.toUpperCase();

    if (upperName.startsWith('SOON_')) {
        return res.status(403).send("This paper is not yet available.");
    }

    // Require Auth for ALL downloads
    const token = extractAuthToken(req);
    const authCheck = await verifyAuthToken(token);
    if (!authCheck.valid) {
        return res.status(401).send("Authentication required. Please sign in on the homepage.");
    }
    syncAuthCookieIfNeeded(req, res, token);

    const isUltra = upperName.startsWith('ULTRA_');
    const isPremium = isUltra || upperName.startsWith('PRO_');
    
    // Check if they are allowed (handles free vs premium vs ultra via our updated function)
    const hasAccess = await checkContentAccess(authCheck.email, rawFileName, isPremium, isUltra);
    if (!hasAccess) {
        return res.status(403).send(isUltra ? "Purchase required to access this Ultra content." : "Your email is not whitelisted for this premium material.");
    }

    const clientIp = getClientIp(req);
    const allowed = await stateStore.checkRateLimit('dl', clientIp, 10, 15 * 60);
    if (!allowed) return res.status(429).send("Rate limit exceeded. Try again in 15 minutes.");


    const filePath = resolveSafeDescriptivePath(rawFileName);
    if (!filePath || !fs.existsSync(filePath)) return res.status(404).send("Descriptive paper not found.");
    res.download(filePath, path.basename(filePath), (err) => {
        if (err && !res.headersSent) res.status(500).send("Failed to download file.");
    });
});

app.get('/api/notes', async (req, res) => {
    try {
        const token = extractAuthToken(req);
        const authCheck = await verifyAuthToken(token);
        if (!authCheck.valid) return res.status(401).json({ error: authCheck.error });
        syncAuthCookieIfNeeded(req, res, token);

        const now = Date.now();
        if (fsCache.notesList.data && now < fsCache.notesList.expiresAt) return res.json(fsCache.notesList.data);

        const files = getCachedNoteFiles();
        const grouped = {
            'IX': { Physics: [], Chemistry: [], Biology: [] },
            'X': { Physics: [], Chemistry: [], Biology: [] },
            'XI': { Biology: [] },
            'XII': { Biology: [] }
        };

        files.forEach(fullPath => {
            const fileName = path.basename(fullPath);
            const lowerPath = fullPath.toLowerCase().replace(/\\/g, '/');
            let cls = 'XI';
            if (lowerPath.includes('/ix/') || lowerPath.includes('class9') || lowerPath.includes('class_9') || lowerPath.includes('class-9')) cls = 'IX';
            else if (lowerPath.includes('/x/') || lowerPath.includes('class10') || lowerPath.includes('class_10') || lowerPath.includes('class-10')) cls = 'X';
            else if (lowerPath.includes('/xi/') || lowerPath.includes('class11') || lowerPath.includes('class_11') || lowerPath.includes('class-11')) cls = 'XI';
            else if (lowerPath.includes('/xii/') || lowerPath.includes('class12') || lowerPath.includes('class_12') || lowerPath.includes('class-12')) cls = 'XII';

            let subject = 'Biology';
            if (lowerPath.includes('physics')) subject = 'Physics';
            else if (lowerPath.includes('chemistry')) subject = 'Chemistry';

            const itemMeta = parsePdfMetadata(fileName);
            if (grouped[cls] && grouped[cls][subject]) {
                grouped[cls][subject].push(itemMeta);
            }
        });

        const formatted = [];
        for (const [cls, subjects] of Object.entries(grouped)) {
            for (const [sub, list] of Object.entries(subjects)) {
                if (list.length > 0) formatted.push({ class: cls, subject: sub, notes: list });
            }
        }

        fsCache.notesList = { data: formatted, expiresAt: now + CACHE_TTL_MS };
        res.json(formatted);
    } catch (err) {
        console.error('Error reading notes directory:', err);
        res.status(500).json([]);
    }
});

// Protected Download Route for Study Notes
app.get('/api/download-note/:fileName', async (req, res) => {
    const rawFileName = String(req.params.fileName || '');
    const upperName = rawFileName.toUpperCase();

    if (upperName.startsWith('SOON_')) {
        return res.status(403).send("This note is not yet available.");
    }

    // Require Auth for ALL downloads
    const token = extractAuthToken(req);
    const authCheck = await verifyAuthToken(token);
    if (!authCheck.valid) {
        return res.status(401).send("Authentication required. Please sign in on the homepage.");
    }
    syncAuthCookieIfNeeded(req, res, token);

    const isUltra = upperName.startsWith('ULTRA_');
    const isPremium = isUltra || upperName.startsWith('PRO_');
    
    // Check if they are allowed (handles free vs premium vs ultra via our updated function)
    const hasAccess = await checkContentAccess(authCheck.email, rawFileName, isPremium, isUltra);
    if (!hasAccess) {
        return res.status(403).send(isUltra ? "Purchase required to access this Ultra content." : "Your email is not whitelisted for this premium material.");
    }

    const clientIp = getClientIp(req);
    const allowed = await stateStore.checkRateLimit('dl', clientIp, 10, 15 * 60);
    if (!allowed) return res.status(429).send("Rate limit exceeded. Try again in 15 minutes.");


    const filePath = resolveSafeNotePath(rawFileName);
    if (!filePath || !fs.existsSync(filePath)) return res.status(404).send("Note file not found.");
    res.download(filePath, path.basename(filePath), (err) => {
        if (err && !res.headersSent) res.status(500).send("Failed to download note.");
    });
});

app.get('/api/quizzes', async (req, res) => {
    try {
        const token = extractAuthToken(req);
        const authCheck = await verifyAuthToken(token);
        if (!authCheck.valid) return res.status(401).json({ error: authCheck.error });
        syncAuthCookieIfNeeded(req, res, token);

        const now = Date.now();
        if (fsCache.quizzesList.data && now < fsCache.quizzesList.expiresAt) return res.json({ success: true, quizzes: fsCache.quizzesList.data });

        const allFiles = getCachedQuizFiles();
        const list = allFiles.map(fp => {
            try {
                const c = getCachedQuizContent(fp);
                const fileBase = path.basename(fp, '.json');
                const isUltra = c.isUltra === true || fileBase.toUpperCase().startsWith('ULTRA_');
                const isPremium = isUltra || c.isPremium === true || fileBase.toUpperCase().startsWith('PRO_');
                const isAvailable = c.isAvailable !== false && !fileBase.toUpperCase().startsWith('SOON_');

                return {
                    id: fileBase,
                    title: c.title || fileBase,
                    category: c.category || 'general',
                    classLevel: c.classLevel || 'xi',
                    subject: c.subject || 'general',
                    unit: c.unit || '',
                    chapter: c.chapter || '',
                    topic: c.topic || '',
                    duration: c.duration || 900,
                    totalQuestions: c.questions ? c.questions.length : 0,
                    isAvailable,
                    isPremium,
                    isUltra,
                    price: Number(c.price) > 0 ? Number(c.price) : 49
                };
            } catch { return null; }
        }).filter(Boolean);

        fsCache.quizzesList = { data: list, expiresAt: now + CACHE_TTL_MS };
        res.json({ success: true, quizzes: list });
    } catch {
        res.status(500).json({ success: false, quizzes: [] });
    }
});

// Returns XOR Encrypted Questions
// 1. Initial Quiz Verification (Returns saved scorecard if already attempted, else total count)
app.get('/api/quiz/:id', async (req, res) => {
    try {
        if (req.get('X-Requested-With') !== 'PioneersPrepApp') return res.status(403).json({ error: "Forbidden" });
        const token = extractAuthToken(req);
        const authCheck = await verifyAuthToken(token, null, false);
        if (!authCheck.valid) return res.status(401).json({ error: authCheck.error });
        syncAuthCookieIfNeeded(req, res, token);

        const cleanId = path.basename(String(req.params.id || '')).trim();
        const filePath = resolveSafeQuizPath(cleanId);
        if (!filePath) return res.status(404).json({ error: "Not found" });

        const content = getCachedQuizContent(filePath);
        const isAvailable = content.isAvailable !== false && !cleanId.toUpperCase().startsWith('SOON_');
        if (!isAvailable) return res.status(403).json({ error: "This test is not yet available." });

        const isUltra = content.isUltra === true || cleanId.toUpperCase().startsWith('ULTRA_');
        const isPremium = isUltra || content.isPremium === true || cleanId.toUpperCase().startsWith('PRO_');
        if (isPremium) {
            const hasAccess = await checkContentAccess(authCheck.email, cleanId, isPremium, isUltra);
            if (!hasAccess) return res.status(402).json({ error: "Payment required to access this content." });
        }

        const existingAttemptPayload = await buildSavedAttemptResponse(authCheck.email, cleanId, content);
        if (existingAttemptPayload) {
            return res.json(existingAttemptPayload);
        }

        const evalType = getQuizEvaluationType(content);
        const pausedRecord = await getPausedExam(authCheck.email, cleanId);
        if (pausedRecord && Number(pausedRecord.remainingSeconds) > 0) {
            return res.json({
                totalQuestions: (content.questions || []).length,
                isPaused: true,
                remainingSeconds: Number(pausedRecord.remainingSeconds),
                evaluationType: evalType
            });
        }

        const session = await getOrCreateExamSession(authCheck.signature, cleanId, null, false);
        if (session.error) return res.status(403).json({ error: session.error });

        res.json({
            totalQuestions: (content.questions || []).length,
            remainingSeconds: getSessionRemainingSeconds(session),
            evaluationType: evalType
        });
    } catch {
        res.status(500).json({ error: "Failed to read quiz file." });
    }
});

// 2. JIT Single Question Delivery (Protected by Velocity Wall, Device Lock & Invisible Steganography)
app.get('/api/quiz/:id/question/:index', async (req, res) => {
    try {
        if (req.get('X-Requested-With') !== 'PioneersPrepApp') return res.status(403).json({ error: "Forbidden" });
        const token = extractAuthToken(req);
        const authCheck = await verifyAuthToken(token, null, false);
        if (!authCheck.valid) return res.status(401).json({ error: authCheck.error });

        // Layer 2: Per-Student Anti-Scraping Velocity Wall (allows normal clicking, blocks automated bulk dumpers)
        if (!checkRamVelocity(authCheck.email, 'q_fetch_burst', 5, 3000)) {
            return res.status(429).json({ error: "Fetching questions too rapidly. Please wait a moment." });
        }

        const cleanId = path.basename(String(req.params.id || '')).trim();
        const index = parseInt(req.params.index, 10);
        const filePath = resolveSafeQuizPath(cleanId);

        const sessionKey = `exam:session:${authCheck.signature}`;
        const rawSession = await stateStore.get(sessionKey);
        if (!rawSession) return res.status(403).json({ error: "No active session." });

        const session = typeof rawSession === 'string' ? JSON.parse(rawSession) : rawSession;

        // Layer 3: Device-Class Session Lock Verification
        const savedDevice = await stateStore.get(`exam:device:${authCheck.signature}`);
        const currentDevice = getCoarseDeviceSignature(req);
        if (savedDevice && savedDevice !== currentDevice) {
            return res.status(403).json({ error: "Security Violation: Concurrent access from a different device detected." });
        }

        const seedKey = session.signature || authCheck.signature;

        const content = getCachedQuizContent(filePath);
        const rawQuestions = content.questions || [];
        if (index < 0 || index >= rawQuestions.length) return res.status(400).json({ error: "Invalid index." });

        const qOrder = getDeterministicPermutation(rawQuestions.length, `${seedKey}:${cleanId}:q`);
        const origIdx = qOrder[index];
        const q = rawQuestions[origIdx];
        const qType = getNormalizedQuestionType(q);
        let clientOptions = q.options || [];

        if (qType === 'mcq' && Array.isArray(q.options) && q.options.length > 1) {
            const optOrder = getSafeOptionPermutation(q.options, `${seedKey}:${cleanId}:opt:${origIdx}`);
            clientOptions = optOrder.map(oIdx => q.options[oIdx]);
        }

        // Compute dynamic Section A / B / C banner metadata for mixed-type papers
        let sectionInfo = null;
        let mcqCount = 0, fibCount = 0, descCount = 0;
        for (let i = 0; i < rawQuestions.length; i++) {
            const t = getNormalizedQuestionType(rawQuestions[i]);
            if (t === 'mcq') mcqCount++;
            else if (t === 'fill_in_the_blanks' || t === 'fib') fibCount++;
            else descCount++;
        }
        const activeBuckets = [
            { key: 'mcq', title: 'Multiple Choice Questions', count: mcqCount },
            { key: 'fib', title: 'Fill in the Blanks', count: fibCount },
            { key: 'desc', title: 'Descriptive / Written Answers', count: descCount }
        ].filter(b => b.count > 0);

        if (activeBuckets.length > 1) {
            const currentBucketKey = qType === 'mcq'
                ? 'mcq'
                : ((qType === 'fill_in_the_blanks' || qType === 'fib') ? 'fib' : 'desc');
            let runningStart = 1;
            for (let bIdx = 0; bIdx < activeBuckets.length; bIdx++) {
                const b = activeBuckets[bIdx];
                const rangeEnd = runningStart + b.count - 1;
                if (b.key === currentBucketKey) {
                    sectionInfo = {
                        key: b.key,
                        letter: String.fromCharCode(65 + bIdx),
                        title: b.title,
                        range: `Q.${runningStart} – Q.${rangeEnd}`
                    };
                    break;
                }
                runningStart = rangeEnd + 1;
            }
        }

        // Layer 2: Embed invisible zero-width student fingerprint into question text
        const watermarkedQuestion = embedInvisibleWatermark(q.question, authCheck.email);
        const sanitized = {
            type: qType,
            question: watermarkedQuestion,
            options: clientOptions,
            section: sectionInfo,
            marks: Number(q.marks) > 0 ? Number(q.marks) : null
        };
        const payload = xorCipher(JSON.stringify(sanitized), seedKey);

        res.json({ payload });
    } catch {
        res.status(500).json({ error: "Failed to fetch question." });
    }
});

app.post('/api/start-quiz', async (req, res) => {
    try {
        const token = extractAuthToken(req);
        const authCheck = await verifyAuthToken(token, null, false);
        if (!authCheck.valid) return res.status(401).json({ error: authCheck.error });
        syncAuthCookieIfNeeded(req, res, token);

        const { quizId, duration } = req.body;
        const cleanId = path.basename(String(quizId || '')).trim();
        const filePath = resolveSafeQuizPath(cleanId);
        if (!filePath) return res.status(400).json({ error: "Invalid quiz ID." });

        const content = getCachedQuizContent(filePath);
        const isAvailable = content.isAvailable !== false && !cleanId.toUpperCase().startsWith('SOON_');
        if (!isAvailable) {
            return res.status(403).json({ error: "This test is not yet available." });
        }

        const isUltra = content.isUltra === true || cleanId.toUpperCase().startsWith('ULTRA_');
        const isPremium = isUltra || content.isPremium === true || cleanId.toUpperCase().startsWith('PRO_');
        if (isPremium) {
            const hasAccess = await checkContentAccess(authCheck.email, cleanId, isPremium, isUltra);
            if (!hasAccess) {
                return res.status(402).json({ error: "Payment required to access this content." });
            }
        }

        const existingAttemptPayload = await buildSavedAttemptResponse(authCheck.email, cleanId, content);
        if (existingAttemptPayload) {
            return res.json(existingAttemptPayload);
        }

        const evalType = getQuizEvaluationType(content);
        const pausedRecord = await getPausedExam(authCheck.email, cleanId);
        let session;
        let resumedPayload = null;

        if (pausedRecord && Number(pausedRecord.remainingSeconds) > 0) {
            session = await getOrCreateExamSession(authCheck.signature, cleanId, duration, true, pausedRecord);
            await deletePausedExam(authCheck.email, cleanId);

            const restoredAnswers = { ...(pausedRecord.userAnswers || {}) };
            await Promise.all(
                Object.entries(restoredAnswers).map(async ([k, v]) => {
                    if (typeof v === 'string' && v.startsWith('IMG_REF::')) {
                        try {
                            const dataUrl = await loadAnswerImage(v, authCheck.email, cleanId);
                            if (dataUrl) restoredAnswers[k] = dataUrl;
                        } catch {}
                    }
                })
            );

            res.setHeader('Cache-Control', 'no-store');
            resumedPayload = {
                resumed: true,
                currentQuestionIndex: Number(pausedRecord.currentQuestionIndex) || 0,
                savedAnswers: restoredAnswers,
                skippedQuestions: Array.isArray(pausedRecord.skippedQuestions) ? pausedRecord.skippedQuestions : []
            };
        } else {
            session = await getOrCreateExamSession(authCheck.signature, cleanId, duration, true, null);
        }

        if (session.error) return res.status(403).json({ error: session.error });

        // Layer 3: Lock this exam session to the student's current device class
        const currentDevice = getCoarseDeviceSignature(req);
        await stateStore.set(`exam:device:${authCheck.signature}`, currentDevice, 60 * 60 * 6);

        res.json({
            startTime: session.startTime,
            activeSegmentStartTime: session.activeSegmentStartTime,
            duration: session.duration,
            remainingSeconds: session.segmentRemainingSeconds,
            signature: session.signature,
            cipherKey: session.xorKey,
            evaluationType: evalType,
            ...(resumedPayload || { resumed: false })
        });
    } catch {
        res.status(500).json({ error: "Failed to start quiz session." });
    }
});

// Pause an active test and freeze exact server-side remaining time + progress
app.post('/api/pause-quiz', (req, res, next) => {
    submitJsonParser(req, res, (err) => {
        if (err) return res.status(400).json({ success: false, error: 'Invalid or oversized pause payload.' });
        next();
    });
}, async (req, res) => {
    try {
        const token = extractAuthToken(req);
        const authCheck = await verifyAuthToken(token, null, false);
        if (!authCheck.valid) return res.status(401).json({ success: false, error: authCheck.error });
        syncAuthCookieIfNeeded(req, res, token);

        const { quizId, currentQuestionIndex, userAnswers, skippedQuestions } = req.body || {};
        const cleanId = path.basename(String(quizId || '')).trim();
        const filePath = resolveSafeQuizPath(cleanId);
        if (!filePath) return res.status(400).json({ success: false, error: 'Invalid quiz ID.' });

        const sessionKey = `exam:session:${authCheck.signature}`;
        const rawSession = await stateStore.get(sessionKey);
        if (!rawSession) return res.status(400).json({ success: false, error: 'No active quiz session to pause.' });

        const session = typeof rawSession === 'string' ? JSON.parse(rawSession) : rawSession;
        if (session.quizId !== cleanId) {
            return res.status(400).json({ success: false, error: 'Active session does not match this quiz.' });
        }

        const savedDevice = await stateStore.get(`exam:device:${authCheck.signature}`);
        if (savedDevice && savedDevice !== getCoarseDeviceSignature(req)) {
            return res.status(403).json({ success: false, error: 'Security Violation: Concurrent access from a different device detected.' });
        }

        const alreadySubmitted = await getPermanentStudentAttempt(authCheck.email, cleanId);
        if (alreadySubmitted) {
            await stateStore.del(sessionKey);
            return res.status(403).json({ success: false, error: 'This quiz has already been submitted.' });
        }

        const remainingSeconds = getSessionRemainingSeconds(session);
        if (remainingSeconds <= 1) {
            return res.status(400).json({ success: false, error: 'Time is almost up; please submit the test.' });
        }

        const { storedAnswers } = await persistAnswersWithImageRefs(authCheck.email, cleanId, userAnswers || {});
        const pausedRecord = {
            quizId: cleanId,
            duration: session.duration,
            remainingSeconds,
            originalStartTime: session.startTime,
            seedKey: session.signature,
            currentQuestionIndex: Math.max(0, parseInt(currentQuestionIndex, 10) || 0),
            userAnswers: storedAnswers,
            skippedQuestions: Array.isArray(skippedQuestions) ? skippedQuestions.slice(0, 500) : [],
            pausedAt: new Date().toISOString()
        };

        await savePausedExam(authCheck.email, cleanId, pausedRecord);
        await stateStore.del(sessionKey);

        res.json({ success: true, remainingSeconds });
    } catch (err) {
        res.status(500).json({ success: false, error: 'Failed to pause quiz.' });
    }
});

const USERS_FILE_PATH = path.join(__dirname, 'users.json');

async function getRegisteredStudentProfile(rawEmail) {
    const cleanEmail = String(rawEmail || '').trim().toLowerCase();
    if (!cleanEmail) return null;

    // 1. Check Redis Permanent Profile Store
    try {
        const rawProfile = await stateStore.get(`user:profile:${cleanEmail}`);
        if (rawProfile) {
            const parsed = typeof rawProfile === 'string' ? JSON.parse(rawProfile) : rawProfile;
            if (parsed && parsed.firstName && parsed.lastName) return parsed;
        }
    } catch {}

    // 2. Check Local users.json Backup File
    try {
        if (fs.existsSync(USERS_FILE_PATH)) {
            const usersMap = JSON.parse(await fs.promises.readFile(USERS_FILE_PATH, 'utf8'));
            if (usersMap && usersMap[cleanEmail] && usersMap[cleanEmail].firstName) {
                const profile = usersMap[cleanEmail];
                const tenYearsSec = 60 * 60 * 24 * 365 * 10;
                await stateStore.set(`user:profile:${cleanEmail}`, profile, tenYearsSec);
                return profile;
            }
        }
    } catch {}

    // 3. Fallback: Check Historical Quiz Submissions so past students are automatically recognized
    try {
        const history = await getHistoricalSubmissions();
        for (let i = history.length - 1; i >= 0; i--) {
            const item = history[i];
            if (item && String(item.email || '').trim().toLowerCase() === cleanEmail && item.firstName && item.lastName) {
                const profile = {
                    firstName: String(item.firstName).trim().toUpperCase(),
                    lastName: String(item.lastName).trim().toUpperCase(),
                    email: cleanEmail
                };
                await saveRegisteredStudentProfile(cleanEmail, profile.firstName, profile.lastName);
                return profile;
            }
        }
    } catch {}

    return null;
}

// Wipe local legacy OTP users.json once on startup
try {
    if (fs.existsSync(USERS_FILE_PATH)) fs.unlinkSync(USERS_FILE_PATH);
} catch {}

async function saveRegisteredStudentProfile(rawEmail, firstName, lastName) {
    const cleanEmail = String(rawEmail || '').trim().toLowerCase();
    const profile = {
        firstName: String(firstName || '').trim().toUpperCase().slice(0, 60),
        lastName: String(lastName || '').trim().toUpperCase().slice(0, 60),
        email: cleanEmail,
        updatedAt: new Date().toISOString()
    };
    const tenYearsSec = 60 * 60 * 24 * 365 * 10;
    await stateStore.set(`user:profile:${cleanEmail}`, profile, tenYearsSec);

    try {
        let usersMap = {};
        if (fs.existsSync(USERS_FILE_PATH)) {
            usersMap = JSON.parse(await fs.promises.readFile(USERS_FILE_PATH, 'utf8')) || {};
        }
        usersMap[cleanEmail] = profile;
        await fs.promises.writeFile(USERS_FILE_PATH, JSON.stringify(usersMap, null, 2), { mode: 0o600 });
    } catch {}
    return profile;
}

app.post('/api/auth/google', async (req, res) => {
    try {
        const clientIp = getClientIp(req);
        const allowed = await stateStore.checkRateLimit('verify', clientIp, 20, 15 * 60);
        if (!allowed) {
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
            // 1. Verify the access token belongs to our GOOGLE_CLIENT_ID
            const tokenInfoRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(accessToken)}`);
            if (!tokenInfoRes.ok) {
                return res.status(401).json({ success: false, error: 'Invalid Google access token.' });
            }
            const tokenInfo = await tokenInfoRes.json();
            if (tokenInfo.aud !== expectedClientId && tokenInfo.azp !== expectedClientId) {
                return res.status(403).json({ success: false, error: 'Security Alert: Client ID mismatch.' });
            }

            // 2. Fetch the user's verified Google profile details
            const profileRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
                headers: { 'Authorization': `Bearer ${accessToken}` }
            });
            if (!profileRes.ok) {
                return res.status(401).json({ success: false, error: 'Could not retrieve Google profile.' });
            }
            const profile = await profileRes.json();
            if (!profile.email || !profile.email_verified) {
                return res.status(400).json({ success: false, error: 'Google account email is not verified.' });
            }

            email = String(profile.email).trim().toLowerCase();
            googleFirstName = String(profile.given_name || (profile.name ? profile.name.split(' ')[0] : 'STUDENT')).trim().toUpperCase().slice(0, 60);
            googleLastName = String(profile.family_name || (profile.name && profile.name.split(' ').length > 1 ? profile.name.split(' ').slice(1).join(' ') : '.')).trim().toUpperCase().slice(0, 60);
        } else if (credential && typeof credential === 'string') {
            // Verify Google One Tap ID token
            const idRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
            if (!idRes.ok) {
                return res.status(401).json({ success: false, error: 'Invalid Google ID token.' });
            }
            const idInfo = await idRes.json();
            if (idInfo.aud !== expectedClientId) {
                return res.status(403).json({ success: false, error: 'Security Alert: Client ID mismatch.' });
            }
            if (!idInfo.email || String(idInfo.email_verified) !== 'true') {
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
            return res.status(401).json({ success: false, error: 'Security Alert: This Google sign-in token has already been used.' });
        }

        // Always use and sync the student's verified Google Account name
        const finalFirstName = googleFirstName || 'STUDENT';
        const finalLastName = googleLastName || '.';
        await stateStore.del(`blacklist:email:${email}`); // Clear deregistration block so they can re-register
        await saveRegisteredStudentProfile(email, finalFirstName, finalLastName);

        const tokenData = `${email}|${encodeURIComponent(finalFirstName)}|${encodeURIComponent(finalLastName)}|${Date.now()}|G2_${crypto.randomBytes(8).toString('hex')}`;
        const signature = crypto.createHmac('sha256', SECRET).update(tokenData).digest('hex');
        const authToken = `${tokenData}|||${signature}`;

        await stateStore.set(`ip:verified:${clientIp}`, '1', TOKEN_MAX_AGE_SEC);

        res.cookie(AUTH_COOKIE_NAME, authToken, getStudentCookieOptions(req));
        res.setHeader('Cache-Control', 'no-store');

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
// Spam-Proof 6-Digit Verification Code Sender (No External Links or Emojis to Trigger Phishing Filters)
app.post('/api/auth/mail-app/send', async (req, res) => {
    try {
        const clientIp = getClientIp(req);
        const allowed = await stateStore.checkRateLimit('mail_send', clientIp, 6, 10 * 60);
        if (!allowed) return res.status(429).json({ success: false, error: 'Too many requests. Please wait a few minutes.' });

        const rawEmail = String(req.body.email || '').trim().toLowerCase();
        if (!rawEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
            return res.status(400).json({ success: false, error: 'Please enter a valid email address.' });
        }

        const existingProfile = await getRegisteredStudentProfile(rawEmail);
        const code = String(crypto.randomInt(100000, 999999));
        await stateStore.set(`mailauth:otp:${rawEmail}`, code, 600); // Valid 10 mins

        const scriptURL = process.env.APP_SCRIPT_URL;
        if (!scriptURL || !APPS_SECRET) {
            return res.status(500).json({ success: false, error: 'Mail service not configured on server.' });
        }

        await fetch(scriptURL, {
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

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: 'Could not send verification email.' });
    }
});

// 1-Tap Magic Link Handler (Approves original iOS Safari/PWA tab AND signs in current tab)
app.get('/api/auth/mail-app/magic', async (req, res) => {
    try {
        const rawT = String(req.query.t || '');
        if (!rawT) return res.status(400).send('Invalid sign-in link.');

        const decoded = Buffer.from(rawT, 'base64url').toString('utf8');
        if (!decoded.includes('|||')) return res.status(400).send('Malformed sign-in link.');

        const [magicPayload, sig] = decoded.split('|||');
        const expectedSig = crypto.createHmac('sha256', SECRET).update(`MAGIC:${magicPayload}`).digest('hex');
        if (!safeCompareHex(sig, expectedSig)) return res.status(403).send('Invalid or expired sign-in link.');

        const [cleanEmail, pollId, issuedAtStr] = magicPayload.split('|');
        const issuedAt = parseInt(issuedAtStr, 10);
        if (!cleanEmail || isNaN(issuedAt) || (Date.now() - issuedAt) > 10 * 60 * 1000) {
            return res.status(403).send('This sign-in link has expired. Please request a new one.');
        }

        const existingProfile = await getRegisteredStudentProfile(cleanEmail);
        const finalFirstName = (existingProfile && existingProfile.firstName) ? existingProfile.firstName : cleanEmail.split('@')[0].toUpperCase().slice(0, 60);
        const finalLastName = (existingProfile && existingProfile.lastName) ? existingProfile.lastName : '.';

        await stateStore.del(`blacklist:email:${cleanEmail}`);
        await saveRegisteredStudentProfile(cleanEmail, finalFirstName, finalLastName);

        const tokenData = `${cleanEmail}|${encodeURIComponent(finalFirstName)}|${encodeURIComponent(finalLastName)}|${Date.now()}|G2_${crypto.randomBytes(8).toString('hex')}`;
        const signature = crypto.createHmac('sha256', SECRET).update(tokenData).digest('hex');
        const authToken = `${tokenData}|||${signature}`;

        const clientIp = getClientIp(req);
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

// Cross-App Polling Endpoint (Auto-completes login in Safari/PWA as soon as user taps Magic Link in Apple Mail/Gmail)
app.get('/api/auth/mail-app/poll', async (req, res) => {
    try {
        const pollId = String(req.query.pollId || '').trim();
        if (!pollId) return res.json({ approved: false });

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

app.post('/api/auth/mail-app/verify', async (req, res) => {
    try {
        const clientIp = getClientIp(req);
        const allowed = await stateStore.checkRateLimit('mail_verify', clientIp, 15, 15 * 60);
        if (!allowed) return res.status(429).json({ success: false, error: 'Too many attempts. Please wait.' });

        const cleanEmail = String(req.body.email || '').trim().toLowerCase();
        const code = String(req.body.code || '').trim();
        const inputFirst = String(req.body.firstName || '').trim().toUpperCase().slice(0, 60);
        const inputLast = String(req.body.lastName || '').trim().toUpperCase().slice(0, 60);

        if (!cleanEmail || !code) {
            return res.status(400).json({ success: false, error: 'Email and verification code are required.' });
        }

        const savedCode = await stateStore.get(`mailauth:otp:${cleanEmail}`);
        if (!savedCode || !safeCompareStrings(String(savedCode), code)) {
            const failKey = `mailauth:fails:${cleanEmail}`;
            const failCount = Number(await stateStore.get(failKey) || 0) + 1;
            if (failCount >= 5) {
                await stateStore.del(`mailauth:otp:${cleanEmail}`);
                await stateStore.del(failKey);
                return res.status(401).json({ success: false, error: 'Too many wrong codes. Please request a new OTP.' });
            }
            await stateStore.set(failKey, String(failCount), 600);
            return res.status(401).json({ success: false, error: 'Invalid or expired code. Please check your Gmail / Mail app.' });
        }
        await stateStore.del(`mailauth:otp:${cleanEmail}`);
        await stateStore.del(`mailauth:fails:${cleanEmail}`);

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

// Safe Session Status Endpoint (Returns non-secret UI metadata from HttpOnly cookie)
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

// Secure Logout Endpoint (Token Revocation)
app.post('/api/logout', async (req, res) => {
    try {
        const token = parseCookieFromString(req.headers['cookie'], AUTH_COOKIE_NAME);
        if (token) {
            const parts = token.split('|||');
            if (parts.length === 2) {
                const signature = parts[1];
                await stateStore.set(`blacklist:token:${signature}`, '1', TOKEN_MAX_AGE_SEC);
            }
        }
        res.clearCookie(AUTH_COOKIE_NAME, getStudentCookieOptions(req, true));
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false });
    }
});
// Implementation 7: Per-Exam Replay Lock, Persistent Cookie & Redis Leaderboard
app.post('/api/submit', preSubmitSecurityGuard, (req, res, next) => {
    submitJsonParser(req, res, async (err) => {
        if (err) {
            return res.status(400).json({ success: false, error: 'Invalid or oversized submission payload.' });
        }
        next();
    });
}, async (req, res) => {
    const rawEmail = req.body.email ? String(req.body.email).trim().toLowerCase().slice(0, 120) : null;
    const { className, chapterTitle, quizId, userAnswers, serverStartTime, timerSignature, quizDuration } = req.body;

    const tokenToVerify = extractAuthToken(req);
    const authCheck = await verifyAuthToken(tokenToVerify, rawEmail, false);
    if (!authCheck.valid) {
        return res.status(401).json({ success: false, error: authCheck.error });
    }
    syncAuthCookieIfNeeded(req, res, tokenToVerify);

    const firstName = authCheck.firstName || (req.body.firstName ? String(req.body.firstName).trim().toUpperCase().slice(0, 60) : 'UNKNOWN');
    const lastName = authCheck.lastName || (req.body.lastName ? String(req.body.lastName).trim().toUpperCase().slice(0, 60) : 'NAME');
    const email = authCheck.email;

    const cleanQuizId = path.basename(String(quizId || '')).trim();
    const filePath = resolveSafeQuizPath(cleanQuizId);
    if (!filePath) {
        return res.status(400).json({ success: false, error: 'Invalid quiz ID.' });
    }

    // Fail-closed access & availability check on submission
    const preContent = getCachedQuizContent(filePath);
    const isQuizAvailable = preContent.isAvailable !== false && !cleanQuizId.toUpperCase().startsWith('SOON_');
    if (!isQuizAvailable) {
        return res.status(403).json({ success: false, error: 'This test is not yet available.' });
    }
    const isUltraQuiz = preContent.isUltra === true || cleanQuizId.toUpperCase().startsWith('ULTRA_');
    const isPremiumQuiz = isUltraQuiz || preContent.isPremium === true || cleanQuizId.toUpperCase().startsWith('PRO_');
    if (isPremiumQuiz) {
        const hasAccess = await checkContentAccess(email, cleanQuizId, isPremiumQuiz, isUltraQuiz);
        if (!hasAccess) {
            return res.status(403).json({ success: false, error: 'Unauthorized quiz submission.' });
        }
    }

    // Enforce device-class session lock on submission
    const savedDevice = await stateStore.get(`exam:device:${authCheck.signature}`);
    if (savedDevice && savedDevice !== getCoarseDeviceSignature(req)) {
        return res.status(403).json({ success: false, error: 'Security Violation: Submission from a different device rejected.' });
    }

    const sessionKey = `exam:session:${authCheck.signature}`;
    const rawLockedSession = await stateStore.get(sessionKey);
    const lockedSession = rawLockedSession ? (typeof rawLockedSession === 'string' ? JSON.parse(rawLockedSession) : rawLockedSession) : null;

    const officialDuration = getOfficialQuizDuration(cleanQuizId, null);
    const effectiveStartTime = (lockedSession && lockedSession.quizId === cleanQuizId) ? lockedSession.startTime : Number(serverStartTime);
    const effectiveDuration = (lockedSession && lockedSession.quizId === cleanQuizId) ? lockedSession.duration : officialDuration;

    if (!effectiveStartTime || !timerSignature || !effectiveDuration) {
        return res.status(400).json({ success: false, error: 'Missing quiz timer credentials.' });
    }

    const expectedTimerSig = crypto.createHmac('sha256', SECRET).update(`${cleanQuizId}:${effectiveDuration}:${effectiveStartTime}`).digest('hex');
    if (!safeCompareHex(timerSignature, expectedTimerSig)) {
        return res.status(400).json({ success: false, error: 'Tampered timer token detected.' });
    }

    // Support pause-resumed timing using active segment start + remaining budget
    const activeSegStart = (lockedSession && lockedSession.quizId === cleanQuizId && lockedSession.activeSegmentStartTime)
        ? Number(lockedSession.activeSegmentStartTime)
        : effectiveStartTime;
    const allowedWindowSec = (lockedSession && lockedSession.quizId === cleanQuizId && lockedSession.segmentRemainingSeconds !== undefined)
        ? Number(lockedSession.segmentRemainingSeconds)
        : effectiveDuration;

    const elapsedSeconds = (Date.now() - activeSegStart) / 1000;
    if (elapsedSeconds < 0 || elapsedSeconds > allowedWindowSec + 120) {
        return res.status(400).json({ success: false, error: 'Quiz time limit exceeded.' });
    }

    // Atomic per-student per-quiz lock (blocks 2-tab double-attempt & race exploits)
    const studentQuizLockKey = `sub:student:${email}:${cleanQuizId}`;
    const acquiredStudentLock = await stateStore.setNx(studentQuizLockKey, '1', 60);
    if (!acquiredStudentLock) {
        return res.status(429).json({ success: false, error: 'Submission is already being processed.' });
    }

    const existingAttempt = await getPermanentStudentAttempt(email, cleanQuizId);
    if (existingAttempt) {
        await stateStore.del(studentQuizLockKey);
        return res.status(403).json({ success: false, error: 'You have already submitted this test.' });
    }

    // Per-exam submission lock & replay guard
    const lockKey = `sub:lock:${expectedTimerSig}`;
    const acquired = await stateStore.setNx(lockKey, '1', 60);
    if (!acquired) {
        await stateStore.del(studentQuizLockKey);
        return res.status(429).json({ success: false, error: 'Submission is already being processed.' });
    }

    const markedUnused = await stateStore.setNx(`exam:used:${expectedTimerSig}`, '1', TOKEN_MAX_AGE_SEC);
    if (!markedUnused) {
        await stateStore.del(lockKey);
        await stateStore.del(studentQuizLockKey);
        return res.status(403).json({ success: false, error: 'This quiz attempt has already been submitted.' });
    }
    await stateStore.del(sessionKey);
    await deletePausedExam(email, cleanQuizId);

    try {
        const safeUserAnswers = (userAnswers && typeof userAnswers === 'object') ? userAnswers : {};
        const content = getCachedQuizContent(filePath);
        const realQuestions = content.questions || [];
        const evalType = getQuizEvaluationType(content);
        const isAdminEval = (evalType === 'administrator');

        // Persist uploaded answer images cleanly into dedicated storage keys (IMG_REF::<id>)
        const { storedAnswers: sanitizedAnswersToSave, resolvedImagesByKey } =
            await persistAnswersWithImageRefs(email, cleanQuizId, safeUserAnswers);

        let correctCount = 0, incorrectCount = 0, attemptedCount = 0;
        const totalCount = realQuestions.length;

        const seedCandidates = [expectedTimerSig];
        if (authCheck.signature && authCheck.signature !== expectedTimerSig) {
            seedCandidates.push(authCheck.signature);
        }

        let bestEval = null;
        for (const seedKey of seedCandidates) {
            let cCount = 0, iCount = 0, aCount = 0;
            const qOrder = getDeterministicPermutation(totalCount, `${seedKey}:${cleanQuizId}:q`);
            const origToClientIndex = new Array(totalCount);
            qOrder.forEach((origIdx, clientIdx) => {
                origToClientIndex[origIdx] = clientIdx;
            });

            let html = `<table border="1" cellpadding="8" cellspacing="0" style="border-collapse:collapse;width:100%;font-family:Arial,sans-serif;"><tr style="background-color:#f1f5f9;text-align:left;"><th>#</th><th>Question</th><th>Student's Selection</th><th>Correct Option</th><th>Status</th></tr>`;

            realQuestions.forEach((q, origIndex) => {
                const clientIdx = origToClientIndex[origIndex];
                const keyStr = clientIdx.toString();
                const response = sanitizedAnswersToSave[keyStr] !== undefined ? sanitizedAnswersToSave[keyStr] : sanitizedAnswersToSave[clientIdx];
                const resolvedImg = resolvedImagesByKey[keyStr] || resolvedImagesByKey[clientIdx] || null;
                const attempted = response !== undefined && response !== null && response !== "";
                if (attempted) aCount++;

                const qType = getNormalizedQuestionType(q);
                let isCorrect = false, selText = "Skipped", corrText = "N/A", rawStatus = "Skipped", statusColor = "yellow";

                if (qType === 'fill_in_the_blanks' || qType === 'fib') {
                    selText = attempted ? escapeHtml(String(response).slice(0, 500)) : "Skipped";
                    corrText = escapeHtml(q.answer_text || q.model_answer || "Refer to marking scheme");
                    if (isAdminEval) {
                        rawStatus = attempted ? "Pending Review" : "Skipped";
                        statusColor = attempted ? "lightblue" : "yellow";
                    } else {
                        isCorrect = attempted && String(response).trim().toLowerCase() === String(q.answer_text || q.model_answer || '').trim().toLowerCase();
                        if (isCorrect) cCount++; else if (attempted) iCount++;
                        rawStatus = isCorrect ? "Correct" : (attempted ? "Incorrect" : "Skipped");
                        statusColor = isCorrect ? "lightgreen" : (attempted ? "lightcoral" : "yellow");
                    }
                } else if (qType === 'mcq') {
                    const clientOptIdx = parseInt(response, 10);
                    const optOrder = getSafeOptionPermutation(q.options || [], `${seedKey}:${cleanQuizId}:opt:${origIndex}`);
                    const actualOptIdx = (attempted && !isNaN(clientOptIdx) && optOrder[clientOptIdx] !== undefined) ? optOrder[clientOptIdx] : clientOptIdx;

                    selText = attempted ? escapeHtml(q.options?.[actualOptIdx] || "Unknown") : "Skipped";
                    corrText = q.options?.[q.answer] !== undefined ? escapeHtml(q.options[q.answer]) : "N/A";
                    if (isAdminEval) {
                        rawStatus = attempted ? "Pending Review" : "Skipped";
                        statusColor = attempted ? "lightblue" : "yellow";
                    } else {
                        isCorrect = attempted && actualOptIdx === q.answer;
                        if (isCorrect) cCount++; else if (attempted) iCount++;
                        rawStatus = isCorrect ? "Correct" : (attempted ? "Incorrect" : "Skipped");
                        statusColor = isCorrect ? "lightgreen" : (attempted ? "lightcoral" : "yellow");
                    }
                } else {
                    if (attempted && resolvedImg) {
                        selText = `<img src="${resolvedImg}" style="max-width:260px;border-radius:4px;" />`;
                    } else {
                        selText = attempted ? escapeHtml(String(response).slice(0, 2000)) : "Skipped";
                    }
                    corrText = escapeHtml(q.model_answer || "Refer to marking scheme");
                    if (attempted) {
                        rawStatus = isAdminEval ? "Pending Review" : "Needs Review";
                        statusColor = isAdminEval ? "lightblue" : "orange";
                    }
                }

                let questionText = escapeHtml(q.question || "N/A");
                if (q.explanation) {
                    questionText += `<br><br><span style="color: green;"><b>Explanation:</b> ${escapeHtml(q.explanation)}</span>`;
                }

                html += `<tr><td>${origIndex + 1}</td><td>${questionText}</td><td>${selText}</td><td>${corrText}</td><td style="text-align:center;"><span style="background-color:${statusColor};color:black;font-weight:bold;padding:4px 8px;border-radius:4px;">${rawStatus}</span></td></tr>`;
            });
            html += `</table>`;

            if (!bestEval || cCount > bestEval.cCount) {
                bestEval = { cCount, iCount, aCount, html, seedKey };
            }
            if (lockedSession && lockedSession.signature === expectedTimerSig) break;
        }

        correctCount = isAdminEval ? null : bestEval.cCount;
        incorrectCount = isAdminEval ? null : bestEval.iCount;
        attemptedCount = bestEval.aCount;
        const winningSeedKey = bestEval.seedKey || expectedTimerSig;
        const breakdownHtml = bestEval.html;

        const skippedCount = Math.max(0, totalCount - attemptedCount);
        const scorePercentage = (!isAdminEval && totalCount > 0) ? Number(((correctCount / totalCount) * 100).toFixed(1)) : null;
        const accuracyPercentage = (!isAdminEval && attemptedCount > 0) ? Number(((correctCount / attemptedCount) * 100).toFixed(1)) : null;

        const cleanClassName = String(className || '').trim().slice(0, 40);
        const cleanChapterTitle = String(chapterTitle || content.title || 'Quiz').trim().slice(0, 120);
        const fullTitle = (cleanClassName && !cleanChapterTitle.startsWith(cleanClassName)) ? `${cleanClassName} - ${cleanChapterTitle}` : cleanChapterTitle;
        const timestampIso = new Date().toISOString();

        await savePermanentStudentAttempt(email, cleanQuizId, {
            quizId: cleanQuizId,
            chapterTitle: fullTitle,
            evaluationType: evalType,
            seedKey: winningSeedKey,
            userAnswers: sanitizedAnswersToSave,
            score: correctCount,
            total: totalCount,
            correct: correctCount,
            incorrect: incorrectCount,
            attempted: attemptedCount,
            skipped: skippedCount,
            scorePercentage,
            accuracyPercentage,
            timestamp: timestampIso
        });

        const payload = {
            quizId: cleanQuizId,
            evaluationType: evalType,
            firstName: escapeHtml(firstName), lastName: escapeHtml(lastName), email: escapeHtml(email),
            className: escapeHtml(cleanClassName), chapterTitle: escapeHtml(fullTitle),
            subject: `New Quiz Submission - ${fullTitle} - ${firstName} ${lastName}`.trim(),
            score: isAdminEval ? 'Pending Admin Review' : correctCount,
            total: totalCount, attempted: attemptedCount, skipped: skippedCount,
            correct: isAdminEval ? 'Pending' : correctCount,
            incorrect: isAdminEval ? 'Pending' : incorrectCount,
            scorePercentage: isAdminEval ? 'Pending' : scorePercentage,
            accuracyPercentage: isAdminEval ? 'Pending' : accuracyPercentage,
            breakdown: breakdownHtml, targetEmail: ADMIN_EMAIL, secretKey: APPS_SECRET
        };

        const lightweightBreakdown = breakdownHtml.replace(/<img src="data:image\/[^;]+;base64,[^"]+"[^>]*>/g, '[Image submitted - View in Admin Portal PDF]');
        const lightweightPayload = { ...payload, score: correctCount, breakdown: lightweightBreakdown };

        await queueSubmissionBackup({ timestamp: timestampIso, ...lightweightPayload });

        if (isAdminEval) {
            res.json({
                success: true,
                evaluationType: 'administrator',
                quizId: cleanQuizId,
                chapterTitle: fullTitle,
                attemptedCount,
                skipped: skippedCount,
                total: totalCount,
                timestamp: timestampIso
            });
        } else {
            const stats = await computeQuizCompetitiveStats(cleanQuizId, fullTitle, cleanChapterTitle, email, correctCount, totalCount);
            const breakdownItems = await buildDetailedQuizBreakdownList(
                realQuestions,
                sanitizedAnswersToSave,
                winningSeedKey,
                cleanQuizId,
                { evaluationType: 'student', includeImages: false }
            );

            res.json({
                success: true,
                evaluationType: 'student',
                quizId: cleanQuizId,
                chapterTitle: fullTitle,
                score: correctCount,
                total: totalCount,
                correct: correctCount,
                incorrect: incorrectCount,
                attemptedCount,
                skipped: skippedCount,
                scorePercentage,
                accuracyPercentage,
                percentile: stats.percentile,
                average: stats.average,
                totalAttempts: stats.totalAttempts,
                leaderboard: stats.leaderboard,
                breakdownItems,
                timestamp: timestampIso
            });
        }

        const scriptURL = process.env.APP_SCRIPT_URL;
        if (scriptURL && APPS_SECRET) {
            fetch(scriptURL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }).catch(err => console.error('Email error:', err));
        }
    } catch (err) {
        res.status(500).json({ success: false, error: 'Grading failed.' });
    } finally {
        await stateStore.del(lockKey);
        await stateStore.del(studentQuizLockKey);
    }
});

const activeLiveRooms = new Map(); // Tracks active rooms for 1-click student joining

function getLiveMockContent(rawId) {
    if (!rawId) return null;
    const cleanId = path.basename(String(rawId)).trim().replace('.json', '');
    const liveDir = path.join(__dirname, 'livemock');
    if (!fs.existsSync(liveDir)) fs.mkdirSync(liveDir, { recursive: true });

    const allLiveFiles = getAllJsonFiles(liveDir);
    const targetFileName = cleanId + '.json';
    const matchedPath = allLiveFiles.find(filePath => path.basename(filePath) === targetFileName);

    if (!matchedPath) return null;
    return JSON.parse(fs.readFileSync(matchedPath, 'utf8'));
}

function resolveLiveMockPdfPath(rawId) {
    if (!rawId || typeof rawId !== 'string') return null;
    const normalized = rawId.trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized.toLowerCase().endsWith('.pdf') || normalized.includes('..')) return null;
    const liveDir = path.resolve(__dirname, 'livemock');
    if (!fs.existsSync(liveDir)) return null;
    const allPdfs = getAllPdfFiles(liveDir);
    const exactMatch = allPdfs.find(fp => path.relative(liveDir, fp).replace(/\\/g, '/').toLowerCase() === normalized.toLowerCase());
    if (exactMatch) return exactMatch;
    const base = path.basename(normalized).toLowerCase();
    return allPdfs.find(fp => path.basename(fp).toLowerCase() === base) || null;
}

// Automatically list all available Live Mock Question Sets (JSON + PDF) for the Admin Dropdown
app.get('/api/live/list', requireAdminAuth, (req, res) => {
    try {
        const liveDir = path.join(__dirname, 'livemock');
        if (!fs.existsSync(liveDir)) return res.json({ success: true, tests: [] });

        const allLiveFiles = getAllJsonFiles(liveDir);
        const jsonTests = allLiveFiles.map(filePath => {
            const fileName = path.basename(filePath, '.json');
            try {
                const content = JSON.parse(fs.readFileSync(filePath, 'utf8'));
                return { id: fileName, title: content.title || fileName, type: 'json' };
            } catch (err) {
                return { id: fileName, title: fileName, type: 'json' };
            }
        });

        const allLivePdfs = getAllPdfFiles(liveDir);
        const pdfTests = allLivePdfs.map(filePath => {
            const relId = path.relative(liveDir, filePath).replace(/\\/g, '/');
            const cleanTitle = path.basename(filePath, '.pdf').replace(/[_-]+/g, ' ').trim();
            return { id: relId, title: `📄 ${cleanTitle || relId}`, type: 'pdf' };
        });

        res.json({ success: true, tests: [...jsonTests, ...pdfTests] });
    } catch (err) {
        res.status(500).json({ error: 'Failed to list live tests.' });
    }
});

// Stream the active broadcast PDF exclusively to verified students inside that Live Room
app.get('/api/live/pdf', async (req, res) => {
    try {
        const liveCheck = verifyLiveRoomToken(extractAuthToken(req));
        if (!liveCheck) return res.status(401).send('Unauthorized live session.');
        if (!checkRamVelocity(liveCheck.email || getClientIp(req), 'live_pdf', 30, 60 * 1000)) {
            return res.status(429).send('Too many PDF requests.');
        }

        const cleanId = liveCheck.quizId;
        const screenNum = validateScreenNumber(req.query.screen);
        if (!screenNum) return res.status(400).send('Invalid screen parameter.');
        const stateStr = await stateStore.get(`live:state:${cleanId}`);
        const state = stateStr ? (typeof stateStr === 'string' ? JSON.parse(stateStr) : stateStr) : null;
        const activeFile = screenNum === 2
            ? (state && state.screen2 ? state.screen2.activeQuizFile : '')
            : (state ? state.activeQuizFile : '');
        if (!state || state.status !== 'active' || !activeFile || !String(activeFile).toLowerCase().endsWith('.pdf')) {
            return res.status(404).send('No PDF is currently being broadcast on this screen.');
        }

        const pdfPath = resolveLiveMockPdfPath(activeFile);
        if (!pdfPath || !fs.existsSync(pdfPath)) {
            return res.status(404).send('Broadcast PDF file not found.');
        }

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'inline');
        res.setHeader('Cache-Control', 'no-store');
        return res.sendFile(pdfPath);
    } catch (err) {
        return res.status(500).send('Failed to stream broadcast PDF.');
    }
});
const LIVE_ROOMS_REDIS_KEY = 'live:active_rooms:registry';

async function syncActiveRoomsToRedis() {
    try {
        const obj = Object.fromEntries(activeLiveRooms.entries());
        await stateStore.set(LIVE_ROOMS_REDIS_KEY, obj, 60 * 60 * 8);
    } catch {}
}

async function loadActiveRoomsFromRedis() {
    try {
        const raw = await stateStore.get(LIVE_ROOMS_REDIS_KEY);
        if (!raw) return;
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (parsed && typeof parsed === 'object') {
            for (const [id, info] of Object.entries(parsed)) {
                if (!activeLiveRooms.has(id)) activeLiveRooms.set(id, info);
            }
        }
    } catch {}
}

// Step 4: Return Active Rooms strictly to signed-in students or verified admins
app.get('/api/live/rooms', async (req, res) => {
    try {
        res.setHeader('Cache-Control', 'no-store');
        const ssoToken = parseCookieFromString(req.headers['cookie'], AUTH_COOKIE_NAME);
        const studentAuth = ssoToken ? await verifyAuthToken(ssoToken, null, false) : null;
        const adminAuth = (!studentAuth || !studentAuth.valid)
            ? await verifyAdminSessionCookieFromHeader(req.headers['cookie'])
            : null;
        if ((!studentAuth || !studentAuth.valid) && (!adminAuth || !adminAuth.valid)) {
            return res.status(401).json({ success: false, error: 'Authentication required.', rooms: [] });
        }

        await loadActiveRoomsFromRedis();
        const now = Date.now();
        const rooms = [];
        let changed = false;
        for (const [id, info] of activeLiveRooms.entries()) {
            if (now - info.lastSeen <= 8 * 60 * 60 * 1000) {
                rooms.push({ id: info.id, name: info.name, lastSeen: info.lastSeen || info.createdAt || 0 });
            } else {
                activeLiveRooms.delete(id);
                changed = true;
            }
        }
        if (changed) await syncActiveRoomsToRedis();
        res.json({ success: true, rooms });
    } catch (err) {
        res.status(500).json({ success: false, rooms: [] });
    }
});

// Step 5: Admin Mute / Unmute / Remove (Kick) Student Control (Protected by requireAdminAuth)
app.post('/api/live/admin/moderate-student', async (req, res) => {
    try {
        const { quizId, studentName, action } = req.body;

        const cleanId = path.basename(String(quizId || '')).trim();
        const targetName = String(studentName || '').trim();
        if (!cleanId || !targetName) return res.status(400).json({ error: 'Missing room or student name.' });

        await updateBoardSecurely(cleanId, (board) => {
            if (!board[targetName]) {
                board[targetName] = { joinedAt: Date.now(), answers: {}, muted: false, kicked: false };
            }
            if (action === 'mute') {
                board[targetName].muted = true;
            } else if (action === 'unmute') {
                board[targetName].muted = false;
            } else if (action === 'kick') {
                board[targetName].kicked = true;
                board[targetName].disconnected = true;
            }
            return board;
        });

        await emitAdminBoard(cleanId);
        io.to(cleanId).emit('student-moderated', { studentName: targetName, action });

        res.json({ success: true, studentName: targetName, action });
    } catch (err) {
        res.status(500).json({ error: 'Failed to moderate student.' });
    }
});

function formatLiveStudentIdentity(firstName, lastName, email) {
    const baseName = `${String(firstName || '').trim().toUpperCase()} ${String(lastName || '').trim().toUpperCase()}`.trim() || 'STUDENT';
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail) return baseName;
    const localPart = cleanEmail.split('@')[0].replace(/[^a-z0-9._-]/gi, '').slice(0, 12);
    const domainHash = crypto.createHash('md5').update(cleanEmail).digest('hex').slice(0, 3);
    return `${baseName} (${localPart}·${domainHash})`;
}

function verifyLiveRoomToken(liveToken) {
    if (!liveToken || typeof liveToken !== 'string' || !liveToken.includes('|||')) return null;
    const [tokenData, sig] = liveToken.split('|||');
    const expectedSig = crypto.createHmac('sha256', SECRET).update(tokenData).digest('hex');
    if (!safeCompareHex(sig, expectedSig)) return null;

    const parts = tokenData.split('|');
    if (parts[0] === 'LIVE' && parts.length >= 7) {
        const issuedAt = parseInt(parts[6], 10);
        if (isNaN(issuedAt) || (Date.now() - issuedAt) > 12 * 60 * 60 * 1000) {
            return null;
        }
        const quizId = parts[1];
        const firstName = decodeURIComponent(parts[2] || '');
        const lastName = decodeURIComponent(parts[3] || '');
        const email = decodeURIComponent(parts[4] || '').trim().toLowerCase();
        const sessionId = parts[5] || '';
        return {
            valid: true,
            quizId,
            email,
            sessionId,
            studentName: formatLiveStudentIdentity(firstName, lastName, email)
        };
    }
    return null;
}

function buildSingleScreenPayload(cleanId, roomName, screenSlot, screenNum) {
    const slot = screenSlot || {};
    const activeQuizFile = slot.activeQuizFile || '';
    const isPdf = Boolean(
        activeQuizFile &&
        (slot.activeQuizType === 'pdf' || String(activeQuizFile).toLowerCase().endsWith('.pdf'))
    );
    const currentIndex = Number(slot.currentIndex) || 0;
    const out = {
        screen: screenNum,
        activeQuizFile,
        activeQuizType: isPdf ? 'pdf' : (activeQuizFile ? 'json' : ''),
        pdfVersion: slot.questionStartTime || 0,
        currentIndex,
        total: Number(slot.totalQuestions) || 0,
        totalQuestions: Number(slot.totalQuestions) || 0,
        title: slot.title || roomName || cleanId,
        payload: null,
        key: null,
        savedAnswer: null
    };

    if (activeQuizFile && !isPdf) {
        const content = getLiveMockContent(activeQuizFile);
        if (content && Array.isArray(content.questions) && content.questions[currentIndex]) {
            const q = content.questions[currentIndex];
            const key = crypto.createHmac('sha256', SECRET)
                .update(`${cleanId}:s${screenNum}:${activeQuizFile}:${currentIndex}`)
                .digest('hex')
                .slice(0, 16);
            const sanitized = {
                type: q.type || 'mcq',
                question: q.question,
                options: q.options || []
            };
            out.payload = xorCipher(JSON.stringify(sanitized), key);
            out.key = key;
            out.total = content.questions.length;
            out.totalQuestions = content.questions.length;
        }
    }
    return out;
}

async function buildLiveStatePayload(cleanId, studentName = null) {
    const stateStr = await stateStore.get(`live:state:${cleanId}`);
    if (!stateStr) return null;
    const state = typeof stateStr === 'string' ? JSON.parse(stateStr) : stateStr;

    const s1 = buildSingleScreenPayload(cleanId, state.roomName || cleanId, state, 1);
    const s2 = buildSingleScreenPayload(cleanId, state.roomName || cleanId, state.screen2 || {}, 2);

    const out = {
        roomName: state.roomName || cleanId,
        status: state.status || 'active',
        activeQuizFile: s1.activeQuizFile,
        activeQuizType: s1.activeQuizType,
        pdfVersion: s1.pdfVersion,
        currentIndex: s1.currentIndex,
        total: s1.total,
        totalQuestions: s1.totalQuestions,
        broadcastMode: state.broadcastMode || 'question',
        title: s1.title,
        payload: s1.payload,
        key: s1.key,
        savedAnswer: null,
        screen2: s2,
        muted: false,
        kicked: false
    };

    if (studentName) {
        const rawBoard = await stateStore.get(`live:board:${cleanId}`);
        const board = rawBoard ? (typeof rawBoard === 'string' ? JSON.parse(rawBoard) : rawBoard) : {};
        const studentRecord = board[studentName];
        if (studentRecord) {
            out.muted = Boolean(studentRecord.muted);
            out.kicked = Boolean(studentRecord.kicked);
            if (studentRecord.answers && studentRecord.answers[out.currentIndex] !== undefined) {
                out.savedAnswer = studentRecord.answers[out.currentIndex].answer;
            }
            if (studentRecord.answers2 && studentRecord.answers2[s2.currentIndex] !== undefined) {
                out.screen2.savedAnswer = studentRecord.answers2[s2.currentIndex].answer;
            }
        }
    }

    return out;
}

async function emitRoomStateToAll(cleanId, forceRefresh = false) {
    const basePayload = await buildLiveStatePayload(cleanId);
    if (!basePayload) return;
    if (forceRefresh === true || forceRefresh === 1) basePayload.forceRefresh = true;
    if (forceRefresh === true || forceRefresh === 2) basePayload.screen2.forceRefresh = true;

    io.to(`admin-${cleanId}`).emit('room-state', basePayload);

    const rawBoard = await stateStore.get(`live:board:${cleanId}`);
    const board = rawBoard ? (typeof rawBoard === 'string' ? JSON.parse(rawBoard) : rawBoard) : {};
    const roomSockets = io.sockets.adapter.rooms.get(cleanId);

    if (roomSockets) {
        for (const socketId of roomSockets) {
            const sObj = io.sockets.sockets.get(socketId);
            const sName = sObj ? sObj.studentName : null;
            const rec = (sName && board[sName]) ? board[sName] : null;
            io.to(socketId).emit('room-state', {
                ...basePayload,
                muted: rec ? Boolean(rec.muted) : false,
                kicked: rec ? Boolean(rec.kicked) : false,
                savedAnswer: (rec && rec.answers && rec.answers[basePayload.currentIndex] !== undefined)
                    ? rec.answers[basePayload.currentIndex].answer
                    : null,
                screen2: {
                    ...basePayload.screen2,
                    savedAnswer: (rec && rec.answers2 && rec.answers2[basePayload.screen2.currentIndex] !== undefined)
                        ? rec.answers2[basePayload.screen2.currentIndex].answer
                        : null
                }
            });
        }
    }
}

const adminBoardEmitState = new Map();

async function flushAdminBoardNow(cleanId) {
    const rawBoard = await stateStore.get(`live:board:${cleanId}`);
    const board = rawBoard ? (typeof rawBoard === 'string' ? JSON.parse(rawBoard) : rawBoard) : {};
    const payload = await buildLiveStatePayload(cleanId);
    const s2 = payload && payload.screen2 ? payload.screen2 : {};
    io.to(`admin-${cleanId}`).emit('admin-board', {
        board,
        currentIndex: payload ? payload.currentIndex : 0,
        activeQuizFile: payload ? payload.activeQuizFile : '',
        activeQuizType: payload ? payload.activeQuizType : '',
        totalQuestions: payload ? payload.totalQuestions : 0,
        screen2CurrentIndex: Number(s2.currentIndex) || 0,
        screen2ActiveQuizFile: s2.activeQuizFile || '',
        screen2ActiveQuizType: s2.activeQuizType || '',
        screen2TotalQuestions: Number(s2.totalQuestions) || 0
    });
}

async function emitAdminBoard(cleanId) {
    const now = Date.now();
    let st = adminBoardEmitState.get(cleanId);
    if (!st) {
        st = { lastSentAt: 0, timer: null };
        adminBoardEmitState.set(cleanId, st);
    }
    const elapsed = now - st.lastSentAt;
    if (elapsed >= 150 && !st.timer) {
        st.lastSentAt = now;
        await flushAdminBoardNow(cleanId);
        return;
    }
    if (!st.timer) {
        const waitMs = Math.max(20, 150 - elapsed);
        st.timer = setTimeout(async () => {
            st.timer = null;
            st.lastSentAt = Date.now();
            try { await flushAdminBoardNow(cleanId); } catch (e) {}
            if (!st.timer && Date.now() - st.lastSentAt > 60000) {
                adminBoardEmitState.delete(cleanId);
            }
        }, waitMs);
    }
}

// Step 1: Admin Creates a Named Room (resumes intact if an active room with the same name already exists)
app.post('/api/live/admin/start', async (req, res) => {
    try {
        const { quizId, questionFile } = req.body;

        const rawRoomName = String(quizId || '').trim();
        const cleanId = path.basename(rawRoomName).trim();
        if (!cleanId) return res.status(400).json({ error: 'Room name is required.' });

        // If this room is already active, resume it without wiping live students or answers
        const existingRaw = await stateStore.get(`live:state:${cleanId}`);
        const existingState = existingRaw ? (typeof existingRaw === 'string' ? JSON.parse(existingRaw) : existingRaw) : null;
        if (existingState && existingState.status === 'active') {
            await stateStore.set(`live:state:${cleanId}`, existingState, 60 * 60 * 8);
            await stateStore.set(`live:admin_seen:${cleanId}`, Date.now(), 60 * 60 * 8);
            await loadActiveRoomsFromRedis();
            activeLiveRooms.set(cleanId, {
                id: cleanId,
                name: existingState.roomName || rawRoomName,
                createdAt: activeLiveRooms.get(cleanId)?.createdAt || Date.now(),
                lastSeen: Date.now()
            });
            await syncActiveRoomsToRedis();
            await emitAdminBoard(cleanId);
            return res.json({
                success: true,
                resumed: true,
                quizId: cleanId,
                roomName: existingState.roomName || rawRoomName,
                activeQuizFile: existingState.activeQuizFile || '',
                totalQuestions: Number(existingState.totalQuestions) || 0,
                currentIndex: Number(existingState.currentIndex) || 0,
                screen2: existingState.screen2 || { activeQuizFile: '', totalQuestions: 0, currentIndex: 0 }
            });
        }

        let activeQuizFile = '';
        let totalQuestions = 0;
        let displayTitle = rawRoomName;

        if (questionFile) {
            const content = getLiveMockContent(questionFile);
            if (content && Array.isArray(content.questions)) {
                activeQuizFile = path.basename(String(questionFile)).trim().replace('.json', '');
                totalQuestions = content.questions.length;
                displayTitle = `${rawRoomName} — ${content.title || activeQuizFile}`;
            }
        }

        const roomState = {
            roomName: rawRoomName,
            currentIndex: 0,
            status: 'active',
            activeQuizFile,
            broadcastMode: 'question',
            title: displayTitle,
            totalQuestions,
            questionStartTime: Date.now()
        };

        await stateStore.set(`live:state:${cleanId}`, roomState, 60 * 60 * 8);
        await stateStore.set(`live:admin_seen:${cleanId}`, Date.now(), 60 * 60 * 8);
        await stateStore.del(`live:board:${cleanId}`);

        await loadActiveRoomsFromRedis();
        activeLiveRooms.set(cleanId, {
            id: cleanId,
            name: rawRoomName,
            createdAt: Date.now(),
            lastSeen: Date.now()
        });
        await syncActiveRoomsToRedis();

        await emitRoomStateToAll(cleanId);
        await emitAdminBoard(cleanId);

        res.json({
            success: true,
            quizId: cleanId,
            roomName: rawRoomName,
            activeQuizFile,
            totalQuestions,
            currentIndex: 0
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to create room.' });
    }
});

// Admin Rejoin Last Active Room (after disconnect or accidental browser close)
app.post('/api/live/admin/resume', async (req, res) => {
    try {
        const { quizId } = req.body;

        const cleanId = path.basename(String(quizId || '')).trim();
        if (!cleanId) return res.status(400).json({ error: 'Room ID is required.' });

        const stateStr = await stateStore.get(`live:state:${cleanId}`);
        const state = stateStr ? (typeof stateStr === 'string' ? JSON.parse(stateStr) : stateStr) : null;
        if (!state || state.status !== 'active') {
            return res.status(404).json({ error: 'This room is no longer active.' });
        }

        await stateStore.set(`live:state:${cleanId}`, state, 60 * 60 * 8);
        await stateStore.set(`live:admin_seen:${cleanId}`, Date.now(), 60 * 60 * 8);
        await loadActiveRoomsFromRedis();
        activeLiveRooms.set(cleanId, {
            id: cleanId,
            name: state.roomName || cleanId,
            createdAt: activeLiveRooms.get(cleanId)?.createdAt || Date.now(),
            lastSeen: Date.now()
        });
        await syncActiveRoomsToRedis();
        await emitAdminBoard(cleanId);

        res.json({
            success: true,
            quizId: cleanId,
            roomName: state.roomName || cleanId,
            activeQuizFile: state.activeQuizFile || '',
            totalQuestions: Number(state.totalQuestions) || 0,
            currentIndex: Number(state.currentIndex) || 0,
            screen2: state.screen2 || { activeQuizFile: '', totalQuestions: 0, currentIndex: 0 }
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to rejoin room.' });
    }
});

// Step 2: Admin Selects or Switches Question Set from /livemock Dropdown (Screen 1 or Screen 2)
app.post('/api/live/admin/select-quiz', async (req, res) => {
    try {
        const { quizId, questionFile, screen } = req.body;

        const cleanId = path.basename(String(quizId || '')).trim();
        const screenNum = Number(screen) === 2 ? 2 : 1;
        const stateStr = await stateStore.get(`live:state:${cleanId}`);
        if (!stateStr) return res.status(400).json({ error: 'Room is not active.' });

        const state = typeof stateStr === 'string' ? JSON.parse(stateStr) : stateStr;
        if (screenNum === 2 && !state.screen2) {
            state.screen2 = { activeQuizFile: '', activeQuizType: '', currentIndex: 0, totalQuestions: 0, title: '', questionStartTime: 0 };
        }
        const targetSlot = screenNum === 2 ? state.screen2 : state;

        const nextRawFile = String(questionFile || '').trim();
        const prevActiveFile = String(targetSlot.activeQuizFile || '').trim();
        const nextCompareId = nextRawFile.toLowerCase().endsWith('.pdf')
            ? nextRawFile
            : (nextRawFile ? path.basename(nextRawFile).trim().replace(/\.json$/i, '') : '');
        const isSwitchingFile = prevActiveFile !== nextCompareId;
        const ansField = screenNum === 2 ? 'answers2' : 'answers';

        if (
            prevActiveFile &&
            !prevActiveFile.toLowerCase().endsWith('.pdf') &&
            targetSlot.activeQuizType !== 'pdf' &&
            isSwitchingFile
        ) {
            await archiveLiveRoomReports(cleanId, state, { onlyIfAnswersExist: true, screen: screenNum });
        }

        if (!nextRawFile) {
            targetSlot.activeQuizFile = '';
            targetSlot.activeQuizType = '';
            targetSlot.currentIndex = 0;
            targetSlot.totalQuestions = 0;
            targetSlot.title = state.roomName || cleanId;
            await stateStore.set(`live:state:${cleanId}`, state, 60 * 60 * 8);
            if (isSwitchingFile) {
                await updateBoardSecurely(cleanId, (board) => {
                    Object.keys(board).forEach(student => {
                        if (board[student]) board[student][ansField] = {};
                    });
                    return board;
                });
            }
            await emitRoomStateToAll(cleanId);
            await emitAdminBoard(cleanId);
            return res.json({ success: true, screen: screenNum, activeQuizFile: '', totalQuestions: 0, currentIndex: 0 });
        }

        if (nextRawFile.toLowerCase().endsWith('.pdf')) {
            const pdfPath = resolveLiveMockPdfPath(nextRawFile);
            if (!pdfPath) {
                return res.status(404).json({ error: 'Selected PDF file was not found in /livemock.' });
            }
            const liveDir = path.resolve(__dirname, 'livemock');
            const relPdfId = path.relative(liveDir, pdfPath).replace(/\\/g, '/');
            const pdfTitle = path.basename(pdfPath, '.pdf').replace(/[_-]+/g, ' ').trim();

            targetSlot.activeQuizFile = relPdfId;
            targetSlot.activeQuizType = 'pdf';
            targetSlot.currentIndex = 0;
            targetSlot.totalQuestions = 0;
            targetSlot.title = `${state.roomName || cleanId} — ${pdfTitle}`;
            targetSlot.questionStartTime = Date.now();

            await stateStore.set(`live:state:${cleanId}`, state, 60 * 60 * 8);
            await emitRoomStateToAll(cleanId);
            await emitAdminBoard(cleanId);

            return res.json({
                success: true,
                screen: screenNum,
                activeQuizFile: relPdfId,
                activeQuizType: 'pdf',
                title: targetSlot.title,
                totalQuestions: 0,
                currentIndex: 0
            });
        }

        const cleanQuizFile = path.basename(nextRawFile).trim().replace('.json', '');
        const content = getLiveMockContent(cleanQuizFile);
        if (!content || !Array.isArray(content.questions) || content.questions.length === 0) {
            return res.status(404).json({ error: 'Selected question file has no questions or was not found.' });
        }

        targetSlot.activeQuizFile = cleanQuizFile;
        targetSlot.activeQuizType = 'json';
        targetSlot.currentIndex = 0;
        targetSlot.totalQuestions = content.questions.length;
        targetSlot.title = `${state.roomName || cleanId} — ${content.title || cleanQuizFile}`;
        targetSlot.questionStartTime = Date.now();

        if (isSwitchingFile) {
            await updateBoardSecurely(cleanId, (board) => {
                Object.keys(board).forEach(student => {
                    if (board[student]) board[student][ansField] = {};
                });
                return board;
            });
        }

        await stateStore.set(`live:state:${cleanId}`, state, 60 * 60 * 8);
        await emitRoomStateToAll(cleanId);
        await emitAdminBoard(cleanId);

        res.json({
            success: true,
            screen: screenNum,
            activeQuizFile: cleanQuizFile,
            title: targetSlot.title,
            totalQuestions: targetSlot.totalQuestions,
            currentIndex: 0
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load question set.' });
    }
});

// Admin: Switch Student Main Screen Mode ('question', 'presentation', 'both')
app.post('/api/live/rtc/admin/mode', async (req, res) => {
    try {
        const { quizId, broadcastMode } = req.body;

        const cleanId = path.basename(String(quizId || '')).trim();
        const stateStr = await stateStore.get(`live:state:${cleanId}`);
        if (!stateStr) return res.status(400).json({ error: 'Room not active.' });

        const state = typeof stateStr === 'string' ? JSON.parse(stateStr) : stateStr;
        state.broadcastMode = ['question', 'presentation', 'both'].includes(broadcastMode) ? broadcastMode : 'question';
        await stateStore.set(`live:state:${cleanId}`, state, 60 * 60 * 8);

        await emitRoomStateToAll(cleanId);
        res.json({ success: true, broadcastMode: state.broadcastMode });
    } catch (err) {
        res.status(500).json({ error: 'Failed to update broadcast mode.' });
    }
});

// Admin: Clear Current Question Responses (Screen 1 or Screen 2)
app.post('/api/live/admin/clear-question', async (req, res) => {
    try {
        const { quizId, screen } = req.body;

        const cleanId = path.basename(String(quizId || '')).trim();
        const screenNum = Number(screen) === 2 ? 2 : 1;
        const stateStr = await stateStore.get(`live:state:${cleanId}`);
        if (!stateStr) return res.status(400).json({ error: 'Room not active.' });
        const state = typeof stateStr === 'string' ? JSON.parse(stateStr) : stateStr;
        const targetSlot = screenNum === 2 ? (state.screen2 || {}) : state;
        const idx = Number(targetSlot.currentIndex) || 0;
        const ansField = screenNum === 2 ? 'answers2' : 'answers';

        targetSlot.questionStartTime = Date.now();
        if (screenNum === 2) state.screen2 = targetSlot;
        await stateStore.set(`live:state:${cleanId}`, state, 60 * 60 * 8);

        await updateBoardSecurely(cleanId, (board) => {
            Object.keys(board).forEach(student => {
                if (board[student] && board[student][ansField]) {
                    delete board[student][ansField][idx];
                }
            });
            return board;
        });

        await emitRoomStateToAll(cleanId, screenNum);
        await emitAdminBoard(cleanId);
        res.json({ success: true, screen: screenNum });
    } catch (err) {
        res.status(500).json({ error: 'Failed to clear responses.' });
    }
});

// Admin: End Room
app.post('/api/live/admin/end', async (req, res) => {
    try {
        const { quizId } = req.body;
        const cleanId = path.basename(String(quizId)).trim();

        const stateStr = await stateStore.get(`live:state:${cleanId}`);
        if (stateStr) {
            const state = typeof stateStr === 'string' ? JSON.parse(stateStr) : stateStr;
            if (state.status !== 'ended') {
                const markerKey = `live:archived_marker:${cleanId}:${state.questionStartTime || 0}`;
                await stateStore.set(markerKey, '1', 60 * 60 * 24);
                await archiveLiveRoomReports(cleanId, state, { onlyIfAnswersExist: false, screen: 1 });
                if (state.screen2 && state.screen2.activeQuizFile) {
                    await archiveLiveRoomReports(cleanId, state, { onlyIfAnswersExist: true, screen: 2 });
                }
            }
            state.status = 'ended';
            await stateStore.set(`live:state:${cleanId}`, state, 60 * 60 * 8);
        }

        await loadActiveRoomsFromRedis();
        activeLiveRooms.delete(cleanId);
        await syncActiveRoomsToRedis();
        await stateStore.del(`live:otp:${cleanId}`);

        const roomPrefix = `${cleanId}:::`;
        for (const key of liveDisconnectTimers.keys()) {
            if (key.startsWith(roomPrefix)) {
                clearTimeout(liveDisconnectTimers.get(key));
                liveDisconnectTimers.delete(key);
            }
        }
        for (const key of liveHiddenTimers.keys()) {
            if (key.startsWith(roomPrefix)) {
                clearTimeout(liveHiddenTimers.get(key));
                liveHiddenTimers.delete(key);
            }
        }
        for (const key of liveStudentSockets.keys()) {
            if (key.startsWith(roomPrefix)) liveStudentSockets.delete(key);
        }
        for (const key of Array.from(liveBackgroundedStudents.values())) {
            if (key.startsWith(roomPrefix)) liveBackgroundedStudents.delete(key);
        }
        for (const key of Array.from(liveStudentLastSeen.keys())) {
            if (key.startsWith(roomPrefix)) liveStudentLastSeen.delete(key);
        }

        await emitRoomStateToAll(cleanId);

        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: 'Failed to end room.' }); }
});
// Admin: Change Question Index (Screen 1 or Screen 2)
app.post('/api/live/admin/set-index', async (req, res) => {
    try {
        const { quizId, index, screen } = req.body;

        const cleanId = path.basename(String(quizId)).trim();
        const screenNum = Number(screen) === 2 ? 2 : 1;
        const stateStr = await stateStore.get(`live:state:${cleanId}`);
        if (!stateStr) return res.status(400).json({ error: 'Room not active.' });

        const state = typeof stateStr === 'string' ? JSON.parse(stateStr) : stateStr;
        const targetSlot = screenNum === 2 ? (state.screen2 || (state.screen2 = {})) : state;
        targetSlot.currentIndex = parseInt(index, 10);
        targetSlot.questionStartTime = Date.now();
        await stateStore.set(`live:state:${cleanId}`, state, 60 * 60 * 8);

        await emitRoomStateToAll(cleanId);
        await emitAdminBoard(cleanId);

        res.json({ success: true, screen: screenNum, currentIndex: targetSlot.currentIndex });
    } catch (err) { res.status(500).json({ error: 'Failed to update index.' }); }
});

// Student Join Room Verification
app.post('/api/live/student/verify', async (req, res) => {
    try {
        const token = extractAuthToken(req);
        const authCheck = await verifyAuthToken(token, null, false);
        if (!authCheck.valid) return res.status(401).json({ error: 'Unauthorized. Please sign in globally first.' });
        syncAuthCookieIfNeeded(req, res, token);

        const { quizId } = req.body;
        const cleanId = path.basename(String(quizId || '')).trim();
        if (!cleanId) return res.status(400).json({ error: 'Please select a Room to join.' });

        const stateStr = await stateStore.get(`live:state:${cleanId}`);
        const state = stateStr ? (typeof stateStr === 'string' ? JSON.parse(stateStr) : stateStr) : null;
        if (!state || state.status !== 'active') {
            return res.status(400).json({ error: 'This room is no longer active.' });
        }

        const fName = String(authCheck.firstName).trim().toUpperCase();
        const lName = String(authCheck.lastName).trim().toUpperCase();
        const cleanEmail = String(authCheck.email || '').trim().toLowerCase();
        const studentName = formatLiveStudentIdentity(fName, lName, cleanEmail);
        const newSessionId = crypto.randomBytes(6).toString('hex');

        await updateBoardSecurely(cleanId, (board) => {
            if (!board[studentName]) {
                board[studentName] = { joinedAt: Date.now(), answers: {}, muted: false, kicked: false, email: cleanEmail };
            }
            board[studentName].email = cleanEmail;
            board[studentName].activeSessionId = newSessionId;
            board[studentName].disconnected = false;
            board[studentName].hiddenAway = false;
            board[studentName].kicked = false; 
            board[studentName].lastSeenAt = Date.now();
            return board;
        });

        // Kick any previous device/browser session for this same email in real time
        const presenceKey = `${cleanId}:::${studentName}`;
        liveBackgroundedStudents.delete(presenceKey);
        if (liveDisconnectTimers.has(presenceKey)) {
            clearTimeout(liveDisconnectTimers.get(presenceKey));
            liveDisconnectTimers.delete(presenceKey);
        }
        const existingSockets = liveStudentSockets.get(presenceKey);
        if (existingSockets && existingSockets.size > 0) {
            for (const oldSocketId of existingSockets) {
                io.to(oldSocketId).emit('session-replaced', {
                    reason: 'You joined this room from another device or browser tab. Your previous session has been disconnected.'
                });
                const sObj = io.sockets.sockets.get(oldSocketId);
                if (sObj) {
                    sObj.quizId = null;
                    sObj.studentName = null;
                    sObj.sessionId = null;
                    sObj.leave(cleanId);
                }
            }
            existingSockets.clear();
        }

        await emitAdminBoard(cleanId);

        const tokenData = `LIVE|${cleanId}|${encodeURIComponent(fName)}|${encodeURIComponent(lName)}|${encodeURIComponent(cleanEmail)}|${newSessionId}|${Date.now()}`;
        const signature = crypto.createHmac('sha256', SECRET).update(tokenData).digest('hex');

        res.json({ success: true, token: `${tokenData}|||${signature}`, studentName });
    } catch (err) {
        res.status(500).json({ error: 'Failed to join room.' });
    }
});

app.post('/api/live/student/rejoin', async (req, res) => {
    const liveCheck = verifyLiveRoomToken(extractAuthToken(req));
    if (!liveCheck) return res.status(401).json({ error: 'Invalid session' });

    const cleanId = liveCheck.quizId;
    const studentName = liveCheck.studentName;
    const presenceKey = `${cleanId}:::${studentName}`;

    if (typeof clearHiddenRosterTimer === 'function') clearHiddenRosterTimer(presenceKey);
    if (typeof liveDisconnectTimers !== 'undefined' && liveDisconnectTimers.has(presenceKey)) {
        clearTimeout(liveDisconnectTimers.get(presenceKey));
        liveDisconnectTimers.delete(presenceKey);
    }

    // Fast-path check without spin-lock if student is already marked connected
    const rawBoard = await stateStore.get(`live:board:${cleanId}`);
    const board = rawBoard ? (typeof rawBoard === 'string' ? JSON.parse(rawBoard) : rawBoard) : {};
    const rec = board[studentName];

    if (rec && rec.activeSessionId && liveCheck.sessionId && rec.activeSessionId !== liveCheck.sessionId) {
        return res.status(409).json({ error: 'Session replaced by a newer login.', sessionReplaced: true });
    }

    liveStudentLastSeen.set(presenceKey, Date.now());
    if (rec && !rec.kicked && !rec.disconnected && !rec.hiddenAway) {
        return res.json({ success: true, studentName });
    }

    let replaced = false;
    let reconnectedNow = false;
    await updateBoardSecurely(cleanId, (lockedBoard) => {
        let lockedRec = lockedBoard[studentName];
        if (!lockedRec) {
            lockedRec = {
                joinedAt: Date.now(),
                answers: {},
                muted: false,
                kicked: false,
                email: liveCheck.email || '',
                activeSessionId: liveCheck.sessionId || '',
                disconnected: false,
                lastSeenAt: Date.now()
            };
            lockedBoard[studentName] = lockedRec;
            reconnectedNow = true;
            return lockedBoard;
        }
        if (lockedRec.activeSessionId && liveCheck.sessionId && lockedRec.activeSessionId !== liveCheck.sessionId) {
            replaced = true;
            return lockedBoard;
        }
        if (!lockedRec.kicked) {
            if (lockedRec.disconnected || lockedRec.hiddenAway) reconnectedNow = true;
            lockedRec.disconnected = false;
            lockedRec.hiddenAway = false;
            lockedRec.lastSeenAt = Date.now();
        }
        return lockedBoard;
    });

    if (replaced) {
        return res.status(409).json({ error: 'Session replaced by a newer login.', sessionReplaced: true });
    }

    if (reconnectedNow) {
        await emitAdminBoard(cleanId);
    }
    res.json({ success: true, studentName });
});

// Instant removal beacon when student closes tab, presses Back button, or switches tab for 3s
app.post('/api/live/student/leave', async (req, res) => {
    try {
        const rawToken = extractAuthToken(req) || (req.body && req.body.token) || '';
        const liveCheck = verifyLiveRoomToken(rawToken);
        if (!liveCheck) return res.status(200).json({ ok: false });

        const cleanId = liveCheck.quizId;
        const studentName = liveCheck.studentName;
        const presenceKey = `${cleanId}:::${studentName}`;
        const rawBoardNow = await stateStore.get(`live:board:${cleanId}`);
        const boardNow = rawBoardNow ? (typeof rawBoardNow === 'string' ? JSON.parse(rawBoardNow) : rawBoardNow) : {};
        if (boardNow[studentName]?.activeSessionId && liveCheck.sessionId && boardNow[studentName].activeSessionId !== liveCheck.sessionId) {
            return res.json({ success: true, ignoredStaleSession: true });
        }

        if (req.body && req.body.cancelHidden) {
            if (typeof clearHiddenRosterTimer === 'function') clearHiddenRosterTimer(presenceKey);
            let restoredFromHidden = false;
            await updateBoardSecurely(cleanId, (board) => {
                if (board[studentName] && !board[studentName].kicked && (board[studentName].hiddenAway || board[studentName].disconnected)) {
                    board[studentName].hiddenAway = false;
                    board[studentName].disconnected = false;
                    board[studentName].lastSeenAt = Date.now();
                    restoredFromHidden = true;
                }
                return board;
            });
            if (restoredFromHidden) await emitAdminBoard(cleanId);
            return res.json({ success: true, cancelled: true });
        }

        const isImmediate = Boolean(req.body && req.body.immediate);
        const hiddenGraceMs = Number(req.body && req.body.hiddenGraceMs) || 0;

        // Tab switch / minimize (Android & iOS): remove from admin roster after 3s, keep student live in room
        if (!isImmediate && hiddenGraceMs > 0) {
            if (typeof scheduleHiddenRosterRemoval === 'function') {
                scheduleHiddenRosterRemoval(cleanId, studentName, hiddenGraceMs);
            }
            return res.json({ success: true, hiddenScheduled: true });
        }

        if (isImmediate && typeof clearHiddenRosterTimer === 'function') {
            clearHiddenRosterTimer(presenceKey);
        }
        if (typeof liveBackgroundedStudents !== 'undefined') {
            liveBackgroundedStudents.delete(presenceKey);
        }

        if (typeof liveDisconnectTimers !== 'undefined') {
            if (liveDisconnectTimers.has(presenceKey)) {
                clearTimeout(liveDisconnectTimers.get(presenceKey));
                liveDisconnectTimers.delete(presenceKey);
            }

            const forceRemoveStudent = async () => {
                liveDisconnectTimers.delete(presenceKey);
                if (typeof liveStudentSockets !== 'undefined') {
                    liveStudentSockets.delete(presenceKey);
                }
                await updateBoardSecurely(cleanId, (board) => {
                    if (board[studentName]) {
                        board[studentName].disconnected = true;
                    }
                    return board;
                });
                await emitAdminBoard(cleanId);
            };

            if (isImmediate) {
                await forceRemoveStudent();
            } else {
                // 800ms micro-buffer so F5 refresh stays connected, while tab/browser close removes in real time
                const timer = setTimeout(async () => {
                    liveDisconnectTimers.delete(presenceKey);
                    if (typeof liveStudentSockets !== 'undefined' && liveStudentSockets.has(presenceKey)) return;
                    await forceRemoveStudent();
                }, 800);
                liveDisconnectTimers.set(presenceKey, timer);
            }
        }
        res.json({ success: true });
    } catch (e) {
        res.status(200).json({ ok: false });
    }
});

// Student Submit Answer in Live Room (Screen 1 or Screen 2)
app.post('/api/live/student/submit', async (req, res) => {
    try {
        const liveCheck = verifyLiveRoomToken(extractAuthToken(req));
        if (!liveCheck) return res.status(401).json({ error: 'Unauthorized live session.' });

        const { index, answer, screen } = req.body;
        const screenNum = Number(screen) === 2 ? 2 : 1;
        const cleanId = liveCheck.quizId;
        const studentName = liveCheck.studentName;

        const stateStr = await stateStore.get(`live:state:${cleanId}`);
        const state = stateStr ? (typeof stateStr === 'string' ? JSON.parse(stateStr) : stateStr) : null;
        const targetSlot = screenNum === 2 ? (state && state.screen2 ? state.screen2 : null) : state;
        if (!state || state.status !== 'active' || !targetSlot || Number(index) !== Number(targetSlot.currentIndex)) {
            return res.status(400).json({ error: 'Question is no longer active for submission.' });
        }
        const qStart = targetSlot.questionStartTime ? targetSlot.questionStartTime : Date.now() - 2000;
        const timeSec = Math.max(0.1, ((Date.now() - qStart) / 1000)).toFixed(1);

        let isCorrect = null;
        let optionLabel = `Option ${Number(answer) + 1}`;
        if (targetSlot.activeQuizFile) {
            const content = getLiveMockContent(targetSlot.activeQuizFile);
            const q = content?.questions?.[index];
            if (q) {
                isCorrect = (Number(answer) === Number(q.answer));
                if (q.options && q.options[answer] !== undefined) {
                    optionLabel = q.options[answer];
                }
            }
        }

        const ansField = screenNum === 2 ? 'answers2' : 'answers';
        let sessionReplaced = false;
        await updateBoardSecurely(cleanId, (board) => {
            if (board[studentName]?.activeSessionId && liveCheck.sessionId && board[studentName].activeSessionId !== liveCheck.sessionId) {
                sessionReplaced = true;
                return board;
            }
            if (!board[studentName]) {
                board[studentName] = { joinedAt: Date.now(), answers: {}, answers2: {}, muted: false, kicked: false };
            }
            if (board[studentName].kicked) return board;
            board[studentName][ansField] = board[studentName][ansField] || {};
            if (board[studentName][ansField][index] === undefined) {
                board[studentName][ansField][index] = {
                    answer: Number(answer),
                    optionLabel,
                    isCorrect,
                    timeSec,
                    submittedAt: Date.now()
                };
            }
            return board;
        });

        if (sessionReplaced) {
            return res.status(409).json({ error: 'Session replaced by a newer login.' });
        }

        await emitAdminBoard(cleanId);
        res.json({ success: true, screen: screenNum });
    } catch (err) {
        res.status(500).json({ error: 'Failed to submit answer.' });
    }
});
const LIVE_REPORTS_INDEX_KEY = 'live:reports:index:v1';
const LIVE_REPORTS_FILE_PATH = path.join(__dirname, 'live_reports_db.json');
let liveReportsWriteQueue = Promise.resolve();

function isLiveQuestionNonMcq(q) {
    if (!q || typeof q !== 'object') return false;
    const t = String(q.type || '').trim().toLowerCase();
    if (t && t !== 'mcq') return true;
    if (!t && (!Array.isArray(q.options) || q.options.length === 0)) return true;
    return false;
}

function buildLiveStudentScorecard(realQuestions, studentAnswers) {
    let correct = 0;
    let incorrect = 0;
    let skipped = 0;
    const breakdown = [];

    realQuestions.forEach((q, idx) => {
        const ansObj = studentAnswers
            ? (studentAnswers[idx] !== undefined ? studentAnswers[idx] : studentAnswers[String(idx)])
            : undefined;
        const isNonMcq = isLiveQuestionNonMcq(q);

        let status = 'Skipped';
        let selectedText = 'Skipped';
        let correctText = isNonMcq
            ? String(q.answer_text || q.model_answer || q.correct_answer || 'Oral / Manual Evaluation (1 Mark)')
            : (q.options?.[q.answer] !== undefined ? q.options[q.answer] : 'N/A');

        if (isNonMcq) {
            const hasManualScore = Boolean(
                ansObj &&
                ansObj.manualScore !== undefined &&
                ansObj.manualScore !== null &&
                ansObj.manualScore !== '' &&
                Number.isFinite(Number(ansObj.manualScore))
            );
            if (hasManualScore) {
                const marks = Math.max(0, Math.min(1, Math.round(Number(ansObj.manualScore) * 100) / 100));
                correct = Math.round((correct + marks) * 100) / 100;
                incorrect = Math.round((incorrect + (1 - marks)) * 100) / 100;
                selectedText = `Oral Score: ${marks} / 1`;
                status = marks >= 1 ? 'Correct' : (marks <= 0 ? 'Incorrect' : `Partial (${marks}/1)`);
            } else {
                skipped++;
                selectedText = 'Not Scored / Skipped';
                status = 'Skipped';
            }
        } else {
            const attempted = ansObj !== undefined && ansObj !== null && ansObj.answer !== undefined && ansObj.answer !== null;
            const studentOptIdx = attempted ? Number(ansObj.answer) : null;
            if (attempted) {
                if (studentOptIdx === q.answer) {
                    correct = Math.round((correct + 1) * 100) / 100;
                    status = 'Correct';
                } else {
                    incorrect = Math.round((incorrect + 1) * 100) / 100;
                    status = 'Incorrect';
                }
                selectedText = q.options?.[studentOptIdx] !== undefined ? q.options[studentOptIdx] : 'Unknown';
            } else {
                skipped++;
            }
        }

        let rawExp = q.explanation || q.Explanation || q.exp || q.solution || q.Solution || q.rationale || q.reason || q.details || q.desc || q.note || '';
        if (!rawExp && q && typeof q === 'object') {
            const expKey = Object.keys(q).find(k => /^(exp|sol|rat|reas|desc|note)/i.test(k.trim()));
            if (expKey) rawExp = q[expKey];
        }

        breakdown.push({
            qNum: idx + 1,
            question: q.question || 'N/A',
            selectedText,
            correctText,
            status,
            explanation: String(rawExp || '').trim()
        });
    });

    return {
        scorecard: {
            correct,
            incorrect,
            skipped,
            total: realQuestions.length
        },
        breakdown
    };
}

// Admin: Fetch active non-MCQ state or save per-student oral score (0 to 1 mark)
// Protected automatically by app.use(['/api/admin', '/api/live/admin', ...], requireAdminAuth)
app.post('/api/live/admin/manual-score', async (req, res) => {
    try {
        const cleanId = validateRoomId(req.body?.quizId);
        if (!cleanId) return res.status(400).json({ success: false, error: 'Invalid room ID.' });

        const stateStr = await stateStore.get(`live:state:${cleanId}`);
        const state = stateStr ? (typeof stateStr === 'string' ? JSON.parse(stateStr) : stateStr) : null;
        if (!state || state.status !== 'active') {
            return res.status(400).json({ success: false, error: 'Room is not active.' });
        }

        const mode = String(req.body?.mode || 'save').trim().toLowerCase();

        const inspectSlot = (slot, board, ansField) => {
            const info = { active: false, index: 0, isNonMcq: false, questionType: '', scores: {} };
            if (!slot || !slot.activeQuizFile || slot.activeQuizType === 'pdf' || String(slot.activeQuizFile).toLowerCase().endsWith('.pdf')) {
                return info;
            }
            const content = getLiveMockContent(slot.activeQuizFile);
            const idx = Number(slot.currentIndex) || 0;
            const q = content && Array.isArray(content.questions) ? content.questions[idx] : null;
            if (!q) return info;

            const nonMcq = isLiveQuestionNonMcq(q);
            info.active = true;
            info.index = idx;
            info.isNonMcq = nonMcq;
            info.questionType = String(q.type || 'mcq').trim().toLowerCase();

            if (nonMcq && board && typeof board === 'object') {
                for (const [sName, rec] of Object.entries(board)) {
                    const ansMap = rec && rec[ansField];
                    const entry = ansMap ? (ansMap[idx] !== undefined ? ansMap[idx] : ansMap[String(idx)]) : null;
                    if (entry && entry.manualScore !== undefined && entry.manualScore !== null && Number.isFinite(Number(entry.manualScore))) {
                        info.scores[sName] = Number(entry.manualScore);
                    }
                }
            }
            return info;
        };

        if (mode === 'state') {
            const rawBoard = await stateStore.get(`live:board:${cleanId}`);
            const board = rawBoard ? (typeof rawBoard === 'string' ? JSON.parse(rawBoard) : rawBoard) : {};
            return res.json({
                success: true,
                screen1: inspectSlot(state, board, 'answers'),
                screen2: inspectSlot(state.screen2 || {}, board, 'answers2')
            });
        }

        const screenNum = validateScreenNumber(req.body?.screen);
        if (!screenNum) return res.status(400).json({ success: false, error: 'Invalid screen number.' });

        const targetName = validateStudentName(req.body?.studentName);
        if (!targetName) return res.status(400).json({ success: false, error: 'Invalid student name.' });

        const slot = screenNum === 2 ? (state.screen2 || null) : state;
        if (!slot || !slot.activeQuizFile || slot.activeQuizType === 'pdf' || String(slot.activeQuizFile).toLowerCase().endsWith('.pdf')) {
            return res.status(400).json({ success: false, error: 'No active question set on this screen.' });
        }

        const reqIdx = req.body?.index !== undefined ? validateNonNegativeInt(req.body.index, 500) : (Number(slot.currentIndex) || 0);
        if (reqIdx === null) return res.status(400).json({ success: false, error: 'Invalid question index.' });

        const content = getLiveMockContent(slot.activeQuizFile);
        const q = content && Array.isArray(content.questions) ? content.questions[reqIdx] : null;
        if (!q) return res.status(404).json({ success: false, error: 'Question not found.' });
        if (!isLiveQuestionNonMcq(q)) {
            return res.status(400).json({ success: false, error: 'Manual scoring is only allowed for non-MCQ questions.' });
        }

        const rawMarks = req.body?.marks;
        let finalMarks = null;
        if (rawMarks !== '' && rawMarks !== null && rawMarks !== undefined) {
            const parsed = Number(rawMarks);
            if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
                return res.status(400).json({ success: false, error: 'Marks must be a number between 0 and 1.' });
            }
            finalMarks = Math.round(parsed * 100) / 100;
        }

        const ansField = screenNum === 2 ? 'answers2' : 'answers';
        let resolvedName = null;

        await updateBoardSecurely(cleanId, (board) => {
            if (board[targetName]) {
                resolvedName = targetName;
            } else {
                const lower = targetName.toLowerCase();
                resolvedName = Object.keys(board).find(k => k.trim().toLowerCase() === lower) || null;
            }
            if (!resolvedName) return null;

            board[resolvedName][ansField] = board[resolvedName][ansField] || {};
            if (finalMarks === null) {
                delete board[resolvedName][ansField][reqIdx];
                delete board[resolvedName][ansField][String(reqIdx)];
            } else {
                board[resolvedName][ansField][reqIdx] = {
                    answer: null,
                    manualScore: finalMarks,
                    isManual: true,
                    optionLabel: `Oral Score: ${finalMarks} / 1`,
                    isCorrect: finalMarks >= 1 ? true : (finalMarks <= 0 ? false : null),
                    timeSec: 'Oral',
                    submittedAt: Date.now()
                };
            }
            return board;
        });

        if (!resolvedName) {
            return res.status(404).json({ success: false, error: 'Student not found in this room.' });
        }

        await emitAdminBoard(cleanId);
        return res.json({
            success: true,
            studentName: resolvedName,
            screen: screenNum,
            index: reqIdx,
            marks: finalMarks
        });
    } catch (err) {
        return res.status(500).json({ success: false, error: 'Failed to save manual score.' });
    }
});

// Inject CSP-nonce manual scoring roster UI cleanly into /admin-live without editing admin-live.html
const _ppOrigServeDynamicHtmlForOralScore = serveDynamicHtml;
serveDynamicHtml = function(req, res, fileName, canonicalBaseRoute) {
    if (canonicalBaseRoute === '/admin-live' || fileName === 'admin-live.html') {
        const origSend = res.send.bind(res);
        res.send = function(body) {
            res.send = origSend;
            if (typeof body === 'string' && body.includes('</body>')) {
                const nonce = res.locals.cspNonce || '';
                const oralScoreClientScript = `<script nonce="${nonce}">
(function initLiveRosterOralScoring() {
    var liveOralState = { screen1: null, screen2: null };
    var draftScores = {};
    var syncTimer = null;
    var lastFocused = null;
    var isSyncingDom = false;

    function getAdminCredsSafe() {
        var quizId = '';
        try {
            if (typeof getAdminCreds === 'function') {
                var c = getAdminCreds() || {};
                quizId = c.quizId || '';
            }
        } catch (e) {}
        if (!quizId) {
            try {
                var saved = JSON.parse(sessionStorage.getItem('live_admin_session') || '{}');
                quizId = saved.quizId || (document.getElementById('quiz-id') && document.getElementById('quiz-id').value.trim()) || '';
            } catch (e) {}
        }
        return { quizId: quizId };
    }

    function isBoardActive() {
        var bp = document.getElementById('board-panel');
        return Boolean(bp && bp.style.display !== 'none');
    }

    function findScoreForStudent(scoresObj, studentName) {
        if (!scoresObj) return undefined;
        if (scoresObj[studentName] !== undefined) return scoresObj[studentName];
        var lower = String(studentName || '').trim().toLowerCase();
        var keys = Object.keys(scoresObj);
        for (var i = 0; i < keys.length; i++) {
            if (keys[i].trim().toLowerCase() === lower) return scoresObj[keys[i]];
        }
        return undefined;
    }

    function extractRowStudentName(row) {
        var modBtn = row.querySelector('.btn-student-moderate');
        if (modBtn) {
            var attr = (modBtn.getAttribute('data-student') || '').trim();
            if (attr) return attr;
        }
        var firstTd = row.querySelector('td');
        if (!firstTd) return '';
        var clone = firstTd.cloneNode(true);
        var dots = clone.querySelectorAll('.student-mic-dot');
        for (var i = 0; i < dots.length; i++) dots[i].remove();
        return (clone.textContent || '').trim();
    }

    async function submitStudentOralScore(screenNum, qIdx, studentName, rawVal, inputEl, statusEl) {
        var creds = getAdminCredsSafe();
        if (!creds.quizId) return;
        var trimmed = String(rawVal === null || rawVal === undefined ? '' : rawVal).trim();
        var payloadMarks = '';
        if (trimmed !== '') {
            var num = Number(trimmed);
            if (!isFinite(num) || num < 0 || num > 1) {
                if (statusEl) {
                    statusEl.textContent = '0 to 1 only';
                    statusEl.style.color = '#f87171';
                }
                if (inputEl) inputEl.style.borderColor = '#ef4444';
                return;
            }
            payloadMarks = Math.round(num * 100) / 100;
        }

        if (statusEl) {
            statusEl.textContent = 'Saving...';
            statusEl.style.color = '#93c5fd';
        }
        try {
            var res = await fetch('/api/live/admin/manual-score', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    mode: 'save',
                    quizId: creds.quizId,
                    screen: screenNum,
                    index: qIdx,
                    studentName: studentName,
                    marks: payloadMarks
                })
            });
            var data = await res.json().catch(function() { return {}; });
            if (!res.ok || !data.success) {
                if (statusEl) {
                    statusEl.textContent = data.error || 'Error';
                    statusEl.style.color = '#f87171';
                }
                return;
            }
            var slotObj = screenNum === 2 ? liveOralState.screen2 : liveOralState.screen1;
            if (slotObj && slotObj.scores) {
                if (data.marks === null) delete slotObj.scores[data.studentName || studentName];
                else slotObj.scores[data.studentName || studentName] = data.marks;
            }
            var dKey = screenNum + ':' + qIdx + ':' + studentName.toLowerCase();
            delete draftScores[dKey];

            if (inputEl) {
                inputEl.style.borderColor = data.marks === null ? '#475569' : '#10b981';
                inputEl.value = data.marks === null ? '' : String(data.marks);
            }
            if (statusEl) {
                statusEl.textContent = data.marks === null ? 'Cleared' : ('✓ ' + data.marks + '/1');
                statusEl.style.color = data.marks === null ? '#94a3b8' : (data.marks > 0 ? '#34d399' : '#f87171');
            }
        } catch (err) {
            if (statusEl) {
                statusEl.textContent = 'Network err';
                statusEl.style.color = '#f87171';
            }
        }
    }

    function buildScreenInputRow(screenNum, slotObj, studentName, showScreenPrefix) {
        var qIdx = Number(slotObj.index) || 0;
        var dKey = screenNum + ':' + qIdx + ':' + studentName.toLowerCase();
        var savedVal = findScoreForStudent(slotObj.scores, studentName);
        var displayVal = draftScores[dKey] !== undefined ? draftScores[dKey] : (savedVal !== undefined ? String(savedVal) : '');

        var rowDiv = document.createElement('div');
        rowDiv.style.cssText = 'display:inline-flex;align-items:center;gap:5px;margin-top:4px;flex-wrap:wrap;';

        var lbl = document.createElement('span');
        lbl.textContent = showScreenPrefix ? ('S' + screenNum + ' Marks:') : 'Marks (0-1):';
        lbl.style.cssText = 'font-size:11px;font-weight:700;color:#93c5fd;';

        var inp = document.createElement('input');
        inp.type = 'number';
        inp.min = '0';
        inp.max = '1';
        inp.step = '0.5';
        inp.placeholder = '0-1';
        inp.value = displayVal;
        inp.setAttribute('data-pp-oral-input', dKey);
        inp.style.cssText = 'width:58px;padding:3px 6px;font-size:12px;font-weight:700;text-align:center;background:#0f172a;color:#f8fafc;border:1px solid ' + (savedVal !== undefined ? '#10b981' : '#475569') + ';border-radius:5px;';

        var btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = '✓';
        btn.title = 'Save marks (0 to 1)';
        btn.style.cssText = 'padding:3px 8px;font-size:11px;font-weight:700;background:#059669;color:#ffffff;border:none;border-radius:5px;cursor:pointer;';

        var stat = document.createElement('span');
        stat.style.cssText = 'font-size:11px;font-weight:700;color:' + (savedVal !== undefined ? (savedVal > 0 ? '#34d399' : '#f87171') : '#94a3b8') + ';';
        stat.textContent = savedVal !== undefined ? ('✓ ' + savedVal + '/1') : '';

        inp.addEventListener('focus', function() { lastFocused = dKey; });
        inp.addEventListener('blur', function() {
            if (lastFocused === dKey) lastFocused = null;
            var cur = inp.value.trim();
            var prev = savedVal !== undefined ? String(savedVal) : '';
            if (cur !== prev) {
                submitStudentOralScore(screenNum, qIdx, studentName, cur, inp, stat);
            }
        });
        inp.addEventListener('input', function() {
            draftScores[dKey] = inp.value;
            inp.style.borderColor = '#60a5fa';
        });
        inp.addEventListener('keydown', function(ev) {
            ev.stopPropagation();
            if (ev.key === 'Enter') {
                ev.preventDefault();
                submitStudentOralScore(screenNum, qIdx, studentName, inp.value, inp, stat);
            }
        });
        inp.addEventListener('click', function(ev) { ev.stopPropagation(); });

        btn.addEventListener('click', function(ev) {
            ev.preventDefault();
            ev.stopPropagation();
            submitStudentOralScore(screenNum, qIdx, studentName, inp.value, inp, stat);
        });

        rowDiv.appendChild(lbl);
        rowDiv.appendChild(inp);
        rowDiv.appendChild(btn);
        rowDiv.appendChild(stat);
        return rowDiv;
    }

    function syncManualInputsToRoster() {
        if (isSyncingDom) return;
        isSyncingDom = true;
        try {
            var tbody = document.getElementById('board-body');
            if (!tbody) return;

            var s1Active = Boolean(liveOralState.screen1 && liveOralState.screen1.isNonMcq);
            var s2Active = Boolean(liveOralState.screen2 && liveOralState.screen2.isNonMcq);

            if (!s1Active && !s2Active) {
                var oldWraps = tbody.querySelectorAll('.pp-oral-score-wrap');
                for (var i = 0; i < oldWraps.length; i++) oldWraps[i].remove();
                return;
            }

            var bothActive = s1Active && s2Active;
            var rows = tbody.querySelectorAll('tr');
            for (var r = 0; r < rows.length; r++) {
                var row = rows[r];
                if (row.querySelector('td[colspan]')) continue;
                var tds = row.querySelectorAll('td');
                if (tds.length < 2) continue;

                var studentName = extractRowStudentName(row);
                if (!studentName) continue;

                var statusTd = tds[1];
                var sig = (s1Active ? ('1:' + liveOralState.screen1.index) : '') + '|' + (s2Active ? ('2:' + liveOralState.screen2.index) : '') + '|' + studentName;
                var existingWrap = statusTd.querySelector('.pp-oral-score-wrap');
                if (existingWrap && existingWrap.getAttribute('data-sig') === sig) {
                    continue;
                }
                if (existingWrap) existingWrap.remove();

                var wrap = document.createElement('div');
                wrap.className = 'pp-oral-score-wrap';
                wrap.setAttribute('data-sig', sig);
                wrap.style.cssText = 'display:flex;flex-direction:column;gap:3px;margin-top:4px;';

                if (s1Active) wrap.appendChild(buildScreenInputRow(1, liveOralState.screen1, studentName, bothActive));
                if (s2Active) wrap.appendChild(buildScreenInputRow(2, liveOralState.screen2, studentName, bothActive));

                statusTd.appendChild(wrap);
            }

            if (lastFocused && (!document.activeElement || document.activeElement === document.body)) {
                var activeInp = tbody.querySelector('input[data-pp-oral-input="' + lastFocused.replace(/"/g, '\\"') + '"]');
                if (activeInp) activeInp.focus();
            }
        } finally {
            isSyncingDom = false;
        }
    }

    async function fetchLiveOralState() {
        if (!isBoardActive()) return;
        var creds = getAdminCredsSafe();
        if (!creds.quizId || !window.isAdminAuthenticated) return;

        try {
            var res = await fetch('/api/live/admin/manual-score', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    mode: 'state',
                    quizId: creds.quizId
                })
            });
            if (!res.ok) return;
            var data = await res.json();
            if (data && data.success) {
                liveOralState.screen1 = data.screen1 || null;
                liveOralState.screen2 = data.screen2 || null;
                syncManualInputsToRoster();
            }
        } catch (e) {}
    }

    function scheduleStateSync(delayMs) {
        if (syncTimer) clearTimeout(syncTimer);
        syncTimer = setTimeout(function() {
            syncTimer = null;
            fetchLiveOralState();
        }, delayMs || 180);
    }

    window.addEventListener('DOMContentLoaded', function() {
        var tbody = document.getElementById('board-body');
        if (tbody) {
            new MutationObserver(function() {
                syncManualInputsToRoster();
            }).observe(tbody, { childList: true });
        }

        ['q-counter', 'q-counter-2', 'dash-title'].forEach(function(id) {
            var el = document.getElementById(id);
            if (el) {
                new MutationObserver(function() { scheduleStateSync(150); }).observe(el, { childList: true, characterData: true, subtree: true });
            }
        });

        var bp = document.getElementById('board-panel');
        if (bp) {
            new MutationObserver(function() {
                if (isBoardActive()) scheduleStateSync(200);
            }).observe(bp, { attributes: true, attributeFilter: ['style'] });
        }

        ['admin-quiz-select', 'admin-quiz-select-2'].forEach(function(id) {
            var sel = document.getElementById(id);
            if (sel) sel.addEventListener('change', function() { scheduleStateSync(300); });
        });

        ['prev-btn', 'next-btn', 'prev-btn-2', 'next-btn-2', 'clear-responses-btn', 'clear-responses-btn-2', 'start-btn'].forEach(function(id) {
            var btn = document.getElementById(id);
            if (btn) btn.addEventListener('click', function() { scheduleStateSync(300); });
        });

        setTimeout(fetchLiveOralState, 1200);
    });
})();
</script>`;
                body = body.replace('</body>', `${oralScoreClientScript}\n</body>`);
            }
            return origSend(body);
        };
    }
    return _ppOrigServeDynamicHtmlForOralScore.call(this, req, res, fileName, canonicalBaseRoute);
};

async function getPermanentLiveReportsIndex() {
    const mergedMap = new Map();
    try {
        const rawRedis = await stateStore.get(LIVE_REPORTS_INDEX_KEY);
        if (rawRedis) {
            const arr = typeof rawRedis === 'string' ? JSON.parse(rawRedis) : rawRedis;
            if (Array.isArray(arr)) {
                arr.forEach(item => { if (item && item.reportId) mergedMap.set(item.reportId, item); });
            }
        }
    } catch {}

    try {
        if (fs.existsSync(LIVE_REPORTS_FILE_PATH)) {
            const db = JSON.parse(await fs.promises.readFile(LIVE_REPORTS_FILE_PATH, 'utf8')) || {};
            if (Array.isArray(db.index)) {
                db.index.forEach(item => {
                    if (item && item.reportId && !mergedMap.has(item.reportId)) {
                        mergedMap.set(item.reportId, item);
                    }
                });
            }
        }
    } catch {}

    return Array.from(mergedMap.values()).sort((a, b) => new Date(b.endedAt || 0) - new Date(a.endedAt || 0));
}

async function getPermanentLiveReportDetail(reportId) {
    const cleanReportId = String(reportId || '').trim();
    if (!cleanReportId) return null;

    try {
        const raw = await stateStore.get(`live:report:v1:${cleanReportId}`);
        if (raw) return typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {}

    try {
        if (fs.existsSync(LIVE_REPORTS_FILE_PATH)) {
            const db = JSON.parse(await fs.promises.readFile(LIVE_REPORTS_FILE_PATH, 'utf8')) || {};
            if (db.reports && db.reports[cleanReportId]) {
                return db.reports[cleanReportId];
            }
        }
    } catch {}

    return null;
}

function archiveLiveRoomReports(cleanId, state, options = {}) {
    liveReportsWriteQueue = liveReportsWriteQueue.then(async () => {
        try {
            const screenNum = Number(options.screen) === 2 ? 2 : 1;
            const slot = screenNum === 2 ? (state && state.screen2 ? state.screen2 : null) : state;
            const ansField = screenNum === 2 ? 'answers2' : 'answers';
            if (!slot || !slot.activeQuizFile || slot.activeQuizType === 'pdf' || String(slot.activeQuizFile).toLowerCase().endsWith('.pdf')) {
                return;
            }
            const content = getLiveMockContent(slot.activeQuizFile);
            const realQuestions = content?.questions || [];
            if (realQuestions.length === 0) return;

            const rawBoard = await stateStore.get(`live:board:${cleanId}`);
            const board = rawBoard ? (typeof rawBoard === 'string' ? JSON.parse(rawBoard) : rawBoard) : {};
            const studentEntries = Object.entries(board).filter(([_, info]) => {
                if (!info) return false;
                const ansMap = info[ansField];
                const hasAnswers = ansMap && Object.keys(ansMap).length > 0;
                if (options.onlyIfAnswersExist) return hasAnswers;
                return !info.kicked || hasAnswers;
            });
            if (studentEntries.length === 0) return;

            const tenYearsSec = 60 * 60 * 24 * 365 * 10;
            const endedAtMs = Date.now();
            const endedAtIso = new Date(endedAtMs).toISOString();
            const sessionId = `ls_${endedAtMs}_${crypto.randomBytes(3).toString('hex')}`;
            const baseRoomName = (state && state.roomName) || cleanId;
            const roomName = screenNum === 2 ? `${baseRoomName} (Screen 2)` : baseRoomName;
            const quizTitle = content?.title || slot.activeQuizFile;

            const newSummaries = [];
            const newFullReports = {};

            for (const [studentName, studentRecord] of studentEntries) {
                const { scorecard, breakdown } = buildLiveStudentScorecard(realQuestions, studentRecord[ansField] || {});
                const percentage = scorecard.total > 0
                    ? Number(((scorecard.correct / scorecard.total) * 100).toFixed(1))
                    : 0.0;
                const reportId = `lr_${endedAtMs}_${crypto.randomBytes(4).toString('hex')}`;

                const fullReport = {
                    reportId,
                    sessionId,
                    roomName,
                    quizId: cleanId,
                    quizFile: slot.activeQuizFile,
                    quizTitle,
                    studentName,
                    email: studentRecord.email || '',
                    percentage,
                    endedAt: endedAtIso,
                    scorecard,
                    breakdown
                };

                await stateStore.set(`live:report:v1:${reportId}`, fullReport, tenYearsSec);
                newFullReports[reportId] = fullReport;
                newSummaries.push({
                    reportId,
                    sessionId,
                    roomName,
                    quizId: cleanId,
                    quizFile: slot.activeQuizFile,
                    quizTitle,
                    studentName,
                    email: studentRecord.email || '',
                    correct: scorecard.correct,
                    incorrect: scorecard.incorrect,
                    skipped: scorecard.skipped,
                    total: scorecard.total,
                    percentage,
                    endedAt: endedAtIso
                });
            }

            const existingIndex = await getPermanentLiveReportsIndex();
            const updatedIndex = [...newSummaries, ...existingIndex].slice(0, 5000);
            await stateStore.set(LIVE_REPORTS_INDEX_KEY, updatedIndex, tenYearsSec);

            try {
                let localDb = { index: [], reports: {} };
                if (fs.existsSync(LIVE_REPORTS_FILE_PATH)) {
                    const parsed = JSON.parse(await fs.promises.readFile(LIVE_REPORTS_FILE_PATH, 'utf8'));
                    if (parsed && typeof parsed === 'object') {
                        localDb.index = Array.isArray(parsed.index) ? parsed.index : [];
                        localDb.reports = (parsed.reports && typeof parsed.reports === 'object') ? parsed.reports : {};
                    }
                }
                localDb.index = updatedIndex;
                Object.assign(localDb.reports, newFullReports);
                await fs.promises.writeFile(LIVE_REPORTS_FILE_PATH, JSON.stringify(localDb, null, 2), { mode: 0o600 });
            } catch {}
        } catch (err) {
            console.error('Failed to archive live room reports:', err);
        }
    });
    return liveReportsWriteQueue;
}

// Student Live Room Scorecard & Breakdown Generator
app.get('/api/live/student/scorecard', async (req, res) => {
    try {
        const liveCheck = verifyLiveRoomToken(extractAuthToken(req));
        if (!liveCheck) return res.status(401).json({ error: 'Unauthorized live session.' });

        const cleanId = path.basename(String(req.query.quizId || liveCheck.quizId)).trim();
        const studentName = liveCheck.studentName;

        const stateStr = await stateStore.get(`live:state:${cleanId}`);
        const state = stateStr ? (typeof stateStr === 'string' ? JSON.parse(stateStr) : stateStr) : null;
        const isJsonSlot = (slot) => Boolean(slot && slot.activeQuizFile && slot.activeQuizType !== 'pdf' && !String(slot.activeQuizFile).toLowerCase().endsWith('.pdf'));

        const reqScreen = Number(req.query.screen) === 2 ? 2 : 1;
        let useScreen = reqScreen;
        if (useScreen === 2 && !isJsonSlot(state && state.screen2)) useScreen = 1;
        if (useScreen === 1 && !isJsonSlot(state) && isJsonSlot(state && state.screen2)) useScreen = 2;

        const activeSlot = useScreen === 2 ? (state && state.screen2) : state;
        if (!isJsonSlot(activeSlot)) {
            return res.status(400).json({ error: 'No question set was active in this room.' });
        }

        const content = getLiveMockContent(activeSlot.activeQuizFile);
        const realQuestions = content?.questions || [];

        const rawBoard = await stateStore.get(`live:board:${cleanId}`);
        const board = rawBoard ? (typeof rawBoard === 'string' ? JSON.parse(rawBoard) : rawBoard) : {};
        const studentRecord = board[studentName] || { answers: {}, answers2: {} };
        const ansMap = useScreen === 2 ? (studentRecord.answers2 || {}) : (studentRecord.answers || {});
        const { scorecard, breakdown } = buildLiveStudentScorecard(realQuestions, ansMap);

        res.json({
            success: true,
            scorecard,
            breakdown
        });
    } catch (err) {
        res.status(500).json({ error: 'Failed to generate scorecard.' });
    }
});
// ============================================================================
// 9. LIVEKIT SFU TOKEN GENERATION
// ============================================================================
const { AccessToken } = require('livekit-server-sdk');

app.get('/api/livekit/token', async (req, res) => {
    try {
        const { quizId, studentName } = req.query;
        if (!process.env.LIVEKIT_API_KEY || !process.env.LIVEKIT_API_SECRET) {
            return res.status(500).json({ error: "Missing SFU keys." });
        }

        const cleanId = path.basename(String(quizId || 'default')).trim();
        const rawName = String(studentName || 'user').trim();
        const isAdmin = rawName.toLowerCase() === 'admin';

        if (isAdmin) {
            const adminSession = await verifyAdminSessionCookieFromHeader(req.headers['cookie']);
            if (!adminSession || !adminSession.valid) {
                return res.status(403).json({ error: "Unauthorized Admin LiveKit token request." });
            }
        }

        let canStudentPublish = true;
        let resolvedStudentName = rawName.replace(/^admin/i, 'student').trim() || 'Student';

        if (!isAdmin) {
            const liveCheck = verifyLiveRoomToken(extractAuthToken(req));
            if (!liveCheck || liveCheck.quizId !== cleanId) {
                return res.status(401).json({ error: "Unauthorized live room session." });
            }
            resolvedStudentName = liveCheck.studentName;
            const rawBoard = await stateStore.get(`live:board:${cleanId}`);
            const board = rawBoard ? (typeof rawBoard === 'string' ? JSON.parse(rawBoard) : rawBoard) : {};
            const studentRec = board[resolvedStudentName];
            if (studentRec) {
                if (studentRec.kicked) return res.status(403).json({ error: "Removed from room." });
                if (studentRec.activeSessionId && liveCheck.sessionId && studentRec.activeSessionId !== liveCheck.sessionId) {
                    return res.status(409).json({ error: "Session replaced by a newer login." });
                }
            }
        }

        const randSuffix = crypto.randomBytes(2).toString('hex');
        const identity = isAdmin ? 'admin' : `${resolvedStudentName}_${randSuffix}`;

        const at = new AccessToken(process.env.LIVEKIT_API_KEY, process.env.LIVEKIT_API_SECRET, {
            identity,
            ttl: '8h',
            metadata: JSON.stringify({ role: isAdmin ? 'admin' : 'student' })
        });
        at.addGrant({
            roomJoin: true,
            room: cleanId,
            canPublish: isAdmin ? true : canStudentPublish,
            canSubscribe: true
        });
        res.json({ token: await at.toJwt() });
    } catch (err) {
        res.status(500).json({ error: "Token generation failed." });
    }
});
// ============================================================================
// ADMIN CONTROL SYSTEM: USER MANAGEMENT & CROSS-FOLDER QUIZ ANALYTICS
// ============================================================================

// 1. Get all registered accounts, test histories, and purchase records (Deduplicated)
app.post('/api/admin/users/list', async (req, res) => {
    try {

        const usersMap = new Map();

        const registerUser = (email, fName = 'STUDENT', lName = '.') => {
            const cleanEmail = String(email || '').trim().toLowerCase();
            if (!cleanEmail || !cleanEmail.includes('@')) return null;
            if (!usersMap.has(cleanEmail)) {
                usersMap.set(cleanEmail, {
                    email: cleanEmail,
                    firstName: String(fName || 'STUDENT').trim().toUpperCase(),
                    lastName: String(lName || '.').trim().toUpperCase(),
                    attemptsMap: new Map(), // Deduplicates attempts across submissions.json & attempts_db.json
                    purchasesSet: new Set()
                });
            } else {
                const existing = usersMap.get(cleanEmail);
                if (existing.firstName === 'STUDENT' && fName && fName !== 'STUDENT') {
                    existing.firstName = String(fName).trim().toUpperCase();
                    existing.lastName = String(lName || '.').trim().toUpperCase();
                }
            }
            return usersMap.get(cleanEmail);
        };

        // Helper to collect keys from both external Redis and in-memory fallbackMap
        const getMatchingKeys = async (prefix) => {
            const matched = new Set();
            if (stateStore.fallbackMap) {
                for (const k of stateStore.fallbackMap.keys()) {
                    if (k.startsWith(prefix)) matched.add(k);
                }
            }
            try {
                const redisKeys = await stateStore.execCommand(['KEYS', `${prefix}*`]);
                if (Array.isArray(redisKeys)) redisKeys.forEach(k => matched.add(k));
            } catch (e) {}
            return Array.from(matched);
        };

        // A. Scan Redis user profiles & purchases
        try {
            const profileKeys = await getMatchingKeys('user:profile:');
            for (const k of profileKeys) {
                const raw = await stateStore.get(k);
                if (raw) {
                    const p = typeof raw === 'string' ? JSON.parse(raw) : raw;
                    if (p && p.email) registerUser(p.email, p.firstName, p.lastName);
                }
            }

            const purchaseKeys = await getMatchingKeys('user:purchases:');
            for (const k of purchaseKeys) {
                const parts = k.replace(/^user:purchases:/i, '').split(':');
                const email = parts[0];
                if (email && email.includes('@')) {
                    const u = registerUser(email);
                    if (u && parts.length > 1 && parts[1]) {
                        u.purchasesSet.add(parts[1]);
                    }
                }
            }
        } catch (e) {}

        // B. Scan attempts_db.json first (authoritative per-quiz attempt store)
        try {
            const attFile = path.join(__dirname, 'attempts_db.json');
            if (fs.existsSync(attFile)) {
                const db = JSON.parse(fs.readFileSync(attFile, 'utf8')) || {};
                Object.entries(db).forEach(([compoundKey, att]) => {
                    const email = compoundKey.split('__')[0];
                    const qIdFromKey = compoundKey.split('__')[1] || '';
                    if (email) {
                        const u = registerUser(email);
                        const rawQuizId = att.quizId || qIdFromKey || 'Unknown Test';
                        const dedupeKey = path.basename(String(rawQuizId)).trim().toLowerCase();
                        if (u && !u.attemptsMap.has(dedupeKey)) {
                            u.attemptsMap.set(dedupeKey, {
                                quizId: rawQuizId,
                                score: att.score,
                                total: att.total,
                                timestamp: att.timestamp
                            });
                        }
                    }
                });
            }
        } catch (e) {}

        // C. Scan historical submissions (merges without duplicating existing quizId attempts)
        const history = await getHistoricalSubmissions();
        history.forEach(s => {
            if (s.email) {
                const u = registerUser(s.email, s.firstName, s.lastName);
                const rawQuizId = s.quizId || s.chapterTitle || 'Unknown Test';
                const dedupeKey = path.basename(String(rawQuizId)).trim().toLowerCase();
                if (u && !u.attemptsMap.has(dedupeKey)) {
                    u.attemptsMap.set(dedupeKey, {
                        quizId: rawQuizId,
                        score: s.score,
                        total: s.total,
                        timestamp: s.timestamp
                    });
                }
            }
        });

        const usersList = Array.from(usersMap.values()).map(u => ({
            email: u.email,
            firstName: u.firstName,
            lastName: u.lastName,
            attempts: Array.from(u.attemptsMap.values()),
            purchases: Array.from(u.purchasesSet)
        }));

        res.json({ success: true, users: usersList });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load user list.' });
    }
});

// 2. Targetedly delete a user's test history, purchase history, or deregister account
app.post('/api/admin/users/delete-data', async (req, res) => {
    try {
        const { email, dataType } = req.body;

        const cleanEmail = String(email || '').trim().toLowerCase();
        if (!cleanEmail) return res.status(400).json({ error: 'Missing email.' });

        const deleteKeysByPrefix = async (prefix) => {
            if (stateStore.fallbackMap) {
                for (const k of Array.from(stateStore.fallbackMap.keys())) {
                    if (k.startsWith(prefix)) stateStore.fallbackMap.delete(k);
                }
            }
            try {
                const keys = await stateStore.execCommand(['KEYS', `${prefix}*`]);
                if (Array.isArray(keys)) {
                    for (const k of keys) await stateStore.del(k);
                }
            } catch (e) {}
        };

        if (dataType === 'history') {
            // 1. Clear attempts from attempts_db.json
            try {
                const attFile = path.join(__dirname, 'attempts_db.json');
                if (fs.existsSync(attFile)) {
                    const db = JSON.parse(fs.readFileSync(attFile, 'utf8')) || {};
                    Object.keys(db).forEach(k => {
                        if (k.toLowerCase().startsWith(`${cleanEmail}__`)) delete db[k];
                    });
                    fs.writeFileSync(attFile, JSON.stringify(db, null, 2), { mode: 0o600 });
                }
            } catch (e) {}

            // 2. Clear from submissions.json
            try {
                const subFile = path.join(__dirname, 'submissions.json');
                if (fs.existsSync(subFile)) {
                    let subs = JSON.parse(fs.readFileSync(subFile, 'utf8')) || [];
                    subs = subs.filter(s => String(s.email || '').trim().toLowerCase() !== cleanEmail);
                    fs.writeFileSync(subFile, JSON.stringify(subs, null, 2), { mode: 0o600 });
                }
            } catch (e) {}

            // 3. Clear from Redis global history cache
            try {
                const rawRedis = await stateStore.get(SUBMISSIONS_REDIS_KEY);
                if (rawRedis) {
                    let parsed = typeof rawRedis === 'string' ? JSON.parse(rawRedis) : rawRedis;
                    if (Array.isArray(parsed)) {
                        parsed = parsed.filter(s => String(s.email || '').trim().toLowerCase() !== cleanEmail);
                        await stateStore.set(SUBMISSIONS_REDIS_KEY, parsed, 60 * 60 * 24 * 365 * 10);
                    }
                }
            } catch (e) {}

            // 4. Clear Redis & fallbackMap attempt keys + reset submissions RAM cache
            historicalSubmissionsRamCache = { data: null, expiresAt: 0 };
            await deleteKeysByPrefix(`attempt:v1:${cleanEmail}:`);
        } else if (dataType === 'purchases') {
            await stateStore.del(`user:purchases:${cleanEmail}`);
            await deleteKeysByPrefix(`user:purchases:${cleanEmail}:`);
        } else if (dataType === 'account') {
            await stateStore.set(`blacklist:email:${cleanEmail}`, '1', TOKEN_MAX_AGE_SEC);
            await stateStore.del(`user:profile:${cleanEmail}`);
            await stateStore.del(`whitelist:vip:${cleanEmail}`);
            try {
                const usersFile = path.join(__dirname, 'users.json');
                if (fs.existsSync(usersFile)) {
                    let map = JSON.parse(fs.readFileSync(usersFile, 'utf8')) || {};
                    delete map[cleanEmail];
                    fs.writeFileSync(usersFile, JSON.stringify(map, null, 2), { mode: 0o600 });
                }
            } catch (e) {}
        }

        res.json({ success: true, message: `Successfully cleared ${dataType} for ${cleanEmail}` });
    } catch (err) {
        res.status(500).json({ error: 'Failed to delete user data.' });
    }
});

// 3. List all JSON files across all folders for the dropdown
app.post('/api/admin/json-files/list', async (req, res) => {
    try {

        const allFolders = [
            path.join(__dirname, 'quizzes'),
            path.join(__dirname, 'descriptive'),
            path.join(__dirname, 'livemock'),
            path.join(__dirname, 'notes')
        ];

        const jsonFiles = [];
        allFolders.forEach(folder => {
            if (fs.existsSync(folder)) {
                const files = getAllJsonFiles(folder);
                files.forEach(filePath => {
                    const fileName = path.basename(filePath, '.json');
                    const relativePath = path.relative(__dirname, filePath).replace(/\\/g, '/');
                    try {
                        const content = JSON.parse(fs.readFileSync(filePath, 'utf8'));
                        jsonFiles.push({
                            id: fileName,
                            path: relativePath,
                            title: content.title || fileName,
                            category: content.category || 'general'
                        });
                    } catch (e) {
                        jsonFiles.push({ id: fileName, path: relativePath, title: fileName, category: 'general' });
                    }
                });
            }
        });

        res.json({ success: true, files: jsonFiles });
    } catch (err) {
        res.status(500).json({ error: 'Failed to list JSON files.' });
    }
});

// 4. Get attempts and scores for a specific test file ID
app.post('/api/admin/quiz-attempts', async (req, res) => {
    try {
        const { quizId } = req.body;

        const cleanQuizId = path.basename(String(quizId || '')).trim().toLowerCase();
        const attempts = [];
        const seenEmails = new Set();

        const addAttemptRecord = (email, name, score, total, timestamp, evaluationType = 'student') => {
            const cleanEm = String(email || 'unknown').trim().toLowerCase();
            const uniqueKey = `${cleanEm}_${timestamp}`;
            if (!seenEmails.has(uniqueKey)) {
                seenEmails.add(uniqueKey);
                const isAdminEval = evaluationType === 'administrator' || score === null || score === 'Pending Admin Review';
                attempts.push({
                    email: cleanEm,
                    name: name || 'Student',
                    evaluationType: isAdminEval ? 'administrator' : 'student',
                    score: isAdminEval ? null : (Number(score) || 0),
                    total: Number(total) || 1,
                    timestamp: timestamp || new Date().toISOString()
                });
            }
        };

        // A. Check historical submissions
        const history = await getHistoricalSubmissions();
        history.forEach(s => {
            const sId = path.basename(String(s.quizId || s.chapterTitle || '')).trim().toLowerCase();
            if (sId === cleanQuizId || sId.includes(cleanQuizId)) {
                addAttemptRecord(s.email, `${s.firstName || ''} ${s.lastName || ''}`.trim(), s.score, s.total, s.timestamp, s.evaluationType);
            }
        });

        // B. Check attempts_db.json
        try {
            const attFile = path.join(__dirname, 'attempts_db.json');
            if (fs.existsSync(attFile)) {
                const db = JSON.parse(fs.readFileSync(attFile, 'utf8')) || {};
                Object.entries(db).forEach(([compoundKey, att]) => {
                    const [email, qId] = compoundKey.split('__');
                    if (qId && (qId.toLowerCase() === cleanQuizId || att.quizId?.toLowerCase() === cleanQuizId)) {
                        addAttemptRecord(email, att.name || email, att.score, att.total, att.timestamp, att.evaluationType);
                    }
                });
            }
        } catch (e) {}

        attempts.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
        res.json({ success: true, attempts });
    } catch (err) {
        res.status(500).json({ error: 'Failed to fetch test attempts.' });
    }
});

function getQuizzesFolderCatalog() {
    const folders = [
        { dir: path.join(__dirname, 'quizzes'), label: 'Mock Test (/quizzes)' },
        { dir: path.join(__dirname, 'descriptive'), label: 'Descriptive Test (/descriptive)' }
    ];
    const byId = new Map();
    const byTitle = new Map();

    for (const { dir, label } of folders) {
        if (!fs.existsSync(dir)) continue;
        const files = getAllJsonFiles(dir);
        for (const filePath of files) {
            try {
                const fileBase = path.basename(filePath, '.json');
                const normId = fileBase.trim().toLowerCase();
                const content = getCachedQuizContent(filePath);
                const title = (content && content.title) ? String(content.title).trim() : fileBase;
                const total = Array.isArray(content?.questions) ? content.questions.length : 0;
                const evalType = getQuizEvaluationType(content);
                const meta = { id: fileBase, normId, title, filePath, total, folderLabel: label, evaluationType: evalType };
                if (!byId.has(normId)) byId.set(normId, meta);
                if (!byTitle.has(title.toLowerCase())) byTitle.set(title.toLowerCase(), meta);
            } catch {}
        }
    }
    return { byId, byTitle };
}

function encodeQuizAttemptReportId(email, quizId) {
    return 'qa_' + Buffer.from(JSON.stringify({ e: String(email).trim().toLowerCase(), q: String(quizId).trim() }), 'utf8').toString('base64url');
}

function decodeQuizAttemptReportId(reportId) {
    try {
        if (!reportId || !String(reportId).startsWith('qa_')) return null;
        const parsed = JSON.parse(Buffer.from(String(reportId).slice(3), 'base64url').toString('utf8'));
        if (parsed && parsed.e && parsed.q) {
            return { email: String(parsed.e).trim().toLowerCase(), quizId: String(parsed.q).trim() };
        }
    } catch {}
    return null;
}

async function getStudentEmailNameMap() {
    const map = new Map();
    const setName = (email, fName, lName) => {
        const clean = String(email || '').trim().toLowerCase();
        if (!clean || !clean.includes('@')) return;
        const full = `${String(fName || '').trim()} ${String(lName || '').trim()}`.replace(/\s+\.$/, '').trim();
        if (full && full.toUpperCase() !== 'STUDENT' && !map.has(clean)) {
            map.set(clean, full);
        }
    };

    try {
        const profileKeys = new Set();
        if (stateStore.fallbackMap) {
            for (const k of stateStore.fallbackMap.keys()) {
                if (k.startsWith('user:profile:')) profileKeys.add(k);
            }
        }
        try {
            const rKeys = await stateStore.execCommand(['KEYS', 'user:profile:*']);
            if (Array.isArray(rKeys)) rKeys.forEach(k => profileKeys.add(k));
        } catch {}
        for (const k of profileKeys) {
            const raw = await stateStore.get(k);
            if (!raw) continue;
            const p = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (p && p.email) setName(p.email, p.firstName, p.lastName);
        }
    } catch {}

    try {
        if (fs.existsSync(USERS_FILE_PATH)) {
            const localUsers = JSON.parse(await fs.promises.readFile(USERS_FILE_PATH, 'utf8')) || {};
            Object.values(localUsers).forEach(p => {
                if (p && p.email) setName(p.email, p.firstName, p.lastName);
            });
        }
    } catch {}

    try {
        const history = await getHistoricalSubmissions();
        for (let i = history.length - 1; i >= 0; i--) {
            const s = history[i];
            if (s && s.email) setName(s.email, s.firstName, s.lastName);
        }
    } catch {}

    return map;
}

async function getQuizFolderAttemptReports() {
    const { byId, byTitle } = getQuizzesFolderCatalog();
    if (byId.size === 0) return [];

    const nameMap = await getStudentEmailNameMap();
    const deduped = new Map(); // `${email}::${normQuizId}` -> summary

    const resolveQuizMeta = (rawQuizId, rawTitle = '') => {
        const normId = path.basename(String(rawQuizId || '')).trim().replace(/\.json$/i, '').toLowerCase();
        if (normId && byId.has(normId)) return byId.get(normId);
        const normTitle = String(rawTitle || '').trim().toLowerCase();
        if (normTitle && byTitle.has(normTitle)) return byTitle.get(normTitle);
        if (normTitle) {
            for (const [tKey, meta] of byTitle.entries()) {
                if (normTitle.endsWith(tKey)) return meta;
            }
        }
        return null;
    };

    const addEntry = (email, rawQuizId, att, fallbackName = '') => {
        const cleanEmail = String(email || '').trim().toLowerCase();
        if (!cleanEmail || !cleanEmail.includes('@')) return;
        const meta = resolveQuizMeta(rawQuizId || att.quizId, att.chapterTitle || '');
        if (!meta) return; // Strictly include only tests from the /quizzes folder

        const key = `${cleanEmail}::${meta.normId}`;
        if (deduped.has(key)) return;

        const storedQuizId = path.basename(String(att.quizId || rawQuizId || meta.id)).trim().replace(/\.json$/i, '');
        const evalType = att.evaluationType || meta.evaluationType || 'student';
        const isAdminEval = evalType === 'administrator';
        const total = Number(att.total) || meta.total || 0;
        const correct = isAdminEval ? null : (Number(att.correct !== undefined ? att.correct : att.score) || 0);
        const attempted = att.attempted !== undefined ? Number(att.attempted) : (correct || 0);
        const incorrect = isAdminEval ? null : Number(att.incorrect !== undefined ? att.incorrect : Math.max(0, attempted - correct));
        const skipped = Number(att.skipped !== undefined ? att.skipped : Math.max(0, total - attempted));
        const percentage = (!isAdminEval && total > 0) ? Number(((correct / total) * 100).toFixed(1)) : null;
        const studentName = nameMap.get(cleanEmail) || fallbackName || cleanEmail.split('@')[0].toUpperCase();

        deduped.set(key, {
            reportId: encodeQuizAttemptReportId(cleanEmail, storedQuizId),
            sessionId: `quiz::${meta.normId}`,
            sourceType: 'quiz',
            evaluationType: evalType,
            roomName: meta.folderLabel || 'Mock Test (/quizzes)',
            quizId: storedQuizId,
            quizFile: meta.id,
            quizTitle: meta.title,
            studentName,
            email: cleanEmail,
            correct,
            incorrect,
            attempted,
            skipped,
            total,
            percentage,
            publishedResult: (att.publishedResult && att.publishedResult.pdfId) ? att.publishedResult : null,
            endedAt: att.timestamp || ''
        });
    };

    // 1. Scan Redis attempt:v1:* (authoritative permanent store)
    try {
        const attKeys = new Set();
        if (stateStore.fallbackMap) {
            for (const k of stateStore.fallbackMap.keys()) {
                if (k.startsWith('attempt:v1:')) attKeys.add(k);
            }
        }
        try {
            const rKeys = await stateStore.execCommand(['KEYS', 'attempt:v1:*']);
            if (Array.isArray(rKeys)) rKeys.forEach(k => attKeys.add(k));
        } catch {}

        for (const k of attKeys) {
            const rest = k.replace(/^attempt:v1:/i, '');
            const idx = rest.indexOf(':');
            if (idx === -1) continue;
            const email = rest.slice(0, idx);
            const qId = rest.slice(idx + 1);
            const raw = await stateStore.get(k);
            if (!raw) continue;
            const att = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (att) addEntry(email, qId, att);
        }
    } catch {}

    // 2. Scan local attempts_db.json
    try {
        if (fs.existsSync(ATTEMPTS_FILE_PATH)) {
            const db = JSON.parse(await fs.promises.readFile(ATTEMPTS_FILE_PATH, 'utf8')) || {};
            for (const [compoundKey, att] of Object.entries(db)) {
                const splitIdx = compoundKey.indexOf('__');
                if (splitIdx === -1) continue;
                const email = compoundKey.slice(0, splitIdx);
                const qId = compoundKey.slice(splitIdx + 2);
                if (att) addEntry(email, qId, att);
            }
        }
    } catch {}

    // 3. Fallback: scan historical submissions for older attempts without an attempt:v1:* record
    try {
        const history = await getHistoricalSubmissions();
        for (let i = history.length - 1; i >= 0; i--) {
            const s = history[i];
            if (!s || !s.email) continue;
            const fName = `${s.firstName || ''} ${s.lastName || ''}`.trim();
            addEntry(s.email, s.quizId || '', s, fName);
        }
    } catch {}

    return Array.from(deduped.values());
}

async function getQuizFolderAttemptDetail(reportId) {
    const decoded = decodeQuizAttemptReportId(reportId);
    if (!decoded) return null;

    const { byId, byTitle } = getQuizzesFolderCatalog();
    const normId = path.basename(decoded.quizId).trim().replace(/\.json$/i, '').toLowerCase();
    const meta = byId.get(normId);
    if (!meta) return null;

    const content = getCachedQuizContent(meta.filePath);
    const realQuestions = Array.isArray(content?.questions) ? content.questions : [];
    const nameMap = await getStudentEmailNameMap();

    let savedAttempt = await getPermanentStudentAttempt(decoded.email, decoded.quizId);
    if (!savedAttempt && decoded.quizId !== meta.id) {
        savedAttempt = await getPermanentStudentAttempt(decoded.email, meta.id);
    }

    if (savedAttempt) {
        const evalType = savedAttempt.evaluationType || meta.evaluationType || 'student';
        const isAdminEval = evalType === 'administrator';
        const breakdown = await buildDetailedQuizBreakdownList(
            realQuestions,
            savedAttempt.userAnswers || {},
            savedAttempt.seedKey || '',
            savedAttempt.quizId || decoded.quizId,
            { evaluationType: evalType, includeImages: true }
        );
        const total = realQuestions.length || Number(savedAttempt.total) || 0;
        const correct = isAdminEval ? null : (Number(savedAttempt.correct !== undefined ? savedAttempt.correct : savedAttempt.score) || 0);
        const attempted = savedAttempt.attempted !== undefined ? Number(savedAttempt.attempted) : (correct || 0);
        const incorrect = isAdminEval ? null : Number(savedAttempt.incorrect !== undefined ? savedAttempt.incorrect : Math.max(0, attempted - correct));
        const skipped = Number(savedAttempt.skipped !== undefined ? savedAttempt.skipped : Math.max(0, total - attempted));
        return {
            reportId,
            sessionId: `quiz::${meta.normId}`,
            sourceType: 'quiz',
            evaluationType: evalType,
            roomName: meta.folderLabel || 'Mock Test (/quizzes)',
            quizId: meta.id,
            quizFile: meta.id,
            quizTitle: meta.title,
            studentName: nameMap.get(decoded.email) || decoded.email.split('@')[0].toUpperCase(),
            email: decoded.email,
            percentage: (!isAdminEval && total > 0) ? Number(((correct / total) * 100).toFixed(1)) : null,
            endedAt: savedAttempt.timestamp || '',
            scorecard: { correct, incorrect, attempted, skipped, total },
            breakdown
        };
    }

    // Fallback to historical submission record (legacy attempts before per-answer storage)
    const history = await getHistoricalSubmissions();
    for (let i = history.length - 1; i >= 0; i--) {
        const s = history[i];
        if (!s || String(s.email || '').trim().toLowerCase() !== decoded.email) continue;
        const sId = path.basename(String(s.quizId || '')).trim().replace(/\.json$/i, '').toLowerCase();
        const sTitle = String(s.chapterTitle || '').trim().toLowerCase();
        const isMatch = (sId && sId === meta.normId) || (sTitle && (sTitle === meta.title.toLowerCase() || sTitle.endsWith(meta.title.toLowerCase()) || byTitle.get(sTitle)?.normId === meta.normId));
        if (!isMatch) continue;

        const total = Number(s.total) || realQuestions.length || 0;
        const correct = Number(s.correct !== undefined ? s.correct : s.score) || 0;
        const attempted = s.attempted !== undefined ? Number(s.attempted) : correct;
        const incorrect = Number(s.incorrect !== undefined ? s.incorrect : Math.max(0, attempted - correct));
        const skipped = Number(s.skipped !== undefined ? s.skipped : Math.max(0, total - attempted));
        const fullName = nameMap.get(decoded.email) || `${s.firstName || ''} ${s.lastName || ''}`.trim() || decoded.email.split('@')[0].toUpperCase();

        return {
            reportId,
            sessionId: `quiz::${meta.normId}`,
            sourceType: 'quiz',
            roomName: 'Mock Test (/quizzes)',
            quizId: meta.id,
            quizFile: meta.id,
            quizTitle: meta.title,
            studentName: fullName,
            email: decoded.email,
            percentage: total > 0 ? Number(((correct / total) * 100).toFixed(1)) : 0.0,
            endedAt: s.timestamp || '',
            scorecard: { correct, incorrect, skipped, total },
            breakdown: []
        };
    }

    return null;
}

async function deleteQuizFolderAttempt(reportId) {
    const decoded = decodeQuizAttemptReportId(reportId);
    if (!decoded) return false;

    const cleanEmail = decoded.email;
    const normTargetId = path.basename(decoded.quizId).trim().replace(/\.json$/i, '').toLowerCase();
    const { byId } = getQuizzesFolderCatalog();
    const meta = byId.get(normTargetId);
    const normTargetTitle = meta ? meta.title.toLowerCase() : '';

    // 0. Clean up any uploaded answer images attached to this attempt
    try {
        const existingAttempt = (await getPermanentStudentAttempt(cleanEmail, decoded.quizId)) ||
            (meta ? await getPermanentStudentAttempt(cleanEmail, meta.id) : null);
        if (existingAttempt && existingAttempt.userAnswers) {
            for (const v of Object.values(existingAttempt.userAnswers)) {
                if (typeof v === 'string' && v.startsWith('IMG_REF::')) {
                    await deleteAnswerImage(v);
                }
            }
        }
        if (existingAttempt && existingAttempt.publishedResult && existingAttempt.publishedResult.pdfId) {
            await deletePublishedResultPdf(existingAttempt.publishedResult.pdfId);
        }
    } catch {}

    // 1. Delete matching Redis & fallbackMap attempt:v1:<email>:<quizId> keys
    const prefix = `attempt:v1:${cleanEmail}:`;
    const candidateKeys = new Set([`${prefix}${decoded.quizId}`]);
    if (meta) candidateKeys.add(`${prefix}${meta.id}`);
    if (stateStore.fallbackMap) {
        for (const k of stateStore.fallbackMap.keys()) {
            if (k.startsWith(prefix)) candidateKeys.add(k);
        }
    }
    try {
        const rKeys = await stateStore.execCommand(['KEYS', `${prefix}*`]);
        if (Array.isArray(rKeys)) rKeys.forEach(k => candidateKeys.add(k));
    } catch {}

    for (const k of candidateKeys) {
        const qPart = path.basename(k.slice(prefix.length)).trim().replace(/\.json$/i, '').toLowerCase();
        if (qPart === normTargetId) {
            await stateStore.del(k);
        }
    }

    // 2. Delete from local attempts_db.json
    try {
        if (fs.existsSync(ATTEMPTS_FILE_PATH)) {
            const db = JSON.parse(await fs.promises.readFile(ATTEMPTS_FILE_PATH, 'utf8')) || {};
            let changed = false;
            for (const k of Object.keys(db)) {
                const splitIdx = k.indexOf('__');
                if (splitIdx === -1) continue;
                const em = k.slice(0, splitIdx).trim().toLowerCase();
                const qPart = path.basename(k.slice(splitIdx + 2)).trim().replace(/\.json$/i, '').toLowerCase();
                if (em === cleanEmail && qPart === normTargetId) {
                    delete db[k];
                    changed = true;
                }
            }
            if (changed) {
                await fs.promises.writeFile(ATTEMPTS_FILE_PATH, JSON.stringify(db, null, 2), { mode: 0o600 });
            }
        }
    } catch {}

    // 3. Filter this specific quiz attempt out of submissions.json & Redis global history
    const matchesTargetSubmission = (s) => {
        if (!s || String(s.email || '').trim().toLowerCase() !== cleanEmail) return false;
        const sId = path.basename(String(s.quizId || '')).trim().replace(/\.json$/i, '').toLowerCase();
        if (sId && sId === normTargetId) return true;
        if (!sId && normTargetTitle && s.chapterTitle) {
            const st = String(s.chapterTitle).trim().toLowerCase();
            return st === normTargetTitle || st.endsWith(normTargetTitle);
        }
        return false;
    };

    try {
        const subFile = path.join(__dirname, 'submissions.json');
        if (fs.existsSync(subFile)) {
            const subs = JSON.parse(await fs.promises.readFile(subFile, 'utf8')) || [];
            if (Array.isArray(subs)) {
                const filtered = subs.filter(s => !matchesTargetSubmission(s));
                if (filtered.length !== subs.length) {
                    await fs.promises.writeFile(subFile, JSON.stringify(filtered, null, 2), { mode: 0o600 });
                }
            }
        }
    } catch {}

    try {
        const rawRedis = await stateStore.get(SUBMISSIONS_REDIS_KEY);
        if (rawRedis) {
            const parsed = typeof rawRedis === 'string' ? JSON.parse(rawRedis) : rawRedis;
            if (Array.isArray(parsed)) {
                const filtered = parsed.filter(s => !matchesTargetSubmission(s));
                if (filtered.length !== parsed.length) {
                    await stateStore.set(SUBMISSIONS_REDIS_KEY, filtered, 60 * 60 * 24 * 365 * 10);
                }
            }
        }
    } catch {}

    historicalSubmissionsRamCache = { data: null, expiresAt: 0 };
    return true;
}

// 5. List all permanently archived Live Room reports + attempted /quizzes test reports
app.post('/api/admin/live-reports/list', async (req, res) => {
    try {

        // Auto-recover any recently ended live rooms still within their 8-hour Redis TTL
        try {
            const boardKeys = new Set();
            if (stateStore.fallbackMap) {
                for (const k of stateStore.fallbackMap.keys()) {
                    if (k.startsWith('live:board:')) boardKeys.add(k);
                }
            }
            try {
                const redisKeys = await stateStore.execCommand(['KEYS', 'live:board:*']);
                if (Array.isArray(redisKeys)) redisKeys.forEach(k => boardKeys.add(k));
            } catch {}

            for (const bKey of boardKeys) {
                const cleanId = bKey.replace(/^live:board:/, '');
                const rawState = await stateStore.get(`live:state:${cleanId}`);
                if (!rawState) continue;
                const st = typeof rawState === 'string' ? JSON.parse(rawState) : rawState;
                if (!st || st.status !== 'ended' || !st.activeQuizFile || st.activeQuizType === 'pdf' || String(st.activeQuizFile).toLowerCase().endsWith('.pdf')) {
                    continue;
                }
                const markerKey = `live:archived_marker:${cleanId}:${st.questionStartTime || 0}`;
                const claimed = await stateStore.setNx(markerKey, '1', 60 * 60 * 24);
                if (claimed) {
                    await archiveLiveRoomReports(cleanId, st, { onlyIfAnswersExist: false });
                }
            }
        } catch {}

        const liveReports = (await getPermanentLiveReportsIndex()).map(r => ({
            ...r,
            sourceType: r.sourceType || 'live'
        }));
        const quizReports = await getQuizFolderAttemptReports();
        const reports = [...liveReports, ...quizReports].sort(
            (a, b) => new Date(b.endedAt || 0) - new Date(a.endedAt || 0)
        );
        res.json({ success: true, reports });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load live test reports.' });
    }
});

// 6. Fetch full scorecard & breakdown for a single archived Live Room or /quizzes student report
app.post('/api/admin/live-reports/detail', async (req, res) => {
    try {
        const { reportId } = req.body;
        const cleanReportId = String(reportId || '').trim();
        const report = cleanReportId.startsWith('qa_')
            ? await getQuizFolderAttemptDetail(cleanReportId)
            : await getPermanentLiveReportDetail(cleanReportId);
        if (!report) {
            return res.status(404).json({ error: 'Archived test report not found.' });
        }
        res.json({ success: true, report });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load report details.' });
    }
});

function deletePermanentLiveReport(reportId) {
    const cleanReportId = String(reportId || '').trim();
    if (!cleanReportId) return Promise.resolve(false);

    let deleted = false;
    const run = liveReportsWriteQueue.then(async () => {
        const tenYearsSec = 60 * 60 * 24 * 365 * 10;
        await stateStore.del(`live:report:v1:${cleanReportId}`);

        const existingIndex = await getPermanentLiveReportsIndex();
        const updatedIndex = existingIndex.filter(item => item && item.reportId !== cleanReportId);
        await stateStore.set(LIVE_REPORTS_INDEX_KEY, updatedIndex, tenYearsSec);

        try {
            if (fs.existsSync(LIVE_REPORTS_FILE_PATH)) {
                const parsed = JSON.parse(await fs.promises.readFile(LIVE_REPORTS_FILE_PATH, 'utf8'));
                if (parsed && typeof parsed === 'object') {
                    parsed.index = updatedIndex;
                    if (parsed.reports && typeof parsed.reports === 'object') {
                        delete parsed.reports[cleanReportId];
                    }
                    await fs.promises.writeFile(LIVE_REPORTS_FILE_PATH, JSON.stringify(parsed, null, 2), { mode: 0o600 });
                }
            }
        } catch {}

        deleted = true;
    });

    liveReportsWriteQueue = run.catch(() => {});
    return run.then(() => deleted);
}

// 7. Permanently delete a single student's archived Live Room or /quizzes performance report
app.post('/api/admin/live-reports/delete', async (req, res) => {
    try {
        const { reportId } = req.body;
        const cleanReportId = String(reportId || '').trim();
        if (!cleanReportId) {
            return res.status(400).json({ error: 'Missing report ID.' });
        }
        if (cleanReportId.startsWith('qa_')) {
            await deleteQuizFolderAttempt(cleanReportId);
        } else {
            await deletePermanentLiveReport(cleanReportId);
        }
        res.json({ success: true, reportId: cleanReportId });
    } catch (err) {
        res.status(500).json({ error: 'Failed to delete test report.' });
    }
});

// 8. Admin: Upload & Publish Checked Result PDF for an Individual Student ("type": "administrator" tests)
app.post('/api/admin/live-reports/publish-result', (req, res, next) => {
    submitJsonParser(req, res, (err) => {
        if (err) return res.status(400).json({ success: false, error: 'PDF payload too large (max 10 MB) or malformed.' });
        next();
    });
}, async (req, res) => {
    try {
        const { reportId, pdfBase64, fileName } = req.body || {};
        const decoded = decodeQuizAttemptReportId(String(reportId || '').trim());
        if (!decoded) {
            return res.status(400).json({ success: false, error: 'Invalid report ID for result publishing.' });
        }

        const { byId } = getQuizzesFolderCatalog();
        const normId = path.basename(decoded.quizId).trim().replace(/\.json$/i, '').toLowerCase();
        const meta = byId.get(normId);
        if (!meta) {
            return res.status(404).json({ success: false, error: 'Quiz file not found.' });
        }

        let targetQuizId = decoded.quizId;
        let savedAttempt = await getPermanentStudentAttempt(decoded.email, decoded.quizId);
        if (!savedAttempt && decoded.quizId !== meta.id) {
            savedAttempt = await getPermanentStudentAttempt(decoded.email, meta.id);
            if (savedAttempt) targetQuizId = meta.id;
        }
        if (!savedAttempt) {
            return res.status(404).json({ success: false, error: 'Student submission record not found.' });
        }

        const evalType = savedAttempt.evaluationType || meta.evaluationType || 'student';
        if (evalType !== 'administrator') {
            return res.status(400).json({ success: false, error: 'Checked PDF publishing is only enabled for administrator-evaluated tests.' });
        }

        const parsedPdf = parseSafeBase64Pdf(pdfBase64);
        if (!parsedPdf) {
            return res.status(400).json({ success: false, error: 'Invalid PDF file. Please upload an authentic PDF up to 10 MB.' });
        }

        // Replace any previously published PDF cleanly
        if (savedAttempt.publishedResult && savedAttempt.publishedResult.pdfId) {
            await deletePublishedResultPdf(savedAttempt.publishedResult.pdfId);
        }

        const publishedResult = await savePublishedResultPdf(
            decoded.email,
            targetQuizId,
            fileName || `${meta.id}_Checked_Result.pdf`,
            parsedPdf.buffer,
            parsedPdf.base64
        );

        savedAttempt.publishedResult = publishedResult;
        savedAttempt.evaluationType = 'administrator';
        await savePermanentStudentAttempt(decoded.email, targetQuizId, savedAttempt);

        res.json({ success: true, reportId, publishedResult });
    } catch (err) {
        console.error('Publish result PDF error:', err);
        res.status(500).json({ success: false, error: 'Failed to publish checked PDF.' });
    }
});

// 9. Admin: Preview/Download Published Checked PDF
app.post('/api/admin/live-reports/published-pdf', async (req, res) => {
    try {
        const decoded = decodeQuizAttemptReportId(String(req.body?.reportId || '').trim());
        if (!decoded) return res.status(400).json({ error: 'Invalid report ID.' });

        const { byId } = getQuizzesFolderCatalog();
        const normId = path.basename(decoded.quizId).trim().replace(/\.json$/i, '').toLowerCase();
        const meta = byId.get(normId);

        let savedAttempt = await getPermanentStudentAttempt(decoded.email, decoded.quizId);
        if (!savedAttempt && meta && decoded.quizId !== meta.id) {
            savedAttempt = await getPermanentStudentAttempt(decoded.email, meta.id);
        }
        if (!savedAttempt?.publishedResult?.pdfId) {
            return res.status(404).json({ error: 'No published PDF found for this student.' });
        }

        const loaded = await loadPublishedResultPdf(savedAttempt.publishedResult.pdfId, decoded.email);
        if (!loaded) return res.status(404).json({ error: 'Published PDF file not found.' });

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="${loaded.fileName.replace(/"/g, '')}"`);
        res.setHeader('Cache-Control', 'no-store');
        return res.send(loaded.buffer);
    } catch (err) {
        return res.status(500).json({ error: 'Failed to load published PDF.' });
    }
});

// 10. Student: Stream Own Published Checked Result PDF for a Specific Test
app.get('/api/published-result/:quizId', async (req, res) => {
    try {
        const token = extractAuthToken(req);
        const authCheck = await verifyAuthToken(token, null, false);
        if (!authCheck.valid) return res.status(401).send(authCheck.error || 'Unauthorized');
        syncAuthCookieIfNeeded(req, res, token);

        const cleanId = path.basename(String(req.params.quizId || '')).trim();
        if (!cleanId) return res.status(400).send('Invalid quiz ID.');

        const { byId } = getQuizzesFolderCatalog();
        const normId = cleanId.replace(/\.json$/i, '').toLowerCase();
        const meta = byId.get(normId);

        let savedAttempt = await getPermanentStudentAttempt(authCheck.email, cleanId);
        if (!savedAttempt && meta && cleanId !== meta.id) {
            savedAttempt = await getPermanentStudentAttempt(authCheck.email, meta.id);
        }

        if (!savedAttempt || !savedAttempt.publishedResult || !savedAttempt.publishedResult.pdfId) {
            return res.status(404).send('Result has not been published yet.');
        }

        const loaded = await loadPublishedResultPdf(savedAttempt.publishedResult.pdfId, authCheck.email);
        if (!loaded) return res.status(404).send('Published PDF file is unavailable.');

        const disposition = req.query.download === '1' ? 'attachment' : 'inline';
        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `${disposition}; filename="${loaded.fileName.replace(/"/g, '')}"`);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Frame-Options', 'SAMEORIGIN');
        return res.send(loaded.buffer);
    } catch (err) {
        return res.status(500).send('Failed to stream published result PDF.');
    }
});

app.get(/.*/, (req, res) => {
    if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'API endpoint not found.' });

    const p = req.path.toLowerCase();
    if (p.includes('live-room') || p.includes('liveroom') || p.includes('live-test') || p.includes('livetest')) {
        return serveDynamicHtml(req, res, 'livetest.html', '/live-room');
    }
    if (p.includes('mock-tests') || p.includes('test-portal')) {
        return serveDynamicHtml(req, res, 'test-portal.html', '/mock-tests');
    }
    if (p.includes('study-notes') || p.includes('notes')) {
        return serveDynamicHtml(req, res, 'notes.html', '/study-notes');
    }
    if (p.includes('descriptive')) {
        return serveDynamicHtml(req, res, 'descriptive.html', '/descriptive-papers');
    }
    if (p.includes('admin-live') || p.includes('adminlive')) {
        return serveDynamicHtml(req, res, 'admin-live.html', '/admin-live');
    }

    res.redirect(302, '/');
});

const PING_INTERVAL = 14 * 60 * 1000;
const PING_URL = process.env.PING_URL || 'https://pioneersprep.in/ping';
setInterval(() => {
    const handler = PING_URL.startsWith('https') ? https : http;
    handler.get(PING_URL, (res) => console.log(`[Keep-Awake] Ping Status: ${res.statusCode} at ${new Date().toISOString()}`)).on('error', (err) => console.warn(`[Keep-Awake] Ping failed: ${err.message}`));
}, PING_INTERVAL);

const server = http.createServer(app);
const { Server } = require("socket.io");
const io = new Server(server, {
    cors: { origin: [SITE_URL, 'https://www.pioneersprep.in'] },
    pingInterval: 4000,
    pingTimeout: 4000
});

// Tracks active socket IDs, disconnect timers, hidden roster timers, and last-seen timestamps per student
const liveStudentSockets = new Map();
const liveDisconnectTimers = new Map();
const liveHiddenTimers = new Map();
const liveBackgroundedStudents = new Set();
const liveStudentLastSeen = new Map();

function clearHiddenRosterTimer(presenceKey) {
    if (liveHiddenTimers.has(presenceKey)) {
        clearTimeout(liveHiddenTimers.get(presenceKey));
        liveHiddenTimers.delete(presenceKey);
    }
}

function scheduleHiddenRosterRemoval(cleanId, studentName, delayMs = 3000) {
    const presenceKey = `${cleanId}:::${studentName}`;
    if (liveHiddenTimers.has(presenceKey)) return; // Already counting down
    const timer = setTimeout(async () => {
        liveHiddenTimers.delete(presenceKey);
        try {
            await updateBoardSecurely(cleanId, (board) => {
                if (board[studentName]) {
                    board[studentName].hiddenAway = true;
                }
                return board;
            });
            await emitAdminBoard(cleanId);
        } catch (e) {}
    }, delayMs);
    liveHiddenTimers.set(presenceKey, timer);
}

async function handleStudentDeparture(cleanId, studentName, socketId, isExplicitExit = false) {
    if (!cleanId || !studentName) return;
    const presenceKey = `${cleanId}:::${studentName}`;

    const activeSet = liveStudentSockets.get(presenceKey);
    if (activeSet) {
        activeSet.delete(socketId);
        if (activeSet.size === 0) liveStudentSockets.delete(presenceKey);
    }

    // If the student still has another active socket open in the room, keep them online
    if (liveStudentSockets.has(presenceKey)) return;

    const markOffline = async () => {
        liveDisconnectTimers.delete(presenceKey);
        liveBackgroundedStudents.delete(presenceKey);
        if (liveStudentSockets.has(presenceKey)) return;
        try {
            await updateBoardSecurely(cleanId, (board) => {
                if (board[studentName]) {
                    board[studentName].disconnected = true;
                }
                return board;
            });
            await emitAdminBoard(cleanId);
        } catch (err) {}
    };

    if (liveDisconnectTimers.has(presenceKey)) {
        clearTimeout(liveDisconnectTimers.get(presenceKey));
    }

    // 900ms micro-buffer so pressing F5 (Refresh) doesn't blink; closing tab or forced exit removes in <1s
    const delayMs = isExplicitExit ? 600 : 900;
    const timer = setTimeout(markOffline, delayMs);
    liveDisconnectTimers.set(presenceKey, timer);
}

io.on("connection", (socket) => {
    socket.on("join-room", async ({ quizId, token, hidden } = {}) => {
        const cleanId = validateRoomId(quizId);
        if (!cleanId) return;

        const liveAuth = verifyLiveRoomToken(token);
        if (liveAuth && liveAuth.quizId !== cleanId) return;

        const cookieSsoToken = !liveAuth ? parseCookieFromString(socket.handshake.headers?.cookie, AUTH_COOKIE_NAME) : null;
        const ssoAuth = !liveAuth ? await verifyAuthToken(cookieSsoToken, null, false) : null;
        if (!liveAuth && (!ssoAuth || !ssoAuth.valid)) return;

        const rawRoomState = await stateStore.get(`live:state:${cleanId}`);
        const roomState = rawRoomState ? (typeof rawRoomState === 'string' ? JSON.parse(rawRoomState) : rawRoomState) : null;
        if (!roomState || roomState.status !== 'active') return;

        const studentName = liveAuth
            ? liveAuth.studentName
            : formatLiveStudentIdentity(ssoAuth.firstName, ssoAuth.lastName, ssoAuth.email);

        // Reject kicked students and stale socket reconnects from a previous device/browser session
        const rawBoardCheck = await stateStore.get(`live:board:${cleanId}`);
        const boardCheck = rawBoardCheck ? (typeof rawBoardCheck === 'string' ? JSON.parse(rawBoardCheck) : rawBoardCheck) : {};
        if (boardCheck[studentName]?.kicked) {
            socket.emit('student-moderated', { studentName, action: 'kick' });
            return;
        }
        if (liveAuth && boardCheck[studentName]?.activeSessionId && boardCheck[studentName].activeSessionId !== liveAuth.sessionId) {
            socket.emit('session-replaced', {
                reason: 'You joined this room from another device or browser tab. Your previous session has been disconnected.'
            });
            return;
        }

        const presenceKey = `${cleanId}:::${studentName}`;
        liveStudentLastSeen.set(presenceKey, Date.now());
        liveBackgroundedStudents.delete(presenceKey);

        if (!hidden) {
            clearHiddenRosterTimer(presenceKey);
            if (liveDisconnectTimers.has(presenceKey)) {
                clearTimeout(liveDisconnectTimers.get(presenceKey));
                liveDisconnectTimers.delete(presenceKey);
            }
        }

        if (!liveStudentSockets.has(presenceKey)) {
            liveStudentSockets.set(presenceKey, new Set());
        }
        liveStudentSockets.get(presenceKey).add(socket.id);

        socket.join(cleanId);
        socket.studentName = studentName;
        socket.quizId = cleanId;
        socket.sessionId = liveAuth ? liveAuth.sessionId : '';

        let neededReconnectFix = false;
        if (!hidden) {
            await updateBoardSecurely(cleanId, (board) => {
                if (!board[studentName]) {
                    board[studentName] = { joinedAt: Date.now(), answers: {}, muted: false, kicked: false };
                    neededReconnectFix = true;
                }
                if (!board[studentName].kicked) {
                    if (board[studentName].disconnected || board[studentName].hiddenAway) neededReconnectFix = true;
                    board[studentName].disconnected = false;
                    board[studentName].hiddenAway = false;
                    board[studentName].lastSeenAt = Date.now();
                }
                return board;
            });
        }

        const payload = await buildLiveStatePayload(cleanId, studentName);
        if (payload) socket.emit("room-state", payload);
        if (neededReconnectFix) await emitAdminBoard(cleanId);
    });

    // Removes student from admin roster after 3s on tab switch/minimize, while keeping them live in the room
    socket.on("student-visibility", async ({ hidden } = {}) => {
        if (!socket.quizId || !socket.studentName) return;
        const cleanId = socket.quizId;
        const studentName = socket.studentName;
        const presenceKey = `${cleanId}:::${studentName}`;

        if (hidden) {
            scheduleHiddenRosterRemoval(cleanId, studentName, 3000);
        } else {
            clearHiddenRosterTimer(presenceKey);
            liveStudentLastSeen.set(presenceKey, Date.now());
            liveBackgroundedStudents.delete(presenceKey);
            let restored = false;
            try {
                await updateBoardSecurely(cleanId, (board) => {
                    if (board[studentName] && !board[studentName].kicked && (board[studentName].hiddenAway || board[studentName].disconnected)) {
                        board[studentName].hiddenAway = false;
                        board[studentName].disconnected = false;
                        board[studentName].lastSeenAt = Date.now();
                        restored = true;
                    }
                    return board;
                });
                if (restored) await emitAdminBoard(cleanId);
            } catch (e) {}
        }
    });

    socket.on("leave-room", async ({ immediate } = {}) => {
        if (socket.quizId && socket.studentName) {
            const rawBoardNow = await stateStore.get(`live:board:${socket.quizId}`);
            const boardNow = rawBoardNow ? (typeof rawBoardNow === 'string' ? JSON.parse(rawBoardNow) : rawBoardNow) : {};
            if (socket.sessionId && boardNow[socket.studentName]?.activeSessionId && boardNow[socket.studentName].activeSessionId !== socket.sessionId) {
                return;
            }
            const presenceKey = `${socket.quizId}:::${socket.studentName}`;
            liveBackgroundedStudents.delete(presenceKey);
            if (immediate) {
                liveStudentSockets.delete(presenceKey);
                if (liveDisconnectTimers.has(presenceKey)) {
                    clearTimeout(liveDisconnectTimers.get(presenceKey));
                    liveDisconnectTimers.delete(presenceKey);
                }
                await updateBoardSecurely(socket.quizId, (board) => {
                    if (board[socket.studentName]) board[socket.studentName].disconnected = true;
                    return board;
                });
                await emitAdminBoard(socket.quizId);
            } else {
                await handleStudentDeparture(socket.quizId, socket.studentName, socket.id, true);
            }
        }
    });

    socket.on("disconnect", async () => {
        if (socket.quizId && socket.studentName) {
            const rawBoardNow = await stateStore.get(`live:board:${socket.quizId}`);
            const boardNow = rawBoardNow ? (typeof rawBoardNow === 'string' ? JSON.parse(rawBoardNow) : rawBoardNow) : {};
            if (socket.sessionId && boardNow[socket.studentName]?.activeSessionId && boardNow[socket.studentName].activeSessionId !== socket.sessionId) {
                return;
            }
            await handleStudentDeparture(socket.quizId, socket.studentName, socket.id, false);
        }
    });

    socket.on("join-admin-room", async ({ quizId } = {}) => {
        const adminSession = await verifyAdminSessionCookieFromHeader(socket.handshake.headers?.cookie);
        if (!adminSession || !adminSession.valid) return;

        const cleanId = validateRoomId(quizId);
        if (!cleanId) return;
        for (const r of socket.rooms) {
            if (r.startsWith('admin-') && r !== `admin-${cleanId}`) socket.leave(r);
        }
        socket.join(`admin-${cleanId}`);
        const payload = await buildLiveStatePayload(cleanId);
        if (payload) socket.emit("room-state", payload);
        await emitAdminBoard(cleanId);
    });
});

server.listen(PORT, () => console.log(`Server running on port ${PORT}`));