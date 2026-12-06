// src/config/index.js
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Razorpay = require('razorpay');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const PORT = process.env.PORT || 3000;
const SITE_URL = 'https://pioneersprep.in';
const APP_VERSION = Date.now();

const TRUST_PROXY_DEPTH = process.env.TRUST_PROXY !== undefined
    ? (isNaN(Number(process.env.TRUST_PROXY)) ? process.env.TRUST_PROXY : Number(process.env.TRUST_PROXY))
    : 1;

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
    const secretFilePath = path.join(ROOT_DIR, '.runtime_secret');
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

const MAX_MAP_SIZE = 5000;
const TOKEN_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const TOKEN_MAX_AGE_SEC = Math.ceil(TOKEN_MAX_AGE_MS / 1000);
const CACHE_TTL_MS = 60 * 1000;
const AUTH_COOKIE_NAME = 'pioneers_google_auth_v2';
const SUBMISSIONS_REDIS_KEY = 'global:submissions:history';

module.exports = {
    ROOT_DIR,
    PORT,
    SITE_URL,
    APP_VERSION,
    TRUST_PROXY_DEPTH,
    SECRET,
    APPS_SECRET,
    ADMIN_SECRET,
    ADMIN_EMAIL,
    razorpay,
    CLEAN_RAZORPAY_KEY_ID,
    CLEAN_RAZORPAY_KEY_SECRET,
    MAX_MAP_SIZE,
    TOKEN_MAX_AGE_MS,
    TOKEN_MAX_AGE_SEC,
    CACHE_TTL_MS,
    AUTH_COOKIE_NAME,
    SUBMISSIONS_REDIS_KEY
};