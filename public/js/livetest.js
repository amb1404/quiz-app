// 1. SYNCHRONOUSLY RESTORE SESSION INSTANTLY ON PAGE LOAD
const _savedLiveSession = sessionStorage.getItem('live_student_session');
let _initialLiveToken = "";
let _initialQuizId = "";
let _hasActiveRestoredSession = false;

if (_savedLiveSession) {
    try {
        const _parsedLive = JSON.parse(_savedLiveSession);
        _initialLiveToken = _parsedLive.token || "";
        _initialQuizId = _parsedLive.quizId || "";
        if (_initialLiveToken && _initialQuizId) {
            _hasActiveRestoredSession = true;
        }
    } catch (e) {}
}

let liveToken = _initialLiveToken;
let currentQuizId = _initialQuizId;
let currentActiveQuizFile = "";
let localIndex = -1;
let syncInterval;
let testActive = _hasActiveRestoredSession;
let lastSavedAnswer = null;

let waitingApprovalRoomId = "";
let waitingApprovalTimer = null;

function stopWaitingApprovalPoll() {
    if (waitingApprovalTimer) {
        clearInterval(waitingApprovalTimer);
        waitingApprovalTimer = null;
    }
    waitingApprovalRoomId = "";
}

async function loadAvailableRooms() {
    if (waitingApprovalRoomId) return;
    const listBox = document.getElementById('live-rooms-list');
    if (!listBox) return;

    try {
        const res = await fetch('/api/live/rooms', { credentials: 'same-origin' });
        if (res.status === 401) {
            handleExpiredSession();
            return;
        }
        const data = await res.json();

        if (data.success && Array.isArray(data.rooms) && data.rooms.length > 0) {
            listBox.innerHTML = '';
            data.rooms.forEach(room => {
                const isLocked = Boolean(room.locked);
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.style.cssText = isLocked
                    ? 'width: 100%; padding: 16px 20px; background: #fffbeb; border: 2px solid #fbbf24; border-radius: 10px; cursor: pointer; display: flex; justify-content: space-between; align-items: center; font-size: 16px; font-weight: bold; color: #92400e; transition: 0.2s;'
                    : 'width: 100%; padding: 16px 20px; background: #eff6ff; border: 2px solid #93c5fd; border-radius: 10px; cursor: pointer; display: flex; justify-content: space-between; align-items: center; font-size: 16px; font-weight: bold; color: #1e3a8a; transition: 0.2s;';
                
                const titleSpan = document.createElement('span');
                titleSpan.textContent = isLocked ? `🔒 ${room.name}` : `🟢 ${room.name}`;
                
                const actionSpan = document.createElement('span');
                actionSpan.style.cssText = isLocked
                    ? 'background: #d97706; color: white; padding: 6px 14px; border-radius: 6px; font-size: 13px;'
                    : 'background: #2563eb; color: white; padding: 6px 14px; border-radius: 6px; font-size: 13px;';
                actionSpan.textContent = isLocked ? 'Request to Join →' : 'Join Room →';

                btn.appendChild(titleSpan);
                btn.appendChild(actionSpan);
                btn.addEventListener('click', () => joinLiveRoom(room.id, btn));
                listBox.appendChild(btn);
            });
        } else {
            listBox.innerHTML = `
                <div style="padding: 20px; background: #f8fafc; border: 1px dashed #cbd5e1; border-radius: 8px; text-align: center; color: #64748b; font-weight: bold;">
                    No active rooms right now. Click Refresh once Sir starts the room.
                </div>
            `;
        }
    } catch (e) {
        listBox.innerHTML = `
            <div style="padding: 20px; background: #fef2f2; border: 1px solid #fecaca; border-radius: 8px; text-align: center; color: #dc2626; font-weight: bold;">
                Error loading rooms. Please click Refresh.
            </div>
        `;
    }
}

window.addEventListener('DOMContentLoaded', () => {
    const refreshBtn = document.getElementById('refresh-rooms-btn');
    if (refreshBtn) {
        refreshBtn.addEventListener('click', loadAvailableRooms);
    }

    if (_hasActiveRestoredSession) {
        const authScreen = document.getElementById('auth-screen');
        const quizScreen = document.getElementById('quiz-screen');
        if (authScreen) authScreen.style.display = 'none';
        if (quizScreen) quizScreen.style.display = 'block';

        try { window.history.pushState({ inLiveRoom: true }, document.title, window.location.href); } catch (e) {}

        fetch('/api/live/student/rejoin', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Authorization': `Bearer ${liveToken}` }
        })
        .then(async (r) => {
            if (r.status === 409) {
                testActive = false;
                sessionStorage.removeItem('live_student_session');
                if (typeof window.stopStudentLiveKit === 'function') window.stopStudentLiveKit();
                alert('You joined this room from another device or browser. This session has been disconnected.');
                window.location.replace('/live-room');
                return;
            }
            const d = await r.json().catch(() => ({}));
            if (d && d.studentName) {
                sessionStorage.setItem('live_student_session', JSON.stringify({
                    token: liveToken,
                    quizId: currentQuizId,
                    studentName: d.studentName
                }));
            }
        }).catch(() => {});

        startSync();
        startHeartbeat();
    } else {
        loadAvailableRooms();
        setInterval(() => {
            if (!testActive) loadAvailableRooms();
        }, 4000);
    }
});

function handleExpiredSession() {
    window.__PP_USER = { authenticated: false, firstName: '', lastName: '', email: '', studentId: '' };
    ['pp_id_token', 'pp_auth_provider', 'pp_fname', 'pp_lname', 'pp_email', 'pp_student_id'].forEach(k => localStorage.removeItem(k));
    sessionStorage.removeItem('pioneers_prep_state');
    sessionStorage.removeItem('live_student_session');
    sessionStorage.setItem('pp_open_google_auth', 'true');
    alert('Session expired. Please sign in again.');
    window.location.replace('/');
}

async function joinLiveRoom(selectedRoomId, btnEl) {
    if (!window.__PP_USER || !window.__PP_USER.authenticated) {
        sessionStorage.setItem('pp_open_google_auth', 'true');
        alert('Please sign in on the homepage first.');
        window.location.replace('/');
        return;
    }

    currentQuizId = String(selectedRoomId || '').trim();
    if (!currentQuizId) return;

    if (btnEl) {
        btnEl.disabled = true;
        btnEl.style.opacity = '0.7';
    }

    try {
        const res = await fetch('/api/live/student/verify', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ quizId: currentQuizId })
        });

        if (res.status === 401) {
            handleExpiredSession();
            return;
        }

        const data = await res.json();
        if (data.success) {
            enterLiveRoomWithToken(data.token, data.studentName || '');
        } else if (data.pendingApproval) {
            startWaitingApprovalPoll(currentQuizId, data.roomName || currentQuizId);
        } else {
            alert(data.error || 'Could not join room.');
            if (btnEl) {
                btnEl.disabled = false;
                btnEl.style.opacity = '1';
            }
            loadAvailableRooms();
        }
    } catch (e) {
        alert("Network Error joining room.");
        if (btnEl) {
            btnEl.disabled = false;
            btnEl.style.opacity = '1';
        }
    }
}

function enterLiveRoomWithToken(token, studentName) {
    stopWaitingApprovalPoll();
    liveToken = token;
    testActive = true;
    localIndex = -1;
    currentActiveQuizFile = "";

    sessionStorage.setItem('live_student_session', JSON.stringify({
        token: liveToken,
        quizId: currentQuizId,
        studentName: studentName || ''
    }));
    try { window.history.pushState({ inLiveRoom: true }, document.title, window.location.href); } catch (e) {}

    document.getElementById('auth-screen').style.display = 'none';
    document.getElementById('quiz-screen').style.display = 'block';
    startSync();
    startHeartbeat();
}

