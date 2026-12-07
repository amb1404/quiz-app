// server.js
const express = require('express');
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

const {
    PORT,
    TRUST_PROXY_DEPTH,
    TOKEN_MAX_AGE_SEC,
    SUBMISSIONS_REDIS_KEY
} = require('./src/config');

const { stateStore } = require('./src/services/stateStore');

const {
    submitJsonParser,
    getStudentWatermarkBits,
    extractInvisibleWatermarkBits,
    requireAdminAuth,
    applyCoreSecurityMiddleware,
    applyHardeningAndAdminAuth
} = require('./src/middleware/security');

const { serveDynamicHtml } = require('./src/views/htmlRenderer');

const {
    ATTEMPTS_FILE_PATH,
    USERS_FILE_PATH,
    getAllJsonFiles,
    getCachedQuizContent,
    deleteAnswerImage,
    parseSafeBase64Pdf,
    savePublishedResultPdf,
    loadPublishedResultPdf,
    deletePublishedResultPdf,
    getHistoricalSubmissions,
    clearHistoricalSubmissionsCache,
    savePermanentStudentAttempt,
    getPermanentStudentAttempt
} = require('./src/services/storage');

const {
    getQuizEvaluationType,
    buildDetailedQuizBreakdownList
} = require('./src/services/quizEngine');

const { registerPublicRoutes } = require('./src/routes/public');
const { registerAuthRoutes } = require('./src/routes/auth');
const { registerPaymentRoutes } = require('./src/routes/payments');
const { registerQuizRoutes } = require('./src/routes/quizzes');
const {
    registerLiveRoutes,
    buildLiveStatePayload,
    verifyLiveRoomToken,
    formatLiveStudentIdentity,
    getPermanentLiveReportsIndex,
    getPermanentLiveReportDetail,
    archiveLiveRoomReports,
    deletePermanentLiveReport
} = require('./src/routes/live');
const { initLiveSocket } = require('./src/sockets/liveSocket');

const app = express();
app.set('trust proxy', TRUST_PROXY_DEPTH);

const server = http.createServer(app);
const liveSocket = initLiveSocket(server, {
    buildLiveStatePayload,
    verifyLiveRoomToken,
    formatLiveStudentIdentity
});



// ============================================================================
// 3. PRE-AUTH PAYLOAD GUARD, JSON DoS PROTECTION & STRICT NONCE CSP HEADERS
// ============================================================================
applyCoreSecurityMiddleware(app);

// ============================================================================
// 4. DYNAMIC HTML INTERCEPTOR (SERVED VIA src/views/htmlRenderer.js)
// ============================================================================

registerPublicRoutes(app);

// ============================================================================
// 5. STORAGE & QUIZ ENGINE HELPERS (IMPORTED FROM src/services/)
// ============================================================================



// ============================================================================
// LAYER 1 & LAYER 5: RAM-FIRST VELOCITY WALL, HARDENING & ADMIN AUTH
// ============================================================================
applyHardeningAndAdminAuth(app);

// Admin Endpoint: Decode Invisible Steganographic Watermark from Leaked Text
app.post('/api/admin/decode-leak', requireAdminAuth, async (req, res) => {
    try {
        const { leakedText } = req.body;
        const bits = extractInvisibleWatermarkBits(leakedText);
        if (!bits) {
            return res.json({ success: false, message: 'No invisible watermark detected in the pasted text.' });
        }

        const candidateEmails = new Set();
        const history = await getHistoricalSubmissions();
        history.forEach(s => { if (s.email) candidateEmails.add(String(s.email).trim().toLowerCase()); });

        try {
            const attFile = path.join(__dirname, 'attempts_db.json');
            if (fs.existsSync(attFile)) {
                const db = JSON.parse(await fs.promises.readFile(attFile, 'utf8')) || {};
                Object.keys(db).forEach(k => candidateEmails.add(k.split('__')[0]));
            }
        } catch {}

        try {
            const profileKeys = await stateStore.execCommand(['KEYS', 'user:profile:*']);
            if (Array.isArray(profileKeys)) {
                profileKeys.forEach(k => candidateEmails.add(k.replace(/^user:profile:/i, '').toLowerCase()));
            }
        } catch {}

        for (const email of candidateEmails) {
            if (getStudentWatermarkBits(email) === bits) {
                return res.json({
                    success: true,
                    leakerEmail: email,
                    fingerprintHex: parseInt(bits, 2).toString(16).toUpperCase().padStart(8, '0'),
                    message: `Match found! Leaked by registered student: ${email}`
                });
            }
        }

        return res.json({
            success: false,
            message: `Watermark signature extracted (${parseInt(bits, 2).toString(16).toUpperCase()}), but no matching email was found in current records.`
        });
    } catch {
        return res.status(500).json({ success: false, error: 'Failed to decode watermark.' });
    }
});

// ============================================================================
// 6. RAZORPAY ORDER & PAYMENT VERIFICATION ENDPOINTS
// ============================================================================
registerPaymentRoutes(app);

