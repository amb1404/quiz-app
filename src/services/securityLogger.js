// src/services/securityLogger.js
const { stateStore, getClientIp } = require('./stateStore');

const SECURITY_EVENTS_REDIS_KEY = 'sec:events:v1';
const MAX_STORED_EVENTS = 250;
const EVENTS_TTL_SEC = 7 * 24 * 60 * 60; // 7 days

const REDACTED_KEYS = new Set([
    'adminkey', 'secretkey', 'password', 'token', 'accesstoken',
    'credential', 'authorization', 'cookie', 'otp', 'code',
    'signature', 'razorpay_signature', 'pdfbase64'
]);

const recentEventsRam = [];
let persistQueue = Promise.resolve();

function maskEmailValue(email) {
    if (!email || typeof email !== 'string' || !email.includes('@')) return String(email || '').slice(0, 64);
    const [user, domain] = email.trim().toLowerCase().split('@');
    return `${user.slice(0, 2)}***@${domain}`;
}

function sanitizeDetails(details, depth = 0) {
    if (!details || typeof details !== 'object' || depth > 3) return {};
    const out = {};
    for (const [k, v] of Object.entries(details)) {
        const lowerKey = String(k).toLowerCase();
        if (REDACTED_KEYS.has(lowerKey)) {
            out[k] = '[REDACTED]';
            continue;
        }
        if (lowerKey.includes('email') && typeof v === 'string') {
            out[k] = maskEmailValue(v);
            continue;
        }
        if (typeof v === 'string') {
            out[k] = v.slice(0, 180);
        } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
            out[k] = v;
        } else if (Array.isArray(v)) {
            out[k] = v.slice(0, 10).map(item => (typeof item === 'string' ? item.slice(0, 80) : item));
        } else if (typeof v === 'object') {
            out[k] = sanitizeDetails(v, depth + 1);
        }
    }
    return out;
}

/**
 * Records a structured security event to Render stdout and a bounded 7-day Redis ring buffer.
 * Never throws or blocks the caller.
 */
function logSecurityEvent({ event, severity = 'warn', req = null, ip = '', actor = '', route = '', details = {} } = {}) {
    try {
        const cleanSeverity = ['info', 'warn', 'critical'].includes(severity) ? severity : 'warn';
        const resolvedIp = ip || (req ? getClientIp(req) : 'system');
        const resolvedRoute = route || (req ? `${req.method || 'GET'} ${req.path || ''}`.trim() : '');
        const resolvedActor = actor && actor.includes('@') ? maskEmailValue(actor) : String(actor || '').slice(0, 80);

        const entry = {
            ts: new Date().toISOString(),
            severity: cleanSeverity,
            event: String(event || 'UNKNOWN_EVENT').slice(0, 80),
            ip: String(resolvedIp || 'unknown').slice(0, 64),
            actor: resolvedActor,
            route: String(resolvedRoute || '').slice(0, 140),
            details: sanitizeDetails(details)
        };

        // 1. Structured JSON line to Render logs
        const logLine = `[SECURITY] ${JSON.stringify(entry)}`;
        if (cleanSeverity === 'critical') console.error(logLine);
        else if (cleanSeverity === 'warn') console.warn(logLine);
        else console.log(logLine);

        // 2. Bounded in-memory ring buffer
        recentEventsRam.unshift(entry);
        if (recentEventsRam.length > MAX_STORED_EVENTS) {
            recentEventsRam.length = MAX_STORED_EVENTS;
        }

        // 3. Asynchronous Redis ring buffer persistence (fire-and-forget)
        persistQueue = persistQueue.then(async () => {
            try {
                const raw = await stateStore.get(SECURITY_EVENTS_REDIS_KEY);
                let list = [];
                if (raw) {
                    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
                    if (Array.isArray(parsed)) list = parsed;
                }
                list.unshift(entry);
                if (list.length > MAX_STORED_EVENTS) list = list.slice(0, MAX_STORED_EVENTS);
                await stateStore.set(SECURITY_EVENTS_REDIS_KEY, list, EVENTS_TTL_SEC);
            } catch {}
        });
    } catch {}
}

async function getRecentSecurityEvents({ limit = 100, severity = '' } = {}) {
    const safeLimit = Math.max(1, Math.min(MAX_STORED_EVENTS, parseInt(limit, 10) || 100));
    const filterSev = ['info', 'warn', 'critical'].includes(String(severity).toLowerCase())
        ? String(severity).toLowerCase()
        : '';

    let events = [];
    try {
        const raw = await stateStore.get(SECURITY_EVENTS_REDIS_KEY);
        if (raw) {
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (Array.isArray(parsed) && parsed.length > 0) events = parsed;
        }
    } catch {}

    if (events.length === 0) {
        events = [...recentEventsRam];
    }

    if (filterSev) {
        events = events.filter(e => e && e.severity === filterSev);
    }

    return events.slice(0, safeLimit);
}

module.exports = {
    logSecurityEvent,
    getRecentSecurityEvents
};