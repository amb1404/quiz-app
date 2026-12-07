// src/sockets/liveSocket.js
const { Server } = require('socket.io');

const {
    SITE_URL,
    AUTH_COOKIE_NAME
} = require('../config');

const {
    stateStore,
    updateBoardSecurely
} = require('../services/stateStore');

const {
    parseCookieFromString,
    verifyAdminSessionCookieFromHeader,
    verifyAuthToken,
    validateRoomId
} = require('../middleware/security');

function initLiveSocket(server, { buildLiveStatePayload, verifyLiveRoomToken, formatLiveStudentIdentity }) {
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

    return {
        io,
        liveStudentSockets,
        liveDisconnectTimers,
        liveHiddenTimers,
        liveBackgroundedStudents,
        liveStudentLastSeen,
        clearHiddenRosterTimer,
        scheduleHiddenRosterRemoval,
        handleStudentDeparture,
        emitRoomStateToAll,
        emitAdminBoard
    };
}

module.exports = { initLiveSocket };