// public/js/cf-sfu-client.js — Drop-In Cloudflare Realtime SFU Client (Low-Latency Edition)
(function (global) {
    'use strict';

    // Automatically capture the page's Socket.IO instance (even when declared with const/let inside livetest.js or admin-live.js)
    if (typeof global.io === 'function' && !global.io._ppCfWrapped) {
        const origIo = global.io;
        const wrappedIo = function (...args) {
            const sock = origIo.apply(this, args);
            if (sock) global.__PP_SHARED_SOCKET = sock;
            return sock;
        };
        try { Object.assign(wrappedIo, origIo); } catch (e) {}
        wrappedIo._ppCfWrapped = true;
        global.io = wrappedIo;
    }

    const RoomEvent = {
        Connected: 'connected',
        Disconnected: 'disconnected',
        Reconnecting: 'reconnecting',
        Reconnected: 'reconnected',
        ParticipantConnected: 'participantConnected',
        ParticipantDisconnected: 'participantDisconnected',
        TrackPublished: 'trackPublished',
        TrackUnpublished: 'trackUnpublished',
        TrackSubscribed: 'trackSubscribed',
        TrackUnsubscribed: 'trackUnsubscribed',
        TrackMuted: 'trackMuted',
        TrackUnmuted: 'trackUnmuted',
        AudioPlaybackStatusChanged: 'audioPlaybackStatusChanged'
    };

    const Track = {
        Kind: { Audio: 'audio', Video: 'video' },
        Source: {
            Camera: 'camera',
            Microphone: 'microphone',
            ScreenShare: 'screen_share',
            ScreenShareAudio: 'screen_share_audio',
            Unknown: 'unknown'
        }
    };

    const VideoQuality = { LOW: 0, MEDIUM: 1, HIGH: 2 };
    const DisconnectReason = {
        UNKNOWN_REASON: 0,
        CLIENT_INITIATED: 1,
        DUPLICATE_IDENTITY: 2,
        SERVER_SHUTDOWN: 3,
        PARTICIPANT_REMOVED: 4,
        ROOM_DELETED: 5
    };

    // Enforce Opus usedtx=0 so muted mic tracks keep sending silent RTP frames (prevents CF 30s track expiry)
    function enforceOpusNoDtx(sdp) {
        if (!sdp) return sdp;
        const lines = sdp.split('\r\n');
        let opusPt = null;
        for (const line of lines) {
            const m = /^a=rtpmap:(\d+)\s+opus\/48000/i.exec(line);
            if (m) { opusPt = m[1]; break; }
        }
        if (!opusPt) return sdp;
        const fmtpPrefix = `a=fmtp:${opusPt} `;
        let foundFmtp = false;
        const out = lines.map((line) => {
            if (line.startsWith(fmtpPrefix)) {
                foundFmtp = true;
                if (/usedtx=\d/i.test(line)) {
                    return line.replace(/usedtx=\d/gi, 'usedtx=0');
                }
                return `${line};usedtx=0`;
            }
            return line;
        });
        if (!foundFmtp) {
            const idx = out.findIndex((l) => l.startsWith(`a=rtpmap:${opusPt} `));
            if (idx !== -1) out.splice(idx + 1, 0, `${fmtpPrefix}minptime=10;useinbandfec=1;usedtx=0`);
        }
        return out.join('\r\n');
    }

    // Fast ICE gather for Cloudflare ICE-Lite: 0ms when already connected, max 120ms (or first non-host candidate) on fresh PC
    function waitForIceGatheringFast(pc, timeoutMs = 120) {
        if (!pc) return Promise.resolve();
        const iceSt = pc.iceConnectionState || pc.connectionState;
        if (iceSt === 'connected' || iceSt === 'completed' || pc.iceGatheringState === 'complete') {
            return Promise.resolve();
        }
        return new Promise((resolve) => {
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                pc.removeEventListener('icegatheringstatechange', onChange);
                pc.removeEventListener('icecandidate', onCand);
                clearTimeout(timer);
                resolve();
            };
            const onChange = () => {
                if (pc.iceGatheringState === 'complete') finish();
            };
            const onCand = (ev) => {
                if (!ev.candidate) {
                    finish();
                } else if (ev.candidate.candidate && /typ (srflx|relay)/i.test(ev.candidate.candidate)) {
                    finish();
                }
            };
            const timer = setTimeout(finish, timeoutMs);
            pc.addEventListener('icegatheringstatechange', onChange);
            pc.addEventListener('icecandidate', onCand);
        });
    }

    function waitForPcConnected(pc, timeoutMs = 2500) {
        if (!pc) return Promise.resolve(false);
        const st = pc.iceConnectionState || pc.connectionState;
        if (st === 'connected' || st === 'completed') return Promise.resolve(true);
        return new Promise((resolve) => {
            let done = false;
            const finish = (ok) => {
                if (done) return;
                done = true;
                pc.removeEventListener('iceconnectionstatechange', check);
                pc.removeEventListener('connectionstatechange', check);
                clearTimeout(timer);
                resolve(ok);
            };
            const check = () => {
                const s = pc.iceConnectionState || pc.connectionState;
                if (s === 'connected' || s === 'completed') finish(true);
                else if (s === 'failed' || s === 'closed') finish(false);
            };
            const timer = setTimeout(() => finish(false), timeoutMs);
            pc.addEventListener('iceconnectionstatechange', check);
            pc.addEventListener('connectionstatechange', check);
        });
    }

    class CfTrackWrapper {
        constructor(mediaStreamTrack, sid, pc, receiverOrSender) {
            this.mediaStreamTrack = mediaStreamTrack;
            this.kind = mediaStreamTrack ? mediaStreamTrack.kind : 'video';
            this.sid = sid;
            this._pc = pc;
            this._rtpObj = receiverOrSender || null;
            this.attachedElements = [];
        }

        attach(el) {
            const target = el || document.createElement(this.kind === 'audio' ? 'audio' : 'video');
            if (this.mediaStreamTrack) {
                target.srcObject = new MediaStream([this.mediaStreamTrack]);
            }
            if (!this.attachedElements.includes(target)) {
                this.attachedElements.push(target);
            }
            return target;
        }

        detach(el) {
            if (el) {
                this.attachedElements = this.attachedElements.filter((x) => x !== el);
                try { el.srcObject = null; } catch (e) {}
                return [el];
            }
            const removed = this.attachedElements.slice();
            removed.forEach((x) => {
                try { x.srcObject = null; } catch (e) {}
            });
            this.attachedElements = [];
            return removed;
        }

        async getRTCStatsReport() {
            if (this._rtpObj && typeof this._rtpObj.getStats === 'function') {
                return this._rtpObj.getStats();
            }
            if (this._pc && typeof this._pc.getStats === 'function' && this.mediaStreamTrack) {
                return this._pc.getStats(this.mediaStreamTrack);
            }
            return new Map();
        }
    }

    class CfLocalTrackPublication {
        constructor(room, mediaStreamTrack, meta) {
            this._room = room;
            this.trackName = meta.logicalName;
            this.cfTrackName = meta.cfTrackName;
            this.trackSid = meta.cfTrackName;
            this.kind = mediaStreamTrack.kind;
            this.source = meta.source;
            this.mid = meta.mid;
            this.isMuted = false;
            this._transceiver = meta.transceiver || null;
            this._publishOpts = meta.publishOpts || {};
            this.track = new CfTrackWrapper(mediaStreamTrack, meta.cfTrackName, room._pubPc, meta.transceiver?.sender);
        }

        async mute() {
            this.isMuted = true;
            if (this.track?.mediaStreamTrack) this.track.mediaStreamTrack.enabled = false;
            this._room._setLocalTrackMuted(this.cfTrackName, true);
        }

        async unmute() {
            this.isMuted = false;
            if (this.track?.mediaStreamTrack) this.track.mediaStreamTrack.enabled = true;
            this._room._setLocalTrackMuted(this.cfTrackName, false);
        }
    }

    class CfRemoteTrackPublication {
        constructor(room, participant, meta) {
            this._room = room;
            this._participant = participant;
            this.trackSid = meta.trackName;
            this.cfTrackName = meta.trackName;
            this.trackName = meta.logicalName || meta.trackName;
            this.kind = meta.kind;
            this.source = meta.source || Track.Source.Unknown;
            this.publisherSessionId = meta.sessionId;
            this.isMuted = Boolean(meta.muted);
            this.isSubscribed = false;
            this._subInFlight = false;
            this.subMid = null;
            this.track = null;
        }

        setSubscribed(wantSub) {
            const desired = Boolean(wantSub);
            if (desired) {
                if (this.isSubscribed || this._subInFlight) return;
                this._room._requestSubscribe(this, this._participant);
            } else {
                this._room._requestUnsubscribe(this, this._participant);
            }
        }

        setVideoQuality() {}
        setVideoDimensions() {}
    }

    class CfRemoteParticipant {
        constructor(identity, role) {
            this.identity = identity;
            this.metadata = JSON.stringify({ role: role || 'student' });
            this.trackPublications = new Map();
            this.audioTrackPublications = new Map();
            this.videoTrackPublications = new Map();
        }

        _addPub(pub) {
            this.trackPublications.set(pub.trackSid, pub);
            if (pub.kind === 'audio') this.audioTrackPublications.set(pub.trackSid, pub);
            else this.videoTrackPublications.set(pub.trackSid, pub);
        }

        _removePub(trackSid) {
            const pub = this.trackPublications.get(trackSid);
            this.trackPublications.delete(trackSid);
            this.audioTrackPublications.delete(trackSid);
            this.videoTrackPublications.delete(trackSid);
            return pub;
        }
    }

    class CfLocalParticipant {
        constructor(room) {
            this._room = room;
            this.identity = '';
            this.permissions = { canPublish: true };
            this.trackPublications = new Map();
            this.audioTrackPublications = new Map();
            this.videoTrackPublications = new Map();
        }

        async publishTrack(mediaStreamTrack, opts = {}) {
            return this._room._publishLocalTrack(mediaStreamTrack, opts);
        }

        async unpublishTrack(trackOrWrapper, stopOnUnpublish = false) {
            return this._room._unpublishLocalTrack(trackOrWrapper, stopOnUnpublish);
        }
    }

    class CfRoom {
        constructor() {
            this.state = 'disconnected';
            this.name = '';
            this.canPlaybackAudio = true;
            this.localParticipant = new CfLocalParticipant(this);
            this.remoteParticipants = new Map();

            this._listeners = new Map();
            this._quizId = '';
            this._role = 'student';
            this._liveAuthToken = '';
            this._adminNonce = '';
            this._iceServers = [{ urls: ['stun:stun.cloudflare.com:3478'] }];
            this._autoSubscribe = true;

            this._pubPc = null;
            this._pubSessionId = '';
            this._subPc = null;
            this._subSessionId = '';
            this._subMidMap = new Map();

            this._pubQueue = Promise.resolve();
            this._subQueue = Promise.resolve();
            this._pendingSubBatch = [];
            this._subBatchTimer = null;

            this._lastSnapshotVersion = 0;
            this._pollTimer = null;
            this._heartbeatTimer = null;
            this._socketBound = null;
            this._boundSocketHandler = null;
            this._boundSocketConnectHandler = null;
            this._disconnecting = false;
            this._pubRecoverTimer = null;
            this._subRecoverTimer = null;
            this._subRetryCounters = new Map();

            const self = this;
            this.engine = {
                pcManager: {
                    publisher: {
                        get pc() { return self._pubPc; }
                    }
                }
            };
        }

        on(event, fn) {
            if (!this._listeners.has(event)) this._listeners.set(event, new Set());
            this._listeners.get(event).add(fn);
            return this;
        }

        off(event, fn) {
            if (this._listeners.has(event)) this._listeners.get(event).delete(fn);
            return this;
        }

        _emit(event, ...args) {
            const set = this._listeners.get(event);
            if (!set) return;
            for (const fn of Array.from(set)) {
                try { fn(...args); } catch (e) {}
            }
        }

        _enqueuePub(task) {
            const next = this._pubQueue.catch(() => {}).then(task);
            this._pubQueue = next.catch(() => {});
            return next;
        }

        _enqueueSub(task) {
            const next = this._subQueue.catch(() => {}).then(task);
            this._subQueue = next.catch(() => {});
            return next;
        }

        _authHeaders() {
            const headers = { 'Content-Type': 'application/json' };
            if (this._role !== 'admin' && this._liveAuthToken) {
                headers.Authorization = `Bearer ${this._liveAuthToken}`;
            }
            return headers;
        }

        async _api(path, method = 'POST', body = undefined) {
            const opts = {
                method,
                credentials: 'same-origin',
                headers: this._authHeaders()
            };
            if (body !== undefined && method !== 'GET') {
                opts.body = JSON.stringify(body);
            }
            const res = await fetch(path, opts);
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                const err = new Error(data.error || `SFU request failed (${res.status})`);
                err.status = res.status;
                err.data = data;
                throw err;
            }
            return data;
        }

        async startAudio() {
            this.canPlaybackAudio = true;
            this._emit(RoomEvent.AudioPlaybackStatusChanged);
        }

        async connect(_url, tokenStr, opts = {}) {
            if (this.state === 'connected') return;
            this.state = 'connecting';
            this._disconnecting = false;
            this._autoSubscribe = opts.autoSubscribe !== false;

            let cfg = null;
            try {
                cfg = typeof tokenStr === 'string' ? JSON.parse(tokenStr) : tokenStr;
            } catch (e) {
                this.state = 'disconnected';
                throw new Error('Invalid Cloudflare SFU session descriptor.');
            }
            if (!cfg || cfg.provider !== 'cloudflare' || !cfg.quizId) {
                this.state = 'disconnected';
                throw new Error('Cloudflare SFU is not enabled on the server.');
            }

            this._quizId = cfg.quizId;
            this.name = cfg.quizId;
            this._role = cfg.role === 'admin' ? 'admin' : 'student';
            this.localParticipant.identity = cfg.identity || (this._role === 'admin' ? 'admin' : 'student');
            this.localParticipant.permissions = { canPublish: cfg.canPublish !== false };
            this._adminNonce = cfg.adminNonce || '';
            this._iceServers = Array.isArray(cfg.iceServers) && cfg.iceServers.length > 0
                ? cfg.iceServers
                : [{ urls: ['stun:stun.cloudflare.com:3478'] }];

            if (this._role !== 'admin') {
                try {
                    const rawSess = sessionStorage.getItem('live_student_session');
                    const parsedSess = rawSess ? JSON.parse(rawSess) : null;
                    this._liveAuthToken = (parsedSess && parsedSess.token) || (typeof global.liveToken === 'string' ? global.liveToken : '');
                } catch (e) {}
            }

            const joinRes = await this._api('/api/cf-sfu/join', 'POST', {
                quizId: this._quizId,
                role: this._role,
                identity: this.localParticipant.identity,
                adminNonce: this._adminNonce,
                prewarm: true
            });

            if (joinRes.adminNonce) this._adminNonce = joinRes.adminNonce;

            // Use pre-allocated Cloudflare sessions returned by /join so first publish & subscribe need 0 extra session calls
            if (joinRes.pubSessionId) {
                this._pubSessionId = joinRes.pubSessionId;
                if (this._pubPc) { try { this._pubPc.close(); } catch (e) {} }
                this._pubPc = this._createPeerConnection('pub');
            }
            if (joinRes.subSessionId) {
                this._subSessionId = joinRes.subSessionId;
                if (this._subPc) { try { this._subPc.close(); } catch (e) {} }
                this._subMidMap.clear();
                this._subPc = this._createPeerConnection('sub');
            }

            this.state = 'connected';
            this._lastSnapshotVersion = 0;

            this._bindSocketUpdates();
            this._startBackgroundLoops();

            if (joinRes.snapshot) {
                this._applyRoomSnapshot(joinRes.snapshot);
            }
            this._emit(RoomEvent.Connected);
        }

        _getSharedSocket() {
            if (typeof global.socket !== 'undefined' && global.socket) return global.socket;
            if (global.__PP_SHARED_SOCKET) return global.__PP_SHARED_SOCKET;
            return null;
        }

        _emitSocketBind(sock) {
            if (!sock || !this._quizId || this.state !== 'connected') return;
            try {
                sock.emit('cf-sfu-bind', {
                    quizId: this._quizId,
                    role: this._role,
                    token: this._role === 'admin' ? '' : (this._liveAuthToken || '')
                });
            } catch (e) {}
        }

        _bindSocketUpdates() {
            const sock = this._getSharedSocket();
            if (!sock || this._socketBound === sock) return;
            this._unbindSocketUpdates();
            this._boundSocketHandler = (payload) => {
                if (!payload || payload.quizId !== this._quizId || this.state !== 'connected') return;
                this._applyRoomSnapshot(payload);
            };
            this._boundSocketConnectHandler = () => {
                this._emitSocketBind(sock);
            };
            sock.on('cf-sfu-tracks', this._boundSocketHandler);
            sock.on('connect', this._boundSocketConnectHandler);
            this._socketBound = sock;
            this._emitSocketBind(sock);
        }

        _unbindSocketUpdates() {
            if (this._socketBound) {
                if (this._boundSocketHandler) {
                    try { this._socketBound.off('cf-sfu-tracks', this._boundSocketHandler); } catch (e) {}
                }
                if (this._boundSocketConnectHandler) {
                    try { this._socketBound.off('connect', this._boundSocketConnectHandler); } catch (e) {}
                }
            }
            this._socketBound = null;
            this._boundSocketHandler = null;
            this._boundSocketConnectHandler = null;
        }

        _startBackgroundLoops() {
            if (this._pollTimer) clearInterval(this._pollTimer);
            if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);

            // Socket.IO pushes updates in ~30ms; this 3.5s poll is a lightweight backup only
            this._pollTimer = setInterval(async () => {
                if (this.state !== 'connected' || !this._quizId) return;
                this._bindSocketUpdates();
                try {
                    const data = await this._api(
                        `/api/cf-sfu/tracks?quizId=${encodeURIComponent(this._quizId)}&role=${encodeURIComponent(this._role)}&since=${this._lastSnapshotVersion}`,
                        'GET'
                    );
                    if (data && data.snapshot) {
                        this._applyRoomSnapshot(data.snapshot);
                    }
                } catch (e) {}
            }, 3500);

            this._heartbeatTimer = setInterval(async () => {
                if (this.state !== 'connected' || !this._quizId) return;
                try {
                    const hb = await this._api('/api/cf-sfu/heartbeat', 'POST', {
                        quizId: this._quizId,
                        role: this._role,
                        identity: this.localParticipant.identity,
                        adminNonce: this._adminNonce
                    });
                    if (hb && hb.duplicateAdmin) {
                        this._handleDuplicateAdmin();
                    }
                } catch (e) {}
            }, 12000);
        }

        _handleDuplicateAdmin() {
            if (this._disconnecting || this.state === 'disconnected') return;
            this.disconnect(true, DisconnectReason.DUPLICATE_IDENTITY);
        }

        _createPeerConnection(kind) {
            const pc = new RTCPeerConnection({
                iceServers: this._iceServers,
                bundlePolicy: 'max-bundle'
            });

            if (kind === 'sub') {
                pc.ontrack = (ev) => {
                    const mid = ev.transceiver ? String(ev.transceiver.mid) : '';
                    const entry = this._subMidMap.get(mid);
                    if (!entry) return;
                    const { pub, participant } = entry;
                    const wrapper = new CfTrackWrapper(ev.track, pub.trackSid, pc, ev.receiver);
                    pub.track = wrapper;
                    pub.isSubscribed = true;
                    pub._subInFlight = false;
                    this._emit(RoomEvent.TrackSubscribed, wrapper, pub, participant);
                };
            }

            pc.addEventListener('iceconnectionstatechange', () => {
                if (this._disconnecting || this.state !== 'connected') return;
                const st = pc.iceConnectionState;
                if (kind === 'pub' && pc === this._pubPc) {
                    if (st === 'failed' || st === 'closed') {
                        this._schedulePubRecovery();
                    } else if (st === 'disconnected') {
                        this._schedulePubRecovery(4000);
                    } else if (st === 'connected' || st === 'completed') {
                        if (this._pubRecoverTimer) { clearTimeout(this._pubRecoverTimer); this._pubRecoverTimer = null; }
                    }
                } else if (kind === 'sub' && pc === this._subPc) {
                    if (st === 'failed' || st === 'closed') {
                        this._scheduleSubRecovery();
                    } else if (st === 'disconnected') {
                        this._scheduleSubRecovery(4000);
                    } else if (st === 'connected' || st === 'completed') {
                        if (this._subRecoverTimer) { clearTimeout(this._subRecoverTimer); this._subRecoverTimer = null; }
                    }
                }
            });

            return pc;
        }

        _schedulePubRecovery(delayMs = 800) {
            if (this._pubRecoverTimer || this._disconnecting) return;
            this._pubRecoverTimer = setTimeout(() => {
                this._pubRecoverTimer = null;
                if (this._disconnecting || this.state !== 'connected') return;
                if (!this._pubPc) return;
                const st = this._pubPc.iceConnectionState;
                if (st === 'connected' || st === 'completed') return;
                this._rebuildPubSessionAndRepublish().catch(() => {});
            }, delayMs);
        }

        _scheduleSubRecovery(delayMs = 800) {
            if (this._subRecoverTimer || this._disconnecting) return;
            this._subRecoverTimer = setTimeout(() => {
                this._subRecoverTimer = null;
                if (this._disconnecting || this.state !== 'connected') return;
                if (!this._subPc) return;
                const st = this._subPc.iceConnectionState;
                if (st === 'connected' || st === 'completed') return;
                this._rebuildSubSessionAndResubscribe().catch(() => {});
            }, delayMs);
        }

        async _ensurePubSession(forceNew = false) {
            if (!forceNew && this._pubPc && this._pubSessionId && this._pubPc.connectionState !== 'closed' && this._pubPc.connectionState !== 'failed') {
                return;
            }
            if (this._pubPc) { try { this._pubPc.close(); } catch (e) {} }
            const data = await this._api('/api/cf-sfu/session', 'POST', {
                quizId: this._quizId,
                role: this._role,
                identity: this.localParticipant.identity,
                purpose: 'pub'
            });
            this._pubSessionId = data.sessionId;
            this._pubPc = this._createPeerConnection('pub');
        }

        async _ensureSubSession(forceNew = false) {
            if (!forceNew && this._subPc && this._subSessionId && this._subPc.connectionState !== 'closed' && this._subPc.connectionState !== 'failed') {
                return;
            }
            if (this._subPc) { try { this._subPc.close(); } catch (e) {} }
            this._subMidMap.clear();
            const data = await this._api('/api/cf-sfu/session', 'POST', {
                quizId: this._quizId,
                role: this._role,
                identity: this.localParticipant.identity,
                purpose: 'sub'
            });
            this._subSessionId = data.sessionId;
            this._subPc = this._createPeerConnection('sub');
        }

        async _applySenderEncoding(sender, opts) {
            if (!sender || typeof sender.getParameters !== 'function' || !opts) return;
            const enc = opts.screenShareEncoding || opts.videoEncoding;
            if (!enc && !opts.degradationPreference) return;
            try {
                const params = sender.getParameters();
                if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
                if (enc?.maxBitrate) params.encodings[0].maxBitrate = enc.maxBitrate;
                if (enc?.maxFramerate) params.encodings[0].maxFramerate = enc.maxFramerate;
                if (opts.degradationPreference) params.degradationPreference = opts.degradationPreference;
                await sender.setParameters(params);
            } catch (e) {}
        }

        _publishLocalTrack(mediaStreamTrack, opts = {}) {
            return this._enqueuePub(async () => {
                if (this.state !== 'connected' || !mediaStreamTrack) {
                    throw new Error('Room is not connected.');
                }

                const logicalName = opts.name || (mediaStreamTrack.kind === 'audio' ? 'mic' : 'camera');
                const source = opts.source || (
                    logicalName === 'screen' ? Track.Source.ScreenShare :
                    (mediaStreamTrack.kind === 'audio' ? Track.Source.Microphone : Track.Source.Camera)
                );

                const attemptPublish = async (forceFreshSession) => {
                    await this._ensurePubSession(forceFreshSession);

                    const alreadyConnected = (
                        this._pubPc.iceConnectionState === 'connected' ||
                        this._pubPc.iceConnectionState === 'completed'
                    );
                    const cfTrackName = `${logicalName}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

                    const transceiver = this._pubPc.addTransceiver(mediaStreamTrack, { direction: 'sendonly' });
                    const offer = await this._pubPc.createOffer();
                    const tunedSdp = mediaStreamTrack.kind === 'audio' ? enforceOpusNoDtx(offer.sdp) : offer.sdp;
                    await this._pubPc.setLocalDescription({ type: offer.type, sdp: tunedSdp });
                    await waitForIceGatheringFast(this._pubPc, 120);

                    const mid = String(transceiver.mid);
                    const localDesc = this._pubPc.localDescription;
                    const finalSdp = mediaStreamTrack.kind === 'audio' ? enforceOpusNoDtx(localDesc.sdp) : localDesc.sdp;

                    // If ICE is already connected on this PeerConnection, announce in the exact same HTTP round-trip!
                    const pubRes = await this._api('/api/cf-sfu/publish', 'POST', {
                        quizId: this._quizId,
                        role: this._role,
                        identity: this.localParticipant.identity,
                        sessionId: this._pubSessionId,
                        announceNow: alreadyConnected,
                        sessionDescription: { type: localDesc.type, sdp: finalSdp },
                        tracks: [{
                            location: 'local',
                            mid,
                            trackName: cfTrackName,
                            logicalName,
                            kind: mediaStreamTrack.kind,
                            source
                        }]
                    });

                    if (pubRes.sessionDescription) {
                        await this._pubPc.setRemoteDescription(pubRes.sessionDescription);
                    }
                    await this._applySenderEncoding(transceiver.sender, opts);

                    if (!alreadyConnected) {
                        // First track on a fresh PC: wait for ICE to settle (~150-250ms) then announce immediately
                        await waitForPcConnected(this._pubPc, 2500);
                        await this._api('/api/cf-sfu/announce', 'POST', {
                            quizId: this._quizId,
                            role: this._role,
                            identity: this.localParticipant.identity,
                            sessionId: this._pubSessionId,
                            tracks: [{
                                trackName: cfTrackName,
                                logicalName,
                                kind: mediaStreamTrack.kind,
                                source,
                                mid,
                                muted: false
                            }]
                        });
                    }

                    const pub = new CfLocalTrackPublication(this, mediaStreamTrack, {
                        logicalName,
                        cfTrackName,
                        source,
                        mid,
                        transceiver,
                        publishOpts: opts
                    });

                    this.localParticipant.trackPublications.set(cfTrackName, pub);
                    if (mediaStreamTrack.kind === 'audio') {
                        this.localParticipant.audioTrackPublications.set(cfTrackName, pub);
                    } else {
                        this.localParticipant.videoTrackPublications.set(cfTrackName, pub);
                    }
                    return pub;
                };

                try {
                    return await attemptPublish(false);
                } catch (err) {
                    // If an idle pre-warmed session expired on Cloudflare (0 active tracks), refresh session & retry once
                    const canRetryFresh = this.localParticipant.trackPublications.size === 0 &&
                        (err?.status === 400 || err?.status === 404 || err?.status === 410 || err?.status === 500);
                    if (canRetryFresh) {
                        return await attemptPublish(true);
                    }
                    throw err;
                }
            });
        }

        _unpublishLocalTrack(trackOrWrapper, stopOnUnpublish = false) {
            return this._enqueuePub(async () => {
                const nativeTrack = trackOrWrapper?.mediaStreamTrack || trackOrWrapper;
                let targetPub = null;
                for (const pub of this.localParticipant.trackPublications.values()) {
                    if (pub === trackOrWrapper || pub.track === trackOrWrapper || pub.track?.mediaStreamTrack === nativeTrack) {
                        targetPub = pub;
                        break;
                    }
                }
                if (!targetPub) return;

                this.localParticipant.trackPublications.delete(targetPub.cfTrackName);
                this.localParticipant.audioTrackPublications.delete(targetPub.cfTrackName);
                this.localParticipant.videoTrackPublications.delete(targetPub.cfTrackName);

                try {
                    if (targetPub._transceiver) {
                        if (targetPub._transceiver.sender && typeof targetPub._transceiver.sender.replaceTrack === 'function') {
                            await targetPub._transceiver.sender.replaceTrack(null);
                        }
                        targetPub._transceiver.direction = 'inactive';
                    }
                } catch (e) {}

                if (stopOnUnpublish && nativeTrack && typeof nativeTrack.stop === 'function') {
                    try { nativeTrack.stop(); } catch (e) {}
                }

                if (this._pubSessionId) {
                    try {
                        await this._api('/api/cf-sfu/unpublish', 'POST', {
                            quizId: this._quizId,
                            role: this._role,
                            identity: this.localParticipant.identity,
                            sessionId: this._pubSessionId,
                            tracks: [{ mid: targetPub.mid, trackName: targetPub.cfTrackName }]
                        });
                    } catch (e) {}
                }
            });
        }

        async _setLocalTrackMuted(cfTrackName, muted) {
            if (this.state !== 'connected' || !this._quizId) return;
            try {
                await this._api('/api/cf-sfu/mute-state', 'POST', {
                    quizId: this._quizId,
                    role: this._role,
                    identity: this.localParticipant.identity,
                    trackName: cfTrackName,
                    muted: Boolean(muted)
                });
            } catch (e) {}
        }

        async _rebuildPubSessionAndRepublish() {
            const activeLocal = Array.from(this.localParticipant.trackPublications.values())
                .filter((p) => p.track?.mediaStreamTrack && p.track.mediaStreamTrack.readyState === 'live')
                .map((p) => ({
                    mediaStreamTrack: p.track.mediaStreamTrack,
                    opts: p._publishOpts || { name: p.trackName, source: p.source },
                    muted: p.isMuted
                }));

            await this._enqueuePub(async () => {
                this.localParticipant.trackPublications.clear();
                this.localParticipant.audioTrackPublications.clear();
                this.localParticipant.videoTrackPublications.clear();
                if (this._pubPc) { try { this._pubPc.close(); } catch (e) {} }
                this._pubPc = null;
                this._pubSessionId = '';
            });

            if (activeLocal.length === 0) return;
            this._emit(RoomEvent.Reconnecting);
            for (const item of activeLocal) {
                try {
                    const newPub = await this._publishLocalTrack(item.mediaStreamTrack, item.opts);
                    if (item.muted && newPub) await newPub.mute();
                } catch (e) {}
            }
            this._emit(RoomEvent.Reconnected);
        }

        _requestSubscribe(pub, participant) {
            if (this.state !== 'connected' || pub.isSubscribed || pub._subInFlight) return;
            if (!participant.trackPublications.has(pub.trackSid)) return;

            pub._subInFlight = true;
            this._pendingSubBatch.push({ pub, participant });
            if (!this._subBatchTimer) {
                this._subBatchTimer = setTimeout(() => {
                    this._subBatchTimer = null;
                    const batch = this._pendingSubBatch.splice(0, this._pendingSubBatch.length);
                    if (batch.length > 0) {
                        this._flushSubscribeBatch(batch);
                    }
                }, 20);
            }
        }

        _flushSubscribeBatch(batch) {
            return this._enqueueSub(async () => {
                const validItems = batch.filter(({ pub, participant }) =>
                    this.state === 'connected' &&
                    !pub.isSubscribed &&
                    participant.trackPublications.has(pub.trackSid)
                );
                if (validItems.length === 0) return;

                const executeBatch = async (forceFreshSession) => {
                    await this._ensureSubSession(forceFreshSession);
                    const subRes = await this._api('/api/cf-sfu/subscribe', 'POST', {
                        quizId: this._quizId,
                        role: this._role,
                        identity: this.localParticipant.identity,
                        subscriberSessionId: this._subSessionId,
                        tracks: validItems.map(({ pub }) => ({
                            location: 'remote',
                            sessionId: pub.publisherSessionId,
                            trackName: pub.cfTrackName
                        }))
                    });

                    const results = Array.isArray(subRes.tracks) ? subRes.tracks : [];
                    const retryLater = [];
                    let anyAdded = false;

                    validItems.forEach(({ pub, participant }, idx) => {
                        const r = results[idx];
                        if (!r || r.errorCode || !r.mid) {
                            pub._subInFlight = false;
                            if (r?.errorCode === 'empty_track_error') {
                                retryLater.push({ pub, participant });
                            }
                            return;
                        }
                        this._subRetryCounters.delete(pub.trackSid);
                        pub.subMid = String(r.mid);
                        this._subMidMap.set(pub.subMid, { pub, participant });
                        anyAdded = true;
                    });

                    if (anyAdded && subRes.requiresImmediateRenegotiation && subRes.sessionDescription) {
                        await this._subPc.setRemoteDescription(subRes.sessionDescription);
                        const answer = await this._subPc.createAnswer();
                        await this._subPc.setLocalDescription(answer);
                        await waitForIceGatheringFast(this._subPc, 120);

                        await this._api('/api/cf-sfu/renegotiate', 'POST', {
                            quizId: this._quizId,
                            role: this._role,
                            identity: this.localParticipant.identity,
                            sessionId: this._subSessionId,
                            sessionDescription: {
                                type: this._subPc.localDescription.type,
                                sdp: this._subPc.localDescription.sdp
                            }
                        });
                    }

                    validItems.forEach(({ pub }) => {
                        if (!pub.isSubscribed) pub._subInFlight = false;
                    });

                    // Fast exponential backoff for any track whose first RTP frame is still in flight
                    const retryDelays = [180, 260, 400, 650, 1000];
                    retryLater.forEach(({ pub, participant }) => {
                        const tries = (this._subRetryCounters.get(pub.trackSid) || 0) + 1;
                        if (tries <= retryDelays.length) {
                            this._subRetryCounters.set(pub.trackSid, tries);
                            setTimeout(() => {
                                if (this.state === 'connected' && !pub.isSubscribed && participant.trackPublications.has(pub.trackSid)) {
                                    this._requestSubscribe(pub, participant);
                                }
                            }, retryDelays[tries - 1]);
                        }
                    });
                };

                try {
                    await executeBatch(false);
                } catch (err) {
                    const canRetryFresh = this._subMidMap.size === 0 &&
                        (err?.status === 400 || err?.status === 404 || err?.status === 410 || err?.status === 500);
                    if (canRetryFresh) {
                        try {
                            await executeBatch(true);
                            return;
                        } catch (e) {}
                    }
                    validItems.forEach(({ pub }) => { pub._subInFlight = false; });
                }
            });
        }

        _requestUnsubscribe(pub, participant) {
            return this._enqueueSub(async () => {
                pub._subInFlight = false;
                if (!pub.isSubscribed && !pub.subMid) return;
                const oldMid = pub.subMid;
                const oldTrack = pub.track;
                pub.isSubscribed = false;
                pub.subMid = null;
                pub.track = null;
                if (oldMid) this._subMidMap.delete(oldMid);

                if (oldTrack) {
                    this._emit(RoomEvent.TrackUnsubscribed, oldTrack, pub, participant);
                    try { oldTrack.detach(); } catch (e) {}
                }

                if (this._subSessionId && oldMid) {
                    try {
                        await this._api('/api/cf-sfu/close-sub', 'POST', {
                            quizId: this._quizId,
                            role: this._role,
                            identity: this.localParticipant.identity,
                            sessionId: this._subSessionId,
                            mids: [oldMid]
                        });
                    } catch (e) {}
                }
            });
        }

        async _rebuildSubSessionAndResubscribe() {
            const toRestore = [];
            this.remoteParticipants.forEach((participant) => {
                participant.trackPublications.forEach((pub) => {
                    if (pub.isSubscribed) {
                        pub.isSubscribed = false;
                        pub._subInFlight = false;
                        pub.subMid = null;
                        pub.track = null;
                        toRestore.push({ pub, participant });
                    }
                });
            });

            await this._enqueueSub(async () => {
                this._subMidMap.clear();
                if (this._subPc) { try { this._subPc.close(); } catch (e) {} }
                this._subPc = null;
                this._subSessionId = '';
            });

            for (const item of toRestore) {
                this._requestSubscribe(item.pub, item.participant);
            }
        }

        _applyRoomSnapshot(snapshot) {
            if (!snapshot) return;
            if (this._role === 'admin' && this._adminNonce && snapshot.adminNonce && snapshot.adminNonce !== this._adminNonce) {
                this._handleDuplicateAdmin();
                return;
            }
            if (snapshot.version && snapshot.version > this._lastSnapshotVersion) {
                this._lastSnapshotVersion = snapshot.version;
            }

            const incomingList = Array.isArray(snapshot.participants) ? snapshot.participants : [];
            const seenIdentities = new Set();

            for (const pData of incomingList) {
                if (!pData || !pData.identity || pData.identity === this.localParticipant.identity) continue;
                seenIdentities.add(pData.identity);

                let participant = this.remoteParticipants.get(pData.identity);
                let isNewParticipant = false;
                if (!participant) {
                    participant = new CfRemoteParticipant(pData.identity, pData.role);
                    this.remoteParticipants.set(pData.identity, participant);
                    isNewParticipant = true;
                }

                const incomingTracks = Array.isArray(pData.tracks) ? pData.tracks : [];
                const seenTrackSids = new Set();

                for (const tData of incomingTracks) {
                    seenTrackSids.add(tData.trackName);
                    const existingPub = participant.trackPublications.get(tData.trackName);
                    if (!existingPub) {
                        const newPub = new CfRemoteTrackPublication(this, participant, tData);
                        participant._addPub(newPub);
                        this._emit(RoomEvent.TrackPublished, newPub, participant);
                        if (this._autoSubscribe) {
                            this._requestSubscribe(newPub, participant);
                        }
                    } else if (existingPub.isMuted !== Boolean(tData.muted)) {
                        existingPub.isMuted = Boolean(tData.muted);
                        this._emit(existingPub.isMuted ? RoomEvent.TrackMuted : RoomEvent.TrackUnmuted, existingPub, participant);
                    }
                }

                for (const [sid, oldPub] of Array.from(participant.trackPublications.entries())) {
                    if (!seenTrackSids.has(sid)) {
                        participant._removePub(sid);
                        if (oldPub.isSubscribed || oldPub.subMid) {
                            this._requestUnsubscribe(oldPub, participant);
                        }
                        this._emit(RoomEvent.TrackUnpublished, oldPub, participant);
                    }
                }

                if (isNewParticipant) {
                    this._emit(RoomEvent.ParticipantConnected, participant);
                }
            }

            for (const [identity, oldPart] of Array.from(this.remoteParticipants.entries())) {
                if (!seenIdentities.has(identity)) {
                    for (const pub of Array.from(oldPart.trackPublications.values())) {
                        if (pub.isSubscribed || pub.subMid) {
                            this._requestUnsubscribe(pub, oldPart);
                        }
                        this._emit(RoomEvent.TrackUnpublished, pub, oldPart);
                    }
                    this.remoteParticipants.delete(identity);
                    this._emit(RoomEvent.ParticipantDisconnected, oldPart);
                }
            }
        }

        async disconnect(stopTracks = true, reason = DisconnectReason.CLIENT_INITIATED) {
            if (this.state === 'disconnected' && !this._pubPc && !this._subPc) return;
            this._disconnecting = true;
            this.state = 'disconnected';

            if (this._pollTimer) { clearInterval(this._pollTimer); this._pollTimer = null; }
            if (this._heartbeatTimer) { clearInterval(this._heartbeatTimer); this._heartbeatTimer = null; }
            if (this._pubRecoverTimer) { clearTimeout(this._pubRecoverTimer); this._pubRecoverTimer = null; }
            if (this._subRecoverTimer) { clearTimeout(this._subRecoverTimer); this._subRecoverTimer = null; }
            if (this._subBatchTimer) { clearTimeout(this._subBatchTimer); this._subBatchTimer = null; }
            this._pendingSubBatch = [];
            this._unbindSocketUpdates();

            if (stopTracks) {
                for (const pub of this.localParticipant.trackPublications.values()) {
                    try { pub.track?.mediaStreamTrack?.stop(); } catch (e) {}
                }
            }
            this.localParticipant.trackPublications.clear();
            this.localParticipant.audioTrackPublications.clear();
            this.localParticipant.videoTrackPublications.clear();

            for (const participant of this.remoteParticipants.values()) {
                for (const pub of participant.trackPublications.values()) {
                    try { pub.track?.detach(); } catch (e) {}
                }
            }
            this.remoteParticipants.clear();
            this._subMidMap.clear();
            this._subRetryCounters.clear();

            if (this._pubPc) { try { this._pubPc.close(); } catch (e) {} this._pubPc = null; }
            if (this._subPc) { try { this._subPc.close(); } catch (e) {} this._subPc = null; }

            const leaveQuizId = this._quizId;
            const leaveRole = this._role;
            const leaveIdentity = this.localParticipant.identity;
            const leaveNonce = this._adminNonce;
            this._pubSessionId = '';
            this._subSessionId = '';

            if (leaveQuizId && leaveIdentity) {
                try {
                    fetch('/api/cf-sfu/leave', {
                        method: 'POST',
                        credentials: 'same-origin',
                        headers: this._authHeaders(),
                        body: JSON.stringify({
                            quizId: leaveQuizId,
                            role: leaveRole,
                            identity: leaveIdentity,
                            adminNonce: leaveNonce
                        }),
                        keepalive: true
                    }).catch(() => {});
                } catch (e) {}
            }

            this._emit(RoomEvent.Disconnected, reason);
        }
    }

    global.LivekitClient = {
        Room: CfRoom,
        RoomEvent,
        Track,
        VideoQuality,
        DisconnectReason
    };
})(window);