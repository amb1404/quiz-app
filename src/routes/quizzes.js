// src/routes/quizzes.js
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const {
    SECRET,
    APPS_SECRET,
    ADMIN_EMAIL,
    TOKEN_MAX_AGE_SEC,
    CACHE_TTL_MS
} = require('../config');

const {
    stateStore,
    checkContentAccess,
    getClientIp
} = require('../services/stateStore');

const {
    escapeHtml,
    safeCompareHex,
    submitJsonParser,
    extractAuthToken,
    syncAuthCookieIfNeeded,
    verifyAuthToken,
    preSubmitSecurityGuard,
    checkRamVelocity,
    getCoarseDeviceSignature,
    embedInvisibleWatermark
} = require('../middleware/security');

const {
    fsCache,
    getCachedQuizFiles,
    getCachedQuizContent,
    resolveSafeQuizPath,
    getCachedNoteFiles,
    getCachedDescFiles,
    resolveSafeNotePath,
    resolveSafeDescriptivePath,
    parsePdfMetadata,
    loadAnswerImage,
    loadPublishedResultPdf,
    persistAnswersWithImageRefs,
    savePausedExam,
    getPausedExam,
    deletePausedExam,
    queueSubmissionBackup,
    savePermanentStudentAttempt,
    getPermanentStudentAttempt
} = require('../services/storage');

const {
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
} = require('../services/quizEngine');

const {
    validatePauseQuizBody,
    validateSubmitBody
} = require('../middleware/validators');

function registerQuizRoutes(app) {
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
    }, validatePauseQuizBody, async (req, res) => {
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

    // Implementation 7: Per-Exam Replay Lock, Persistent Cookie & Redis Leaderboard
    app.post('/api/submit', preSubmitSecurityGuard, (req, res, next) => {
        submitJsonParser(req, res, async (err) => {
            if (err) {
                return res.status(400).json({ success: false, error: 'Invalid or oversized submission payload.' });
            }
            next();
        });
    }, validateSubmitBody, async (req, res) => {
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

    // Student: Stream Own Published Checked Result PDF for a Specific Test
    app.get('/api/published-result/:quizId', async (req, res) => {
        try {
            const token = extractAuthToken(req);
            const authCheck = await verifyAuthToken(token, null, false);
            if (!authCheck.valid) return res.status(401).send(authCheck.error || 'Unauthorized');
            syncAuthCookieIfNeeded(req, res, token);

            const cleanId = path.basename(String(req.params.quizId || '')).trim();
            if (!cleanId) return res.status(400).send('Invalid quiz ID.');

            const normId = cleanId.replace(/\.json$/i, '').toLowerCase();
            const matchedFile = getCachedQuizFiles().find(fp => path.basename(fp, '.json').trim().toLowerCase() === normId);
            const canonicalId = matchedFile ? path.basename(matchedFile, '.json') : null;

            let savedAttempt = await getPermanentStudentAttempt(authCheck.email, cleanId);
            if (!savedAttempt && canonicalId && cleanId !== canonicalId) {
                savedAttempt = await getPermanentStudentAttempt(authCheck.email, canonicalId);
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
}

module.exports = { registerQuizRoutes };