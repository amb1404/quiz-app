// src/services/storage.js
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const {
    ROOT_DIR,
    CACHE_TTL_MS,
    SUBMISSIONS_REDIS_KEY
} = require('../config');

const {
    stateStore,
    setBoundedMap
} = require('./stateStore');

// ============================================================================
// 1. FILE SYSTEM CACHES & CONTENT RESOLVERS
// ============================================================================
const fsCache = {
    quizzesList: { data: null, expiresAt: 0 },
    quizPaths: { data: null, expiresAt: 0 },
    quizContentByPath: new Map(),
    notesList: { data: null, expiresAt: 0 },
    notePaths: { data: null, expiresAt: 0 },
    descList: { data: null, expiresAt: 0 },
    descPaths: { data: null, expiresAt: 0 }
};

const RESERVED_JSON_NAMES = new Set(['submissions', 'package', 'package-lock', 'quizzes', 'notes', 'descriptive']);

function getAllJsonFiles(dir, fileList = []) {
    if (!fs.existsSync(dir)) return fileList;
    const files = fs.readdirSync(dir);
    for (const file of files) {
        const filePath = path.join(dir, file);
        if (fs.statSync(filePath).isDirectory()) getAllJsonFiles(filePath, fileList);
        else if (file.toLowerCase().endsWith('.json')) fileList.push(filePath);
    }
    return fileList;
}

function getCachedQuizFiles() {
    const now = Date.now();
    if (fsCache.quizPaths.data && now < fsCache.quizPaths.expiresAt) return fsCache.quizPaths.data;
    
    const quizzesDir = path.join(ROOT_DIR, 'quizzes');
    if (!fs.existsSync(quizzesDir)) fs.mkdirSync(quizzesDir, { recursive: true });
    let files = getAllJsonFiles(quizzesDir);

    // Recursively scan the descriptive folder for JSON tests so they can be executed by the quiz engine
    const descDir = path.join(ROOT_DIR, 'descriptive');
    if (fs.existsSync(descDir)) {
        files = files.concat(getAllJsonFiles(descDir));
    }

    fsCache.quizPaths = { data: files, expiresAt: now + CACHE_TTL_MS };
    return files;
}

function getCachedQuizContent(filePath) {
    if (!filePath) return null;
    const now = Date.now();
    const cached = fsCache.quizContentByPath.get(filePath);
    if (cached && now < cached.expiresAt) return cached.content;

    const raw = fs.readFileSync(filePath, 'utf8');
    const content = JSON.parse(raw);
    setBoundedMap(fsCache.quizContentByPath, filePath, { content, expiresAt: now + CACHE_TTL_MS });
    return content;
}

function resolveSafeQuizPath(rawId) {
    if (!rawId || typeof rawId !== 'string') return null;
    const cleanId = path.basename(rawId.trim());
    if (!/^[a-zA-Z0-9_\-\s\(\)\.]+$/.test(cleanId)) return null;
    if (RESERVED_JSON_NAMES.has(cleanId.toLowerCase())) return null;

    const allJsonFiles = getCachedQuizFiles();
    const target1 = cleanId + '.json';
    const target2 = cleanId + '-questions.json';
    const target3 = cleanId;

    const matchedPath = allJsonFiles.find(filePath => {
        const fileName = path.basename(filePath);
        return fileName === target1 || fileName === target2 || fileName === target3;
    });
    return matchedPath || null;
}


function getAllPdfFiles(dir, fileList = []) {
    if (!fs.existsSync(dir)) return fileList;
    const files = fs.readdirSync(dir);
    for (const file of files) {
        const filePath = path.join(dir, file);
        if (fs.statSync(filePath).isDirectory()) getAllPdfFiles(filePath, fileList);
        else if (file.toLowerCase().endsWith('.pdf')) fileList.push(filePath);
    }
    return fileList;
}

function getCachedNoteFiles() {
    const now = Date.now();
    if (fsCache.notePaths.data && now < fsCache.notePaths.expiresAt) return fsCache.notePaths.data;
    const notesDir = path.join(ROOT_DIR, 'notes');
    if (!fs.existsSync(notesDir)) fs.mkdirSync(notesDir, { recursive: true });
    const files = getAllPdfFiles(notesDir);
    fsCache.notePaths = { data: files, expiresAt: now + CACHE_TTL_MS };
    return files;
}

