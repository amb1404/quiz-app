// src/routes/live.js
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AccessToken, RoomServiceClient } = require('livekit-server-sdk');

const {
    ROOT_DIR,
    SECRET,
    AUTH_COOKIE_NAME
} = require('../config');

const {
    stateStore,
    updateBoardSecurely,
    getClientIp
} = require('../services/stateStore');

const { logSecurityEvent } = require('../services/securityLogger');
const {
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
} = require('../services/cfSfu');

let cachedLivekitRoomService = null;
function getLivekitRoomService() {
    const apiKey = (process.env.LIVEKIT_API_KEY || '').trim();
    const apiSecret = (process.env.LIVEKIT_API_SECRET || '').trim();
    if (!apiKey || !apiSecret) return null;

    const rawUrl = (process.env.LIVEKIT_URL || process.env.LIVEKIT_WS_URL || 'https://pioneers-prep-efmg740j.livekit.cloud').trim();
    const httpHost = rawUrl
        .replace(/^wss:\/\//i, 'https://')
        .replace(/^ws:\/\//i, 'http://')
        .replace(/:443(\/|$)/, '$1')
        .replace(/\/+$/, '');

    if (!cachedLivekitRoomService || cachedLivekitRoomService._ppHost !== httpHost) {
        const client = new RoomServiceClient(httpHost, apiKey, apiSecret);
        client._ppHost = httpHost;
        cachedLivekitRoomService = client;
    }
    return cachedLivekitRoomService;
}

async function enforceLivekitModeration(cleanId, targetName, action) {
    const result = { enforced: false, participantsMatched: 0, tracksMuted: 0 };
    const sfu = getLivekitRoomService();
    if (!sfu) return result;

    try {
        const participants = await sfu.listParticipants(cleanId);
        if (!Array.isArray(participants) || participants.length === 0) return result;

        const targetLower = String(targetName || '').trim().toLowerCase();
        const stripHexSuffix = (id) => String(id || '').replace(/_[a-f0-9]{4}$/i, '').trim().toLowerCase();

        const matched = participants.filter((p) => {
            const pid = String(p?.identity || '').trim();
            if (!pid || pid.toLowerCase() === 'admin') return false;
            return pid.toLowerCase() === targetLower || stripHexSuffix(pid) === targetLower;
        });

        result.participantsMatched = matched.length;
        for (const p of matched) {
            if (action === 'kick') {
                await sfu.removeParticipant(cleanId, p.identity);
                result.enforced = true;
            } else if (action === 'mute') {
                await sfu.updateParticipant(cleanId, p.identity, undefined, {
                    canPublish: false,
                    canPublishData: false,
                    canSubscribe: true
                });
                const tracks = Array.isArray(p.tracks) ? p.tracks : [];
                for (const t of tracks) {
                    if (t && t.sid && !t.muted) {
                        await sfu.mutePublishedTrack(cleanId, p.identity, t.sid, true);
                        result.tracksMuted++;
                    }
                }
                result.enforced = true;
            } else if (action === 'unmute') {
                await sfu.updateParticipant(cleanId, p.identity, undefined, {
                    canPublish: true,
                    canPublishData: true,
                    canSubscribe: true
                });
                result.enforced = true;
            }
        }
    } catch (err) {
        console.warn(`[LiveKit SFU Moderation] ${action} failed for ${cleanId}:`, err?.message || err);
    }
    return result;
}

const {
    safeCompareHex,
    parseCookieFromString,
    extractAuthToken,
    syncAuthCookieIfNeeded,
    verifyAdminSessionCookieFromHeader,
    verifyAuthToken,
    checkRamVelocity,
    requireAdminAuth,
    validateRoomId,
    validateScreenNumber,
    validateNonNegativeInt,
    validateStudentName
} = require('../middleware/security');

const {
    getAllJsonFiles,
    getAllPdfFiles
} = require('../services/storage');

const { xorCipher } = require('../services/quizEngine');

// ============================================================================
// 1. LIVE ROOM HELPERS, SCORECARDS & PERMANENT REPORT ARCHIVE
// ============================================================================
const activeLiveRooms = new Map(); // Tracks active rooms for 1-click student joining

function getLiveMockContent(rawId) {
    if (!rawId) return null;
    const cleanId = path.basename(String(rawId)).trim().replace('.json', '');
    const liveDir = path.join(ROOT_DIR, 'livemock');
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
    const liveDir = path.resolve(ROOT_DIR, 'livemock');
    if (!fs.existsSync(liveDir)) return null;
    const allPdfs = getAllPdfFiles(liveDir);
    const exactMatch = allPdfs.find(fp => path.relative(liveDir, fp).replace(/\\/g, '/').toLowerCase() === normalized.toLowerCase());
    if (exactMatch) return exactMatch;
    const base = path.basename(normalized).toLowerCase();
    return allPdfs.find(fp => path.basename(fp).toLowerCase() === base) || null;
}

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

const LIVE_REPORTS_INDEX_KEY = 'live:reports:index:v1';
const LIVE_REPORTS_FILE_PATH = path.join(ROOT_DIR, 'live_reports_db.json');
let liveReportsWriteQueue = Promise.resolve();

function isLiveQuestionNonMcq(q) {
    if (!q || typeof q !== 'object') return false;
    const t = String(q.type || '').trim().toLowerCase();
    if (t && t !== 'mcq') return true;
    if (!t && (!Array.isArray(q.options) || q.options.length === 0)) return true;
    return false;
}

function extractStudentExplanation(q) {
    if (!q || typeof q !== 'object') return '';
    if (q.explanation && typeof q.explanation === 'object') {
        return String(q.explanation.student || q.explanation.short || q.explanation.brief || '').trim();
    }
    let rawExp = q.studentExplanation || q.student_explanation || q.shortExplanation || q.short_explanation ||
        q.explanation || q.Explanation || q.exp || q.solution || q.Solution || q.rationale || q.reason || q.details || q.desc || q.note || '';
    if (!rawExp) {
        const expKey = Object.keys(q).find(k => !/^admin/i.test(k.trim()) && /^(exp|sol|rat|reas|desc|note)/i.test(k.trim()));
        if (expKey) rawExp = q[expKey];
    }
    return typeof rawExp === 'string' ? rawExp.trim() : '';
}

function extractAdminExplanation(q) {
    if (!q || typeof q !== 'object') return '';
    if (q.explanation && typeof q.explanation === 'object') {
        const nested = q.explanation.admin || q.explanation.detailed || q.explanation.teacher || '';
        if (nested) return String(nested).trim();
    }
    const rawAdmin = q.adminExplanation || q.admin_explanation || q.detailedExplanation || q.detailed_explanation || q.teacherNote || q.teacher_note || '';
    return typeof rawAdmin === 'string' ? rawAdmin.trim() : '';
}

function collectConductedQuestionIndices(board, ansField = 'answers') {
    const conducted = new Set();
    if (!board || typeof board !== 'object') return conducted;
    for (const rec of Object.values(board)) {
        if (!rec || typeof rec !== 'object') continue;
        const ansMap = rec[ansField];
        if (!ansMap || typeof ansMap !== 'object') continue;
        for (const [k, entry] of Object.entries(ansMap)) {
            const idx = Number(k);
            if (!Number.isInteger(idx) || idx < 0 || !entry || typeof entry !== 'object') continue;
            const hasMcqAns = entry.answer !== undefined && entry.answer !== null;
            const hasManualScore =
                entry.manualScore !== undefined &&
                entry.manualScore !== null &&
                entry.manualScore !== '' &&
                Number.isFinite(Number(entry.manualScore));
            if (hasMcqAns || hasManualScore) {
                conducted.add(idx);
            }
        }
    }
    return conducted;
}

function buildLiveStudentScorecard(realQuestions, studentAnswers, conductedIndices = null) {
    let correct = 0;
    let incorrect = 0;
    let skipped = 0;
    let countedTotal = 0;
    const breakdown = [];
    const filterByConducted = conductedIndices instanceof Set;

    realQuestions.forEach((q, idx) => {
        const ansObj = studentAnswers
            ? (studentAnswers[idx] !== undefined ? studentAnswers[idx] : studentAnswers[String(idx)])
            : undefined;
        const isNonMcq = isLiveQuestionNonMcq(q);

        const hasManualScore = Boolean(
            isNonMcq &&
            ansObj &&
            ansObj.manualScore !== undefined &&
            ansObj.manualScore !== null &&
            ansObj.manualScore !== '' &&
            Number.isFinite(Number(ansObj.manualScore))
        );
        const hasMcqAttempt = Boolean(
            !isNonMcq &&
            ansObj !== undefined &&
            ansObj !== null &&
            ansObj.answer !== undefined &&
            ansObj.answer !== null
        );
        const hasStudentAttempt = isNonMcq ? hasManualScore : hasMcqAttempt;
        const isConducted = !filterByConducted || conductedIndices.has(idx) || hasStudentAttempt;

        let status = isConducted ? 'Skipped' : 'Not Asked';
        let selectedText = isConducted ? 'Skipped' : 'Not Asked';
        let correctText = isNonMcq
            ? String(q.answer_text || q.model_answer || q.correct_answer || 'Oral / Manual Evaluation (1 Mark)')
            : (q.options?.[q.answer] !== undefined ? q.options[q.answer] : 'N/A');

        if (isConducted) {
            countedTotal++;
            if (isNonMcq) {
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
                const studentOptIdx = hasMcqAttempt ? Number(ansObj.answer) : null;
                if (hasMcqAttempt) {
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
        }

        let explanationText = '';
        if (typeof extractStudentExplanation === 'function') {
            explanationText = extractStudentExplanation(q);
        } else {
            let rawExp = q.explanation || q.Explanation || q.exp || q.solution || q.Solution || q.rationale || q.reason || q.details || q.desc || q.note || '';
            if (!rawExp && q && typeof q === 'object') {
                const expKey = Object.keys(q).find(k => !/^admin/i.test(k.trim()) && /^(exp|sol|rat|reas|desc|note)/i.test(k.trim()));
                if (expKey) rawExp = q[expKey];
            }
            explanationText = String(rawExp || '').trim();
        }

        breakdown.push({
            qNum: idx + 1,
            question: q.question || 'N/A',
            selectedText,
            correctText,
            status,
            explanation: explanationText
        });
    });

    return {
        scorecard: {
            correct,
            incorrect,
            skipped,
            total: countedTotal
        },
        breakdown
    };
}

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
            const conductedIndices = collectConductedQuestionIndices(board, ansField);

            for (const [studentName, studentRecord] of studentEntries) {
                const { scorecard, breakdown } = buildLiveStudentScorecard(realQuestions, studentRecord[ansField] || {}, conductedIndices);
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

const joinRequestQueues = new Map();

async function getJoinRequestsData(cleanId) {
    try {
        const raw = await stateStore.get(`live:requests:${cleanId}`);
        if (raw) {
            const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            return {
                pending: (parsed && parsed.pending && typeof parsed.pending === 'object') ? parsed.pending : {},
                decisions: (parsed && parsed.decisions && typeof parsed.decisions === 'object') ? parsed.decisions : {}
            };
        }
    } catch {}
    return { pending: {}, decisions: {} };
}

function updateJoinRequestsSecurely(cleanId, updateFn) {
    const prev = joinRequestQueues.get(cleanId) || Promise.resolve();
    let resultData = null;
    const next = prev.catch(() => {}).then(async () => {
        const current = await getJoinRequestsData(cleanId);
        const updated = await updateFn(current);
        if (updated) {
            await stateStore.set(`live:requests:${cleanId}`, updated, 60 * 60 * 8);
            resultData = updated;
        } else {
            resultData = current;
        }
        return resultData;
    });
    joinRequestQueues.set(cleanId, next.catch(() => {}));
    return next;
}

function formatPendingJoinRequestsList(reqData) {
    const pending = (reqData && reqData.pending && typeof reqData.pending === 'object') ? reqData.pending : {};
    return Object.values(pending)
        .filter(item => item && item.email)
        .sort((a, b) => (Number(a.requestedAt) || 0) - (Number(b.requestedAt) || 0))
        .map(item => ({
            email: item.email,
            fullName: item.fullName || item.studentName || item.email,
            requestedAt: Number(item.requestedAt) || Date.now()
        }));
}

// ============================================================================
// 2. LIVE ROOM & SFU HTTP ROUTES
// ============================================================================
function registerLiveRoutes(app, liveSocket) {
    const {
        io,
        liveStudentSockets,
        liveDisconnectTimers,
        liveHiddenTimers,
        liveBackgroundedStudents,
        liveStudentLastSeen,
        clearHiddenRosterTimer,
        scheduleHiddenRosterRemoval,
        emitRoomStateToAll,
        emitAdminBoard
    } = liveSocket;

    // Automatically list all available Live Mock Question Sets (JSON + PDF) for the Admin Dropdown
    app.get('/api/live/list', requireAdminAuth, (req, res) => {
        try {
            const liveDir = path.join(ROOT_DIR, 'livemock');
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
                    rooms.push({
                        id: info.id,
                        name: info.name,
                        lastSeen: info.lastSeen || info.createdAt || 0,
                        locked: Boolean(info.locked)
                    });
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

    // Step 5: Admin Mute / Unmute / Remove (Kick) Student Control (Server-Side SFU + Socket.IO Enforced)
    app.post('/api/live/admin/moderate-student', async (req, res) => {
        try {
            const { quizId, studentName, action } = req.body;

            const cleanId = path.basename(String(quizId || '')).trim();
            const targetName = String(studentName || '').trim();
            if (!cleanId || !targetName) return res.status(400).json({ error: 'Missing room or student name.' });

            let kickedEmail = '';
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
                    kickedEmail = String(board[targetName].email || '').trim().toLowerCase();
                }
                return board;
            });

            if (action === 'kick' && kickedEmail) {
                await updateJoinRequestsSecurely(cleanId, (reqData) => {
                    delete reqData.pending[kickedEmail];
                    delete reqData.decisions[kickedEmail];
                    return reqData;
                });
            }

            // 1. Authoritative SFU enforcement (Cloudflare Realtime SFU when configured, else LiveKit)
            const sfuResult = isCfSfuConfigured()
                ? await enforceCfSfuModeration(io, cleanId, targetName, action)
                : await enforceLivekitModeration(cleanId, targetName, action);

            // 2. Notify room and forcibly sever kicked student sockets server-side
            io.to(cleanId).emit('student-moderated', { studentName: targetName, action });
            if (action === 'kick') {
                const presenceKey = `${cleanId}:::${targetName}`;
                clearHiddenRosterTimer(presenceKey);
                liveBackgroundedStudents.delete(presenceKey);
                if (liveDisconnectTimers.has(presenceKey)) {
                    clearTimeout(liveDisconnectTimers.get(presenceKey));
                    liveDisconnectTimers.delete(presenceKey);
                }
                const sockSet = liveStudentSockets.get(presenceKey);
                if (sockSet && sockSet.size > 0) {
                    for (const sid of sockSet) {
                        const sObj = io.sockets.sockets.get(sid);
                        if (sObj) {
                            sObj.emit('student-moderated', { studentName: targetName, action: 'kick' });
                            sObj.leave(cleanId);
                            sObj.quizId = null;
                            sObj.studentName = null;
                            sObj.sessionId = null;
                        }
                    }
                    sockSet.clear();
                    liveStudentSockets.delete(presenceKey);
                }
            }

            await emitAdminBoard(cleanId);
            logSecurityEvent({
                event: 'LIVE_STUDENT_MODERATED',
                severity: action === 'kick' ? 'warn' : 'info',
                req,
                actor: 'admin',
                details: {
                    room: cleanId,
                    studentName: targetName,
                    action,
                    sfuEnforced: sfuResult.enforced,
                    tracksMuted: sfuResult.tracksMuted ?? sfuResult.closedTracks ?? 0
                }
            });

            res.json({ success: true, studentName: targetName, action, sfuEnforced: sfuResult.enforced });
        } catch (err) {
            res.status(500).json({ error: 'Failed to moderate student.' });
        }
    });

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
                    lastSeen: Date.now(),
                    locked: Boolean(existingState.locked)
                });
                await syncActiveRoomsToRedis();
                await emitAdminBoard(cleanId);
                return res.json({
                    success: true,
                    resumed: true,
                    quizId: cleanId,
                    roomName: existingState.roomName || rawRoomName,
                    locked: Boolean(existingState.locked),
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
                locked: false,
                activeQuizFile,
                broadcastMode: 'question',
                title: displayTitle,
                totalQuestions,
                questionStartTime: Date.now()
            };

            await stateStore.set(`live:state:${cleanId}`, roomState, 60 * 60 * 8);
            await stateStore.set(`live:admin_seen:${cleanId}`, Date.now(), 60 * 60 * 8);
            await stateStore.del(`live:board:${cleanId}`);
            await stateStore.del(`live:requests:${cleanId}`);

            await loadActiveRoomsFromRedis();
            activeLiveRooms.set(cleanId, {
                id: cleanId,
                name: rawRoomName,
                createdAt: Date.now(),
                lastSeen: Date.now(),
                locked: false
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
                lastSeen: Date.now(),
                locked: Boolean(state.locked)
            });
            await syncActiveRoomsToRedis();
            await emitAdminBoard(cleanId);

            res.json({
                success: true,
                quizId: cleanId,
                roomName: state.roomName || cleanId,
                locked: Boolean(state.locked),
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
                const liveDir = path.resolve(ROOT_DIR, 'livemock');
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
                state.endedAt = new Date().toISOString();
                await stateStore.set(`live:state:${cleanId}`, state, 60 * 60 * 8);
            }

            await loadActiveRoomsFromRedis();
            activeLiveRooms.delete(cleanId);
            await syncActiveRoomsToRedis();
            await stateStore.del(`live:otp:${cleanId}`);
            await clearCfRoomState(cleanId);
            await stateStore.del(`live:requests:${cleanId}`);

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

    // Shared helper: Admit verified student into room board, replace stale tabs, and mint signed LIVE token
    async function issueLiveStudentJoinToken(cleanId, authCheck) {
        const fName = String(authCheck.firstName || '').trim().toUpperCase();
        const lName = String(authCheck.lastName || '').trim().toUpperCase();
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

        return { token: `${tokenData}|||${signature}`, studentName };
    }

    // Admin: Lock or Unlock a Live Room
    app.post('/api/live/admin/lock', async (req, res) => {
        try {
            const cleanId = validateRoomId(req.body?.quizId);
            if (!cleanId) return res.status(400).json({ success: false, error: 'Invalid room ID.' });

            const stateStr = await stateStore.get(`live:state:${cleanId}`);
            const state = stateStr ? (typeof stateStr === 'string' ? JSON.parse(stateStr) : stateStr) : null;
            if (!state || state.status !== 'active') {
                return res.status(400).json({ success: false, error: 'Room is not active.' });
            }

            const nextLocked = Boolean(req.body?.locked);
            state.locked = nextLocked;
            await stateStore.set(`live:state:${cleanId}`, state, 60 * 60 * 8);

            await loadActiveRoomsFromRedis();
            const existingInfo = activeLiveRooms.get(cleanId);
            activeLiveRooms.set(cleanId, {
                id: cleanId,
                name: state.roomName || existingInfo?.name || cleanId,
                createdAt: existingInfo?.createdAt || Date.now(),
                lastSeen: Date.now(),
                locked: nextLocked
            });
            await syncActiveRoomsToRedis();

            // When unlocking, clear waiting-room pending queue (waiting students auto-enter on next poll)
            if (!nextLocked) {
                await updateJoinRequestsSecurely(cleanId, (data) => {
                    data.pending = {};
                    return data;
                });
            }

            await emitAdminBoard(cleanId);
            logSecurityEvent({
                event: nextLocked ? 'LIVE_ROOM_LOCKED' : 'LIVE_ROOM_UNLOCKED',
                severity: 'info',
                req,
                actor: 'admin',
                details: { room: cleanId, locked: nextLocked }
            });

            res.setHeader('Cache-Control', 'no-store');
            return res.json({ success: true, locked: nextLocked });
        } catch (err) {
            return res.status(500).json({ success: false, error: 'Failed to update room lock status.' });
        }
    });

    // Admin: Fetch Lock State & Pending Join Requests for a Locked Room
    app.post('/api/live/admin/join-requests', async (req, res) => {
        try {
            const cleanId = validateRoomId(req.body?.quizId);
            if (!cleanId) return res.status(400).json({ success: false, error: 'Invalid room ID.' });

            const stateStr = await stateStore.get(`live:state:${cleanId}`);
            const state = stateStr ? (typeof stateStr === 'string' ? JSON.parse(stateStr) : stateStr) : null;
            if (!state || state.status !== 'active') {
                return res.json({ success: true, active: false, locked: false, requests: [] });
            }

            const reqData = await getJoinRequestsData(cleanId);
            res.setHeader('Cache-Control', 'no-store');
            return res.json({
                success: true,
                active: true,
                locked: Boolean(state.locked),
                requests: formatPendingJoinRequestsList(reqData)
            });
        } catch (err) {
            return res.status(500).json({ success: false, error: 'Failed to load join requests.' });
        }
    });

    // Admin: Manually Admit or Decline Pending Join Request(s)
    app.post('/api/live/admin/admit-request', async (req, res) => {
        try {
            const cleanId = validateRoomId(req.body?.quizId);
            if (!cleanId) return res.status(400).json({ success: false, error: 'Invalid room ID.' });

            const action = String(req.body?.action || '').trim().toLowerCase();
            if (!['admit', 'deny', 'admit_all'].includes(action)) {
                return res.status(400).json({ success: false, error: 'Invalid action.' });
            }

            const targetEmail = String(req.body?.email || '').trim().toLowerCase();
            if (action !== 'admit_all' && (!targetEmail || !targetEmail.includes('@'))) {
                return res.status(400).json({ success: false, error: 'Valid student email is required.' });
            }

            const stateStr = await stateStore.get(`live:state:${cleanId}`);
            const state = stateStr ? (typeof stateStr === 'string' ? JSON.parse(stateStr) : stateStr) : null;
            if (!state || state.status !== 'active') {
                return res.status(400).json({ success: false, error: 'Room is not active.' });
            }

            let affectedCount = 0;
            const updatedData = await updateJoinRequestsSecurely(cleanId, (data) => {
                const now = Date.now();
                if (action === 'admit_all') {
                    for (const [em] of Object.entries(data.pending)) {
                        data.decisions[em] = { status: 'admitted', decidedAt: now };
                        affectedCount++;
                    }
                    data.pending = {};
                } else {
                    delete data.pending[targetEmail];
                    data.decisions[targetEmail] = {
                        status: action === 'admit' ? 'admitted' : 'denied',
                        decidedAt: now
                    };
                    affectedCount = 1;
                }
                return data;
            });

            logSecurityEvent({
                event: 'LIVE_JOIN_REQUEST_DECIDED',
                severity: 'info',
                req,
                actor: 'admin',
                details: { room: cleanId, action, targetEmail: action === 'admit_all' ? 'ALL' : targetEmail, affectedCount }
            });

            res.setHeader('Cache-Control', 'no-store');
            return res.json({
                success: true,
                locked: Boolean(state.locked),
                requests: formatPendingJoinRequestsList(updatedData)
            });
        } catch (err) {
            return res.status(500).json({ success: false, error: 'Failed to process join request.' });
        }
    });

    // Student Join Room Verification (Enforces Room Lock + Waiting Room Approval)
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

            const fName = String(authCheck.firstName || '').trim().toUpperCase();
            const lName = String(authCheck.lastName || '').trim().toUpperCase();
            const cleanEmail = String(authCheck.email || '').trim().toLowerCase();
            const fullName = (lName && lName !== '.') ? `${fName} ${lName}`.trim() : (fName || 'STUDENT');

            if (state.locked) {
                const reqData = await getJoinRequestsData(cleanId);
                const decision = reqData.decisions[cleanEmail];
                const isExplicitlyAdmitted = Boolean(decision && decision.status === 'admitted');

                if (!isExplicitlyAdmitted) {
                    if (!checkRamVelocity(cleanEmail || getClientIp(req), `live_join_req:${cleanId}`, 12, 60 * 1000)) {
                        return res.status(429).json({ error: 'Too many join requests. Please wait a moment.' });
                    }
                    if (decision && decision.status === 'denied' && (Date.now() - (Number(decision.decidedAt) || 0)) < 10000) {
                        return res.status(403).json({
                            success: false,
                            denied: true,
                            error: 'Your join request was declined by the instructor. Please wait a few seconds before trying again.'
                        });
                    }

                    const studentName = formatLiveStudentIdentity(fName, lName, cleanEmail);
                    await updateJoinRequestsSecurely(cleanId, (data) => {
                        if (data.decisions[cleanEmail]?.status === 'denied') {
                            delete data.decisions[cleanEmail];
                        }
                        if (!data.pending[cleanEmail]) {
                            data.pending[cleanEmail] = {
                                email: cleanEmail,
                                fullName,
                                firstName: fName,
                                lastName: lName,
                                studentName,
                                requestedAt: Date.now()
                            };
                        } else {
                            data.pending[cleanEmail].fullName = fullName;
                            data.pending[cleanEmail].studentName = studentName;
                        }
                        return data;
                    });

                    await emitAdminBoard(cleanId);
                    logSecurityEvent({
                        event: 'LIVE_LOCKED_ROOM_JOIN_REQUEST',
                        severity: 'info',
                        req,
                        actor: cleanEmail,
                        details: { room: cleanId, fullName }
                    });

                    res.setHeader('Cache-Control', 'no-store');
                    return res.json({
                        success: false,
                        pendingApproval: true,
                        locked: true,
                        roomName: state.roomName || cleanId,
                        message: 'This room is locked. Your join request has been sent to the instructor.'
                    });
                }
            }

            const { token: liveRoomToken, studentName } = await issueLiveStudentJoinToken(cleanId, authCheck);
            res.json({ success: true, token: liveRoomToken, studentName });
        } catch (err) {
            res.status(500).json({ error: 'Failed to join room.' });
        }
    });

    // Student Poll: Check Waiting-Room Admission Status for a Locked Room
    app.post('/api/live/student/join-status', async (req, res) => {
        try {
            const token = extractAuthToken(req);
            const authCheck = await verifyAuthToken(token, null, false);
            if (!authCheck.valid) return res.status(401).json({ error: 'Unauthorized. Please sign in globally first.' });

            const cleanId = validateRoomId(req.body?.quizId);
            if (!cleanId) return res.status(400).json({ error: 'Invalid room ID.' });

            const cleanEmail = String(authCheck.email || '').trim().toLowerCase();
            if (!checkRamVelocity(cleanEmail || getClientIp(req), 'live_join_status', 60, 60 * 1000)) {
                return res.status(429).json({ error: 'Too many status checks.' });
            }

            const stateStr = await stateStore.get(`live:state:${cleanId}`);
            const state = stateStr ? (typeof stateStr === 'string' ? JSON.parse(stateStr) : stateStr) : null;
            if (!state || state.status !== 'active') {
                return res.json({ success: true, status: 'ended' });
            }

            const reqData = await getJoinRequestsData(cleanId);
            const decision = reqData.decisions[cleanEmail];

            if (!state.locked || (decision && decision.status === 'admitted')) {
                const { token: liveRoomToken, studentName } = await issueLiveStudentJoinToken(cleanId, authCheck);
                res.setHeader('Cache-Control', 'no-store');
                return res.json({
                    success: true,
                    status: 'admitted',
                    token: liveRoomToken,
                    studentName
                });
            }

            if (decision && decision.status === 'denied') {
                res.setHeader('Cache-Control', 'no-store');
                return res.json({ success: true, status: 'denied' });
            }

            if (reqData.pending[cleanEmail]) {
                res.setHeader('Cache-Control', 'no-store');
                return res.json({ success: true, status: 'pending', roomName: state.roomName || cleanId });
            }

            res.setHeader('Cache-Control', 'no-store');
            return res.json({ success: true, status: 'none' });
        } catch (err) {
            return res.status(500).json({ error: 'Failed to check join status.' });
        }
    });

    // Student: Cancel Pending Waiting-Room Join Request
    app.post('/api/live/student/cancel-join', async (req, res) => {
        try {
            const token = extractAuthToken(req);
            const authCheck = await verifyAuthToken(token, null, false);
            if (!authCheck.valid) return res.status(401).json({ error: 'Unauthorized.' });

            const cleanId = validateRoomId(req.body?.quizId);
            if (!cleanId) return res.status(400).json({ error: 'Invalid room ID.' });

            const cleanEmail = String(authCheck.email || '').trim().toLowerCase();
            let removed = false;
            await updateJoinRequestsSecurely(cleanId, (data) => {
                if (data.pending[cleanEmail]) {
                    delete data.pending[cleanEmail];
                    removed = true;
                    return data;
                }
                return null;
            });

            if (removed) await emitAdminBoard(cleanId);
            return res.json({ success: true });
        } catch (err) {
            return res.status(500).json({ error: 'Failed to cancel join request.' });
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

    // Admin: Fetch currently broadcasted JSON question, answer key & coded explanation (Screen 1 & Screen 2)
    app.post('/api/live/admin/current-question', async (req, res) => {
        try {
            const cleanId = validateRoomId(req.body?.quizId);
            if (!cleanId) return res.status(400).json({ success: false, error: 'Invalid room ID.' });

            const stateStr = await stateStore.get(`live:state:${cleanId}`);
            const state = stateStr ? (typeof stateStr === 'string' ? JSON.parse(stateStr) : stateStr) : null;
            if (!state || state.status !== 'active') {
                return res.json({ success: true, active: false, screen1: { active: false }, screen2: { active: false } });
            }

            const buildAdminSlotQuestion = (slot, screenNum) => {
                if (!slot || !slot.activeQuizFile) {
                    return { active: false, screen: screenNum, isPdf: false };
                }
                const isPdf = Boolean(
                    slot.activeQuizType === 'pdf' ||
                    String(slot.activeQuizFile).toLowerCase().endsWith('.pdf')
                );
                if (isPdf) {
                    return { active: true, screen: screenNum, isPdf: true, quizFile: slot.activeQuizFile };
                }

                const content = getLiveMockContent(slot.activeQuizFile);
                const questions = Array.isArray(content?.questions) ? content.questions : [];
                const idx = Number(slot.currentIndex) || 0;
                const q = questions[idx];
                if (!q) return { active: false, screen: screenNum, isPdf: false };

                const nonMcq = isLiveQuestionNonMcq(q);
                const options = Array.isArray(q.options) ? q.options.map(o => String(o ?? '')) : [];
                const ansIdx = (!nonMcq && q.answer !== undefined && q.answer !== null && Number.isFinite(Number(q.answer)))
                    ? Number(q.answer)
                    : null;
                const correctText = nonMcq
                    ? String(q.answer_text || q.model_answer || q.correct_answer || '').trim()
                    : (ansIdx !== null && options[ansIdx] !== undefined ? options[ansIdx] : '');

                const studentExplanation = extractStudentExplanation(q);
                const adminExplanation = extractAdminExplanation(q);

                return {
                    active: true,
                    screen: screenNum,
                    isPdf: false,
                    quizFile: slot.activeQuizFile,
                    quizTitle: content?.title || slot.activeQuizFile,
                    index: idx,
                    total: questions.length,
                    type: nonMcq ? String(q.type || 'subjective').trim().toLowerCase() : 'mcq',
                    question: String(q.question || ''),
                    options,
                    answerIndex: ansIdx,
                    correctText,
                    adminExplanation,
                    studentExplanation,
                    explanation: adminExplanation || studentExplanation
                };
            };

            res.setHeader('Cache-Control', 'no-store');
            return res.json({
                success: true,
                active: true,
                screen1: buildAdminSlotQuestion(state, 1),
                screen2: buildAdminSlotQuestion(state.screen2 || {}, 2)
            });
        } catch (err) {
            return res.status(500).json({ success: false, error: 'Failed to load current question.' });
        }
    });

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
            const ansField = useScreen === 2 ? 'answers2' : 'answers';
            const ansMap = studentRecord[ansField] || {};
            const conductedIndices = collectConductedQuestionIndices(board, ansField);
            const { scorecard, breakdown } = buildLiveStudentScorecard(realQuestions, ansMap, conductedIndices);

            const cleanEmail = String(liveCheck.email || studentRecord.email || '').trim().toLowerCase();
            let displayStudentName = String(studentName || '')
                .replace(/\s*\([^)]*·[a-f0-9]{3}\)\s*$/i, '')
                .replace(/\s+\.$/, '')
                .trim()
                .toUpperCase();
            let resolvedStudentId = '';

            if (cleanEmail) {
                try {
                    const rawProf = await stateStore.get(`user:profile:${cleanEmail}`);
                    if (rawProf) {
                        const prof = typeof rawProf === 'string' ? JSON.parse(rawProf) : rawProf;
                        if (prof && prof.firstName) {
                            const fn = String(prof.firstName).trim().toUpperCase();
                            const ln = String(prof.lastName || '').trim().toUpperCase();
                            displayStudentName = (ln && ln !== '.') ? `${fn} ${ln}`.trim() : fn;
                        }
                        if (prof && prof.studentId) {
                            resolvedStudentId = String(prof.studentId).trim().toUpperCase();
                        }
                    }
                } catch {}
            }

            const baseRoomName = (state && state.roomName) || cleanId;
            const roomNameLabel = useScreen === 2 ? `${baseRoomName} (Screen 2)` : baseRoomName;
            const quizTitleLabel = content?.title || activeSlot.activeQuizFile;
            const endedAtIso = (state && state.endedAt) ? state.endedAt : new Date().toISOString();

            res.json({
                success: true,
                reportMeta: {
                    roomName: roomNameLabel,
                    quizId: cleanId,
                    quizFile: activeSlot.activeQuizFile,
                    quizTitle: quizTitleLabel,
                    studentName: displayStudentName,
                    email: cleanEmail,
                    studentId: resolvedStudentId,
                    endedAt: endedAtIso
                },
                scorecard,
                breakdown
            });
        } catch (err) {
            res.status(500).json({ error: 'Failed to generate scorecard.' });
        }
    });

    app.get('/api/livekit/token', async (req, res) => {
        try {
            const { quizId, studentName } = req.query;
            if (!isCfSfuConfigured() && (!process.env.LIVEKIT_API_KEY || !process.env.LIVEKIT_API_SECRET)) {
                return res.status(500).json({ error: "Missing SFU keys." });
            }

            const cleanId = path.basename(String(quizId || 'default')).trim();
            const rawName = String(studentName || 'user').trim();
            const isAdmin = rawName.toLowerCase() === 'admin';

            if (isAdmin) {
                const adminSession = await verifyAdminSessionCookieFromHeader(req.headers['cookie']);
                if (!adminSession || !adminSession.valid) {
                    logSecurityEvent({ event: 'LIVEKIT_ADMIN_TOKEN_DENIED', severity: 'critical', req, details: { room: cleanId } });
                    return res.status(403).json({ error: "Unauthorized Admin SFU token request." });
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
                    if (studentRec.kicked) {
                        logSecurityEvent({ event: 'LIVEKIT_KICKED_TOKEN_BLOCKED', severity: 'warn', req, actor: liveCheck.email, details: { room: cleanId } });
                        return res.status(403).json({ error: "Removed from room." });
                    }
                    if (studentRec.activeSessionId && liveCheck.sessionId && studentRec.activeSessionId !== liveCheck.sessionId) {
                        return res.status(409).json({ error: "Session replaced by a newer login." });
                    }
                    if (studentRec.muted) {
                        canStudentPublish = false;
                    }
                }
            }

            const randSuffix = crypto.randomBytes(2).toString('hex');
            const identity = isAdmin ? 'admin' : `${resolvedStudentName}_${randSuffix}`;

            if (isCfSfuConfigured()) {
                const role = isAdmin ? 'admin' : 'student';
                const iceServers = await generateTurnIceServers(isAdmin ? `admin_${cleanId}` : `st_${cleanId}`);
                const cfDescriptor = {
                    provider: 'cloudflare',
                    quizId: cleanId,
                    role,
                    identity,
                    canPublish: isAdmin ? true : canStudentPublish,
                    adminNonce: isAdmin ? generateNonce() : '',
                    iceServers
                };
                return res.json({ token: JSON.stringify(cfDescriptor), provider: 'cloudflare' });
            }

            const at = new AccessToken(process.env.LIVEKIT_API_KEY, process.env.LIVEKIT_API_SECRET, {
                identity,
                ttl: '8h',
                metadata: JSON.stringify({ role: isAdmin ? 'admin' : 'student' })
            });
            at.addGrant({
                roomJoin: true,
                room: cleanId,
                canPublish: isAdmin ? true : canStudentPublish,
                canPublishData: isAdmin ? true : canStudentPublish,
                canSubscribe: true
            });
            res.json({ token: await at.toJwt() });
        } catch (err) {
            res.status(500).json({ error: "Token generation failed." });
        }
    });

    // ============================================================================
    // CLOUDFLARE REALTIME SFU SIGNALING & TRACK ROUTES (ZERO MINUTE CAP)
    // ============================================================================
    if (io && !io._ppCfSfuBindRegistered) {
        io._ppCfSfuBindRegistered = true;
        io.on('connection', (socket) => {
            socket.on('cf-sfu-bind', async (payload) => {
                try {
                    const cleanId = validateRoomId(payload?.quizId);
                    if (!cleanId) return;
                    const role = String(payload?.role || 'student').trim().toLowerCase();
                    if (role === 'admin') {
                        const adminAuth = await verifyAdminSessionCookieFromHeader(socket.handshake?.headers?.cookie);
                        if (!adminAuth || !adminAuth.valid) return;
                        if (socket._ppCfSfuRoom) socket.leave(socket._ppCfSfuRoom);
                        socket._ppCfSfuRoom = `cf-sfu:admin:${cleanId}`;
                        socket.join(socket._ppCfSfuRoom);
                    } else {
                        const liveCheck = verifyLiveRoomToken(String(payload?.token || ''));
                        if (!liveCheck || liveCheck.quizId !== cleanId) return;
                        if (socket._ppCfSfuRoom) socket.leave(socket._ppCfSfuRoom);
                        socket._ppCfSfuRoom = `cf-sfu:student:${cleanId}`;
                        socket.join(socket._ppCfSfuRoom);
                    }
                } catch {}
            });
        });
    }

    async function isAdminRequestAuthorized(req) {
        const cookieCheck = await verifyAdminSessionCookieFromHeader(req.headers['cookie']);
        if (cookieCheck && cookieCheck.valid) return true;
        return new Promise((resolve) => {
            const fakeRes = {
                setHeader: () => {},
                status: () => ({ json: () => resolve(false), send: () => resolve(false) }),
                json: () => resolve(false),
                send: () => resolve(false)
            };
            Promise.resolve(requireAdminAuth(req, fakeRes, () => resolve(true))).catch(() => resolve(false));
        });
    }

    async function verifyCfSfuActor(req) {
        const rawQuizId = req.body?.quizId || req.query?.quizId || '';
        const cleanId = validateRoomId(rawQuizId);
        if (!cleanId) return { ok: false, status: 400, error: 'Invalid room ID.' };

        const reqRole = String(req.body?.role || req.query?.role || 'student').trim().toLowerCase();
        if (reqRole === 'admin') {
            const adminOk = await isAdminRequestAuthorized(req);
            if (!adminOk) return { ok: false, status: 403, error: 'Unauthorized Admin SFU request.' };
            return { ok: true, cleanId, role: 'admin', identity: 'admin', email: 'admin', muted: false };
        }

        const liveCheck = verifyLiveRoomToken(extractAuthToken(req));
        if (!liveCheck || liveCheck.quizId !== cleanId) {
            return { ok: false, status: 401, error: 'Unauthorized live room session.' };
        }

        const rawBoard = await stateStore.get(`live:board:${cleanId}`);
        const board = rawBoard ? (typeof rawBoard === 'string' ? JSON.parse(rawBoard) : rawBoard) : {};
        const rec = board[liveCheck.studentName];
        if (rec) {
            if (rec.kicked) {
                return { ok: false, status: 403, error: 'You have been removed from this live room.' };
            }
            if (rec.activeSessionId && liveCheck.sessionId && rec.activeSessionId !== liveCheck.sessionId) {
                return { ok: false, status: 409, error: 'Session replaced by a newer login.' };
            }
        }

        const reqIdentity = String(req.body?.identity || '').trim();
        const safeIdentity = (reqIdentity && reqIdentity.startsWith(`${liveCheck.studentName}_`))
            ? reqIdentity
            : liveCheck.studentName;

        return {
            ok: true,
            cleanId,
            role: 'student',
            identity: safeIdentity,
            studentName: liveCheck.studentName,
            email: liveCheck.email,
            muted: Boolean(rec && rec.muted)
        };
    }

    app.post('/api/cf-sfu/join', async (req, res) => {
        try {
            if (!isCfSfuConfigured()) return res.status(503).json({ error: 'Cloudflare SFU not configured.' });
            const actor = await verifyCfSfuActor(req);
            if (!actor.ok) return res.status(actor.status).json({ error: actor.error });

            const nonce = actor.role === 'admin' ? (String(req.body?.adminNonce || '').trim() || generateNonce()) : '';
            let pubSessionId = '';
            let subSessionId = '';
            if (req.body?.prewarm) {
                const [pubId, subId] = await Promise.all([
                    createCfSession().catch(() => ''),
                    createCfSession().catch(() => '')
                ]);
                pubSessionId = pubId;
                subSessionId = subId;
            }

            const updated = await updateCfRoomState(actor.cleanId, (roomData) => {
                if (actor.role === 'admin') {
                    roomData.adminNonce = nonce;
                }
                const prev = roomData.participants[actor.identity];
                roomData.participants[actor.identity] = {
                    role: actor.role,
                    pubSessionId: pubSessionId || prev?.pubSessionId || '',
                    tracks: pubSessionId ? {} : (prev?.tracks || {}),
                    lastSeen: Date.now()
                };
                roomData.version = (Number(roomData.version) || 1) + 1;
                return roomData;
            });

            broadcastCfRoomTracks(io, actor.cleanId, updated);
            return res.json({
                success: true,
                adminNonce: nonce,
                pubSessionId,
                subSessionId,
                snapshot: buildPublicTracksSnapshot(updated, actor.role)
            });
        } catch (err) {
            return res.status(500).json({ error: err?.message || 'SFU join failed.' });
        }
    });

    app.get('/api/cf-sfu/tracks', async (req, res) => {
        try {
            const actor = await verifyCfSfuActor(req);
            if (!actor.ok) return res.status(actor.status).json({ error: actor.error });

            const since = Number(req.query.since) || 0;
            const roomData = await getCfRoomState(actor.cleanId);
            if (since > 0 && roomData.version === since) {
                return res.json({ success: true, unchanged: true, version: roomData.version });
            }
            return res.json({
                success: true,
                snapshot: buildPublicTracksSnapshot(roomData, actor.role)
            });
        } catch (err) {
            return res.status(500).json({ error: 'Failed to load SFU tracks.' });
        }
    });

    app.post('/api/cf-sfu/heartbeat', async (req, res) => {
        try {
            const actor = await verifyCfSfuActor(req);
            if (!actor.ok) return res.status(actor.status).json({ error: actor.error });

            let duplicateAdmin = false;
            const reqNonce = String(req.body?.adminNonce || '').trim();
            await updateCfRoomState(actor.cleanId, (roomData) => {
                if (actor.role === 'admin' && reqNonce && roomData.adminNonce && roomData.adminNonce !== reqNonce) {
                    duplicateAdmin = true;
                    return roomData;
                }
                if (roomData.participants[actor.identity]) {
                    roomData.participants[actor.identity].lastSeen = Date.now();
                } else {
                    roomData.participants[actor.identity] = {
                        role: actor.role,
                        pubSessionId: '',
                        tracks: {},
                        lastSeen: Date.now()
                    };
                }
                return roomData;
            });

            return res.json({ success: true, duplicateAdmin });
        } catch (err) {
            return res.status(500).json({ error: 'Heartbeat failed.' });
        }
    });

    app.post('/api/cf-sfu/session', async (req, res) => {
        try {
            if (!isCfSfuConfigured()) return res.status(503).json({ error: 'Cloudflare SFU not configured.' });
            const actor = await verifyCfSfuActor(req);
            if (!actor.ok) return res.status(actor.status).json({ error: actor.error });

            const sessionId = await createCfSession();
            if (req.body?.purpose === 'pub') {
                await updateCfRoomState(actor.cleanId, (roomData) => {
                    roomData.participants[actor.identity] = {
                        role: actor.role,
                        pubSessionId: sessionId,
                        tracks: {},
                        lastSeen: Date.now()
                    };
                    roomData.version = (Number(roomData.version) || 1) + 1;
                    return roomData;
                });
            }
            return res.json({ success: true, sessionId });
        } catch (err) {
            return res.status(500).json({ error: err?.message || 'Failed to create Cloudflare SFU session.' });
        }
    });

    app.post('/api/cf-sfu/publish', async (req, res) => {
        try {
            const actor = await verifyCfSfuActor(req);
            if (!actor.ok) return res.status(actor.status).json({ error: actor.error });
            if (actor.role === 'student' && actor.muted) {
                return res.status(403).json({ error: 'You are muted by the instructor.' });
            }

            const { sessionId, sessionDescription, tracks, announceNow } = req.body;
            if (!sessionId || !sessionDescription || !Array.isArray(tracks) || tracks.length === 0) {
                return res.status(400).json({ error: 'Invalid publish payload.' });
            }
            if (actor.role === 'student' && tracks.some((t) => t.kind !== 'audio')) {
                return res.status(403).json({ error: 'Students can only publish audio.' });
            }

            const cfTracks = tracks.map((t) => ({
                location: 'local',
                mid: String(t.mid),
                trackName: String(t.trackName)
            }));
            const cfRes = await publishTracksToCf(sessionId, sessionDescription, cfTracks);

            if (announceNow) {
                const updated = await updateCfRoomState(actor.cleanId, (roomData) => {
                    if (!roomData.participants[actor.identity]) {
                        roomData.participants[actor.identity] = { role: actor.role, pubSessionId: sessionId, tracks: {}, lastSeen: Date.now() };
                    }
                    const p = roomData.participants[actor.identity];
                    p.pubSessionId = sessionId;
                    p.lastSeen = Date.now();
                    for (const t of tracks) {
                        p.tracks[t.trackName] = {
                            trackName: String(t.trackName),
                            logicalName: String(t.logicalName || t.trackName),
                            kind: String(t.kind || 'video'),
                            source: String(t.source || 'unknown'),
                            sessionId: String(sessionId),
                            mid: String(t.mid),
                            muted: false,
                            publishedAt: Date.now()
                        };
                    }
                    roomData.version = (Number(roomData.version) || 1) + 1;
                    return roomData;
                });
                // Brief 100ms cushion so publisher completes setRemoteDescription right before subscribers pull the track
                setTimeout(() => broadcastCfRoomTracks(io, actor.cleanId, updated), 100);
            }

            return res.json({
                success: true,
                sessionDescription: cfRes.sessionDescription,
                tracks: cfRes.tracks || [],
                requiresImmediateRenegotiation: Boolean(cfRes.requiresImmediateRenegotiation)
            });
        } catch (err) {
            return res.status(err?.status || 500).json({ error: err?.message || 'Failed to publish track.' });
        }
    });

    app.post('/api/cf-sfu/announce', async (req, res) => {
        try {
            const actor = await verifyCfSfuActor(req);
            if (!actor.ok) return res.status(actor.status).json({ error: actor.error });
            if (actor.role === 'student' && actor.muted) {
                return res.status(403).json({ error: 'You are muted by the instructor.' });
            }

            const { sessionId, tracks } = req.body;
            const updated = await updateCfRoomState(actor.cleanId, (roomData) => {
                if (!roomData.participants[actor.identity]) {
                    roomData.participants[actor.identity] = { role: actor.role, pubSessionId: sessionId, tracks: {}, lastSeen: Date.now() };
                }
                const p = roomData.participants[actor.identity];
                p.pubSessionId = sessionId;
                p.lastSeen = Date.now();
                for (const t of (tracks || [])) {
                    p.tracks[t.trackName] = {
                        trackName: String(t.trackName),
                        logicalName: String(t.logicalName || t.trackName),
                        kind: String(t.kind || 'video'),
                        source: String(t.source || 'unknown'),
                        sessionId: String(sessionId),
                        mid: String(t.mid),
                        muted: Boolean(t.muted),
                        publishedAt: Date.now()
                    };
                }
                roomData.version = (Number(roomData.version) || 1) + 1;
                return roomData;
            });

            broadcastCfRoomTracks(io, actor.cleanId, updated);
            return res.json({ success: true, version: updated.version });
        } catch (err) {
            return res.status(500).json({ error: 'Failed to announce track.' });
        }
    });

    app.post('/api/cf-sfu/unpublish', async (req, res) => {
        try {
            const actor = await verifyCfSfuActor(req);
            if (!actor.ok) return res.status(actor.status).json({ error: actor.error });

            const { sessionId, tracks } = req.body;
            const mids = (tracks || []).map((t) => t.mid).filter(Boolean);
            if (sessionId && mids.length > 0) {
                await closeTracksOnCf(sessionId, mids, true);
            }

            const updated = await updateCfRoomState(actor.cleanId, (roomData) => {
                const p = roomData.participants[actor.identity];
                if (p && p.tracks) {
                    for (const t of (tracks || [])) {
                        delete p.tracks[t.trackName];
                    }
                    p.lastSeen = Date.now();
                    roomData.version = (Number(roomData.version) || 1) + 1;
                }
                return roomData;
            });

            broadcastCfRoomTracks(io, actor.cleanId, updated);
            return res.json({ success: true });
        } catch (err) {
            return res.status(500).json({ error: 'Failed to unpublish track.' });
        }
    });

    app.post('/api/cf-sfu/mute-state', async (req, res) => {
        try {
            const actor = await verifyCfSfuActor(req);
            if (!actor.ok) return res.status(actor.status).json({ error: actor.error });

            const { trackName, muted } = req.body;
            const updated = await updateCfRoomState(actor.cleanId, (roomData) => {
                const p = roomData.participants[actor.identity];
                if (p && p.tracks && p.tracks[trackName]) {
                    p.tracks[trackName].muted = Boolean(muted);
                    p.lastSeen = Date.now();
                    roomData.version = (Number(roomData.version) || 1) + 1;
                }
                return roomData;
            });

            broadcastCfRoomTracks(io, actor.cleanId, updated);
            return res.json({ success: true });
        } catch (err) {
            return res.status(500).json({ error: 'Failed to update mute state.' });
        }
    });

    app.post('/api/cf-sfu/subscribe', async (req, res) => {
        try {
            const actor = await verifyCfSfuActor(req);
            if (!actor.ok) return res.status(actor.status).json({ error: actor.error });

            const { subscriberSessionId, tracks } = req.body;
            if (!subscriberSessionId || !Array.isArray(tracks) || tracks.length === 0) {
                return res.status(400).json({ error: 'Invalid subscribe payload.' });
            }

            // Security: Enforce student-to-student isolation strictly on the server
            if (actor.role !== 'admin') {
                const roomData = await getCfRoomState(actor.cleanId);
                const adminAllowed = new Set();
                for (const p of Object.values(roomData.participants || {})) {
                    if (p && p.role === 'admin') {
                        for (const t of Object.values(p.tracks || {})) {
                            adminAllowed.add(`${t.sessionId}:::${t.trackName}`);
                        }
                    }
                }
                for (const reqTrack of tracks) {
                    if (!adminAllowed.has(`${reqTrack.sessionId}:::${reqTrack.trackName}`)) {
                        return res.status(403).json({ error: 'Students can only subscribe to instructor media.' });
                    }
                }
            }

            const cfTracks = tracks.map((t) => ({
                location: 'remote',
                sessionId: String(t.sessionId),
                trackName: String(t.trackName)
            }));
            const cfRes = await subscribeTracksFromCf(subscriberSessionId, cfTracks);
            return res.json({
                success: true,
                sessionDescription: cfRes.sessionDescription || null,
                tracks: cfRes.tracks || [],
                requiresImmediateRenegotiation: Boolean(cfRes.requiresImmediateRenegotiation)
            });
        } catch (err) {
            return res.status(err?.status || 500).json({ error: err?.message || 'Failed to subscribe.' });
        }
    });

    app.post('/api/cf-sfu/renegotiate', async (req, res) => {
        try {
            const actor = await verifyCfSfuActor(req);
            if (!actor.ok) return res.status(actor.status).json({ error: actor.error });

            const { sessionId, sessionDescription } = req.body;
            if (!sessionId || !sessionDescription) {
                return res.status(400).json({ error: 'Invalid renegotiate payload.' });
            }
            const cfRes = await renegotiateCfSession(sessionId, sessionDescription);
            return res.json({ success: true, data: cfRes });
        } catch (err) {
            return res.status(err?.status || 500).json({ error: err?.message || 'Renegotiate failed.' });
        }
    });

    app.post('/api/cf-sfu/close-sub', async (req, res) => {
        try {
            const actor = await verifyCfSfuActor(req);
            if (!actor.ok) return res.status(actor.status).json({ error: actor.error });

            const { sessionId, mids } = req.body;
            if (sessionId && Array.isArray(mids) && mids.length > 0) {
                await closeTracksOnCf(sessionId, mids, true);
            }
            return res.json({ success: true });
        } catch (err) {
            return res.status(500).json({ error: 'Failed to close subscription.' });
        }
    });

    app.post('/api/cf-sfu/leave', async (req, res) => {
        try {
            const actor = await verifyCfSfuActor(req);
            if (!actor.ok) return res.status(actor.status).json({ error: actor.error });

            const reqNonce = String(req.body?.adminNonce || '').trim();
            const midsToClose = [];
            let pubSessionToClose = '';

            const updated = await updateCfRoomState(actor.cleanId, (roomData) => {
                if (actor.role === 'admin' && reqNonce && roomData.adminNonce && roomData.adminNonce !== reqNonce) {
                    return roomData;
                }
                const p = roomData.participants[actor.identity];
                if (p) {
                    pubSessionToClose = p.pubSessionId || '';
                    for (const t of Object.values(p.tracks || {})) {
                        if (t.mid) midsToClose.push(t.mid);
                    }
                    delete roomData.participants[actor.identity];
                    roomData.version = (Number(roomData.version) || 1) + 1;
                }
                return roomData;
            });

            if (pubSessionToClose && midsToClose.length > 0) {
                await closeTracksOnCf(pubSessionToClose, midsToClose, true);
            }
            broadcastCfRoomTracks(io, actor.cleanId, updated);
            return res.json({ success: true });
        } catch (err) {
            return res.status(500).json({ error: 'Leave cleanup failed.' });
        }
    });
}

module.exports = {
    registerLiveRoutes,
    getLiveMockContent,
    resolveLiveMockPdfPath,
    formatLiveStudentIdentity,
    verifyLiveRoomToken,
    buildLiveStatePayload,
    isLiveQuestionNonMcq,
    buildLiveStudentScorecard,
    getPermanentLiveReportsIndex,
    getPermanentLiveReportDetail,
    archiveLiveRoomReports,
    deletePermanentLiveReport
};