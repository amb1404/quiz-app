// src/routes/admin.js
const fs = require('fs');
const path = require('path');

const {
    ROOT_DIR,
    TOKEN_MAX_AGE_SEC,
    SUBMISSIONS_REDIS_KEY
} = require('../config');

const { stateStore } = require('../services/stateStore');
const { getRecentSecurityEvents, logSecurityEvent } = require('../services/securityLogger');

const {
    submitJsonParser,
    getStudentWatermarkBits,
    extractInvisibleWatermarkBits,
    requireAdminAuth
} = require('../middleware/security');

const { validatePublishResultBody } = require('../middleware/validators');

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
    getPermanentStudentAttempt,
    getRegisteredStudentProfile,
    saveRegisteredStudentProfile,
    generateStudentId
} = require('../services/storage');

const {
    getQuizEvaluationType,
    buildDetailedQuizBreakdownList
} = require('../services/quizEngine');

const {
    getPermanentLiveReportsIndex,
    getPermanentLiveReportDetail,
    archiveLiveRoomReports,
    deletePermanentLiveReport
} = require('./live');

// ============================================================================
// 1. ADMIN REPORT CATALOG & QUIZ ATTEMPT MANAGEMENT HELPERS
// ============================================================================
function getQuizzesFolderCatalog() {
    const folders = [
        { dir: path.join(ROOT_DIR, 'quizzes'), label: 'Mock Test (/quizzes)' },
        { dir: path.join(ROOT_DIR, 'descriptive'), label: 'Descriptive Test (/descriptive)' }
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
        const subFile = path.join(ROOT_DIR, 'submissions.json');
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

// ============================================================================
// 2. ADMIN CONTROL SYSTEM ROUTES
// ============================================================================
function registerAdminRoutes(app) {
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
                const attFile = path.join(ROOT_DIR, 'attempts_db.json');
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

    // 1. Get all registered accounts, test histories, and purchase records (Deduplicated)
    app.post('/api/admin/users/list', async (req, res) => {
        try {

            const usersMap = new Map();

            const registerUser = (email, fName = 'STUDENT', lName = '.', studentId = '') => {
                const cleanEmail = String(email || '').trim().toLowerCase();
                if (!cleanEmail || !cleanEmail.includes('@')) return null;
                const cleanSid = String(studentId || '').trim().toUpperCase();
                if (!usersMap.has(cleanEmail)) {
                    usersMap.set(cleanEmail, {
                        email: cleanEmail,
                        firstName: String(fName || 'STUDENT').trim().toUpperCase(),
                        lastName: String(lName || '.').trim().toUpperCase(),
                        studentId: cleanSid,
                        attemptsMap: new Map(), // Deduplicates attempts across submissions.json & attempts_db.json
                        purchasesSet: new Set()
                    });
                } else {
                    const existing = usersMap.get(cleanEmail);
                    if (existing.firstName === 'STUDENT' && fName && fName !== 'STUDENT') {
                        existing.firstName = String(fName).trim().toUpperCase();
                        existing.lastName = String(lName || '.').trim().toUpperCase();
                    }
                    if (!existing.studentId && cleanSid) {
                        existing.studentId = cleanSid;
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

            // A. Scan Redis & local user profiles + purchases
            try {
                const profileKeys = await getMatchingKeys('user:profile:');
                for (const k of profileKeys) {
                    const raw = await stateStore.get(k);
                    if (raw) {
                        const p = typeof raw === 'string' ? JSON.parse(raw) : raw;
                        if (p && p.email) registerUser(p.email, p.firstName, p.lastName, p.studentId);
                    }
                }

                try {
                    if (fs.existsSync(USERS_FILE_PATH)) {
                        const localUsers = JSON.parse(await fs.promises.readFile(USERS_FILE_PATH, 'utf8')) || {};
                        Object.values(localUsers).forEach(p => {
                            if (p && p.email) registerUser(p.email, p.firstName, p.lastName, p.studentId);
                        });
                    }
                } catch (e) {}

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
                const attFile = path.join(ROOT_DIR, 'attempts_db.json');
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

            const usersList = Array.from(usersMap.values()).map(u => {
                const fullNameForId = (u.lastName && u.lastName !== '.')
                    ? `${u.firstName} ${u.lastName}`.trim()
                    : u.firstName;
                const resolvedStudentId = u.studentId || generateStudentId(fullNameForId, u.email);
                return {
                    email: u.email,
                    firstName: u.firstName,
                    lastName: u.lastName,
                    studentId: resolvedStudentId,
                    attempts: Array.from(u.attemptsMap.values()),
                    purchases: Array.from(u.purchasesSet)
                };
            });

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
                    const attFile = path.join(ROOT_DIR, 'attempts_db.json');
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
                    const subFile = path.join(ROOT_DIR, 'submissions.json');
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
                    const usersFile = path.join(ROOT_DIR, 'users.json');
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

    // 2B. Precisely edit a registered student's name (preserves permanent Student ID, phone & all history/purchases)
    app.post('/api/admin/users/update-name', async (req, res) => {
        try {
            const cleanEmail = String(req.body?.email || '').trim().toLowerCase();
            if (!cleanEmail || !cleanEmail.includes('@')) {
                return res.status(400).json({ success: false, error: 'Valid student email is required.' });
            }

            const rawName = String(req.body?.fullName || '').trim().replace(/\s+/g, ' ');
            if (rawName.length < 2 || rawName.length > 80 || !/^[a-zA-Z][a-zA-Z0-9\s.\-'()]{1,79}$/.test(rawName)) {
                return res.status(400).json({
                    success: false,
                    error: 'Name must be 2-80 characters, start with a letter, and contain only valid name characters.'
                });
            }

            const cleanedUpper = rawName.toUpperCase();
            const parts = cleanedUpper.split(' ').filter(Boolean);
            const finalFirstName = parts[0].slice(0, 60);
            const finalLastName = parts.length > 1 ? parts.slice(1).join(' ').slice(0, 60) : '.';
            const displayFullName = finalLastName !== '.' ? `${finalFirstName} ${finalLastName}` : finalFirstName;

            // Load existing profile first so permanent phone & studentId stay locked
            const existingProfile = await getRegisteredStudentProfile(cleanEmail);
            const preservedStudentId = (existingProfile && existingProfile.studentId)
                ? existingProfile.studentId
                : generateStudentId(displayFullName, cleanEmail);

            const updatedProfile = await saveRegisteredStudentProfile(cleanEmail, finalFirstName, finalLastName, {
                phone: existingProfile?.phone || '',
                studentId: preservedStudentId
            });

            // Sync updated name into submissions.json, Redis global history & attempts_db.json
            try {
                const subFile = path.join(ROOT_DIR, 'submissions.json');
                if (fs.existsSync(subFile)) {
                    const subs = JSON.parse(await fs.promises.readFile(subFile, 'utf8')) || [];
                    if (Array.isArray(subs)) {
                        let changed = false;
                        for (const s of subs) {
                            if (s && String(s.email || '').trim().toLowerCase() === cleanEmail) {
                                s.firstName = finalFirstName;
                                s.lastName = finalLastName;
                                if (s.name !== undefined) s.name = displayFullName;
                                changed = true;
                            }
                        }
                        if (changed) {
                            await fs.promises.writeFile(subFile, JSON.stringify(subs, null, 2), { mode: 0o600 });
                        }
                    }
                }
            } catch (e) {}

            try {
                const rawRedis = await stateStore.get(SUBMISSIONS_REDIS_KEY);
                if (rawRedis) {
                    const parsed = typeof rawRedis === 'string' ? JSON.parse(rawRedis) : rawRedis;
                    if (Array.isArray(parsed)) {
                        let changed = false;
                        for (const s of parsed) {
                            if (s && String(s.email || '').trim().toLowerCase() === cleanEmail) {
                                s.firstName = finalFirstName;
                                s.lastName = finalLastName;
                                if (s.name !== undefined) s.name = displayFullName;
                                changed = true;
                            }
                        }
                        if (changed) {
                            await stateStore.set(SUBMISSIONS_REDIS_KEY, parsed, 60 * 60 * 24 * 365 * 10);
                        }
                    }
                }
            } catch (e) {}

            try {
                if (fs.existsSync(ATTEMPTS_FILE_PATH)) {
                    const db = JSON.parse(await fs.promises.readFile(ATTEMPTS_FILE_PATH, 'utf8')) || {};
                    let changed = false;
                    for (const [k, att] of Object.entries(db)) {
                        if (k.toLowerCase().startsWith(`${cleanEmail}__`) && att && typeof att === 'object') {
                            att.firstName = finalFirstName;
                            att.lastName = finalLastName;
                            att.name = displayFullName;
                            changed = true;
                        }
                    }
                    if (changed) {
                        await fs.promises.writeFile(ATTEMPTS_FILE_PATH, JSON.stringify(db, null, 2), { mode: 0o600 });
                    }
                }
            } catch (e) {}

            clearHistoricalSubmissionsCache();

            logSecurityEvent({
                event: 'ADMIN_STUDENT_NAME_UPDATED',
                severity: 'info',
                req,
                actor: 'admin',
                details: { email: cleanEmail, newName: displayFullName, studentId: updatedProfile.studentId }
            });

            return res.json({
                success: true,
                email: cleanEmail,
                firstName: finalFirstName,
                lastName: finalLastName,
                fullName: displayFullName,
                studentId: updatedProfile.studentId
            });
        } catch (err) {
            return res.status(500).json({ success: false, error: 'Failed to update student name.' });
        }
    });

    // 3. List all JSON files across all folders for the dropdown
    app.post('/api/admin/json-files/list', async (req, res) => {
        try {

            const allFolders = [
                path.join(ROOT_DIR, 'quizzes'),
                path.join(ROOT_DIR, 'descriptive'),
                path.join(ROOT_DIR, 'livemock'),
                path.join(ROOT_DIR, 'notes')
            ];

            const jsonFiles = [];
            allFolders.forEach(folder => {
                if (fs.existsSync(folder)) {
                    const files = getAllJsonFiles(folder);
                    files.forEach(filePath => {
                        const fileName = path.basename(filePath, '.json');
                        const relativePath = path.relative(ROOT_DIR, filePath).replace(/\\/g, '/');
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
                const attFile = path.join(ROOT_DIR, 'attempts_db.json');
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

            const nameMap = await getStudentEmailNameMap();
            const liveReports = (await getPermanentLiveReportsIndex()).map(r => {
                const em = String(r.email || '').trim().toLowerCase();
                return {
                    ...r,
                    studentName: (em && nameMap.get(em)) || r.studentName,
                    sourceType: r.sourceType || 'live'
                };
            });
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
            if (!cleanReportId.startsWith('qa_') && report.email) {
                const nameMap = await getStudentEmailNameMap();
                const latestName = nameMap.get(String(report.email).trim().toLowerCase());
                if (latestName) report.studentName = latestName;
            }
            if (report.email) {
                const cleanEm = String(report.email).trim().toLowerCase();
                const prof = await getRegisteredStudentProfile(cleanEm);
                if (prof && prof.studentId) {
                    report.studentId = String(prof.studentId).trim().toUpperCase();
                } else {
                    const cleanName = String(report.studentName || '').replace(/\s*\([^)]*·[a-f0-9]{3}\)\s*$/i, '').trim();
                    report.studentId = generateStudentId(cleanName, cleanEm);
                }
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
    }, validatePublishResultBody, async (req, res) => {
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

    // 10. Admin: View Recent Centralized Security Audit Events
    app.post('/api/admin/security-events', async (req, res) => {
        try {
            const { limit, severity } = req.body || {};
            const events = await getRecentSecurityEvents({ limit, severity });
            res.json({ success: true, count: events.length, events });
        } catch (err) {
            res.status(500).json({ success: false, error: 'Failed to load security audit events.' });
        }
    });
}

module.exports = {
    registerAdminRoutes,
    getQuizzesFolderCatalog
};