function getCachedDescFiles() {
    const now = Date.now();
    if (fsCache.descPaths.data && now < fsCache.descPaths.expiresAt) return fsCache.descPaths.data;
    const descDir = path.join(ROOT_DIR, 'descriptive');
    if (!fs.existsSync(descDir)) fs.mkdirSync(descDir, { recursive: true });
    ['IX', 'X', 'XI', 'XII'].forEach(c => {
        const cDir = path.join(descDir, c);
        if (!fs.existsSync(cDir)) fs.mkdirSync(cDir, { recursive: true });
    });
    let files = getAllPdfFiles(descDir);
    files = files.concat(getAllJsonFiles(descDir));
    fsCache.descPaths = { data: files, expiresAt: now + CACHE_TTL_MS };
    return files;
}

function resolveSafeNotePath(rawFileName) {
    if (!rawFileName || typeof rawFileName !== 'string') return null;
    const cleanName = path.basename(rawFileName.trim());
    const allPdfFiles = getCachedNoteFiles();
    return allPdfFiles.find(filePath => path.basename(filePath).toLowerCase() === cleanName.toLowerCase()) || null;
}

function resolveSafeDescriptivePath(rawFileName) {
    if (!rawFileName || typeof rawFileName !== 'string') return null;
    const cleanName = path.basename(rawFileName.trim());
    const allPdfFiles = getCachedDescFiles();
    return allPdfFiles.find(filePath => path.basename(filePath).toLowerCase() === cleanName.toLowerCase()) || null;
}

function parsePdfMetadata(fileName) {
    let isAvailable = true;
    let isPremium = false;
    let isUltra = false;
    let price = 0;
    let cleanFileName = fileName;

    if (cleanFileName.toUpperCase().startsWith('SOON_')) {
        isAvailable = false;
        cleanFileName = cleanFileName.replace(/^SOON_/i, '');
    } else if (cleanFileName.toUpperCase().startsWith('ULTRA_') || cleanFileName.toUpperCase().startsWith('PRO_')) {
        isPremium = true;
        if (cleanFileName.toUpperCase().startsWith('ULTRA_')) {
            isUltra = true;
        }
        const priceMatch = cleanFileName.match(/^(?:PRO|ULTRA)_(\d+)_/i);
        if (priceMatch) {
            price = parseInt(priceMatch[1], 10);
            cleanFileName = cleanFileName.replace(/^(?:PRO|ULTRA)_\d+_/i, '');
        } else {
            price = 49;
            cleanFileName = cleanFileName.replace(/^(?:PRO|ULTRA)_/i, '');
        }
    }

    const title = path.basename(cleanFileName, '.pdf')
        .replace(/[_]/g, ' ')
        .replace(/-/g, ' ')
        .replace(/class\s*(9|10|11|12|ix|x|xi|xii)/gi, '')
        .replace(/(physics|chemistry|biology)/gi, '')
        .trim()
        .replace(/\b\w/g, c => c.toUpperCase());

    return {
        name: title || cleanFileName,
        fileName,
        isAvailable,
        isPremium,
        isUltra,
        price
    };
}


// ============================================================================
// 2. ANSWER IMAGE & CHECKED RESULT PDF STORAGE
// ============================================================================
const MAX_BASE64_IMAGE_LENGTH = 2 * 1024 * 1024;

function isSafeBase64Image(str) {
    if (typeof str !== 'string') return false;
    const trimmed = str.trim();
    if (trimmed.length === 0 || trimmed.length > MAX_BASE64_IMAGE_LENGTH) return false;

    const match = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(trimmed);
    if (!match) return false;

    const mimeSubtype = match[1].toLowerCase();
    const b64Payload = match[2];
    if (b64Payload.length < 32 || b64Payload.length % 4 !== 0) return false;

    try {
        const headerBytes = Buffer.from(b64Payload.slice(0, 32), 'base64');
        if (headerBytes.length < 12) return false;

        if (mimeSubtype === 'jpeg' || mimeSubtype === 'jpg') {
            return headerBytes[0] === 0xFF && headerBytes[1] === 0xD8 && headerBytes[2] === 0xFF;
        }
        if (mimeSubtype === 'png') {
            return (
                headerBytes[0] === 0x89 &&
                headerBytes[1] === 0x50 &&
                headerBytes[2] === 0x4E &&
                headerBytes[3] === 0x47 &&
                headerBytes[4] === 0x0D &&
                headerBytes[5] === 0x0A &&
                headerBytes[6] === 0x1A &&
                headerBytes[7] === 0x0A
            );
        }
        if (mimeSubtype === 'webp') {
            const isRiff = headerBytes[0] === 0x52 && headerBytes[1] === 0x49 && headerBytes[2] === 0x46 && headerBytes[3] === 0x46;
            const isWebp = headerBytes[8] === 0x57 && headerBytes[9] === 0x45 && headerBytes[10] === 0x42 && headerBytes[11] === 0x50;
            return isRiff && isWebp;
        }
        return false;
    } catch {
        return false;
    }
}

