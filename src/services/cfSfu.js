// src/services/cfSfu.js — Cloudflare Realtime SFU & TURN Backend Service (Low-Latency Edition)
const crypto = require('crypto');
const { stateStore } = require('./stateStore');

const CF_SFU_BASE = 'https://rtc.live.cloudflare.com/v1';
const ROOM_STATE_TTL_SEC = 60 * 60 * 8;
const PARTICIPANT_STALE_MS = 35 * 1000;
const TURN_CACHE_TTL_MS = 60 * 60 * 1000; // Cache 24h TURN credentials for 1 hour to make /token instant

const roomMutationQueues = new Map();
const turnIceCache = new Map();

function getCfConfig() {
    return {
        appId: String(process.env.CF_SFU_APP_ID || '').trim(),
        appSecret: String(process.env.CF_SFU_APP_SECRET || '').trim(),
        turnKeyId: String(process.env.CF_TURN_KEY_ID || '').trim(),
        turnApiToken: String(process.env.CF_TURN_API_TOKEN || '').trim()
    };
}

function isCfSfuConfigured() {
    const cfg = getCfConfig();
    return Boolean(cfg.appId && cfg.appSecret);
}

async function cfSfuRequest(method, subPath, body = undefined) {
    const { appId, appSecret } = getCfConfig();
    if (!appId || !appSecret) {
        throw new Error('Cloudflare Realtime SFU credentials are not configured.');
    }
    const url = `${CF_SFU_BASE}/apps/${encodeURIComponent(appId)}${subPath}`;
    const headers = { Authorization: `Bearer ${appSecret}` };
    const fetchOpts = { method, headers };

    // Cloudflare POST /sessions/new requires omitting the request body entirely
    if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        fetchOpts.body = JSON.stringify(body);
    }

    const res = await fetch(url, fetchOpts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        const msg = data.errorDescription || data.error || `Cloudflare SFU HTTP ${res.status}`;
        const err = new Error(msg);
        err.status = res.status;
        err.errorCode = data.errorCode || '';
        err.data = data;
        throw err;
    }
    return data;
}

async function generateTurnIceServers(customIdentifier = '') {
    const fallback = [{ urls: ['stun:stun.cloudflare.com:3478'] }];
    const { turnKeyId, turnApiToken } = getCfConfig();
    if (!turnKeyId || !turnApiToken) return fallback;

    const cleanTag = String(customIdentifier || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60) || 'default';
    const cached = turnIceCache.get(cleanTag);
    if (cached && (Date.now() - cached.createdAt) < TURN_CACHE_TTL_MS) {
        return cached.iceServers;
    }

    try {
        const payload = { ttl: 86400 };
        if (cleanTag && cleanTag !== 'default') payload.customIdentifier = cleanTag;

        const res = await fetch(
            `${CF_SFU_BASE}/turn/keys/${encodeURIComponent(turnKeyId)}/credentials/generate-ice-servers`,
            {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${turnApiToken}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(payload)
            }
        );
        const data = await res.json().catch(() => ({}));
        let iceServers = null;
        if (res.ok && Array.isArray(data.iceServers) && data.iceServers.length > 0) {
            iceServers = data.iceServers;
        } else if (res.ok && data.iceServers && !Array.isArray(data.iceServers)) {
            iceServers = [data.iceServers];
        }
        if (iceServers) {
            if (turnIceCache.size > 200) turnIceCache.clear();
            turnIceCache.set(cleanTag, { iceServers, createdAt: Date.now() });
            return iceServers;
        }
    } catch (err) {
        console.warn('[CF TURN] Credential generation failed, using STUN fallback:', err?.message || err);
    }
    return fallback;
}

async function createCfSession() {
    const data = await cfSfuRequest('POST', '/sessions/new');
    if (!data || !data.sessionId) {
        throw new Error('Cloudflare SFU did not return a sessionId.');
    }
    return data.sessionId;
}

async function publishTracksToCf(sessionId, sessionDescription, tracks) {
    return cfSfuRequest('POST', `/sessions/${encodeURIComponent(sessionId)}/tracks/new`, {
        sessionDescription,
        tracks
    });
}

async function subscribeTracksFromCf(sessionId, tracks) {
    return cfSfuRequest('POST', `/sessions/${encodeURIComponent(sessionId)}/tracks/new`, {
        tracks
    });
}

async function renegotiateCfSession(sessionId, sessionDescription) {
    return cfSfuRequest('PUT', `/sessions/${encodeURIComponent(sessionId)}/renegotiate`, {
        sessionDescription
    });
}

async function closeTracksOnCf(sessionId, mids, force = true) {
    if (!sessionId || !Array.isArray(mids) || mids.length === 0) return null;
    try {
        return await cfSfuRequest('PUT', `/sessions/${encodeURIComponent(sessionId)}/tracks/close`, {
            tracks: mids.map((mid) => ({ mid: String(mid) })),
            force: Boolean(force)
        });
    } catch (err) {
        return null;
    }
}