function renderWaitingApprovalUI(roomId, roomName) {
    const listBox = document.getElementById('live-rooms-list');
    if (!listBox) return;
    listBox.innerHTML = '';

    const card = document.createElement('div');
    card.style.cssText = 'padding: 22px 20px; background: #fffbeb; border: 2px solid #f59e0b; border-radius: 12px; text-align: center; color: #78350f;';

    const title = document.createElement('div');
    title.style.cssText = 'font-size: 17px; font-weight: 800; color: #92400e; margin-bottom: 8px;';
    title.textContent = `🔒 Room Locked: ${roomName || roomId}`;

    const desc = document.createElement('div');
    desc.id = 'waiting-approval-status-text';
    desc.style.cssText = 'font-size: 14px; font-weight: 600; color: #78350f; line-height: 1.5; margin-bottom: 16px;';
    desc.textContent = 'Your join request has been sent to the instructor. Please wait — you will enter automatically once admitted.';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.style.cssText = 'padding: 9px 18px; background: #475569; color: #ffffff; border: none; border-radius: 8px; font-size: 13px; font-weight: 700; cursor: pointer;';
    cancelBtn.textContent = 'Cancel Request';
    cancelBtn.addEventListener('click', async () => {
        const targetId = waitingApprovalRoomId || roomId;
        stopWaitingApprovalPoll();
        try {
            await fetch('/api/live/student/cancel-join', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ quizId: targetId })
            });
        } catch (e) {}
        loadAvailableRooms();
    });

    card.appendChild(title);
    card.appendChild(desc);
    card.appendChild(cancelBtn);
    listBox.appendChild(card);
}

function startWaitingApprovalPoll(roomId, roomName) {
    stopWaitingApprovalPoll();
    waitingApprovalRoomId = roomId;
    renderWaitingApprovalUI(roomId, roomName);

    const checkStatus = async () => {
        if (!waitingApprovalRoomId || testActive) {
            stopWaitingApprovalPoll();
            return;
        }
        try {
            const res = await fetch('/api/live/student/join-status', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ quizId: waitingApprovalRoomId })
            });
            if (res.status === 401) {
                stopWaitingApprovalPoll();
                handleExpiredSession();
                return;
            }
            const data = await res.json().catch(() => ({}));
            if (!data || !data.success) return;

            if (data.status === 'admitted' && data.token) {
                currentQuizId = waitingApprovalRoomId;
                enterLiveRoomWithToken(data.token, data.studentName || '');
            } else if (data.status === 'denied') {
                stopWaitingApprovalPoll();
                const listBox = document.getElementById('live-rooms-list');
                if (listBox) {
                    listBox.innerHTML = '';
                    const box = document.createElement('div');
                    box.style.cssText = 'padding: 20px; background: #fef2f2; border: 2px solid #fca5a5; border-radius: 10px; text-align: center; color: #991b1b; font-weight: 700;';
                    const msg = document.createElement('div');
                    msg.style.marginBottom = '12px';
                    msg.textContent = 'Your request to join this locked room was declined by the instructor.';
                    const backBtn = document.createElement('button');
                    backBtn.type = 'button';
                    backBtn.style.cssText = 'padding: 8px 16px; background: #2563eb; color: #ffffff; border: none; border-radius: 6px; font-weight: 700; cursor: pointer;';
                    backBtn.textContent = 'Back to Rooms';
                    backBtn.addEventListener('click', loadAvailableRooms);
                    box.appendChild(msg);
                    box.appendChild(backBtn);
                    listBox.appendChild(box);
                }
            } else if (data.status === 'ended' || data.status === 'none') {
                stopWaitingApprovalPoll();
                loadAvailableRooms();
            }
        } catch (e) {}
    };

    waitingApprovalTimer = setInterval(checkStatus, 2500);
}

let socket = null;
let lastRenderedKey = "";
let activeStudentScreen = (sessionStorage.getItem('live_student_screen') === '2') ? 2 : 1;
let userPickedScreenManually = false;
let latestRoomStateData = null;

function getSelectedScreenSlice(data, screenNum) {
    if (!data) return null;
    if (screenNum === 2 && data.screen2) {
        return {
            screen: 2,
            activeQuizFile: data.screen2.activeQuizFile || '',
            activeQuizType: data.screen2.activeQuizType || '',
            pdfVersion: data.screen2.pdfVersion || 0,
            currentIndex: Number(data.screen2.currentIndex) || 0,
            total: Number(data.screen2.total) || 0,
            payload: data.screen2.payload || null,
            key: data.screen2.key || null,
            savedAnswer: data.screen2.savedAnswer !== undefined ? data.screen2.savedAnswer : null,
            forceRefresh: Boolean(data.screen2.forceRefresh)
        };
    }
    return {
        screen: 1,
        activeQuizFile: data.activeQuizFile || '',
        activeQuizType: data.activeQuizType || '',
        pdfVersion: data.pdfVersion || 0,
        currentIndex: Number(data.currentIndex) || 0,
        total: Number(data.total) || 0,
        payload: data.payload || null,
        key: data.key || null,
        savedAnswer: data.savedAnswer !== undefined ? data.savedAnswer : null,
        forceRefresh: Boolean(data.forceRefresh)
    };
}

function updateStudentScreenSwitcherUI(data) {
    const switcher = document.getElementById('student-screen-switcher');
    const btn1 = document.getElementById('btn-student-screen-1');
    const btn2 = document.getElementById('btn-student-screen-2');
    const hasS1 = Boolean(data && data.activeQuizFile);
    const hasS2 = Boolean(data && data.screen2 && data.screen2.activeQuizFile);

    if (!hasS2) {
        if (switcher) switcher.style.display = 'none';
        if (activeStudentScreen !== 1) {
            activeStudentScreen = 1;
            try { sessionStorage.setItem('live_student_screen', '1'); } catch (e) {}
        }
        return;
    }

    if (!hasS1 && !userPickedScreenManually && activeStudentScreen === 1) {
        activeStudentScreen = 2;
    }

    if (switcher) switcher.style.display = 'flex';
    if (btn1) {
        const isPdf1 = hasS1 && (data.activeQuizType === 'pdf' || String(data.activeQuizFile).toLowerCase().endsWith('.pdf'));
        btn1.textContent = hasS1 ? (isPdf1 ? '📄 Screen 1 (PDF)' : '📝 Screen 1 (Quiz)') : '📺 Screen 1';
        btn1.classList.toggle('active', activeStudentScreen === 1);
    }
    if (btn2) {
        const isPdf2 = hasS2 && (data.screen2.activeQuizType === 'pdf' || String(data.screen2.activeQuizFile).toLowerCase().endsWith('.pdf'));
        btn2.textContent = isPdf2 ? '📄 Screen 2 (PDF)' : '📝 Screen 2 (Quiz)';
        btn2.classList.toggle('active', activeStudentScreen === 2);
    }
}

function renderActiveStudentScreen(data) {
    if (!data) return;
    updateStudentScreenSwitcherUI(data);
    const slice = getSelectedScreenSlice(data, activeStudentScreen);
    if (!slice) return;

    const screenTag = `S${slice.screen}`;
    const isPdfMode = Boolean(
        slice.activeQuizFile &&
        (slice.activeQuizType === 'pdf' || String(slice.activeQuizFile).toLowerCase().endsWith('.pdf'))
    );

    if (isPdfMode) {
        const pdfStateKey = `${screenTag}:PDF:${slice.activeQuizFile}:${slice.pdfVersion || ''}`;
        if (pdfStateKey !== lastRenderedKey) {
            lastRenderedKey = pdfStateKey;
            currentActiveQuizFile = slice.activeQuizFile;
            localIndex = -1;
            renderLivePdf(slice);
        }
        return;
    }

    clearLivePdfViewer();

    if (!slice.activeQuizFile || !slice.payload || !slice.key) {
        currentActiveQuizFile = "";
        localIndex = -1;
        lastRenderedKey = `${screenTag}:EMPTY`;
        const statusEl = document.getElementById('live-status');
        const progEl = document.getElementById('live-progress');
        const qTextEl = document.getElementById('question-text');
        const optsBox = document.getElementById('options-container');
        if (statusEl) statusEl.innerText = "🟢 Live Session Active";
        if (progEl) progEl.innerText = "Lecture Mode";
        if (qTextEl) qTextEl.innerText = "Waiting for Sir to broadcast a question...";
        if (optsBox) optsBox.innerHTML = "";
        return;
    }

    const stateKey = `${screenTag}:${slice.activeQuizFile}:${slice.currentIndex}:${slice.forceRefresh ? Date.now() : ''}`;
    if (stateKey !== lastRenderedKey) {
        lastRenderedKey = stateKey;
        currentActiveQuizFile = slice.activeQuizFile;
        localIndex = slice.currentIndex;
        renderQuestion(slice);
    }
}