const UPLOADED_ANSWERS_DIR = path.join(ROOT_DIR, 'uploaded_answers');
const PAUSED_EXAMS_FILE_PATH = path.join(ROOT_DIR, 'paused_exams_db.json');
const PAUSED_EXAM_TTL_SEC = 7 * 24 * 60 * 60; // 7 days

async function saveAnswerImage(email, cleanQuizId, dataUrl) {
    if (!isSafeBase64Image(dataUrl)) return null;
    const cleanEmail = String(email || '').trim().toLowerCase();
    const imgId = `img_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const record = {
        email: cleanEmail,
        quizId: cleanQuizId,
        dataUrl: dataUrl.trim(),
        savedAt: new Date().toISOString()
    };
    const tenYearsSec = 60 * 60 * 24 * 365 * 10;
    await stateStore.set(`attempt:img:v1:${imgId}`, record, tenYearsSec);
    try {
        if (!fs.existsSync(UPLOADED_ANSWERS_DIR)) {
            fs.mkdirSync(UPLOADED_ANSWERS_DIR, { recursive: true, mode: 0o700 });
        }
        await fs.promises.writeFile(
            path.join(UPLOADED_ANSWERS_DIR, `${imgId}.json`),
            JSON.stringify(record),
            { mode: 0o600 }
        );
    } catch {}
    return `IMG_REF::${imgId}`;
}

async function loadAnswerImage(imgRef, expectedEmail = null, expectedQuizId = null) {
    if (typeof imgRef !== 'string' || !imgRef.startsWith('IMG_REF::')) return null;
    const imgId = path.basename(imgRef.slice('IMG_REF::'.length).trim());
    if (!/^img_[0-9]+_[a-f0-9]+$/i.test(imgId)) return null;

    let record = null;
    try {
        const raw = await stateStore.get(`attempt:img:v1:${imgId}`);
        if (raw) record = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {}

    if (!record) {
        try {
            const fp = path.join(UPLOADED_ANSWERS_DIR, `${imgId}.json`);
            if (fs.existsSync(fp)) {
                record = JSON.parse(await fs.promises.readFile(fp, 'utf8'));
            }
        } catch {}
    }

    if (!record || !isSafeBase64Image(record.dataUrl)) return null;
    if (expectedEmail && record.email !== String(expectedEmail).trim().toLowerCase()) return null;
    if (expectedQuizId && record.quizId !== expectedQuizId) return null;
    return record.dataUrl;
}

async function deleteAnswerImage(imgRef) {
    if (typeof imgRef !== 'string' || !imgRef.startsWith('IMG_REF::')) return;
    const imgId = path.basename(imgRef.slice('IMG_REF::'.length).trim());
    if (!/^img_[0-9]+_[a-f0-9]+$/i.test(imgId)) return;
    await stateStore.del(`attempt:img:v1:${imgId}`).catch(() => {});
    try {
        const fp = path.join(UPLOADED_ANSWERS_DIR, `${imgId}.json`);
        if (fs.existsSync(fp)) await fs.promises.unlink(fp);
    } catch {}
}

const PUBLISHED_RESULTS_DIR = path.join(ROOT_DIR, 'published_results');
const MAX_PUBLISHED_PDF_BYTES = 10 * 1024 * 1024; // 10 MB max checked PDF
const PDF_REDIS_CHUNK_CHARS = 350000; // Safe under 1 MB Upstash REST request cap

function parseSafeBase64Pdf(rawBase64) {
    if (typeof rawBase64 !== 'string' || rawBase64.trim().length === 0) return null;
    const cleaned = rawBase64.trim().replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/=]+$/.test(cleaned)) return null;
    const buf = Buffer.from(cleaned, 'base64');
    if (buf.length < 16 || buf.length > MAX_PUBLISHED_PDF_BYTES) return null;
    // Verify authentic PDF magic header (%PDF-)
    if (buf.subarray(0, 5).toString('ascii') !== '%PDF-') return null;
    return { buffer: buf, base64: cleaned };
}

async function savePublishedResultPdf(email, cleanQuizId, rawFileName, pdfBuffer, pdfBase64) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const pdfId = `res_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const safeFileName = path.basename(String(rawFileName || 'Checked_Result.pdf')).replace(/[^a-zA-Z0-9._\-\s()]/g, '_').slice(0, 100) || 'Checked_Result.pdf';
    const finalFileName = safeFileName.toLowerCase().endsWith('.pdf') ? safeFileName : `${safeFileName}.pdf`;
    const tenYearsSec = 60 * 60 * 24 * 365 * 10;

    const totalChunks = Math.ceil(pdfBase64.length / PDF_REDIS_CHUNK_CHARS);
    for (let i = 0; i < totalChunks; i++) {
        const chunk = pdfBase64.slice(i * PDF_REDIS_CHUNK_CHARS, (i + 1) * PDF_REDIS_CHUNK_CHARS);
        await stateStore.set(`published:pdf:chunk:v1:${pdfId}:${i}`, chunk, tenYearsSec);
    }

    const meta = {
        pdfId,
        email: cleanEmail,
        quizId: cleanQuizId,
        fileName: finalFileName,
        totalChunks,
        byteSize: pdfBuffer.length,
        publishedAt: new Date().toISOString()
    };
    await stateStore.set(`published:pdf:meta:v1:${pdfId}`, meta, tenYearsSec);

    try {
        if (!fs.existsSync(PUBLISHED_RESULTS_DIR)) {
            fs.mkdirSync(PUBLISHED_RESULTS_DIR, { recursive: true, mode: 0o700 });
        }
        await fs.promises.writeFile(path.join(PUBLISHED_RESULTS_DIR, `${pdfId}.pdf`), pdfBuffer, { mode: 0o600 });
    } catch {}

    return {
        pdfId,
        fileName: finalFileName,
        byteSize: pdfBuffer.length,
        publishedAt: meta.publishedAt
    };
}