async function getCfRoomState(cleanId) {
    try {
        const raw = await stateStore.get(`cf:sfu:room:${cleanId}`);
        if (raw) {
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (parsed && typeof parsed === 'object') {
                return {
                    version: Number(parsed.version) || 1,
                    adminNonce: String(parsed.adminNonce || ''),
                    participants: (parsed.participants && typeof parsed.participants === 'object') ? parsed.participants : {}
                };
            }
        }
    } catch {}
    return { version: 1, adminNonce: '', participants: {} };
}

function pruneStaleParticipants(roomData) {
    const now = Date.now();
    let changed = false;
    for (const [identity, p] of Object.entries(roomData.participants || {})) {
        if (!p || (now - (Number(p.lastSeen) || 0)) > PARTICIPANT_STALE_MS) {
            delete roomData.participants[identity];
            changed = true;
        }
    }
    if (changed) roomData.version = (Number(roomData.version) || 1) + 1;
    return changed;
}

function updateCfRoomState(cleanId, updateFn) {
    const prev = roomMutationQueues.get(cleanId) || Promise.resolve();
    const next = prev.catch(() => {}).then(async () => {
        const data = await getCfRoomState(cleanId);
        pruneStaleParticipants(data);
        const result = await updateFn(data);
        const toSave = result || data;
        await stateStore.set(`cf:sfu:room:${cleanId}`, toSave, ROOM_STATE_TTL_SEC);
        return toSave;
    });
    roomMutationQueues.set(cleanId, next.catch(() => {}));
    return next;
}

function buildPublicTracksSnapshot(roomData, viewerRole) {
    const isViewerAdmin = viewerRole === 'admin';
    const participants = [];
    for (const [identity, p] of Object.entries(roomData.participants || {})) {
        if (!p) continue;
        // Security: Students ONLY ever receive Admin's publications
        if (!isViewerAdmin && p.role !== 'admin') continue;
        const tracks = Object.values(p.tracks || {}).map((t) => ({
            trackName: t.trackName,
            logicalName: t.logicalName,
            kind: t.kind,
            source: t.source,
            sessionId: t.sessionId,
            mid: t.mid,
            muted: Boolean(t.muted),
            publishedAt: Number(t.publishedAt) || 0
        }));
        participants.push({
            identity,
            role: p.role,
            pubSessionId: p.pubSessionId || '',
            tracks
        });
    }
    return {
        version: Number(roomData.version) || 1,
        adminNonce: roomData.adminNonce || '',
        participants
    };
}

function broadcastCfRoomTracks(io, cleanId, roomData) {
    if (!io || !cleanId || !roomData) return;
    const adminSnap = buildPublicTracksSnapshot(roomData, 'admin');
    const studentSnap = buildPublicTracksSnapshot(roomData, 'student');
    io.to(`cf-sfu:admin:${cleanId}`).emit('cf-sfu-tracks', { quizId: cleanId, ...adminSnap });
    io.to(`admin:${cleanId}`).emit('cf-sfu-tracks', { quizId: cleanId, ...adminSnap });
    io.to(`cf-sfu:student:${cleanId}`).emit('cf-sfu-tracks', { quizId: cleanId, ...studentSnap });
    io.to(cleanId).emit('cf-sfu-tracks', { quizId: cleanId, ...studentSnap });
}

async function enforceCfSfuModeration(io, cleanId, targetName, action) {
    if (!isCfSfuConfigured()) return { enforced: false, reason: 'not_configured' };
    const cleanTarget = String(targetName || '').trim().toLowerCase();
    const sessionsToClose = [];

    const updated = await updateCfRoomState(cleanId, (roomData) => {
        let modified = false;
        for (const [identity, p] of Object.entries(roomData.participants || {})) {
            if (!p || p.role === 'admin') continue;
            const normId = String(identity || '').replace(/_[a-z0-9]{4}$/i, '').trim().toLowerCase();
            if (normId !== cleanTarget) continue;

            if (action === 'mute' || action === 'kick') {
                const tracks = p.tracks || {};
                for (const [tKey, t] of Object.entries(tracks)) {
                    if (action === 'kick' || t.kind === 'audio') {
                        if (t.sessionId && t.mid) {
                            sessionsToClose.push({ sessionId: t.sessionId, mid: t.mid });
                        }
                        delete tracks[tKey];
                        modified = true;
                    }
                }
                if (action === 'kick') {
                    delete roomData.participants[identity];
                    modified = true;
                }
            }
        }
        if (modified) roomData.version = (Number(roomData.version) || 1) + 1;
        return roomData;
    });

    for (const item of sessionsToClose) {
        await closeTracksOnCf(item.sessionId, [item.mid], true);
    }
    broadcastCfRoomTracks(io, cleanId, updated);
    return { enforced: true, closedTracks: sessionsToClose.length };
}

async function clearCfRoomState(cleanId) {
    await stateStore.del(`cf:sfu:room:${cleanId}`);
}

function generateNonce() {
    return crypto.randomBytes(6).toString('hex');
}

module.exports = {
    isCfSfuConfigured,
    generateTurnIceServers,
    createCfSession,
    publishTracksToCf,
    subscribeTracksFromCf,
    renegotiateCfSession,
    closeTracksOnCf,
    getCfRoomState,
    updateCfRoomState,
    buildPublicTracksSnapshot,
    broadcastCfRoomTracks,
    enforceCfSfuModeration,
    clearCfRoomState,
    generateNonce
};