document.addEventListener('click', (e) => {
    const btn1 = e.target && e.target.closest ? e.target.closest('#btn-student-screen-1') : null;
    const btn2 = e.target && e.target.closest ? e.target.closest('#btn-student-screen-2') : null;
    if (!btn1 && !btn2) return;
    const nextScreen = btn2 ? 2 : 1;
    if (nextScreen === activeStudentScreen) return;
    activeStudentScreen = nextScreen;
    userPickedScreenManually = true;
    try { sessionStorage.setItem('live_student_screen', String(nextScreen)); } catch (err) {}
    if (latestRoomStateData) {
        renderActiveStudentScreen(latestRoomStateData);
    }
});

function applyBroadcastModeUI(mode) {
    window.currentBroadcastMode = (mode === 'presentation' || mode === 'both') ? mode : 'question';
    const presScreen = document.getElementById('presentation-screen');
    const quizScreen = document.getElementById('quiz-screen');
    document.body.classList.remove('rtc-presentation-active', 'rtc-both-active');

    if (mode === 'presentation') {
        document.body.classList.add('rtc-presentation-active');
        if (presScreen) presScreen.style.display = 'block';
        if (quizScreen) quizScreen.style.display = 'none';
    } else if (mode === 'both') {
        document.body.classList.add('rtc-both-active');
        if (presScreen) presScreen.style.display = 'block';
        if (quizScreen) quizScreen.style.display = 'block';
    } else {
        if (document.fullscreenElement && document.exitFullscreen) {
            document.exitFullscreen().catch(() => {});
        }
        if (presScreen) presScreen.style.display = 'none';
        if (quizScreen && testActive) quizScreen.style.display = 'block';
    }

    if (typeof window.reattachAllAdminFeeds === 'function') {
        window.reattachAllAdminFeeds();
    }
}
window.applyBroadcastModeUI = applyBroadcastModeUI;

function getMyStudentName() {
    try {
        const savedSession = JSON.parse(sessionStorage.getItem('live_student_session') || '{}');
        if (savedSession.studentName) return savedSession.studentName;
        if (liveToken && liveToken.includes('|||')) {
            const parts = liveToken.split('|||')[0].split('|');
            if (parts[0] === 'LIVE' && parts.length >= 4) {
                return `${decodeURIComponent(parts[2] || '')} ${decodeURIComponent(parts[3] || '')}`.trim();
            }
        }
    } catch (e) {}
    return '';
}
window.getMyStudentName = getMyStudentName;

const _isMobileBrowser = /Android|iPad|iPhone|iPod/i.test(navigator.userAgent || '') ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function isInPipOrMinimized() {
    if (document.visibilityState === 'hidden' || document.hidden) return true;
    if (document.pictureInPictureElement) return true;

    const pptVid = document.getElementById('student-ppt-video');
    const camVid = document.getElementById('student-remote-video');
    if ((pptVid && pptVid.webkitPresentationMode === 'picture-in-picture') ||
        (camVid && camVid.webkitPresentationMode === 'picture-in-picture')) {
        return true;
    }

    // Fallback: catch Android OS Activity PiP where viewport shrinks to a floating box while visibilityState stays 'visible'
    if (_isMobileBrowser && window.innerWidth > 0 && window.innerHeight > 0) {
        const screenArea = (window.screen && window.screen.width && window.screen.height)
            ? (window.screen.width * window.screen.height)
            : 0;
        const winArea = window.innerWidth * window.innerHeight;
        const isTinyBox = (window.innerWidth <= 360 && window.innerHeight <= 260);
        const isPipRatio = screenArea > 0 && (winArea / screenArea) < 0.28 && Math.min(window.innerWidth, window.innerHeight) < 280;
        if (isTinyBox || isPipRatio) return true;
    }
    return false;
}