async function loadPublishedResultPdf(pdfId, expectedEmail = null) {
    const cleanPdfId = path.basename(String(pdfId || '').trim());
    if (!/^res_[0-9]+_[a-f0-9]+$/i.test(cleanPdfId)) return null;

    let meta = null;
    try {
        const rawMeta = await stateStore.get(`published:pdf:meta:v1:${cleanPdfId}`);
        if (rawMeta) meta = typeof rawMeta === 'string' ? JSON.parse(rawMeta) : rawMeta;
    } catch {}

    if (expectedEmail && meta && meta.email !== String(expectedEmail).trim().toLowerCase()) {
        return null;
    }

    const localPath = path.join(PUBLISHED_RESULTS_DIR, `${cleanPdfId}.pdf`);
    try {
        if (fs.existsSync(localPath)) {
            const buf = await fs.promises.readFile(localPath);
            if (buf.length >= 16 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
                return { buffer: buf, fileName: (meta && meta.fileName) || 'Checked_Result.pdf' };
            }
        }
    } catch {}

    if (!meta || !Number(meta.totalChunks)) return null;
    const chunks = [];
    for (let i = 0; i < Number(meta.totalChunks); i++) {
        const part = await stateStore.get(`published:pdf:chunk:v1:${cleanPdfId}:${i}`);
        if (typeof part !== 'string') return null;
        chunks.push(part);
    }
    const buf = Buffer.from(chunks.join(''), 'base64');
    if (buf.length < 16 || buf.subarray(0, 5).toString('ascii') !== '%PDF-') return null;

    try {
        if (!fs.existsSync(PUBLISHED_RESULTS_DIR)) {
            fs.mkdirSync(PUBLISHED_RESULTS_DIR, { recursive: true, mode: 0o700 });
        }
        await fs.promises.writeFile(localPath, buf, { mode: 0o600 });
    } catch {}

    return { buffer: buf, fileName: meta.fileName || 'Checked_Result.pdf' };
}

