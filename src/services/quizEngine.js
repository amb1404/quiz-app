// src/services/quizEngine.js
const path = require('path');
const crypto = require('crypto');

const {
    SECRET,
    TOKEN_MAX_AGE_MS,
    TOKEN_MAX_AGE_SEC
} = require('../config');

const { stateStore } = require('./stateStore');

const {
    resolveSafeQuizPath,
    getCachedQuizContent,
    isSafeBase64Image,
    loadAnswerImage,
    getHistoricalSubmissions,
    getPermanentStudentAttempt
} = require('./storage');

// ============================================================================
// 1. DETERMINISTIC SHUFFLING, XOR CIPHER & QUIZ METADATA HELPERS
// ============================================================================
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

function getQuizEvaluationType(content) {
    return String(content?.type || 'student').trim().toLowerCase() === 'administrator'
        ? 'administrator'
        : 'student';
}

function getNormalizedQuestionType(q) {
    return String(q?.type || 'mcq').trim().toLowerCase();
}

// ============================================================================
// 2. EXAM SESSION TIMING & LIFECYCLE
// ============================================================================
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

// ============================================================================
// 3. COMPETITIVE ANALYTICS, BREAKDOWNS & SAVED ATTEMPT RESPONSES
// ============================================================================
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

module.exports = {
    getDeterministicPermutation,
    getSafeOptionPermutation,
    xorCipher,
    getOfficialQuizDuration,
    getQuizEvaluationType,
    getNormalizedQuestionType,
    getSessionRemainingSeconds,
    getOrCreateExamSession,
    computeQuizCompetitiveStats,
    buildDetailedQuizBreakdownList,
    buildSavedAttemptResponse
};