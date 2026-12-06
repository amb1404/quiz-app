// src/services/stateStore.js
const net = require('net');
const tls = require('tls');
const { URL } = require('url');
const { MAX_MAP_SIZE, TRUST_PROXY_DEPTH } = require('../config');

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

// ZERO-TRUST UNIVERSAL ACCESS GATE (ENFORCES GLOBAL WHITELIST & ULTRA PAYWALL)
async function checkContentAccess(email, itemID, isPremium, isUltra = false) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail) return false;

    // ULTRA items ALWAYS require a specific purchase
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

    return false;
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

module.exports = {
    NativeRedisClient,
    StateStore,
    stateStore,
    updateBoardSecurely,
    checkContentAccess,
    setBoundedMap,
    getClientIp
};