async function deletePublishedResultPdf(pdfId) {
    const cleanPdfId = path.basename(String(pdfId || '').trim());
    if (!/^res_[0-9]+_[a-f0-9]+$/i.test(cleanPdfId)) return;

    try {
        const rawMeta = await stateStore.get(`published:pdf:meta:v1:${cleanPdfId}`);
        const meta = rawMeta ? (typeof rawMeta === 'string' ? JSON.parse(rawMeta) : rawMeta) : null;
        const count = Number(meta?.totalChunks) || 0;
        for (let i = 0; i < count; i++) {
            await stateStore.del(`published:pdf:chunk:v1:${cleanPdfId}:${i}`).catch(() => {});
        }
        await stateStore.del(`published:pdf:meta:v1:${cleanPdfId}`).catch(() => {});
    } catch {}

    try {
        const fp = path.join(PUBLISHED_RESULTS_DIR, `${cleanPdfId}.pdf`);
        if (fs.existsSync(fp)) await fs.promises.unlink(fp);
    } catch {}
}

async function persistAnswersWithImageRefs(email, cleanQuizId, rawAnswers = {}) {
    const out = {};
    const resolvedImagesByKey = {};
    if (!rawAnswers || typeof rawAnswers !== 'object') return { storedAnswers: out, resolvedImagesByKey };

    for (const [k, v] of Object.entries(rawAnswers)) {
        if (typeof v === 'string' && v.startsWith('data:image/')) {
            if (isSafeBase64Image(v)) {
                const ref = await saveAnswerImage(email, cleanQuizId, v);
                if (ref) {
                    out[k] = ref;
                    resolvedImagesByKey[k] = v.trim();
                }
            }
        } else if (typeof v === 'string' && v.startsWith('IMG_REF::')) {
            const dataUrl = await loadAnswerImage(v, email, cleanQuizId);
            if (dataUrl) {
                out[k] = v;
                resolvedImagesByKey[k] = dataUrl;
            }
        } else if (v !== undefined && v !== null && v !== '') {
            out[k] = v;
        }
    }
    return { storedAnswers: out, resolvedImagesByKey };
}

async function savePausedExam(email, cleanQuizId, pausedRecord) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const key = `exam:paused:v1:${cleanEmail}:${cleanQuizId}`;
    await stateStore.set(key, pausedRecord, PAUSED_EXAM_TTL_SEC);
    try {
        let db = {};
        if (fs.existsSync(PAUSED_EXAMS_FILE_PATH)) {
            db = JSON.parse(await fs.promises.readFile(PAUSED_EXAMS_FILE_PATH, 'utf8')) || {};
        }
        db[`${cleanEmail}__${cleanQuizId}`] = pausedRecord;
        await fs.promises.writeFile(PAUSED_EXAMS_FILE_PATH, JSON.stringify(db, null, 2), { mode: 0o600 });
    } catch {}
}

async function getPausedExam(email, cleanQuizId) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const key = `exam:paused:v1:${cleanEmail}:${cleanQuizId}`;
    try {
        const raw = await stateStore.get(key);
        if (raw) return typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {}
    try {
        if (fs.existsSync(PAUSED_EXAMS_FILE_PATH)) {
            const db = JSON.parse(await fs.promises.readFile(PAUSED_EXAMS_FILE_PATH, 'utf8')) || {};
            if (db[`${cleanEmail}__${cleanQuizId}`]) return db[`${cleanEmail}__${cleanQuizId}`];
        }
    } catch {}
    return null;
}

async function deletePausedExam(email, cleanQuizId) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const key = `exam:paused:v1:${cleanEmail}:${cleanQuizId}`;
    await stateStore.del(key);
    try {
        if (fs.existsSync(PAUSED_EXAMS_FILE_PATH)) {
            const db = JSON.parse(await fs.promises.readFile(PAUSED_EXAMS_FILE_PATH, 'utf8')) || {};
            if (db[`${cleanEmail}__${cleanQuizId}`]) {
                delete db[`${cleanEmail}__${cleanQuizId}`];
                await fs.promises.writeFile(PAUSED_EXAMS_FILE_PATH, JSON.stringify(db, null, 2), { mode: 0o600 });
            }
        }
    } catch {}
}

// ============================================================================
// 3. SUBMISSIONS HISTORY, PERMANENT ATTEMPTS & STUDENT PROFILES
// ============================================================================
// Implementation 6: Dual Redis + File Persistence for Submissions & Leaderboard History (With 30s RAM Cache)
let historicalSubmissionsRamCache = { data: null, expiresAt: 0 };