// ============================================================================
// 7. CONTENT & EXAM API ENDPOINTS
// ============================================================================
registerQuizRoutes(app);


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
}, async (req, res) => {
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



registerAuthRoutes(app);

// ============================================================================
// 8. LIVE ROOM & LIVEKIT SFU ROUTES (REGISTERED VIA src/routes/live.js)
// ============================================================================
registerLiveRoutes(app, liveSocket);

// ============================================================================
// ADMIN CONTROL SYSTEM: USER MANAGEMENT & CROSS-FOLDER QUIZ ANALYTICS
// ============================================================================

// 1. Get all registered accounts, test histories, and purchase records (Deduplicated)
app.post('/api/admin/users/list', async (req, res) => {
    try {

        const usersMap = new Map();

        const registerUser = (email, fName = 'STUDENT', lName = '.') => {
            const cleanEmail = String(email || '').trim().toLowerCase();
            if (!cleanEmail || !cleanEmail.includes('@')) return null;
            if (!usersMap.has(cleanEmail)) {
                usersMap.set(cleanEmail, {
                    email: cleanEmail,
                    firstName: String(fName || 'STUDENT').trim().toUpperCase(),
                    lastName: String(lName || '.').trim().toUpperCase(),
                    attemptsMap: new Map(), // Deduplicates attempts across submissions.json & attempts_db.json
                    purchasesSet: new Set()
                });
            } else {
                const existing = usersMap.get(cleanEmail);
                if (existing.firstName === 'STUDENT' && fName && fName !== 'STUDENT') {
                    existing.firstName = String(fName).trim().toUpperCase();
                    existing.lastName = String(lName || '.').trim().toUpperCase();
                }
            }
            return usersMap.get(cleanEmail);
        };

        // Helper to collect keys from both external Redis and in-memory fallbackMap
        const getMatchingKeys = async (prefix) => {
            const matched = new Set();
            if (stateStore.fallbackMap) {
                for (const k of stateStore.fallbackMap.keys()) {
                    if (k.startsWith(prefix)) matched.add(k);
                }
            }
            try {
                const redisKeys = await stateStore.execCommand(['KEYS', `${prefix}*`]);
                if (Array.isArray(redisKeys)) redisKeys.forEach(k => matched.add(k));
            } catch (e) {}
            return Array.from(matched);
        };

        // A. Scan Redis user profiles & purchases
        try {
            const profileKeys = await getMatchingKeys('user:profile:');
            for (const k of profileKeys) {
                const raw = await stateStore.get(k);
                if (raw) {
                    const p = typeof raw === 'string' ? JSON.parse(raw) : raw;
                    if (p && p.email) registerUser(p.email, p.firstName, p.lastName);
                }
            }

            const purchaseKeys = await getMatchingKeys('user:purchases:');
            for (const k of purchaseKeys) {
                const parts = k.replace(/^user:purchases:/i, '').split(':');
                const email = parts[0];
                if (email && email.includes('@')) {
                    const u = registerUser(email);
                    if (u && parts.length > 1 && parts[1]) {
                        u.purchasesSet.add(parts[1]);
                    }
                }
            }
        } catch (e) {}

        // B. Scan attempts_db.json first (authoritative per-quiz attempt store)
        try {
            const attFile = path.join(__dirname, 'attempts_db.json');
            if (fs.existsSync(attFile)) {
                const db = JSON.parse(fs.readFileSync(attFile, 'utf8')) || {};
                Object.entries(db).forEach(([compoundKey, att]) => {
                    const email = compoundKey.split('__')[0];
                    const qIdFromKey = compoundKey.split('__')[1] || '';
                    if (email) {
                        const u = registerUser(email);
                        const rawQuizId = att.quizId || qIdFromKey || 'Unknown Test';
                        const dedupeKey = path.basename(String(rawQuizId)).trim().toLowerCase();
                        if (u && !u.attemptsMap.has(dedupeKey)) {
                            u.attemptsMap.set(dedupeKey, {
                                quizId: rawQuizId,
                                score: att.score,
                                total: att.total,
                                timestamp: att.timestamp
                            });
                        }
                    }
                });
            }
        } catch (e) {}

        // C. Scan historical submissions (merges without duplicating existing quizId attempts)
        const history = await getHistoricalSubmissions();
        history.forEach(s => {
            if (s.email) {
                const u = registerUser(s.email, s.firstName, s.lastName);
                const rawQuizId = s.quizId || s.chapterTitle || 'Unknown Test';
                const dedupeKey = path.basename(String(rawQuizId)).trim().toLowerCase();
                if (u && !u.attemptsMap.has(dedupeKey)) {
                    u.attemptsMap.set(dedupeKey, {
                        quizId: rawQuizId,
                        score: s.score,
                        total: s.total,
                        timestamp: s.timestamp
                    });
                }
            }
        });

        const usersList = Array.from(usersMap.values()).map(u => ({
            email: u.email,
            firstName: u.firstName,
            lastName: u.lastName,
            attempts: Array.from(u.attemptsMap.values()),
            purchases: Array.from(u.purchasesSet)
        }));

        res.json({ success: true, users: usersList });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load user list.' });
    }
});

// 2. Targetedly delete a user's test history, purchase history, or deregister account
app.post('/api/admin/users/delete-data', async (req, res) => {
    try {
        const { email, dataType } = req.body;

        const cleanEmail = String(email || '').trim().toLowerCase();
        if (!cleanEmail) return res.status(400).json({ error: 'Missing email.' });

        const deleteKeysByPrefix = async (prefix) => {
            if (stateStore.fallbackMap) {
                for (const k of Array.from(stateStore.fallbackMap.keys())) {
                    if (k.startsWith(prefix)) stateStore.fallbackMap.delete(k);
                }
            }
            try {
                const keys = await stateStore.execCommand(['KEYS', `${prefix}*`]);
                if (Array.isArray(keys)) {
                    for (const k of keys) await stateStore.del(k);
                }
            } catch (e) {}
        };

        if (dataType === 'history') {
            // 1. Clear attempts from attempts_db.json
            try {
                const attFile = path.join(__dirname, 'attempts_db.json');
                if (fs.existsSync(attFile)) {
                    const db = JSON.parse(fs.readFileSync(attFile, 'utf8')) || {};
                    Object.keys(db).forEach(k => {
                        if (k.toLowerCase().startsWith(`${cleanEmail}__`)) delete db[k];
                    });
                    fs.writeFileSync(attFile, JSON.stringify(db, null, 2), { mode: 0o600 });
                }
            } catch (e) {}

            // 2. Clear from submissions.json
            try {
                const subFile = path.join(__dirname, 'submissions.json');
                if (fs.existsSync(subFile)) {
                    let subs = JSON.parse(fs.readFileSync(subFile, 'utf8')) || [];
                    subs = subs.filter(s => String(s.email || '').trim().toLowerCase() !== cleanEmail);
                    fs.writeFileSync(subFile, JSON.stringify(subs, null, 2), { mode: 0o600 });
                }
            } catch (e) {}

            // 3. Clear from Redis global history cache
            try {
                const rawRedis = await stateStore.get(SUBMISSIONS_REDIS_KEY);
                if (rawRedis) {
                    let parsed = typeof rawRedis === 'string' ? JSON.parse(rawRedis) : rawRedis;
                    if (Array.isArray(parsed)) {
                        parsed = parsed.filter(s => String(s.email || '').trim().toLowerCase() !== cleanEmail);
                        await stateStore.set(SUBMISSIONS_REDIS_KEY, parsed, 60 * 60 * 24 * 365 * 10);
                    }
                }
            } catch (e) {}

            // 4. Clear Redis & fallbackMap attempt keys + reset submissions RAM cache
            clearHistoricalSubmissionsCache();
            await deleteKeysByPrefix(`attempt:v1:${cleanEmail}:`);
        } else if (dataType === 'purchases') {
            await stateStore.del(`user:purchases:${cleanEmail}`);
            await deleteKeysByPrefix(`user:purchases:${cleanEmail}:`);
        } else if (dataType === 'account') {
            await stateStore.set(`blacklist:email:${cleanEmail}`, '1', TOKEN_MAX_AGE_SEC);
            await stateStore.del(`user:profile:${cleanEmail}`);
            await stateStore.del(`whitelist:vip:${cleanEmail}`);
            try {
                const usersFile = path.join(__dirname, 'users.json');
                if (fs.existsSync(usersFile)) {
                    let map = JSON.parse(fs.readFileSync(usersFile, 'utf8')) || {};
                    delete map[cleanEmail];
                    fs.writeFileSync(usersFile, JSON.stringify(map, null, 2), { mode: 0o600 });
                }
            } catch (e) {}
        }

        res.json({ success: true, message: `Successfully cleared ${dataType} for ${cleanEmail}` });
    } catch (err) {
        res.status(500).json({ error: 'Failed to delete user data.' });
    }
});

// 3. List all JSON files across all folders for the dropdown
app.post('/api/admin/json-files/list', async (req, res) => {
    try {

        const allFolders = [
            path.join(__dirname, 'quizzes'),
            path.join(__dirname, 'descriptive'),
            path.join(__dirname, 'livemock'),
            path.join(__dirname, 'notes')
        ];

        const jsonFiles = [];
        allFolders.forEach(folder => {
            if (fs.existsSync(folder)) {
                const files = getAllJsonFiles(folder);
                files.forEach(filePath => {
                    const fileName = path.basename(filePath, '.json');
                    const relativePath = path.relative(__dirname, filePath).replace(/\\/g, '/');
                    try {
                        const content = JSON.parse(fs.readFileSync(filePath, 'utf8'));
                        jsonFiles.push({
                            id: fileName,
                            path: relativePath,
                            title: content.title || fileName,
                            category: content.category || 'general'
                        });
                    } catch (e) {
                        jsonFiles.push({ id: fileName, path: relativePath, title: fileName, category: 'general' });
                    }
                });
            }
        });

        res.json({ success: true, files: jsonFiles });
    } catch (err) {
        res.status(500).json({ error: 'Failed to list JSON files.' });
    }
});

// 4. Get attempts and scores for a specific test file ID
app.post('/api/admin/quiz-attempts', async (req, res) => {
    try {
        const { quizId } = req.body;

        const cleanQuizId = path.basename(String(quizId || '')).trim().toLowerCase();
        const attempts = [];
        const seenEmails = new Set();

        const addAttemptRecord = (email, name, score, total, timestamp, evaluationType = 'student') => {
            const cleanEm = String(email || 'unknown').trim().toLowerCase();
            const uniqueKey = `${cleanEm}_${timestamp}`;
            if (!seenEmails.has(uniqueKey)) {
                seenEmails.add(uniqueKey);
                const isAdminEval = evaluationType === 'administrator' || score === null || score === 'Pending Admin Review';
                attempts.push({
                    email: cleanEm,
                    name: name || 'Student',
                    evaluationType: isAdminEval ? 'administrator' : 'student',
                    score: isAdminEval ? null : (Number(score) || 0),
                    total: Number(total) || 1,
                    timestamp: timestamp || new Date().toISOString()
                });
            }
        };

        // A. Check historical submissions
        const history = await getHistoricalSubmissions();
        history.forEach(s => {
            const sId = path.basename(String(s.quizId || s.chapterTitle || '')).trim().toLowerCase();
            if (sId === cleanQuizId || sId.includes(cleanQuizId)) {
                addAttemptRecord(s.email, `${s.firstName || ''} ${s.lastName || ''}`.trim(), s.score, s.total, s.timestamp, s.evaluationType);
            }
        });

        // B. Check attempts_db.json
        try {
            const attFile = path.join(__dirname, 'attempts_db.json');
            if (fs.existsSync(attFile)) {
                const db = JSON.parse(fs.readFileSync(attFile, 'utf8')) || {};
                Object.entries(db).forEach(([compoundKey, att]) => {
                    const [email, qId] = compoundKey.split('__');
                    if (qId && (qId.toLowerCase() === cleanQuizId || att.quizId?.toLowerCase() === cleanQuizId)) {
                        addAttemptRecord(email, att.name || email, att.score, att.total, att.timestamp, att.evaluationType);
                    }
                });
            }
        } catch (e) {}

        attempts.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
        res.json({ success: true, attempts });
    } catch (err) {
        res.status(500).json({ error: 'Failed to fetch test attempts.' });
    }
});

function getQuizzesFolderCatalog() {
    const folders = [
        { dir: path.join(__dirname, 'quizzes'), label: 'Mock Test (/quizzes)' },
        { dir: path.join(__dirname, 'descriptive'), label: 'Descriptive Test (/descriptive)' }
    ];
    const byId = new Map();
    const byTitle = new Map();

    for (const { dir, label } of folders) {
        if (!fs.existsSync(dir)) continue;
        const files = getAllJsonFiles(dir);
        for (const filePath of files) {
            try {
                const fileBase = path.basename(filePath, '.json');
                const normId = fileBase.trim().toLowerCase();
                const content = getCachedQuizContent(filePath);
                const title = (content && content.title) ? String(content.title).trim() : fileBase;
                const total = Array.isArray(content?.questions) ? content.questions.length : 0;
                const evalType = getQuizEvaluationType(content);
                const meta = { id: fileBase, normId, title, filePath, total, folderLabel: label, evaluationType: evalType };
                if (!byId.has(normId)) byId.set(normId, meta);
                if (!byTitle.has(title.toLowerCase())) byTitle.set(title.toLowerCase(), meta);
            } catch {}
        }
    }
    return { byId, byTitle };
}

function encodeQuizAttemptReportId(email, quizId) {
    return 'qa_' + Buffer.from(JSON.stringify({ e: String(email).trim().toLowerCase(), q: String(quizId).trim() }), 'utf8').toString('base64url');
}

function decodeQuizAttemptReportId(reportId) {
    try {
        if (!reportId || !String(reportId).startsWith('qa_')) return null;
        const parsed = JSON.parse(Buffer.from(String(reportId).slice(3), 'base64url').toString('utf8'));
        if (parsed && parsed.e && parsed.q) {
            return { email: String(parsed.e).trim().toLowerCase(), quizId: String(parsed.q).trim() };
        }
    } catch {}
    return null;
}

async function getStudentEmailNameMap() {
    const map = new Map();
    const setName = (email, fName, lName) => {
        const clean = String(email || '').trim().toLowerCase();
        if (!clean || !clean.includes('@')) return;
        const full = `${String(fName || '').trim()} ${String(lName || '').trim()}`.replace(/\s+\.$/, '').trim();
        if (full && full.toUpperCase() !== 'STUDENT' && !map.has(clean)) {
            map.set(clean, full);
        }
    };

    try {
        const profileKeys = new Set();
        if (stateStore.fallbackMap) {
            for (const k of stateStore.fallbackMap.keys()) {
                if (k.startsWith('user:profile:')) profileKeys.add(k);
            }
        }
        try {
            const rKeys = await stateStore.execCommand(['KEYS', 'user:profile:*']);
            if (Array.isArray(rKeys)) rKeys.forEach(k => profileKeys.add(k));
        } catch {}
        for (const k of profileKeys) {
            const raw = await stateStore.get(k);
            if (!raw) continue;
            const p = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (p && p.email) setName(p.email, p.firstName, p.lastName);
        }
    } catch {}

    try {
        if (fs.existsSync(USERS_FILE_PATH)) {
            const localUsers = JSON.parse(await fs.promises.readFile(USERS_FILE_PATH, 'utf8')) || {};
            Object.values(localUsers).forEach(p => {
                if (p && p.email) setName(p.email, p.firstName, p.lastName);
            });
        }
    } catch {}

    try {
        const history = await getHistoricalSubmissions();
        for (let i = history.length - 1; i >= 0; i--) {
            const s = history[i];
            if (s && s.email) setName(s.email, s.firstName, s.lastName);
        }
    } catch {}

    return map;
}

async function getQuizFolderAttemptReports() {
    const { byId, byTitle } = getQuizzesFolderCatalog();
    if (byId.size === 0) return [];

    const nameMap = await getStudentEmailNameMap();
    const deduped = new Map(); // `${email}::${normQuizId}` -> summary

    const resolveQuizMeta = (rawQuizId, rawTitle = '') => {
        const normId = path.basename(String(rawQuizId || '')).trim().replace(/\.json$/i, '').toLowerCase();
        if (normId && byId.has(normId)) return byId.get(normId);
        const normTitle = String(rawTitle || '').trim().toLowerCase();
        if (normTitle && byTitle.has(normTitle)) return byTitle.get(normTitle);
        if (normTitle) {
            for (const [tKey, meta] of byTitle.entries()) {
                if (normTitle.endsWith(tKey)) return meta;
            }
        }
        return null;
    };

    const addEntry = (email, rawQuizId, att, fallbackName = '') => {
        const cleanEmail = String(email || '').trim().toLowerCase();
        if (!cleanEmail || !cleanEmail.includes('@')) return;
        const meta = resolveQuizMeta(rawQuizId || att.quizId, att.chapterTitle || '');
        if (!meta) return; // Strictly include only tests from the /quizzes folder

        const key = `${cleanEmail}::${meta.normId}`;
        if (deduped.has(key)) return;

        const storedQuizId = path.basename(String(att.quizId || rawQuizId || meta.id)).trim().replace(/\.json$/i, '');
        const evalType = att.evaluationType || meta.evaluationType || 'student';
        const isAdminEval = evalType === 'administrator';
        const total = Number(att.total) || meta.total || 0;
        const correct = isAdminEval ? null : (Number(att.correct !== undefined ? att.correct : att.score) || 0);
        const attempted = att.attempted !== undefined ? Number(att.attempted) : (correct || 0);
        const incorrect = isAdminEval ? null : Number(att.incorrect !== undefined ? att.incorrect : Math.max(0, attempted - correct));
        const skipped = Number(att.skipped !== undefined ? att.skipped : Math.max(0, total - attempted));
        const percentage = (!isAdminEval && total > 0) ? Number(((correct / total) * 100).toFixed(1)) : null;
        const studentName = nameMap.get(cleanEmail) || fallbackName || cleanEmail.split('@')[0].toUpperCase();

        deduped.set(key, {
            reportId: encodeQuizAttemptReportId(cleanEmail, storedQuizId),
            sessionId: `quiz::${meta.normId}`,
            sourceType: 'quiz',
            evaluationType: evalType,
            roomName: meta.folderLabel || 'Mock Test (/quizzes)',
            quizId: storedQuizId,
            quizFile: meta.id,
            quizTitle: meta.title,
            studentName,
            email: cleanEmail,
            correct,
            incorrect,
            attempted,
            skipped,
            total,
            percentage,
            publishedResult: (att.publishedResult && att.publishedResult.pdfId) ? att.publishedResult : null,
            endedAt: att.timestamp || ''
        });
    };

    // 1. Scan Redis attempt:v1:* (authoritative permanent store)
    try {
        const attKeys = new Set();
        if (stateStore.fallbackMap) {
            for (const k of stateStore.fallbackMap.keys()) {
                if (k.startsWith('attempt:v1:')) attKeys.add(k);
            }
        }
        try {
            const rKeys = await stateStore.execCommand(['KEYS', 'attempt:v1:*']);
            if (Array.isArray(rKeys)) rKeys.forEach(k => attKeys.add(k));
        } catch {}

        for (const k of attKeys) {
            const rest = k.replace(/^attempt:v1:/i, '');
            const idx = rest.indexOf(':');
            if (idx === -1) continue;
            const email = rest.slice(0, idx);
            const qId = rest.slice(idx + 1);
            const raw = await stateStore.get(k);
            if (!raw) continue;
            const att = typeof raw === 'string' ? JSON.parse(raw) : raw;
            if (att) addEntry(email, qId, att);
        }
    } catch {}

    // 2. Scan local attempts_db.json
    try {
        if (fs.existsSync(ATTEMPTS_FILE_PATH)) {
            const db = JSON.parse(await fs.promises.readFile(ATTEMPTS_FILE_PATH, 'utf8')) || {};
            for (const [compoundKey, att] of Object.entries(db)) {
                const splitIdx = compoundKey.indexOf('__');
                if (splitIdx === -1) continue;
                const email = compoundKey.slice(0, splitIdx);
                const qId = compoundKey.slice(splitIdx + 2);
                if (att) addEntry(email, qId, att);
            }
        }
    } catch {}

    // 3. Fallback: scan historical submissions for older attempts without an attempt:v1:* record
    try {
        const history = await getHistoricalSubmissions();
        for (let i = history.length - 1; i >= 0; i--) {
            const s = history[i];
            if (!s || !s.email) continue;
            const fName = `${s.firstName || ''} ${s.lastName || ''}`.trim();
            addEntry(s.email, s.quizId || '', s, fName);
        }
    } catch {}

    return Array.from(deduped.values());
}

async function getQuizFolderAttemptDetail(reportId) {
    const decoded = decodeQuizAttemptReportId(reportId);
    if (!decoded) return null;

    const { byId, byTitle } = getQuizzesFolderCatalog();
    const normId = path.basename(decoded.quizId).trim().replace(/\.json$/i, '').toLowerCase();
    const meta = byId.get(normId);
    if (!meta) return null;

    const content = getCachedQuizContent(meta.filePath);
    const realQuestions = Array.isArray(content?.questions) ? content.questions : [];
    const nameMap = await getStudentEmailNameMap();

    let savedAttempt = await getPermanentStudentAttempt(decoded.email, decoded.quizId);
    if (!savedAttempt && decoded.quizId !== meta.id) {
        savedAttempt = await getPermanentStudentAttempt(decoded.email, meta.id);
    }

    if (savedAttempt) {
        const evalType = savedAttempt.evaluationType || meta.evaluationType || 'student';
        const isAdminEval = evalType === 'administrator';
        const breakdown = await buildDetailedQuizBreakdownList(
            realQuestions,
            savedAttempt.userAnswers || {},
            savedAttempt.seedKey || '',
            savedAttempt.quizId || decoded.quizId,
            { evaluationType: evalType, includeImages: true }
        );
        const total = realQuestions.length || Number(savedAttempt.total) || 0;
        const correct = isAdminEval ? null : (Number(savedAttempt.correct !== undefined ? savedAttempt.correct : savedAttempt.score) || 0);
        const attempted = savedAttempt.attempted !== undefined ? Number(savedAttempt.attempted) : (correct || 0);
        const incorrect = isAdminEval ? null : Number(savedAttempt.incorrect !== undefined ? savedAttempt.incorrect : Math.max(0, attempted - correct));
        const skipped = Number(savedAttempt.skipped !== undefined ? savedAttempt.skipped : Math.max(0, total - attempted));
        return {
            reportId,
            sessionId: `quiz::${meta.normId}`,
            sourceType: 'quiz',
            evaluationType: evalType,
            roomName: meta.folderLabel || 'Mock Test (/quizzes)',
            quizId: meta.id,
            quizFile: meta.id,
            quizTitle: meta.title,
            studentName: nameMap.get(decoded.email) || decoded.email.split('@')[0].toUpperCase(),
            email: decoded.email,
            percentage: (!isAdminEval && total > 0) ? Number(((correct / total) * 100).toFixed(1)) : null,
            endedAt: savedAttempt.timestamp || '',
            scorecard: { correct, incorrect, attempted, skipped, total },
            breakdown
        };
    }

    // Fallback to historical submission record (legacy attempts before per-answer storage)
    const history = await getHistoricalSubmissions();
    for (let i = history.length - 1; i >= 0; i--) {
        const s = history[i];
        if (!s || String(s.email || '').trim().toLowerCase() !== decoded.email) continue;
        const sId = path.basename(String(s.quizId || '')).trim().replace(/\.json$/i, '').toLowerCase();
        const sTitle = String(s.chapterTitle || '').trim().toLowerCase();
        const isMatch = (sId && sId === meta.normId) || (sTitle && (sTitle === meta.title.toLowerCase() || sTitle.endsWith(meta.title.toLowerCase()) || byTitle.get(sTitle)?.normId === meta.normId));
        if (!isMatch) continue;

        const total = Number(s.total) || realQuestions.length || 0;
        const correct = Number(s.correct !== undefined ? s.correct : s.score) || 0;
        const attempted = s.attempted !== undefined ? Number(s.attempted) : correct;
        const incorrect = Number(s.incorrect !== undefined ? s.incorrect : Math.max(0, attempted - correct));
        const skipped = Number(s.skipped !== undefined ? s.skipped : Math.max(0, total - attempted));
        const fullName = nameMap.get(decoded.email) || `${s.firstName || ''} ${s.lastName || ''}`.trim() || decoded.email.split('@')[0].toUpperCase();

        return {
            reportId,
            sessionId: `quiz::${meta.normId}`,
            sourceType: 'quiz',
            roomName: 'Mock Test (/quizzes)',
            quizId: meta.id,
            quizFile: meta.id,
            quizTitle: meta.title,
            studentName: fullName,
            email: decoded.email,
            percentage: total > 0 ? Number(((correct / total) * 100).toFixed(1)) : 0.0,
            endedAt: s.timestamp || '',
            scorecard: { correct, incorrect, skipped, total },
            breakdown: []
        };
    }

    return null;
}

async function deleteQuizFolderAttempt(reportId) {
    const decoded = decodeQuizAttemptReportId(reportId);
    if (!decoded) return false;

    const cleanEmail = decoded.email;
    const normTargetId = path.basename(decoded.quizId).trim().replace(/\.json$/i, '').toLowerCase();
    const { byId } = getQuizzesFolderCatalog();
    const meta = byId.get(normTargetId);
    const normTargetTitle = meta ? meta.title.toLowerCase() : '';

    // 0. Clean up any uploaded answer images attached to this attempt
    try {
        const existingAttempt = (await getPermanentStudentAttempt(cleanEmail, decoded.quizId)) ||
            (meta ? await getPermanentStudentAttempt(cleanEmail, meta.id) : null);
        if (existingAttempt && existingAttempt.userAnswers) {
            for (const v of Object.values(existingAttempt.userAnswers)) {
                if (typeof v === 'string' && v.startsWith('IMG_REF::')) {
                    await deleteAnswerImage(v);
                }
            }
        }
        if (existingAttempt && existingAttempt.publishedResult && existingAttempt.publishedResult.pdfId) {
            await deletePublishedResultPdf(existingAttempt.publishedResult.pdfId);
        }
    } catch {}

    // 1. Delete matching Redis & fallbackMap attempt:v1:<email>:<quizId> keys
    const prefix = `attempt:v1:${cleanEmail}:`;
    const candidateKeys = new Set([`${prefix}${decoded.quizId}`]);
    if (meta) candidateKeys.add(`${prefix}${meta.id}`);
    if (stateStore.fallbackMap) {
        for (const k of stateStore.fallbackMap.keys()) {
            if (k.startsWith(prefix)) candidateKeys.add(k);
        }
    }
    try {
        const rKeys = await stateStore.execCommand(['KEYS', `${prefix}*`]);
        if (Array.isArray(rKeys)) rKeys.forEach(k => candidateKeys.add(k));
    } catch {}

    for (const k of candidateKeys) {
        const qPart = path.basename(k.slice(prefix.length)).trim().replace(/\.json$/i, '').toLowerCase();
        if (qPart === normTargetId) {
            await stateStore.del(k);
        }
    }

    // 2. Delete from local attempts_db.json
    try {
        if (fs.existsSync(ATTEMPTS_FILE_PATH)) {
            const db = JSON.parse(await fs.promises.readFile(ATTEMPTS_FILE_PATH, 'utf8')) || {};
            let changed = false;
            for (const k of Object.keys(db)) {
                const splitIdx = k.indexOf('__');
                if (splitIdx === -1) continue;
                const em = k.slice(0, splitIdx).trim().toLowerCase();
                const qPart = path.basename(k.slice(splitIdx + 2)).trim().replace(/\.json$/i, '').toLowerCase();
                if (em === cleanEmail && qPart === normTargetId) {
                    delete db[k];
                    changed = true;
                }
            }
            if (changed) {
                await fs.promises.writeFile(ATTEMPTS_FILE_PATH, JSON.stringify(db, null, 2), { mode: 0o600 });
            }
        }
    } catch {}

    // 3. Filter this specific quiz attempt out of submissions.json & Redis global history
    const matchesTargetSubmission = (s) => {
        if (!s || String(s.email || '').trim().toLowerCase() !== cleanEmail) return false;
        const sId = path.basename(String(s.quizId || '')).trim().replace(/\.json$/i, '').toLowerCase();
        if (sId && sId === normTargetId) return true;
        if (!sId && normTargetTitle && s.chapterTitle) {
            const st = String(s.chapterTitle).trim().toLowerCase();
            return st === normTargetTitle || st.endsWith(normTargetTitle);
        }
        return false;
    };

    try {
        const subFile = path.join(__dirname, 'submissions.json');
        if (fs.existsSync(subFile)) {
            const subs = JSON.parse(await fs.promises.readFile(subFile, 'utf8')) || [];
            if (Array.isArray(subs)) {
                const filtered = subs.filter(s => !matchesTargetSubmission(s));
                if (filtered.length !== subs.length) {
                    await fs.promises.writeFile(subFile, JSON.stringify(filtered, null, 2), { mode: 0o600 });
                }
            }
        }
    } catch {}

    try {
        const rawRedis = await stateStore.get(SUBMISSIONS_REDIS_KEY);
        if (rawRedis) {
            const parsed = typeof rawRedis === 'string' ? JSON.parse(rawRedis) : rawRedis;
            if (Array.isArray(parsed)) {
                const filtered = parsed.filter(s => !matchesTargetSubmission(s));
                if (filtered.length !== parsed.length) {
                    await stateStore.set(SUBMISSIONS_REDIS_KEY, filtered, 60 * 60 * 24 * 365 * 10);
                }
            }
        }
    } catch {}

    clearHistoricalSubmissionsCache();
    return true;
}

// 5. List all permanently archived Live Room reports + attempted /quizzes test reports
app.post('/api/admin/live-reports/list', async (req, res) => {
    try {

        // Auto-recover any recently ended live rooms still within their 8-hour Redis TTL
        try {
            const boardKeys = new Set();
            if (stateStore.fallbackMap) {
                for (const k of stateStore.fallbackMap.keys()) {
                    if (k.startsWith('live:board:')) boardKeys.add(k);
                }
            }
            try {
                const redisKeys = await stateStore.execCommand(['KEYS', 'live:board:*']);
                if (Array.isArray(redisKeys)) redisKeys.forEach(k => boardKeys.add(k));
            } catch {}

            for (const bKey of boardKeys) {
                const cleanId = bKey.replace(/^live:board:/, '');
                const rawState = await stateStore.get(`live:state:${cleanId}`);
                if (!rawState) continue;
                const st = typeof rawState === 'string' ? JSON.parse(rawState) : rawState;
                if (!st || st.status !== 'ended' || !st.activeQuizFile || st.activeQuizType === 'pdf' || String(st.activeQuizFile).toLowerCase().endsWith('.pdf')) {
                    continue;
                }
                const markerKey = `live:archived_marker:${cleanId}:${st.questionStartTime || 0}`;
                const claimed = await stateStore.setNx(markerKey, '1', 60 * 60 * 24);
                if (claimed) {
                    await archiveLiveRoomReports(cleanId, st, { onlyIfAnswersExist: false });
                }
            }
        } catch {}

        const liveReports = (await getPermanentLiveReportsIndex()).map(r => ({
            ...r,
            sourceType: r.sourceType || 'live'
        }));
        const quizReports = await getQuizFolderAttemptReports();
        const reports = [...liveReports, ...quizReports].sort(
            (a, b) => new Date(b.endedAt || 0) - new Date(a.endedAt || 0)
        );
        res.json({ success: true, reports });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load live test reports.' });
    }
});

// 6. Fetch full scorecard & breakdown for a single archived Live Room or /quizzes student report
app.post('/api/admin/live-reports/detail', async (req, res) => {
    try {
        const { reportId } = req.body;
        const cleanReportId = String(reportId || '').trim();
        const report = cleanReportId.startsWith('qa_')
            ? await getQuizFolderAttemptDetail(cleanReportId)
            : await getPermanentLiveReportDetail(cleanReportId);
        if (!report) {
            return res.status(404).json({ error: 'Archived test report not found.' });
        }
        res.json({ success: true, report });
    } catch (err) {
        res.status(500).json({ error: 'Failed to load report details.' });
    }
});



// 7. Permanently delete a single student's archived Live Room or /quizzes performance report
app.post('/api/admin/live-reports/delete', async (req, res) => {
    try {
        const { reportId } = req.body;
        const cleanReportId = String(reportId || '').trim();
        if (!cleanReportId) {
            return res.status(400).json({ error: 'Missing report ID.' });
        }
        if (cleanReportId.startsWith('qa_')) {
            await deleteQuizFolderAttempt(cleanReportId);
        } else {
            await deletePermanentLiveReport(cleanReportId);
        }
        res.json({ success: true, reportId: cleanReportId });
    } catch (err) {
        res.status(500).json({ error: 'Failed to delete test report.' });
    }
});

// 8. Admin: Upload & Publish Checked Result PDF for an Individual Student ("type": "administrator" tests)
app.post('/api/admin/live-reports/publish-result', (req, res, next) => {
    submitJsonParser(req, res, (err) => {
        if (err) return res.status(400).json({ success: false, error: 'PDF payload too large (max 10 MB) or malformed.' });
        next();
    });
}, async (req, res) => {
    try {
        const { reportId, pdfBase64, fileName } = req.body || {};
        const decoded = decodeQuizAttemptReportId(String(reportId || '').trim());
        if (!decoded) {
            return res.status(400).json({ success: false, error: 'Invalid report ID for result publishing.' });
        }

        const { byId } = getQuizzesFolderCatalog();
        const normId = path.basename(decoded.quizId).trim().replace(/\.json$/i, '').toLowerCase();
        const meta = byId.get(normId);
        if (!meta) {
            return res.status(404).json({ success: false, error: 'Quiz file not found.' });
        }

        let targetQuizId = decoded.quizId;
        let savedAttempt = await getPermanentStudentAttempt(decoded.email, decoded.quizId);
        if (!savedAttempt && decoded.quizId !== meta.id) {
            savedAttempt = await getPermanentStudentAttempt(decoded.email, meta.id);
            if (savedAttempt) targetQuizId = meta.id;
        }
        if (!savedAttempt) {
            return res.status(404).json({ success: false, error: 'Student submission record not found.' });
        }

        const evalType = savedAttempt.evaluationType || meta.evaluationType || 'student';
        if (evalType !== 'administrator') {
            return res.status(400).json({ success: false, error: 'Checked PDF publishing is only enabled for administrator-evaluated tests.' });
        }

        const parsedPdf = parseSafeBase64Pdf(pdfBase64);
        if (!parsedPdf) {
            return res.status(400).json({ success: false, error: 'Invalid PDF file. Please upload an authentic PDF up to 10 MB.' });
        }

        // Replace any previously published PDF cleanly
        if (savedAttempt.publishedResult && savedAttempt.publishedResult.pdfId) {
            await deletePublishedResultPdf(savedAttempt.publishedResult.pdfId);
        }

        const publishedResult = await savePublishedResultPdf(
            decoded.email,
            targetQuizId,
            fileName || `${meta.id}_Checked_Result.pdf`,
            parsedPdf.buffer,
            parsedPdf.base64
        );

        savedAttempt.publishedResult = publishedResult;
        savedAttempt.evaluationType = 'administrator';
        await savePermanentStudentAttempt(decoded.email, targetQuizId, savedAttempt);

        res.json({ success: true, reportId, publishedResult });
    } catch (err) {
        console.error('Publish result PDF error:', err);
        res.status(500).json({ success: false, error: 'Failed to publish checked PDF.' });
    }
});

// 9. Admin: Preview/Download Published Checked PDF
app.post('/api/admin/live-reports/published-pdf', async (req, res) => {
    try {
        const decoded = decodeQuizAttemptReportId(String(req.body?.reportId || '').trim());
        if (!decoded) return res.status(400).json({ error: 'Invalid report ID.' });

        const { byId } = getQuizzesFolderCatalog();
        const normId = path.basename(decoded.quizId).trim().replace(/\.json$/i, '').toLowerCase();
        const meta = byId.get(normId);

        let savedAttempt = await getPermanentStudentAttempt(decoded.email, decoded.quizId);
        if (!savedAttempt && meta && decoded.quizId !== meta.id) {
            savedAttempt = await getPermanentStudentAttempt(decoded.email, meta.id);
        }
        if (!savedAttempt?.publishedResult?.pdfId) {
            return res.status(404).json({ error: 'No published PDF found for this student.' });
        }

        const loaded = await loadPublishedResultPdf(savedAttempt.publishedResult.pdfId, decoded.email);
        if (!loaded) return res.status(404).json({ error: 'Published PDF file not found.' });

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="${loaded.fileName.replace(/"/g, '')}"`);
        res.setHeader('Cache-Control', 'no-store');
        return res.send(loaded.buffer);
    } catch (err) {
        return res.status(500).json({ error: 'Failed to load published PDF.' });
    }
});