if (typeof io !== 'undefined') {
    socket = io();

    // Automatically rejoin room if server restarts due to a new commit or brief disconnect
    socket.on("connect", () => {
        if (testActive && currentQuizId && liveToken) {
            socket.emit("join-room", {
                quizId: currentQuizId,
                token: liveToken,
                hidden: isInPipOrMinimized()
            });
        }
    });

    function returnToRoomLobbyAfterKick() {
        testActive = false;
        liveToken = "";
        currentQuizId = "";
        sessionStorage.removeItem('live_student_session');
        if (typeof window.stopStudentLiveKit === 'function') window.stopStudentLiveKit();
        alert("You have been removed from the room by the instructor. You may rejoin from the room lobby.");
        window.location.replace('/live-room');
    }

    socket.on("student-moderated", (data) => {
        if (!data || !data.studentName) return;
        const myName = getMyStudentName();
        if (myName && data.studentName.trim().toLowerCase() === myName.toLowerCase()) {
            if (data.action === 'mute' && typeof window.setStudentAdminMute === 'function') {
                window.setStudentAdminMute(true);
            } else if (data.action === 'unmute' && typeof window.setStudentAdminMute === 'function') {
                window.setStudentAdminMute(false);
            } else if (data.action === 'kick') {
                returnToRoomLobbyAfterKick();
            }
        }
    });

    socket.on("session-replaced", (data) => {
        testActive = false;
        liveToken = "";
        currentQuizId = "";
        sessionStorage.removeItem('live_student_session');
        if (typeof window.stopStudentLiveKit === 'function') window.stopStudentLiveKit();
        alert((data && data.reason) ? data.reason : "You joined this room from another device or browser. This session has been disconnected.");
        window.location.replace('/live-room');
    });

    let leaveSignalSent = false;
    let hiddenKickTimer = null;
    let hiddenTimestamp = 0;

    function sendInstantLeaveSignal(isImmediateExit = false) {
        if (!liveToken || leaveSignalSent) return;
        leaveSignalSent = true;
        setTimeout(() => { leaveSignalSent = false; }, 1000);
        if (isImmediateExit && typeof window.stopStudentLiveKit === 'function') {
            try { window.stopStudentLiveKit(); } catch (e) {}
        }
        if (socket && socket.connected) {
            socket.emit("leave-room", { immediate: isImmediateExit });
        }
        const payloadStr = JSON.stringify({ token: liveToken, immediate: isImmediateExit });
        try {
            if (navigator.sendBeacon) {
                const blob = new Blob([payloadStr], { type: 'application/json' });
                navigator.sendBeacon('/api/live/student/leave', blob);
            }
        } catch (e) {}
        try {
            fetch('/api/live/student/leave', {
                method: 'POST',
                credentials: 'same-origin',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${liveToken}`
                },
                body: payloadStr,
                keepalive: true
            }).catch(() => {});
        } catch (e) {}
    }

    function exitRoomAndReturnToLobby() {
        if (!testActive && !liveToken) return;
        testActive = false;
        if (hiddenKickTimer) {
            clearTimeout(hiddenKickTimer);
            hiddenKickTimer = null;
        }
        if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
        }
        sendInstantLeaveSignal(true);
        liveToken = "";
        currentQuizId = "";
        sessionStorage.removeItem('live_student_session');
        window.location.replace('/live-room');
    }

    // 1. Device or Browser Back Button: Remove student from roster immediately in real time
    window.history.pushState({ inLiveRoom: true }, document.title, window.location.href);
    window.addEventListener("popstate", () => {
        if (testActive) {
            exitRoomAndReturnToLobby();
        }
    });

    // 2. Closing Tab, Closing Browser, or Forced Exit: Fires OS-level keepalive beacon + socket leave
    window.addEventListener("beforeunload", () => {
        if (testActive) sendInstantLeaveSignal(false);
    });
    window.addEventListener("pagehide", (e) => {
        if (testActive && (!e || !e.persisted)) sendInstantLeaveSignal(false);
    });

    // 3. Switch Tab or Minimize (Android & iOS): Remove from admin roster after 3s, keep student live in room
    function handleTabHidden() {
        if (!testActive || !currentQuizId || !liveToken) return;
        if (socket && socket.connected) {
            socket.emit("student-visibility", { hidden: true });
        }
        const hiddenPayload = JSON.stringify({ token: liveToken, immediate: false, hiddenGraceMs: 3000 });
        let beaconQueued = false;
        try {
            if (navigator.sendBeacon) {
                const blob = new Blob([hiddenPayload], { type: 'application/json' });
                beaconQueued = navigator.sendBeacon('/api/live/student/leave', blob);
            }
        } catch (e) {}
        if (!beaconQueued) {
            try {
                fetch('/api/live/student/leave', {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: {
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${liveToken}`
                    },
                    body: hiddenPayload,
                    keepalive: true
                }).catch(() => {});
            } catch (e) {}
        }
    }

    function handleTabVisible() {
        if (!testActive || !currentQuizId || !liveToken) return;
        try {
            fetch('/api/live/student/leave', {
                method: 'POST',
                credentials: 'same-origin',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${liveToken}`
                },
                body: JSON.stringify({ token: liveToken, cancelHidden: true }),
                keepalive: true
            }).catch(() => {});
        } catch (e) {}

        if (socket) {
            if (!socket.connected) socket.connect();
            socket.emit("student-visibility", { hidden: false });
            socket.emit("join-room", { quizId: currentQuizId, token: liveToken, hidden: false });
        }
        if (typeof window.connectLiveKit === 'function') {
            window.connectLiveKit(currentQuizId);
        }
        if (typeof window.reattachAllAdminFeeds === 'function') {
            window.reattachAllAdminFeeds(true);
        }
        fetch('/api/live/student/rejoin', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Authorization': `Bearer ${liveToken}` },
            keepalive: true
        }).catch(() => {});
    }

    let isCurrentlyAway = false;
    function syncVisibilityOrPipState() {
        if (!testActive || !currentQuizId || !liveToken) return;
        const awayNow = isInPipOrMinimized();
        if (awayNow && !isCurrentlyAway) {
            isCurrentlyAway = true;
            handleTabHidden();
        } else if (!awayNow && isCurrentlyAway) {
            isCurrentlyAway = false;
            handleTabVisible();
        }
    }

    document.addEventListener("visibilitychange", syncVisibilityOrPipState);
    document.addEventListener("fullscreenchange", syncVisibilityOrPipState);
    window.addEventListener("pageshow", syncVisibilityOrPipState);
    window.addEventListener("resize", syncVisibilityOrPipState);
    window.addEventListener("focus", syncVisibilityOrPipState);

    ['student-ppt-video', 'student-remote-video'].forEach((vidId) => {
        const vid = document.getElementById(vidId);
        if (!vid) return;
        vid.addEventListener('enterpictureinpicture', syncVisibilityOrPipState);
        vid.addEventListener('leavepictureinpicture', syncVisibilityOrPipState);
        vid.addEventListener('webkitpresentationmodechanged', syncVisibilityOrPipState);
    });

    socket.on("room-state", (data) => {
        if (!data) return;

        if (data.kicked) {
            returnToRoomLobbyAfterKick();
            return;
        }

        if (typeof data.muted === 'boolean' && typeof window.setStudentAdminMute === 'function') {
            window.setStudentAdminMute(data.muted);
        }

        if (data.status === 'ended') {
            if (!testActive) return;
            testActive = false;
            sessionStorage.removeItem('live_student_session');
            if (document.fullscreenElement && document.exitFullscreen) {
                document.exitFullscreen().catch(() => {});
            }
            if (typeof window.stopStudentLiveKit === 'function') {
                window.stopStudentLiveKit();
            }
            const presScreen = document.getElementById('presentation-screen');
            if (presScreen) presScreen.style.display = 'none';

            const switcherEl = document.getElementById('student-screen-switcher');
            if (switcherEl) switcherEl.style.display = 'none';
            sessionStorage.removeItem('live_student_screen');

            // Fetch full breakdown scorecard from server before clearing session UI
            fetch(`/api/live/student/scorecard?quizId=${encodeURIComponent(currentQuizId)}&screen=${activeStudentScreen}`, {
                credentials: 'same-origin',
                headers: { 'Authorization': `Bearer ${liveToken}` }
            })
            .then(res => res.json())
            .then(result => {
                if (result.success && typeof renderLiveMockResults === 'function') {
                    renderLiveMockResults(result.scorecard, result.breakdown, result.reportMeta || null);
                    if (typeof triggerCelebration === 'function') triggerCelebration();
                } else {
                    alert("The instructor has ended the live session.");
                    window.location.replace('/');
                }
            })
            .catch(() => {
                alert("The instructor has ended the live session.");
                window.location.replace('/');
            });
            return;
        }

        latestRoomStateData = data;
        applyBroadcastModeUI(data.broadcastMode || 'question');
        renderActiveStudentScreen(data);
    });
}

function startSync() {
    if (socket && currentQuizId && liveToken) {
        socket.emit("join-room", { quizId: currentQuizId, token: liveToken });
    }
    if (typeof window.connectLiveKit === 'function' && currentQuizId) {
        window.connectLiveKit(currentQuizId);
    }
}

let heartbeatTimer = null;
function startHeartbeat() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
        if (testActive && currentQuizId && liveToken) {
            // Never send a rejoin heartbeat while the tab is hidden/backgrounded or in OS PiP
            if (isInPipOrMinimized()) return;
            if (socket) {
                if (!socket.connected) socket.connect();
                socket.emit("join-room", { quizId: currentQuizId, token: liveToken, hidden: false });
            }
            fetch('/api/live/student/rejoin', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Authorization': `Bearer ${liveToken}` },
                keepalive: true
            }).then((r) => {
                if (r.status === 409) {
                    testActive = false;
                    liveToken = "";
                    currentQuizId = "";
                    sessionStorage.removeItem('live_student_session');
                    if (typeof window.stopStudentLiveKit === 'function') window.stopStudentLiveKit();
                    alert("You joined this room from another device or browser. This session has been disconnected.");
                    window.location.replace('/live-room');
                }
            }).catch(() => {});
        }
    }, 20000);
}

function xorDecipher(b64Str, key) {
    const raw = atob(b64Str);
    const buf = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) buf[i] = raw.charCodeAt(i);
    const k = new TextEncoder().encode(key);
    for (let i = 0; i < buf.length; i++) buf[i] ^= k[i % k.length];
    return new TextDecoder().decode(buf);
}

let _pdfRenderSeq = 0;
let _pdfZoom = 1;
let _pdfPinchBound = false;
let _activePdfDoc = null;
let _pdfPageEntries = [];
let _pdfZoomTimer = null;
let _pdfZoomRenderGen = 0;
const _PDF_MIN_ZOOM = 1;
const _PDF_MAX_ZOOM = 3;

function computeSafePdfScale(baseWidth, baseHeight, desiredCssWidth, dpr) {
    const rawScale = (desiredCssWidth / baseWidth) * dpr;
    const isLowPowerMobile = _isMobileBrowser || (navigator.deviceMemory && navigator.deviceMemory <= 4);
    const maxW = isLowPowerMobile ? 1800 : 2400;
    const maxH = isLowPowerMobile ? 2600 : 3400;
    const maxArea = isLowPowerMobile ? 3800000 : 6500000;
    const maxByDim = Math.min(maxW / baseWidth, maxH / baseHeight);
    const maxByArea = Math.sqrt(maxArea / (baseWidth * baseHeight));
    return Math.max(0.5, Math.min(rawScale, maxByDim, maxByArea));
}

function scheduleSharpPdfRerender(delayMs = 150) {
    if (_pdfZoomTimer) {
        clearTimeout(_pdfZoomTimer);
        _pdfZoomTimer = null;
    }
    if (!_activePdfDoc || _pdfPageEntries.length === 0) return;
    _pdfZoomTimer = setTimeout(() => {
        _pdfZoomTimer = null;
        rerenderVisiblePdfPagesSharp();
    }, delayMs);
}

function downscalePdfEntryToBase(entry) {
    if (!entry || !entry.canvas || !entry.canvas.parentNode) return;
    const w = Math.max(1, Math.round(entry.baseWidth * entry.baseScale));
    const h = Math.max(1, Math.round(entry.baseHeight * entry.baseScale));
    const smallCanvas = document.createElement('canvas');
    smallCanvas.width = w;
    smallCanvas.height = h;
    smallCanvas.style.cssText = entry.canvas.style.cssText;
    smallCanvas.addEventListener('contextmenu', (e) => e.preventDefault());
    try {
        const ctx = smallCanvas.getContext('2d');
        ctx.drawImage(entry.canvas, 0, 0, w, h);
        const oldCanvas = entry.canvas;
        oldCanvas.replaceWith(smallCanvas);
        oldCanvas.width = 0;
        oldCanvas.height = 0;
        entry.canvas = smallCanvas;
        entry.renderedScale = entry.baseScale;
    } catch (e) {}
}

async function rerenderVisiblePdfPagesSharp() {
    const pdfViewer = document.getElementById('live-pdf-viewer');
    if (!pdfViewer || !_activePdfDoc || _pdfPageEntries.length === 0) return;

    const mySeq = _pdfRenderSeq;
    const myGen = ++_pdfZoomRenderGen;
    const viewerRect = pdfViewer.getBoundingClientRect();
    const bufferPx = Math.max(300, viewerRect.height * 0.75);
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const baseContainerW = Math.max(280, (pdfViewer.clientWidth || 600) - 24);
    const desiredCssW = baseContainerW * _pdfZoom;

    const visibleEntries = [];
    const farHighResEntries = [];

    for (const entry of _pdfPageEntries) {
        if (!entry.canvas || !entry.canvas.parentNode) continue;
        const r = entry.canvas.getBoundingClientRect();
        const isVisible = r.bottom >= (viewerRect.top - bufferPx) && r.top <= (viewerRect.bottom + bufferPx);
        if (isVisible) {
            visibleEntries.push(entry);
        } else if (entry.renderedScale > entry.baseScale * 1.25) {
            farHighResEntries.push(entry);
        }
    }

    // Cancel any previous in-flight page render immediately so zooming/scrolling stays responsive
    for (const entry of _pdfPageEntries) {
        if (entry.activeRenderTask) {
            try { entry.activeRenderTask.cancel(); } catch (e) {}
            entry.activeRenderTask = null;
        }
    }

    // Reclaim mobile GPU memory from far-offscreen zoomed pages before allocating new high-res canvases
    const maxCachedHiRes = _isMobileBrowser ? 2 : 4;
    if (farHighResEntries.length > maxCachedHiRes) {
        for (const oldEntry of farHighResEntries) {
            downscalePdfEntryToBase(oldEntry);
        }
    }

    // Prioritize sharpening the page closest to the center of the student's screen first
    const viewerCenterY = (viewerRect.top + viewerRect.bottom) / 2;
    visibleEntries.sort((a, b) => {
        const ra = a.canvas.getBoundingClientRect();
        const rb = b.canvas.getBoundingClientRect();
        return Math.abs(((ra.top + ra.bottom) / 2) - viewerCenterY) - Math.abs(((rb.top + rb.bottom) / 2) - viewerCenterY);
    });

    for (const entry of visibleEntries) {
        if (mySeq !== _pdfRenderSeq || myGen !== _pdfZoomRenderGen || !_activePdfDoc) return;

        const targetScale = _pdfZoom <= 1.02
            ? entry.baseScale
            : computeSafePdfScale(entry.baseWidth, entry.baseHeight, desiredCssW, dpr);

        if (Math.abs(entry.renderedScale - targetScale) / Math.max(targetScale, 0.01) < 0.12) {
            continue;
        }

        if (_pdfZoom <= 1.02 && entry.renderedScale > entry.baseScale * 1.2) {
            downscalePdfEntryToBase(entry);
            continue;
        }

        try {
            // Yield one animation frame so touch scrolling never stiffens on budget phones
            await new Promise(r => requestAnimationFrame(r));
            if (mySeq !== _pdfRenderSeq || myGen !== _pdfZoomRenderGen || !_activePdfDoc) return;

            const page = await _activePdfDoc.getPage(entry.pageNum);
            if (mySeq !== _pdfRenderSeq || myGen !== _pdfZoomRenderGen) return;

            const viewport = page.getViewport({ scale: targetScale });
            const hiResCanvas = document.createElement('canvas');
            hiResCanvas.width = Math.round(viewport.width);
            hiResCanvas.height = Math.round(viewport.height);
            hiResCanvas.style.cssText = entry.canvas.style.cssText;
            hiResCanvas.addEventListener('contextmenu', (e) => e.preventDefault());

            const ctx = hiResCanvas.getContext('2d');
            const renderTask = page.render({ canvasContext: ctx, viewport });
            entry.activeRenderTask = renderTask;
            await renderTask.promise;
            entry.activeRenderTask = null;

            if (mySeq !== _pdfRenderSeq || myGen !== _pdfZoomRenderGen || !entry.canvas.parentNode) {
                hiResCanvas.width = 0;
                hiResCanvas.height = 0;
                return;
            }

            const oldCanvas = entry.canvas;
            oldCanvas.replaceWith(hiResCanvas);
            oldCanvas.width = 0;
            oldCanvas.height = 0;
            entry.canvas = hiResCanvas;
            entry.renderedScale = targetScale;
        } catch (e) {
            entry.activeRenderTask = null;
        }
    }
}

function applyPdfZoom(nextZoom, anchorX = null, anchorY = null) {
    const pdfViewer = document.getElementById('live-pdf-viewer');
    const pdfPages = document.getElementById('live-pdf-pages');
    const zoomResetBtn = document.getElementById('btn-pdf-zoom-reset');
    const prevZoom = _pdfZoom;
    const clamped = Math.max(_PDF_MIN_ZOOM, Math.min(_PDF_MAX_ZOOM, Math.round(nextZoom * 100) / 100));
    _pdfZoom = clamped;

    if (pdfPages) {
        pdfPages.style.width = `${clamped * 100}%`;
    }
    if (zoomResetBtn) {
        zoomResetBtn.textContent = `${Math.round(clamped * 100)}%`;
    }
    if (pdfViewer && prevZoom > 0 && clamped !== prevZoom) {
        const ax = (anchorX !== null) ? anchorX : (pdfViewer.clientWidth / 2);
        const ay = (anchorY !== null) ? anchorY : (pdfViewer.clientHeight / 2);
        const ratio = clamped / prevZoom;
        pdfViewer.scrollLeft = Math.max(0, (pdfViewer.scrollLeft + ax) * ratio - ax);
        pdfViewer.scrollTop = Math.max(0, (pdfViewer.scrollTop + ay) * ratio - ay);
        scheduleSharpPdfRerender(160);
    }
}

function bindPdfPinchZoom(pdfViewer) {
    if (!pdfViewer || _pdfPinchBound) return;
    _pdfPinchBound = true;

    let pinchState = null;

    const getTouchMetrics = (t0, t1, rect) => ({
        dist: Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY),
        midX: ((t0.clientX + t1.clientX) / 2) - rect.left,
        midY: ((t0.clientY + t1.clientY) / 2) - rect.top
    });

    pdfViewer.addEventListener('touchstart', (e) => {
        if (e.touches.length === 2) {
            const rect = pdfViewer.getBoundingClientRect();
            const m = getTouchMetrics(e.touches[0], e.touches[1], rect);
            if (m.dist > 10) {
                pinchState = {
                    startDist: m.dist,
                    startZoom: _pdfZoom,
                    contentX: (pdfViewer.scrollLeft + m.midX) / _pdfZoom,
                    contentY: (pdfViewer.scrollTop + m.midY) / _pdfZoom
                };
            }
        }
    }, { passive: true });

    pdfViewer.addEventListener('touchmove', (e) => {
        if (e.touches.length === 2 && pinchState) {
            e.preventDefault();
            const rect = pdfViewer.getBoundingClientRect();
            const m = getTouchMetrics(e.touches[0], e.touches[1], rect);
            const nextZoom = Math.max(_PDF_MIN_ZOOM, Math.min(_PDF_MAX_ZOOM, pinchState.startZoom * (m.dist / pinchState.startDist)));
            const pdfPages = document.getElementById('live-pdf-pages');
            const zoomResetBtn = document.getElementById('btn-pdf-zoom-reset');
            _pdfZoom = nextZoom;
            if (pdfPages) pdfPages.style.width = `${nextZoom * 100}%`;
            if (zoomResetBtn) zoomResetBtn.textContent = `${Math.round(nextZoom * 100)}%`;
            pdfViewer.scrollLeft = Math.max(0, (pinchState.contentX * nextZoom) - m.midX);
            pdfViewer.scrollTop = Math.max(0, (pinchState.contentY * nextZoom) - m.midY);
        }
    }, { passive: false });

    const endPinch = (e) => {
        if (pinchState && (!e.touches || e.touches.length < 2)) {
            pinchState = null;
            scheduleSharpPdfRerender(120);
        }
    };
    pdfViewer.addEventListener('touchend', endPinch, { passive: true });
    pdfViewer.addEventListener('touchcancel', endPinch, { passive: true });

    pdfViewer.addEventListener('scroll', () => {
        if (_pdfZoom > 1.02 && _activePdfDoc) {
            scheduleSharpPdfRerender(140);
        }
    }, { passive: true });

    pdfViewer.addEventListener('wheel', (e) => {
        if (!e.ctrlKey) return;
        e.preventDefault();
        const rect = pdfViewer.getBoundingClientRect();
        const step = e.deltaY < 0 ? 0.15 : -0.15;
        applyPdfZoom(_pdfZoom + step, e.clientX - rect.left, e.clientY - rect.top);
    }, { passive: false });
}

function ensurePdfViewerElements() {
    const quizScreen = document.getElementById('quiz-screen');
    let pdfViewer = document.getElementById('live-pdf-viewer');
    if (!pdfViewer && quizScreen) {
        pdfViewer = document.createElement('div');
        pdfViewer.id = 'live-pdf-viewer';
        pdfViewer.style.cssText = 'display:none;width:100%;max-height:75vh;overflow:auto;-webkit-overflow-scrolling:touch;touch-action:pan-x pan-y;background:#e2e8f0;border:1px solid #cbd5e1;border-radius:8px;padding:10px;box-sizing:border-box;text-align:center;';
        pdfViewer.innerHTML = '<div id="live-pdf-status" style="color:#475569;font-weight:bold;font-size:13px;padding:12px;">Loading PDF pages...</div><div id="live-pdf-pages"></div>';
        quizScreen.appendChild(pdfViewer);
    }

    if (pdfViewer) {
        pdfViewer.style.overflow = 'auto';
        pdfViewer.style.touchAction = 'pan-x pan-y';
        bindPdfPinchZoom(pdfViewer);
    }

    let zoomBar = document.getElementById('live-pdf-zoom-bar');
    if (!zoomBar && pdfViewer && pdfViewer.parentNode) {
        zoomBar = document.createElement('div');
        zoomBar.id = 'live-pdf-zoom-bar';
        zoomBar.style.cssText = 'display:none;justify-content:flex-end;align-items:center;gap:6px;margin-bottom:8px;';

        const btnOut = document.createElement('button');
        btnOut.type = 'button';
        btnOut.textContent = '−';
        btnOut.title = 'Zoom Out';
        btnOut.style.cssText = 'padding:4px 10px;border:1px solid #cbd5e1;border-radius:6px;background:#f8fafc;color:#0f172a;font-weight:bold;font-size:15px;cursor:pointer;';
        btnOut.addEventListener('click', () => applyPdfZoom(_pdfZoom - 0.25));

        const btnReset = document.createElement('button');
        btnReset.id = 'btn-pdf-zoom-reset';
        btnReset.type = 'button';
        btnReset.textContent = '100%';
        btnReset.title = 'Reset Zoom';
        btnReset.style.cssText = 'padding:4px 10px;border:1px solid #cbd5e1;border-radius:6px;background:#ffffff;color:#1e3a8a;font-weight:bold;font-size:12px;cursor:pointer;min-width:52px;';
        btnReset.addEventListener('click', () => applyPdfZoom(1));

        const btnIn = document.createElement('button');
        btnIn.type = 'button';
        btnIn.textContent = '+';
        btnIn.title = 'Zoom In';
        btnIn.style.cssText = 'padding:4px 10px;border:1px solid #cbd5e1;border-radius:6px;background:#f8fafc;color:#0f172a;font-weight:bold;font-size:15px;cursor:pointer;';
        btnIn.addEventListener('click', () => applyPdfZoom(_pdfZoom + 0.25));

        zoomBar.appendChild(btnOut);
        zoomBar.appendChild(btnReset);
        zoomBar.appendChild(btnIn);
        pdfViewer.parentNode.insertBefore(zoomBar, pdfViewer);
    }

    return {
        quizScreen,
        pdfViewer,
        zoomBar,
        pdfPages: document.getElementById('live-pdf-pages'),
        pdfStatus: document.getElementById('live-pdf-status')
    };
}

function clearLivePdfViewer() {
    _pdfRenderSeq++;
    _pdfZoomRenderGen++;
    _pdfZoom = 1;
    if (_pdfZoomTimer) {
        clearTimeout(_pdfZoomTimer);
        _pdfZoomTimer = null;
    }
    if (_activePdfDoc) {
        try { _activePdfDoc.destroy(); } catch (e) {}
        _activePdfDoc = null;
    }
    for (const entry of _pdfPageEntries) {
        if (entry.canvas) {
            entry.canvas.width = 0;
            entry.canvas.height = 0;
        }
    }
    _pdfPageEntries = [];

    const quizScreen = document.getElementById('quiz-screen');
    const pdfViewer = document.getElementById('live-pdf-viewer');
    const zoomBar = document.getElementById('live-pdf-zoom-bar');
    const pdfPages = document.getElementById('live-pdf-pages');
    const qTextEl = document.getElementById('question-text');
    const optsBox = document.getElementById('options-container');
    if (quizScreen) quizScreen.classList.remove('pdf-active');
    if (zoomBar) zoomBar.style.display = 'none';
    if (pdfViewer) pdfViewer.style.display = 'none';
    if (pdfPages) {
        pdfPages.style.width = '100%';
        pdfPages.innerHTML = '';
    }
    if (qTextEl) qTextEl.style.display = '';
    if (optsBox) optsBox.style.display = '';
}

async function renderLivePdf(data) {
    const mySeq = ++_pdfRenderSeq;
    _pdfZoomRenderGen++;
    if (_pdfZoomTimer) {
        clearTimeout(_pdfZoomTimer);
        _pdfZoomTimer = null;
    }
    if (_activePdfDoc) {
        try { _activePdfDoc.destroy(); } catch (e) {}
        _activePdfDoc = null;
    }
    for (const entry of _pdfPageEntries) {
        if (entry.canvas) {
            entry.canvas.width = 0;
            entry.canvas.height = 0;
        }
    }
    _pdfPageEntries = [];

    const { quizScreen, pdfViewer, zoomBar, pdfPages, pdfStatus } = ensurePdfViewerElements();
    const statusEl = document.getElementById('live-status');
    const progEl = document.getElementById('live-progress');
    const qTextEl = document.getElementById('question-text');
    const optsBox = document.getElementById('options-container');

    if (quizScreen) quizScreen.classList.add('pdf-active');
    if (qTextEl) qTextEl.style.display = 'none';
    if (optsBox) { optsBox.innerHTML = ''; optsBox.style.display = 'none'; }
    if (statusEl) statusEl.innerText = '📄 Live PDF Questions';
    if (progEl) progEl.innerText = 'Scroll / Pinch to Zoom';
    if (zoomBar) zoomBar.style.display = 'flex';
    applyPdfZoom(1);
    if (pdfViewer) {
        pdfViewer.style.display = 'block';
        pdfViewer.scrollTop = 0;
        pdfViewer.scrollLeft = 0;
    }
    if (pdfPages) {
        pdfPages.style.width = '100%';
        pdfPages.innerHTML = '';
    }
    if (pdfStatus) {
        pdfStatus.style.display = 'block';
        pdfStatus.innerText = 'Loading PDF pages...';
    }

    try {
        const targetScreen = data && data.screen === 2 ? 2 : 1;
        const res = await fetch(`/api/live/pdf?quizId=${encodeURIComponent(currentQuizId)}&screen=${targetScreen}&v=${encodeURIComponent(data.pdfVersion || Date.now())}`, {
            credentials: 'same-origin',
            headers: { 'Authorization': `Bearer ${liveToken}` }
        });
        if (!res.ok) {
            const errTxt = await res.text().catch(() => '');
            throw new Error(`HTTP ${res.status}${errTxt ? ': ' + errTxt : ''}`);
        }
        const arrayBuf = await res.arrayBuffer();
        if (mySeq !== _pdfRenderSeq) return;

        const pdfLib = window.pdfjsLib || window['pdfjs-dist/build/pdf'];
        if (!pdfLib) throw new Error('PDF.js library did not load');

        if (pdfLib.GlobalWorkerOptions && !pdfLib.GlobalWorkerOptions.workerSrc) {
            pdfLib.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
        }

        const loadingTask = pdfLib.getDocument({
            data: new Uint8Array(arrayBuf),
            isEvalSupported: false,
            useSystemFonts: true
        });
        const pdfDoc = await loadingTask.promise;
        if (mySeq !== _pdfRenderSeq) {
            try { pdfDoc.destroy(); } catch (e) {}
            return;
        }
        _activePdfDoc = pdfDoc;

        if (progEl) progEl.innerText = `${pdfDoc.numPages} Page${pdfDoc.numPages === 1 ? '' : 's'} (Pinch to Zoom)`;
        if (pdfStatus) pdfStatus.style.display = 'none';

        const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
        const rawWidth = (pdfViewer && pdfViewer.clientWidth > 120)
            ? (pdfViewer.clientWidth - 24)
            : Math.min((window.innerWidth || 600) - 48, 780);
        const targetWidth = Math.max(280, rawWidth);

        for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
            if (mySeq !== _pdfRenderSeq) return;
            const page = await pdfDoc.getPage(pageNum);
            const baseViewport = page.getViewport({ scale: 1 });
            const baseScale = computeSafePdfScale(baseViewport.width, baseViewport.height, targetWidth, dpr);
            const viewport = page.getViewport({ scale: baseScale });

            const canvas = document.createElement('canvas');
            canvas.width = Math.round(viewport.width);
            canvas.height = Math.round(viewport.height);
            canvas.style.cssText = 'width:100%;height:auto;display:block;margin:0 auto 12px auto;border-radius:4px;background:#ffffff;box-shadow:0 2px 8px rgba(15,23,42,0.15);';
            canvas.addEventListener('contextmenu', (e) => e.preventDefault());
            if (pdfPages) pdfPages.appendChild(canvas);

            const ctx = canvas.getContext('2d');
            await page.render({ canvasContext: ctx, viewport }).promise;

            _pdfPageEntries.push({
                pageNum,
                canvas,
                baseWidth: baseViewport.width,
                baseHeight: baseViewport.height,
                baseScale,
                renderedScale: baseScale
            });
        }

        if (_pdfZoom > 1.02) {
            scheduleSharpPdfRerender(80);
        }
    } catch (err) {
        if (mySeq !== _pdfRenderSeq) return;
        lastRenderedKey = '';
        if (pdfStatus) {
            pdfStatus.style.display = 'block';
            pdfStatus.innerText = 'Unable to load PDF (' + (err && err.message ? err.message : 'unknown error') + ').';
        }
    }
}

function renderQuestion(data) {
    const targetScreen = data && data.screen === 2 ? 2 : 1;
    const targetIndex = Number(data.currentIndex) || 0;

    document.getElementById('live-status').innerText = targetScreen === 2 ? "Live Broadcast • Screen 2" : "Live Broadcast";
    document.getElementById('live-progress').innerText = `Q: ${targetIndex + 1}/${data.total}`;

    const q = JSON.parse(xorDecipher(data.payload, data.key));
    document.getElementById('question-text').innerText = `Q${targetIndex + 1}. ${q.question}`;

    const optsBox = document.getElementById('options-container');
    optsBox.innerHTML = '';

    const hasAlreadyAnswered = data.savedAnswer !== null && data.savedAnswer !== undefined;

    q.options.forEach((opt, idx) => {
        const btn = document.createElement('button');
        btn.className = 'opt-btn';

        if (hasAlreadyAnswered && Number(data.savedAnswer) === idx) {
            btn.classList.add('selected');
        }
        if (hasAlreadyAnswered) {
            btn.disabled = true;
            btn.classList.add('locked');
        }

        btn.innerText = opt;
        btn.onclick = () => {
            document.querySelectorAll('.opt-btn').forEach(b => {
                b.disabled = true;
                b.classList.add('locked');
            });
            btn.classList.add('selected');

            if (latestRoomStateData) {
                if (targetScreen === 2 && latestRoomStateData.screen2) {
                    latestRoomStateData.screen2.savedAnswer = idx;
                } else if (targetScreen === 1) {
                    latestRoomStateData.savedAnswer = idx;
                }
            }

            fetch('/api/live/student/submit', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${liveToken}` },
                body: JSON.stringify({ index: targetIndex, answer: idx, screen: targetScreen })
            }).then(r => {
                if (r.status === 409) {
                    testActive = false;
                    sessionStorage.removeItem('live_student_session');
                    if (typeof window.stopStudentLiveKit === 'function') window.stopStudentLiveKit();
                    alert("You joined this room from another device or browser. This session has been disconnected.");
                    window.location.replace('/live-room');
                } else if (!r.ok) {
                    throw new Error('Submit failed');
                }
            }).catch(() => {
                if (latestRoomStateData) {
                    if (targetScreen === 2 && latestRoomStateData.screen2) {
                        latestRoomStateData.screen2.savedAnswer = null;
                    } else if (targetScreen === 1) {
                        latestRoomStateData.savedAnswer = null;
                    }
                }
                btn.classList.remove('selected');
                document.querySelectorAll('.opt-btn').forEach(b => {
                    b.disabled = false;
                    b.classList.remove('locked');
                });
                alert("Network connection unstable. Please tap your answer again.");
            });
        };
        optsBox.appendChild(btn);
    });
}