async function getHistoricalSubmissions(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && historicalSubmissionsRamCache.data && now < historicalSubmissionsRamCache.expiresAt) {
        return historicalSubmissionsRamCache.data;
    }

    let redisList = [];
    let fileList = [];

    try {
        const rawRedis = await stateStore.get(SUBMISSIONS_REDIS_KEY);
        if (rawRedis) {
            const parsed = typeof rawRedis === 'string' ? JSON.parse(rawRedis) : rawRedis;
            if (Array.isArray(parsed)) redisList = parsed;
        }
    } catch {}

    try {
        const submissionsFile = path.join(ROOT_DIR, 'submissions.json');
        if (fs.existsSync(submissionsFile)) {
            const fileData = await fs.promises.readFile(submissionsFile, 'utf8');
            const parsed = JSON.parse(fileData);
            if (Array.isArray(parsed)) fileList = parsed;
        }
    } catch {}

    let finalMerged;
    if (redisList.length === 0) {
        finalMerged = fileList;
    } else if (fileList.length === 0) {
        finalMerged = redisList;
    } else {
        const merged = [...redisList];
        const seenKeys = new Set(redisList.map(s => `${s.timestamp || ''}|${s.email || ''}|${s.quizId || s.chapterTitle || ''}|${s.score}`));
        for (const item of fileList) {
            const key = `${item.timestamp || ''}|${item.email || ''}|${item.quizId || item.chapterTitle || ''}|${item.score}`;
            if (!seenKeys.has(key)) {
                seenKeys.add(key);
                merged.push(item);
            }
        }
        finalMerged = merged.slice(-5000);
    }

    historicalSubmissionsRamCache = { data: finalMerged, expiresAt: now + 30000 };
    return finalMerged;
}

let submissionWritePromise = Promise.resolve();
function queueSubmissionBackup(entry) {
    submissionWritePromise = submissionWritePromise.then(async () => {
        try {
            let allSubmissions = [...(await getHistoricalSubmissions(true))];
            const { secretKey, breakdown, ...safeMetadata } = entry;
            allSubmissions.push(safeMetadata);
            if (allSubmissions.length > 5000) {
                allSubmissions = allSubmissions.slice(-5000);
            }
            historicalSubmissionsRamCache = { data: allSubmissions, expiresAt: Date.now() + 30000 };

            const tenYearsSec = 60 * 60 * 24 * 365 * 10;
            await stateStore.set(SUBMISSIONS_REDIS_KEY, allSubmissions, tenYearsSec);

            const submissionsFile = path.join(ROOT_DIR, 'submissions.json');
            await fs.promises.writeFile(submissionsFile, JSON.stringify(allSubmissions, null, 2), { mode: 0o600 });
            return allSubmissions;
        } catch (err) {
            console.error('Local backup failed:', err);
            return [];
        }
    });
    return submissionWritePromise;
}

const ATTEMPTS_FILE_PATH = path.join(ROOT_DIR, 'attempts_db.json');

async function savePermanentStudentAttempt(email, cleanQuizId, attemptRecord) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const tenYearsSec = 60 * 60 * 24 * 365 * 10;
    const key = `attempt:v1:${cleanEmail}:${cleanQuizId}`;
    await stateStore.set(key, attemptRecord, tenYearsSec);

    try {
        let db = {};
        if (fs.existsSync(ATTEMPTS_FILE_PATH)) {
            db = JSON.parse(await fs.promises.readFile(ATTEMPTS_FILE_PATH, 'utf8')) || {};
        }
        db[`${cleanEmail}__${cleanQuizId}`] = attemptRecord;
        await fs.promises.writeFile(ATTEMPTS_FILE_PATH, JSON.stringify(db, null, 2), { mode: 0o600 });
    } catch {}
}

async function getPermanentStudentAttempt(email, cleanQuizId) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const key = `attempt:v1:${cleanEmail}:${cleanQuizId}`;
    try {
        const raw = await stateStore.get(key);
        if (raw) return typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {}

    try {
        if (fs.existsSync(ATTEMPTS_FILE_PATH)) {
            const db = JSON.parse(await fs.promises.readFile(ATTEMPTS_FILE_PATH, 'utf8')) || {};
            if (db[`${cleanEmail}__${cleanQuizId}`]) return db[`${cleanEmail}__${cleanQuizId}`];
        }
    } catch {}
    return null;
}

function clearHistoricalSubmissionsCache() {
    historicalSubmissionsRamCache = { data: null, expiresAt: 0 };
}

const USERS_FILE_PATH = path.join(ROOT_DIR, 'users.json');

