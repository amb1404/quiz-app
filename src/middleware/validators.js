// src/middleware/validators.js
const {
    validateRoomId,
    validateScreenNumber,
    validateNonNegativeInt,
    validateQuestionFile,
    validateStudentName,
    validateModerationAction,
    validateBroadcastMode
} = require('./security');

const { logSecurityEvent } = require('../services/securityLogger');

// ============================================================================
// 1. PRIMITIVE FIELD VALIDATORS
// ============================================================================
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SAFE_ID_RE = /^[a-zA-Z0-9_\-\s\(\)\.\+,&']+$/;
const SAFE_PDF_NAME_RE = /^[a-zA-Z0-9_\-\s\(\)\.\+,&']+\.pdf$/i;
const REPORT_ID_RE = /^(?:lr|qa)_[A-Za-z0-9_-]{3,240}$/;
const HEX_64_RE = /^[a-f0-9]{64}$/i;
const RZP_ORDER_RE = /^order_[A-Za-z0-9]{6,40}$/;
const RZP_PAY_RE = /^pay_[A-Za-z0-9]{6,40}$/;

function isPlainObject(val) {
    return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function isSafeItemId(raw, maxLen = 180) {
    if (typeof raw !== 'string') return false;
    const s = raw.trim();
    if (!s || s.length > maxLen) return false;
    if (s.includes('..') || /[\/\\\x00-\x1f\x7f]/.test(s)) return false;
    return SAFE_ID_RE.test(s);
}

function isSafePdfFileName(raw, maxLen = 200) {
    if (typeof raw !== 'string') return false;
    const s = raw.trim();
    if (!s || s.length > maxLen) return false;
    if (s.includes('..') || /[\/\\\x00-\x1f\x7f]/.test(s)) return false;
    return SAFE_PDF_NAME_RE.test(s);
}

function isValidEmail(raw) {
    if (typeof raw !== 'string') return false;
    const s = raw.trim().toLowerCase();
    return s.length > 3 && s.length <= 120 && EMAIL_RE.test(s);
}

function isValidReportId(raw) {
    return typeof raw === 'string' && REPORT_ID_RE.test(raw.trim());
}

function failValidation(req, res, field, message) {
    logSecurityEvent({
        event: 'SCHEMA_VALIDATION_FAILED',
        severity: 'warn',
        req,
        details: { field, reason: message }
    });
    return res.status(400).json({ success: false, error: message });
}

// ============================================================================
// 2. DEDICATED BODY VALIDATORS FOR LARGE-PAYLOAD ROUTES (RUN AFTER submitJsonParser)
// ============================================================================
function validatePauseQuizBody(req, res, next) {
    if (!isPlainObject(req.body)) {
        return failValidation(req, res, 'body', 'Invalid pause payload.');
    }
    const { quizId, currentQuestionIndex, userAnswers, skippedQuestions } = req.body;
    if (!isSafeItemId(quizId, 160)) {
        return failValidation(req, res, 'quizId', 'Invalid quiz ID.');
    }
    if (currentQuestionIndex !== undefined && validateNonNegativeInt(currentQuestionIndex, 500) === null) {
        return failValidation(req, res, 'currentQuestionIndex', 'Invalid question index.');
    }
    if (userAnswers !== undefined && !isPlainObject(userAnswers)) {
        return failValidation(req, res, 'userAnswers', 'Invalid answers format.');
    }
    if (userAnswers && Object.keys(userAnswers).length > 500) {
        return failValidation(req, res, 'userAnswers', 'Too many answer entries.');
    }
    if (skippedQuestions !== undefined && (!Array.isArray(skippedQuestions) || skippedQuestions.length > 500)) {
        return failValidation(req, res, 'skippedQuestions', 'Invalid skipped questions list.');
    }
    return next();
}

function validateSubmitBody(req, res, next) {
    if (!isPlainObject(req.body)) {
        return failValidation(req, res, 'body', 'Invalid submission payload.');
    }
    const {
        quizId,
        userAnswers,
        serverStartTime,
        timerSignature,
        quizDuration,
        email
    } = req.body;

    if (!isSafeItemId(quizId, 160)) {
        return failValidation(req, res, 'quizId', 'Invalid quiz ID.');
    }
    if (email !== undefined && email !== null && String(email).trim() !== '' && !isValidEmail(String(email))) {
        return failValidation(req, res, 'email', 'Invalid email format.');
    }
    const startNum = Number(serverStartTime);
    if (!Number.isFinite(startNum) || startNum <= 0) {
        return failValidation(req, res, 'serverStartTime', 'Invalid timer start timestamp.');
    }
    if (typeof timerSignature !== 'string' || !HEX_64_RE.test(timerSignature.trim())) {
        return failValidation(req, res, 'timerSignature', 'Invalid timer signature format.');
    }
    if (quizDuration !== undefined && quizDuration !== null) {
        const dur = Number(quizDuration);
        if (!Number.isFinite(dur) || dur < 30 || dur > 14400) {
            return failValidation(req, res, 'quizDuration', 'Invalid quiz duration.');
        }
    }
    if (userAnswers !== undefined && !isPlainObject(userAnswers)) {
        return failValidation(req, res, 'userAnswers', 'Invalid answers payload.');
    }
    if (userAnswers && Object.keys(userAnswers).length > 500) {
        return failValidation(req, res, 'userAnswers', 'Too many answer entries.');
    }
    return next();
}

function validatePublishResultBody(req, res, next) {
    if (!isPlainObject(req.body)) {
        return failValidation(req, res, 'body', 'Invalid publish payload.');
    }
    const { reportId, pdfBase64, fileName } = req.body;
    if (!isValidReportId(reportId) || !String(reportId).trim().startsWith('qa_')) {
        return failValidation(req, res, 'reportId', 'Invalid report ID for result publishing.');
    }
    if (typeof pdfBase64 !== 'string' || pdfBase64.trim().length < 24) {
        return failValidation(req, res, 'pdfBase64', 'Missing or malformed PDF data.');
    }
    if (fileName !== undefined && fileName !== null) {
        if (typeof fileName !== 'string' || fileName.length > 180 || /[\x00-\x1f\x7f]/.test(fileName)) {
            return failValidation(req, res, 'fileName', 'Invalid PDF filename.');
        }
    }
    return next();
}

// ============================================================================
// 3. CENTRALIZED ROUTE SCHEMA MAP (ALL STANDARD JSON & PARAMETERIZED ROUTES)
// ============================================================================
const EXACT_ROUTE_VALIDATORS = {
    // --- Student Auth (Name + Email + Phone -> Email OTP) ---
    'POST /api/auth/otp/send': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid sign-in payload.'];
        const { fullName, email, phone } = req.body;
        if (typeof fullName !== 'string' || fullName.trim().length < 2 || fullName.trim().length > 80 || !/^[a-zA-Z][a-zA-Z\s.]{1,79}$/.test(fullName.trim())) {
            return ['fullName', 'Please enter a valid full name (letters only).'];
        }
        if (!isValidEmail(email)) return ['email', 'Please enter a valid email address.'];
        const phoneDigits = String(phone || '').replace(/\D/g, '');
        const validPhone =
            (phoneDigits.length === 10 && /^[6-9]\d{9}$/.test(phoneDigits)) ||
            (phoneDigits.length === 11 && phoneDigits.startsWith('0') && /^[6-9]\d{9}$/.test(phoneDigits.slice(1))) ||
            (phoneDigits.length === 12 && phoneDigits.startsWith('91') && /^[6-9]\d{9}$/.test(phoneDigits.slice(2)));
        if (!validPhone) return ['phone', 'Please enter a valid 10-digit mobile number.'];
        return null;
    },
    'POST /api/auth/otp/verify': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid OTP verification payload.'];
        const { email, phone, code } = req.body;
        if (!isValidEmail(email)) return ['email', 'Please enter a valid email address.'];
        if (typeof code !== 'string' || !/^\d{6}$/.test(code.trim())) {
            return ['code', 'Please enter the 6-digit OTP code.'];
        }
        if (phone !== undefined && phone !== '') {
            const phoneDigits = String(phone).replace(/\D/g, '');
            const validPhone =
                (phoneDigits.length === 10 && /^[6-9]\d{9}$/.test(phoneDigits)) ||
                (phoneDigits.length === 11 && phoneDigits.startsWith('0') && /^[6-9]\d{9}$/.test(phoneDigits.slice(1))) ||
                (phoneDigits.length === 12 && phoneDigits.startsWith('91') && /^[6-9]\d{9}$/.test(phoneDigits.slice(2)));
            if (!validPhone) return ['phone', 'Invalid mobile number format.'];
        }
        return null;
    },

    // --- Payments ---
    'POST /api/create-order': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid order payload.'];
        if (!isSafeItemId(req.body.itemId, 180)) return ['itemId', 'Invalid item ID.'];
        return null;
    },
    'POST /api/verify-payment': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid payment verification payload.'];
        const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
        if (typeof razorpay_order_id !== 'string' || !RZP_ORDER_RE.test(razorpay_order_id.trim())) {
            return ['razorpay_order_id', 'Invalid Razorpay order ID format.'];
        }
        if (typeof razorpay_payment_id !== 'string' || !RZP_PAY_RE.test(razorpay_payment_id.trim())) {
            return ['razorpay_payment_id', 'Invalid Razorpay payment ID format.'];
        }
        if (typeof razorpay_signature !== 'string' || !HEX_64_RE.test(razorpay_signature.trim())) {
            return ['razorpay_signature', 'Invalid Razorpay signature format.'];
        }
        return null;
    },

    // --- Quizzes ---
    'POST /api/start-quiz': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid start-quiz payload.'];
        if (!isSafeItemId(req.body.quizId, 160)) return ['quizId', 'Invalid quiz ID.'];
        if (req.body.duration !== undefined && req.body.duration !== null) {
            const dur = Number(req.body.duration);
            if (!Number.isFinite(dur) || dur < 30 || dur > 14400) {
                return ['duration', 'Invalid quiz duration.'];
            }
        }
        return null;
    },

    // --- Live Room (Admin) ---
    'POST /api/live/admin/start': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid start-room payload.'];
        if (!validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room name.'];
        if (req.body.questionFile !== undefined && validateQuestionFile(req.body.questionFile) === null) {
            return ['questionFile', 'Invalid question file path.'];
        }
        return null;
    },
    'POST /api/live/admin/resume': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid resume payload.'];
        if (!validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        return null;
    },
    'POST /api/live/admin/select-quiz': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid select-quiz payload.'];
        if (!validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        if (validateQuestionFile(req.body.questionFile) === null) return ['questionFile', 'Invalid question file.'];
        if (validateScreenNumber(req.body.screen) === null) return ['screen', 'Invalid screen number.'];
        return null;
    },
    'POST /api/live/rtc/admin/mode': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid broadcast mode payload.'];
        if (!validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        if (!validateBroadcastMode(req.body.broadcastMode)) return ['broadcastMode', 'Invalid broadcast mode.'];
        return null;
    },
    'POST /api/live/admin/clear-question': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid clear-question payload.'];
        if (!validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        if (validateScreenNumber(req.body.screen) === null) return ['screen', 'Invalid screen number.'];
        return null;
    },
    'POST /api/live/admin/end': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid end-room payload.'];
        if (!validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        return null;
    },
    'POST /api/live/admin/set-index': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid set-index payload.'];
        if (!validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        if (validateNonNegativeInt(req.body.index, 500) === null) return ['index', 'Invalid question index.'];
        if (validateScreenNumber(req.body.screen) === null) return ['screen', 'Invalid screen number.'];
        return null;
    },
    'POST /api/live/admin/moderate-student': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid moderation payload.'];
        if (!validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        if (!validateStudentName(req.body.studentName)) return ['studentName', 'Invalid student name.'];
        if (!validateModerationAction(req.body.action)) return ['action', 'Invalid moderation action.'];
        return null;
    },
    'POST /api/live/admin/manual-score': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid manual-score payload.'];
        if (!validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        const mode = String(req.body.mode || 'save').trim().toLowerCase();
        if (mode !== 'state' && mode !== 'save') return ['mode', 'Invalid manual-score mode.'];
        if (mode === 'save') {
            if (validateScreenNumber(req.body.screen) === null) return ['screen', 'Invalid screen number.'];
            if (!validateStudentName(req.body.studentName)) return ['studentName', 'Invalid student name.'];
            if (req.body.index !== undefined && validateNonNegativeInt(req.body.index, 500) === null) {
                return ['index', 'Invalid question index.'];
            }
            const m = req.body.marks;
            if (m !== '' && m !== null && m !== undefined) {
                const n = Number(m);
                if (!Number.isFinite(n) || n < 0 || n > 1) return ['marks', 'Marks must be between 0 and 1.'];
            }
        }
        return null;
    },

    'POST /api/live/admin/current-question': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid current-question payload.'];
        if (!validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        return null;
    },

    'POST /api/live/admin/lock': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid lock payload.'];
        if (!validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        if (typeof req.body.locked !== 'boolean') return ['locked', 'Invalid lock state.'];
        return null;
    },
    'POST /api/live/admin/join-requests': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid join-requests payload.'];
        if (!validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        return null;
    },
    'POST /api/live/admin/admit-request': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid admit-request payload.'];
        if (!validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        const action = String(req.body.action || '').trim().toLowerCase();
        if (!['admit', 'deny', 'admit_all'].includes(action)) {
            return ['action', 'Action must be admit, deny, or admit_all.'];
        }
        if (action !== 'admit_all' && !isValidEmail(req.body.email)) {
            return ['email', 'Valid student email is required.'];
        }
        return null;
    },

    // --- Live Room (Student & LiveKit) ---
    'POST /api/live/student/verify': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid join-room payload.'];
        if (!validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        return null;
    },
    'POST /api/live/student/join-status': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid join-status payload.'];
        if (!validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        return null;
    },
    'POST /api/live/student/cancel-join': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid cancel-join payload.'];
        if (!validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        return null;
    },
    'POST /api/live/student/submit': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid live-submit payload.'];
        if (validateNonNegativeInt(req.body.index, 500) === null) return ['index', 'Invalid question index.'];
        if (validateNonNegativeInt(req.body.answer, 20) === null) return ['answer', 'Invalid answer option index.'];
        if (validateScreenNumber(req.body.screen) === null) return ['screen', 'Invalid screen number.'];
        return null;
    },
    'POST /api/live/student/leave': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid leave payload.'];
        if (req.body.token !== undefined && (typeof req.body.token !== 'string' || req.body.token.length > 600)) {
            return ['token', 'Invalid live token format.'];
        }
        if (req.body.immediate !== undefined && typeof req.body.immediate !== 'boolean') {
            return ['immediate', 'Invalid immediate flag.'];
        }
        if (req.body.cancelHidden !== undefined && typeof req.body.cancelHidden !== 'boolean') {
            return ['cancelHidden', 'Invalid cancelHidden flag.'];
        }
        if (req.body.hiddenGraceMs !== undefined) {
            const ms = Number(req.body.hiddenGraceMs);
            if (!Number.isFinite(ms) || ms < 0 || ms > 30000) return ['hiddenGraceMs', 'Invalid grace window.'];
        }
        return null;
    },
    'GET /api/live/pdf': (req) => {
        if (req.query.quizId !== undefined && !validateRoomId(String(req.query.quizId))) {
            return ['quizId', 'Invalid room ID.'];
        }
        if (validateScreenNumber(req.query.screen) === null) return ['screen', 'Invalid screen parameter.'];
        return null;
    },
    'GET /api/live/student/scorecard': (req) => {
        if (req.query.quizId !== undefined && !validateRoomId(String(req.query.quizId))) {
            return ['quizId', 'Invalid room ID.'];
        }
        if (validateScreenNumber(req.query.screen) === null) return ['screen', 'Invalid screen parameter.'];
        return null;
    },
    'GET /api/livekit/token': (req) => {
        if (req.query.quizId !== undefined && !validateRoomId(String(req.query.quizId))) {
            return ['quizId', 'Invalid room ID.'];
        }
        if (req.query.studentName !== undefined && !validateStudentName(String(req.query.studentName))) {
            return ['studentName', 'Invalid participant name.'];
        }
        return null;
    },
    'GET /api/cf-sfu/tracks': (req) => {
        if (!validateRoomId(String(req.query.quizId || ''))) return ['quizId', 'Invalid room ID.'];
        return null;
    },
    'POST /api/cf-sfu/join': (req) => {
        if (!isPlainObject(req.body) || !validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        return null;
    },
    'POST /api/cf-sfu/heartbeat': (req) => {
        if (!isPlainObject(req.body) || !validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        return null;
    },
    'POST /api/cf-sfu/session': (req) => {
        if (!isPlainObject(req.body) || !validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        return null;
    },
    'POST /api/cf-sfu/publish': (req) => {
        if (!isPlainObject(req.body) || !validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        if (typeof req.body.sessionId !== 'string' || req.body.sessionId.length < 8) return ['sessionId', 'Invalid session ID.'];
        return null;
    },
    'POST /api/cf-sfu/announce': (req) => {
        if (!isPlainObject(req.body) || !validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        return null;
    },
    'POST /api/cf-sfu/unpublish': (req) => {
        if (!isPlainObject(req.body) || !validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        return null;
    },
    'POST /api/cf-sfu/mute-state': (req) => {
        if (!isPlainObject(req.body) || !validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        return null;
    },
    'POST /api/cf-sfu/subscribe': (req) => {
        if (!isPlainObject(req.body) || !validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        if (typeof req.body.subscriberSessionId !== 'string' || req.body.subscriberSessionId.length < 8) return ['subscriberSessionId', 'Invalid session ID.'];
        return null;
    },
    'POST /api/cf-sfu/renegotiate': (req) => {
        if (!isPlainObject(req.body) || !validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        return null;
    },
    'POST /api/cf-sfu/close-sub': (req) => {
        if (!isPlainObject(req.body) || !validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        return null;
    },
    'POST /api/cf-sfu/leave': (req) => {
        if (!isPlainObject(req.body) || !validateRoomId(req.body.quizId)) return ['quizId', 'Invalid room ID.'];
        return null;
    },

    // --- Admin Control Center ---
    'POST /api/admin/decode-leak': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid decode-leak payload.'];
        if (typeof req.body.leakedText !== 'string' || req.body.leakedText.length === 0 || req.body.leakedText.length > 50000) {
            return ['leakedText', 'Leaked text must be a non-empty string under 50 KB.'];
        }
        return null;
    },
    'POST /api/admin/users/delete-data': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid delete-data payload.'];
        if (!isValidEmail(req.body.email)) return ['email', 'Invalid email address.'];
        if (!['history', 'purchases', 'account'].includes(req.body.dataType)) {
            return ['dataType', 'Invalid dataType (must be history, purchases, or account).'];
        }
        return null;
    },
    'POST /api/admin/users/update-name': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid update-name payload.'];
        if (!isValidEmail(req.body.email)) return ['email', 'Invalid email address.'];
        const rawName = typeof req.body.fullName === 'string' ? req.body.fullName.trim().replace(/\s+/g, ' ') : '';
        if (rawName.length < 2 || rawName.length > 80 || !/^[a-zA-Z][a-zA-Z0-9\s.\-'()]{1,79}$/.test(rawName)) {
            return ['fullName', 'Name must be 2-80 characters, start with a letter, and contain only valid name characters.'];
        }
        return null;
    },
    'POST /api/admin/quiz-attempts': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid quiz-attempts payload.'];
        if (!isSafeItemId(req.body.quizId, 160)) return ['quizId', 'Invalid quiz ID.'];
        return null;
    },
    'POST /api/admin/live-reports/detail': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid report detail payload.'];
        if (!isValidReportId(req.body.reportId)) return ['reportId', 'Invalid report ID format.'];
        return null;
    },
    'POST /api/admin/live-reports/delete': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid report delete payload.'];
        if (!isValidReportId(req.body.reportId)) return ['reportId', 'Invalid report ID format.'];
        return null;
    },
    'POST /api/admin/live-reports/published-pdf': (req) => {
        if (!isPlainObject(req.body)) return ['body', 'Invalid published-pdf payload.'];
        if (!isValidReportId(req.body.reportId)) return ['reportId', 'Invalid report ID format.'];
        return null;
    },
    'POST /api/admin/security-events': (req) => {
        if (req.body && !isPlainObject(req.body)) return ['body', 'Invalid security-events payload.'];
        const { limit, severity } = req.body || {};
        if (limit !== undefined && validateNonNegativeInt(limit, 250) === null) {
            return ['limit', 'Limit must be an integer between 0 and 250.'];
        }
        if (severity !== undefined && severity !== '' && !['info', 'warn', 'critical'].includes(String(severity).toLowerCase())) {
            return ['severity', 'Invalid severity filter.'];
        }
        return null;
    }
};

function validateParameterizedApiGet(req) {
    if (req.method !== 'GET') return null;
    const p = req.path;

    // GET /api/download-note/:fileName & /api/download-descriptive/:fileName
    const dlMatch = /^\/api\/download-(?:note|descriptive)\/([^/]+)$/.exec(p);
    if (dlMatch) {
        let decoded = '';
        try { decoded = decodeURIComponent(dlMatch[1]); } catch { return ['fileName', 'Malformed file name.']; }
        if (!isSafePdfFileName(decoded)) return ['fileName', 'Invalid PDF file name.'];
        return null;
    }

    // GET /api/quiz/:id/question/:index
    const qIdxMatch = /^\/api\/quiz\/([^/]+)\/question\/([^/]+)$/.exec(p);
    if (qIdxMatch) {
        let decodedId = '';
        try { decodedId = decodeURIComponent(qIdxMatch[1]); } catch { return ['id', 'Malformed quiz ID.']; }
        if (!isSafeItemId(decodedId, 160)) return ['id', 'Invalid quiz ID.'];
        if (validateNonNegativeInt(qIdxMatch[2], 500) === null) return ['index', 'Invalid question index.'];
        return null;
    }

    // GET /api/quiz/:id
    const qMetaMatch = /^\/api\/quiz\/([^/]+)$/.exec(p);
    if (qMetaMatch) {
        let decodedId = '';
        try { decodedId = decodeURIComponent(qMetaMatch[1]); } catch { return ['id', 'Malformed quiz ID.']; }
        if (!isSafeItemId(decodedId, 160)) return ['id', 'Invalid quiz ID.'];
        return null;
    }

    // GET /api/published-result/:quizId
    const pubResMatch = /^\/api\/published-result\/([^/]+)$/.exec(p);
    if (pubResMatch) {
        let decodedId = '';
        try { decodedId = decodeURIComponent(pubResMatch[1]); } catch { return ['quizId', 'Malformed quiz ID.']; }
        if (!isSafeItemId(decodedId, 160)) return ['quizId', 'Invalid quiz ID.'];
        return null;
    }

    return null;
}

function applyRouteSchemaValidation(app) {
    app.use('/api', (req, res, next) => {
        const routeKey = `${req.method} /api${req.path === '/' ? '' : req.path}`;
        const exactValidator = EXACT_ROUTE_VALIDATORS[routeKey];
        if (exactValidator) {
            const errTuple = exactValidator(req);
            if (errTuple) {
                return failValidation(req, res, errTuple[0], errTuple[1]);
            }
            return next();
        }

        const paramErr = validateParameterizedApiGet({ method: req.method, path: `/api${req.path}` });
        if (paramErr) {
            return failValidation(req, res, paramErr[0], paramErr[1]);
        }

        return next();
    });
}

module.exports = {
    applyRouteSchemaValidation,
    validatePauseQuizBody,
    validateSubmitBody,
    validatePublishResultBody
};