app.get(/.*/, (req, res) => {
    if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'API endpoint not found.' });

    const p = req.path.toLowerCase();
    if (p.includes('live-room') || p.includes('liveroom') || p.includes('live-test') || p.includes('livetest')) {
        return serveDynamicHtml(req, res, 'livetest.html', '/live-room');
    }
    if (p.includes('mock-tests') || p.includes('test-portal')) {
        return serveDynamicHtml(req, res, 'test-portal.html', '/mock-tests');
    }
    if (p.includes('study-notes') || p.includes('notes')) {
        return serveDynamicHtml(req, res, 'notes.html', '/study-notes');
    }
    if (p.includes('descriptive')) {
        return serveDynamicHtml(req, res, 'descriptive.html', '/descriptive-papers');
    }
    if (p.includes('admin-live') || p.includes('adminlive')) {
        return serveDynamicHtml(req, res, 'admin-live.html', '/admin-live');
    }

    res.redirect(302, '/');
});

const PING_INTERVAL = 14 * 60 * 1000;
const PING_URL = process.env.PING_URL || 'https://pioneersprep.in/ping';
setInterval(() => {
    const handler = PING_URL.startsWith('https') ? https : http;
    handler.get(PING_URL, (res) => console.log(`[Keep-Awake] Ping Status: ${res.statusCode} at ${new Date().toISOString()}`)).on('error', (err) => console.warn(`[Keep-Awake] Ping failed: ${err.message}`));
}, PING_INTERVAL);

server.listen(PORT, () => console.log(`Server running on port ${PORT}`));