function normalizePhoneNumber(raw) {
    if (raw === null || raw === undefined) return '';
    const digits = String(raw).replace(/\D/g, '');
    let ten = '';
    if (digits.length === 10) {
        ten = digits;
    } else if (digits.length === 11 && digits.startsWith('0')) {
        ten = digits.slice(1);
    } else if (digits.length === 12 && digits.startsWith('91')) {
        ten = digits.slice(2);
    }
    if (!/^[6-9]\d{9}$/.test(ten)) return '';
    return `+91${ten}`;
}

function normalizeFullName(raw) {
    if (typeof raw !== 'string') return null;
    const cleaned = raw.trim().replace(/\s+/g, ' ').toUpperCase();
    if (cleaned.length < 2 || cleaned.length > 80) return null;
    if (!/^[A-Z][A-Z\s.]{1,79}$/.test(cleaned)) return null;
    const parts = cleaned.split(' ').filter(Boolean);
    if (parts.length === 0) return null;
    const firstName = parts[0].slice(0, 60);
    const lastName = parts.length > 1 ? parts.slice(1).join(' ').slice(0, 60) : '.';
    return { fullName: cleaned, firstName, lastName };
}

function generateStudentId(fullName, email) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanName = String(fullName || '').trim().toUpperCase().replace(/[^A-Z\s]/g, '').replace(/\s+/g, ' ').trim();
    const namePart = (cleanName.replace(/\s+/g, '').slice(0, 6) || 'STUDNT').toUpperCase();
    const emailLocal = (cleanEmail.split('@')[0] || '').replace(/[^a-z0-9]/gi, '').toUpperCase();
    const emailPart = (emailLocal.slice(0, 4) || 'USER').toUpperCase();
    const hashPart = crypto
        .createHash('sha256')
        .update(`PP_STU_ID_V1|${cleanEmail}|${cleanName}`)
        .digest('hex')
        .slice(0, 4)
        .toUpperCase();
    return `PP-${namePart}-${emailPart}-${hashPart}`;
}

async function getRegisteredStudentProfile(rawEmail) {
    const cleanEmail = String(rawEmail || '').trim().toLowerCase();
    if (!cleanEmail) return null;

    // 1. Check Redis Permanent Profile Store
    try {
        const rawProfile = await stateStore.get(`user:profile:${cleanEmail}`);
        if (rawProfile) {
            const parsed = typeof rawProfile === 'string' ? JSON.parse(rawProfile) : rawProfile;
            if (parsed && parsed.firstName && parsed.lastName) return parsed;
        }
    } catch {}

    // 2. Check Local users.json Backup File
    try {
        if (fs.existsSync(USERS_FILE_PATH)) {
            const usersMap = JSON.parse(await fs.promises.readFile(USERS_FILE_PATH, 'utf8'));
            if (usersMap && usersMap[cleanEmail] && usersMap[cleanEmail].firstName) {
                const profile = usersMap[cleanEmail];
                const tenYearsSec = 60 * 60 * 24 * 365 * 10;
                await stateStore.set(`user:profile:${cleanEmail}`, profile, tenYearsSec);
                return profile;
            }
        }
    } catch {}

    // 3. Fallback: Check Historical Quiz Submissions so past students are automatically recognized
    try {
        const history = await getHistoricalSubmissions();
        for (let i = history.length - 1; i >= 0; i--) {
            const item = history[i];
            if (item && String(item.email || '').trim().toLowerCase() === cleanEmail && item.firstName && item.lastName) {
                const profile = {
                    firstName: String(item.firstName).trim().toUpperCase(),
                    lastName: String(item.lastName).trim().toUpperCase(),
                    email: cleanEmail
                };
                await saveRegisteredStudentProfile(cleanEmail, profile.firstName, profile.lastName);
                return profile;
            }
        }
    } catch {}

    return null;
}

// Self-healing 1-to-1 phone lookup: automatically clears stale index if Admin deleted the student account
async function getEmailByPhone(rawPhone) {
    const cleanPhone = normalizePhoneNumber(rawPhone);
    if (!cleanPhone) return null;

    let candidateEmail = '';
    try {
        const fromRedis = await stateStore.get(`user:phone_index:${cleanPhone}`);
        if (fromRedis && typeof fromRedis === 'string') {
            candidateEmail = fromRedis.trim().toLowerCase();
        }
    } catch {}

    if (!candidateEmail) {
        try {
            if (fs.existsSync(USERS_FILE_PATH)) {
                const usersMap = JSON.parse(await fs.promises.readFile(USERS_FILE_PATH, 'utf8')) || {};
                for (const [em, prof] of Object.entries(usersMap)) {
                    if (prof && prof.phone === cleanPhone) {
                        candidateEmail = String(em).trim().toLowerCase();
                        break;
                    }
                }
            }
        } catch {}
    }

    if (!candidateEmail) return null;

    // Verify that the linked account still actively exists with this phone (respects Admin Delete Account)
    const activeProfile = await getRegisteredStudentProfile(candidateEmail);
    if (!activeProfile || activeProfile.phone !== cleanPhone) {
        await stateStore.del(`user:phone_index:${cleanPhone}`).catch(() => {});
        return null;
    }

    return candidateEmail;
}