let _liveScorecardPdfBlobUrl = null;

function renderLiveMockResults(scorecard, breakdown, reportMeta = null) {
    const meta = (reportMeta && typeof reportMeta === 'object') ? reportMeta : {};
    const percentage = scorecard.total > 0 ? ((scorecard.correct / scorecard.total) * 100).toFixed(1) : '0.0';

    const esc = str => {
        const div = document.createElement('div');
        div.textContent = String(str === null || str === undefined ? '' : str);
        return div.innerHTML;
    };

    const fbFn = String((window.__PP_USER && window.__PP_USER.firstName) || localStorage.getItem('pp_fname') || '').trim();
    const fbLn = String((window.__PP_USER && window.__PP_USER.lastName) || localStorage.getItem('pp_lname') || '').trim();
    const fbFull = (fbLn && fbLn !== '.') ? `${fbFn} ${fbLn}`.trim() : fbFn;
    const rawStudentName = String(
        meta.studentName ||
        (scorecard && scorecard.studentName) ||
        fbFull ||
        (typeof getMyStudentName === 'function' ? getMyStudentName() : '')
    ).trim();
    const studentNameDisplay = rawStudentName
        .replace(/\s*\([^)]*·[a-f0-9]{3}\)\s*$/i, '')
        .replace(/\s+\.$/, '')
        .trim()
        .toUpperCase() || 'STUDENT';

    const studentEmailDisplay = String(
        meta.email ||
        (window.__PP_USER && window.__PP_USER.email) ||
        localStorage.getItem('pp_email') ||
        ''
    ).trim().toLowerCase();

    const roomNameDisplay = String(meta.roomName || currentQuizId || '').trim();
    const quizTitleDisplay = String(meta.quizTitle || currentActiveQuizFile || '').replace(/\.json$/i, '').trim();
    const endedDateText = new Date(meta.endedAt || Date.now()).toLocaleString('en-IN');

    const contextParts = [];
    if (roomNameDisplay) contextParts.push(`Room: ${esc(roomNameDisplay)}`);
    if (quizTitleDisplay) contextParts.push(esc(quizTitleDisplay));
    if (endedDateText) contextParts.push(esc(endedDateText));
    const contextLabelHtml = contextParts.join(' • ');

    let html = `
        <div id="pp-live-scorecard-report-root" style="max-width: 900px; margin: 0 auto; padding: 20px; font-family: sans-serif; background: #fff; color: #0f172a;">
            
            <!-- Print Header (Hidden on screen, visible on PDF — matches Admin PDF) -->
            <div class="print-only-header" style="display: none; text-align: center; margin-bottom: 25px;">
                <h1 style="color: #1e3a8a; margin: 0;">Pioneers Prep - Live Mock Report</h1>
                <p style="color: #64748b; margin-top: 5px;">Candidate Performance Breakdown</p>
            </div>

            <!-- Action Bar (Hidden on PDF) -->
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 22px; flex-wrap: wrap; gap: 10px;" class="no-print">
                <button id="btn-exit-dashboard" style="padding: 10px 18px; background: #e2e8f0; border: none; border-radius: 6px; cursor: pointer; font-weight: bold; color: #334155;">&larr; Exit Dashboard</button>
                <button id="btn-download-live-pdf" type="button" disabled style="padding: 10px 20px; background: #2563eb; color: white; border: none; border-radius: 6px; font-weight: bold; cursor: wait; opacity: 0.75; display: flex; align-items: center; gap: 8px; box-shadow: 0 4px 6px rgba(0,0,0,0.1);">
                    ⏳ Preparing PDF...
                </button>
            </div>

            <!-- Scorecard (Matches Admin PDF 1-to-1) -->
            <div data-pp-pdf-block="summary" style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 26px; text-align: center; margin-bottom: 30px; box-shadow: 0 4px 6px rgba(0,0,0,0.02);">
                <div style="font-size: 14px; font-weight: 700; color: #1e3a8a; margin-bottom: 4px;">${esc(studentNameDisplay)}${studentEmailDisplay ? ' • ' + esc(studentEmailDisplay) : ''}</div>
                ${contextLabelHtml ? `<div style="font-size: 13px; color: #64748b; margin-bottom: 14px;">${contextLabelHtml}</div>` : ''}
                <h2 style="margin: 0 0 10px 0; color: #334155;">Final Scorecard</h2>
                <h1 style="font-size: 54px; margin: 0; color: #2563eb; line-height: 1;">${percentage}%</h1>
                <p style="font-size: 18px; font-weight: 600; color: #0f172a; margin-top: 8px;">${scorecard.correct} / ${scorecard.total} Correct</p>
                
                <div style="display: flex; justify-content: center; gap: 15px; margin-top: 20px; flex-wrap: wrap;">
                    <span style="background: #dcfce7; color: #166534; padding: 8px 16px; border-radius: 20px; font-weight: bold; font-size: 15px;">✅ Correct: ${scorecard.correct}</span>
                    <span style="background: #fee2e2; color: #991b1b; padding: 8px 16px; border-radius: 20px; font-weight: bold; font-size: 15px;">❌ Incorrect: ${scorecard.incorrect}</span>
                    <span style="background: #fef9c3; color: #854d0e; padding: 8px 16px; border-radius: 20px; font-weight: bold; font-size: 15px;">⚠️ Skipped: ${scorecard.skipped}</span>
                </div>
            </div>

            <h3 style="color: #1e293b; border-bottom: 2px solid #e2e8f0; padding-bottom: 12px; margin-bottom: 0;">Detailed Question Breakdown</h3>
            
            <div style="overflow-x: auto;">
                <table style="width: 100%; border-collapse: collapse; margin-top: 15px; font-size: 14px; text-align: left; color: #0f172a;">
                    <tr style="background: #1e293b; color: white;">
                        <th style="padding: 14px; border-radius: 6px 0 0 0; width: 5%; color: white;">#</th>
                        <th style="padding: 14px; width: 45%; color: white;">Question</th>
                        <th style="padding: 14px; width: 20%; color: white;">Your Answer</th>
                        <th style="padding: 14px; width: 20%; color: white;">Correct Answer</th>
                        <th style="padding: 14px; border-radius: 0 6px 0 0; width: 10%; text-align: center; color: white;">Status</th>
                    </tr>
    `;

    breakdown.forEach(item => {
        const isNotAsked = item.status === 'Not Asked';
        let statusColor = item.status === 'Correct' ? '#10b981' : (item.status === 'Incorrect' ? '#ef4444' : (isNotAsked ? '#64748b' : '#eab308'));
        let statusBg = item.status === 'Correct' ? '#dcfce7' : (item.status === 'Incorrect' ? '#fee2e2' : (isNotAsked ? '#f1f5f9' : '#fef9c3'));
        let selColor = item.status === 'Correct' ? '#15803d' : (item.status === 'Incorrect' ? '#991b1b' : '#64748b');
        const expText = (item.explanation || item.exp || item.solution || '').trim();

        html += `
                <tr style="border-bottom: 1px solid #e2e8f0;">
                    <td style="padding: 16px; vertical-align: top; font-weight: bold; color: #475569;">${item.qNum}</td>
                    <td style="padding: 16px; vertical-align: top;">
                        <div style="color: #1e293b; font-weight: 500; font-size: 15px;">${esc(item.question)}</div>
                        ${expText ? `<div style="margin-top: 10px; font-size: 13px; color: #15803d; background: #f0fdf4; padding: 10px; border-radius: 6px; border-left: 4px solid #16a34a;"><strong>Explanation:</strong> ${esc(expText)}</div>` : ''}
                    </td>
                    <td style="padding: 16px; vertical-align: top; color: ${selColor}; font-weight: ${(item.status === 'Skipped' || isNotAsked) ? 'normal' : '600'};">${esc(item.selectedText)}</td>
                    <td style="padding: 16px; vertical-align: top; color: #15803d; font-weight: 600;">${esc(item.correctText)}</td>
                    <td style="padding: 16px; vertical-align: top; text-align: center;">
                        <span style="background: ${statusBg}; color: ${statusColor}; padding: 6px 10px; border-radius: 6px; font-weight: bold; font-size: 12px; border: 1px solid ${statusColor}40;">${esc(item.status)}</span>
                    </td>
                </tr>
        `;
    });

    html += `
                </table>
            </div>
        </div>
    `;

    const quizScreen = document.getElementById('quiz-screen');
    const resultScreen = document.createElement('div');
    resultScreen.id = 'result-screen';
    resultScreen.innerHTML = html;

    quizScreen.replaceWith(resultScreen);

    document.getElementById('btn-exit-dashboard').addEventListener('click', () => {
        window.location.href = '/';
    });

    const dlBtn = document.getElementById('btn-download-live-pdf');
    const reportRoot = document.getElementById('pp-live-scorecard-report-root');

    if (dlBtn && reportRoot) {
        if (_liveScorecardPdfBlobUrl) {
            try { URL.revokeObjectURL(_liveScorecardPdfBlobUrl); } catch (e) {}
            _liveScorecardPdfBlobUrl = null;
        }

        const safeFileStudent = studentNameDisplay.replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'Student';
        const safeFileQuiz = String(quizTitleDisplay || meta.quizFile || currentActiveQuizFile || currentQuizId || 'LiveTest')
            .replace(/\.json$/i, '')
            .replace(/[^a-z0-9]+/gi, '_')
            .replace(/^_+|_+$/g, '')
            .slice(0, 40) || 'LiveTest';
        const fileBaseName = `PioneersPrep_${safeFileStudent}_${safeFileQuiz}`;
        let readyFileName = `${fileBaseName}.pdf`;

        const triggerDownload = () => {
            if (!_liveScorecardPdfBlobUrl) return;
            const a = document.createElement('a');
            a.href = _liveScorecardPdfBlobUrl;
            a.download = readyFileName;
            document.body.appendChild(a);
            a.click();
            a.remove();
        };

        const prepareLivePdf = (autoDownloadAfter) => {
            if (typeof window.__ppBuildScorecardPdf !== 'function') {
                dlBtn.disabled = false;
                dlBtn.style.cursor = 'pointer';
                dlBtn.style.opacity = '1';
                dlBtn.textContent = '⬇️ Download PDF';
                if (autoDownloadAfter) {
                    alert('PDF generator is still loading. Please tap Download PDF again in a moment.');
                }
                return;
            }

            dlBtn.disabled = true;
            dlBtn.style.cursor = 'wait';
            dlBtn.style.opacity = '0.75';
            dlBtn.textContent = '⏳ Preparing PDF...';

            window.__ppBuildScorecardPdf(reportRoot, fileBaseName, meta.studentId || (scorecard && scorecard.studentId))
                .then(pdfResult => {
                    _liveScorecardPdfBlobUrl = URL.createObjectURL(pdfResult.blob);
                    readyFileName = pdfResult.fileName;
                    dlBtn.disabled = false;
                    dlBtn.style.cursor = 'pointer';
                    dlBtn.style.opacity = '1';
                    dlBtn.style.background = '#059669';
                    dlBtn.textContent = '⬇️ Download PDF';
                    if (autoDownloadAfter) triggerDownload();
                })
                .catch(() => {
                    dlBtn.disabled = false;
                    dlBtn.style.cursor = 'pointer';
                    dlBtn.style.opacity = '1';
                    dlBtn.style.background = '#2563eb';
                    dlBtn.textContent = '⬇️ Download PDF';
                    if (autoDownloadAfter) {
                        alert('Could not generate PDF. Please check your connection and tap Download PDF again.');
                    }
                });
        };

        dlBtn.addEventListener('click', () => {
            if (_liveScorecardPdfBlobUrl) {
                triggerDownload();
            } else {
                prepareLivePdf(true);
            }
        });

        setTimeout(() => prepareLivePdf(false), 180);
    }
}

function triggerCelebration() {
    if (typeof confetti !== 'function') return;
    const duration = 3000;
    const animationEnd = Date.now() + duration;
    const defaults = { startVelocity: 30, spread: 360, ticks: 60, zIndex: 9999 };

    const interval = setInterval(function() {
        const timeLeft = animationEnd - Date.now();
        if (timeLeft <= 0) return clearInterval(interval);
        const particleCount = 50 * (timeLeft / duration);
        confetti(Object.assign({}, defaults, { particleCount, origin: { x: Math.random() * 0.2 + 0.1, y: Math.random() - 0.2 } }));
        confetti(Object.assign({}, defaults, { particleCount, origin: { x: Math.random() * 0.2 + 0.7, y: Math.random() - 0.2 } }));
    }, 250);
}