async function saveRegisteredStudentProfile(rawEmail, firstName, lastName, extra = {}) {
    const cleanEmail = String(rawEmail || '').trim().toLowerCase();
    const cleanFirst = String(firstName || '').trim().toUpperCase().slice(0, 60);
    const cleanLast = String(lastName || '').trim().toUpperCase().slice(0, 60);

    let existing = null;
    try {
        const rawExisting = await stateStore.get(`user:profile:${cleanEmail}`);
        if (rawExisting) existing = typeof rawExisting === 'string' ? JSON.parse(rawExisting) : rawExisting;
    } catch {}

    const fullNameForId = cleanLast && cleanLast !== '.' ? `${cleanFirst} ${cleanLast}` : cleanFirst;
    const finalPhone = extra.phone ? normalizePhoneNumber(extra.phone) : (existing && existing.phone ? existing.phone : '');
    const finalStudentId = (existing && existing.studentId)
        ? existing.studentId
        : (extra.studentId ? String(extra.studentId).trim().toUpperCase() : generateStudentId(fullNameForId, cleanEmail));

    const profile = {
        firstName: cleanFirst,
        lastName: cleanLast,
        email: cleanEmail,
        phone: finalPhone,
        studentId: finalStudentId,
        createdAt: (existing && existing.createdAt) ? existing.createdAt : new Date().toISOString(),
        updatedAt: new Date().toISOString()
    };

    const tenYearsSec = 60 * 60 * 24 * 365 * 10;
    await stateStore.set(`user:profile:${cleanEmail}`, profile, tenYearsSec);
    if (finalPhone) {
        await stateStore.set(`user:phone_index:${finalPhone}`, cleanEmail, tenYearsSec);
    }
    if (finalStudentId) {
        await stateStore.set(`user:sid_index:${finalStudentId}`, cleanEmail, tenYearsSec);
    }

    try {
        let usersMap = {};
        if (fs.existsSync(USERS_FILE_PATH)) {
            usersMap = JSON.parse(await fs.promises.readFile(USERS_FILE_PATH, 'utf8')) || {};
        }
        usersMap[cleanEmail] = profile;
        await fs.promises.writeFile(USERS_FILE_PATH, JSON.stringify(usersMap, null, 2), { mode: 0o600 });
    } catch {}
    return profile;
}

module.exports = {
    fsCache,
    RESERVED_JSON_NAMES,
    MAX_BASE64_IMAGE_LENGTH,
    UPLOADED_ANSWERS_DIR,
    PAUSED_EXAMS_FILE_PATH,
    PAUSED_EXAM_TTL_SEC,
    PUBLISHED_RESULTS_DIR,
    MAX_PUBLISHED_PDF_BYTES,
    PDF_REDIS_CHUNK_CHARS,
    ATTEMPTS_FILE_PATH,
    USERS_FILE_PATH,
    getAllJsonFiles,
    getAllPdfFiles,
    getCachedQuizFiles,
    getCachedQuizContent,
    resolveSafeQuizPath,
    getCachedNoteFiles,
    getCachedDescFiles,
    resolveSafeNotePath,
    resolveSafeDescriptivePath,
    parsePdfMetadata,
    isSafeBase64Image,
    saveAnswerImage,
    loadAnswerImage,
    deleteAnswerImage,
    parseSafeBase64Pdf,
    savePublishedResultPdf,
    loadPublishedResultPdf,
    deletePublishedResultPdf,
    persistAnswersWithImageRefs,
    savePausedExam,
    getPausedExam,
    deletePausedExam,
    getHistoricalSubmissions,
    clearHistoricalSubmissionsCache,
    queueSubmissionBackup,
    savePermanentStudentAttempt,
    getPermanentStudentAttempt,
    normalizePhoneNumber,
    normalizeFullName,
    generateStudentId,
    getEmailByPhone,
    getRegisteredStudentProfile,
    saveRegisteredStudentProfile
};