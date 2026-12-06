// public/js/quiz.js
let screenHistory = [];
let dynamicQuizzes = [];
let currentQuizId = "";
let currentQuestionsCount = 0;
let questionCache = {};
let currentQuestionIndex = 0;
let userAnswers = {};
let skippedQuestions = new Set();
let timeRemaining = 900;
let quizDuration = 900;
let serverStartTime = 0;
let activeSegmentStartTime = 0;
let segmentRemainingSeconds = 900;
let timerSignature = "";
let activeQuizEvalType = "student";
let isQuizPaused = false;
let timerInterval;
let selectedClassName = "";
let selectedSubjectName = "";
let activeQuizTitle = "";
let selectedNotesClass = "";
let selectedNotesSubject = "";
let selectedDescriptiveClass = "";
let selectedDescriptiveSubject = "";
let selectedNeetUnit = "";
let selectedNeetChapter = "";
let isRestoringSession = false;

// Variables for Premium/Ultra PDF Interception
let activePremiumPdf = null;
let activePremiumType = null;

function escapeClientHtml(str) {
    if (str === null || str === undefined) return '';
    const div = document.createElement('div');
    div.textContent = String(str);
    return div.innerHTML;
}

function handleExpiredSession() {
    localStorage.clear();
    sessionStorage.removeItem('pioneers_prep_state');
    sessionStorage.setItem('force_login_open', 'true');
    alert('Session expired or account deregistered. Please sign in again.');
    window.location.replace('/');
}

// ANTI-SCRAPING: Client-Side XOR Decipher
function xorDecipher(b64Str, key) {
    const raw = atob(b64Str);
    const buf = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) buf[i] = raw.charCodeAt(i);
    const k = new TextEncoder().encode(key);
    for (let i = 0; i < buf.length; i++) buf[i] ^= k[i % k.length];
    return new TextDecoder().decode(buf);
}

// DOM PROTECTION: Disable Right-Click and Copy Shortcuts during exams
document.addEventListener('contextmenu', e => {
    if (document.body.classList.contains('exam-mode')) e.preventDefault();
});
document.addEventListener('keydown', e => {
    if (document.body.classList.contains('exam-mode')) {
        if (e.key === 'F12' || (e.ctrlKey && e.shiftKey && e.key === 'I')) e.preventDefault();
        if (e.ctrlKey && (e.key === 'c' || e.key === 'C' || e.key === 'p' || e.key === 'P')) e.preventDefault();
    }
});

const neetHierarchy = {
    "XI": {
        "Unit I: Diversity in the Living World": ["The Living World", "Biological Classification", "Plant Kingdom", "Animal Kingdom"],
        "Unit II: Structural Organisation in Plants and Animals": ["Morphology of Flowering Plants", "Anatomy of Flowering Plants", "Structural Organisation in Animals"],
        "Unit III: Cell: Structure and Functions": ["Cell: The Unit of Life", "Biomolecules", "Cell Cycle and Cell Division"],
        "Unit IV: Plant Physiology": ["Photosynthesis in Higher Plants", "Respiration in Plants", "Plant Growth and Development"],
        "Unit V: Human Physiology": ["Breathing and Exchange of Gases", "Body Fluids and Circulation", "Excretory Products and their Elimination", "Locomotion and Movement", "Neural Control and Coordination", "Chemical Coordination and Integration"]
    },
    "XII": {
        "Unit VI: Reproduction": ["Sexual Reproduction in Flowering Plants", "Human Reproduction", "Reproductive Health", "Reproduction in Organisms"],
        "Unit VII: Genetics and Evolution": ["Principles of Inheritance and Variation", "Molecular Basis of Inheritance", "Evolution"],
        "Unit VIII: Biology in Human Welfare": ["Human Health and Disease", "Microbes in Human Welfare", "Strategies for Enhancement in Food Production"],
        "Unit IX: Biotechnology and its Applications": ["Biotechnology: Principles and Processes", "Biotechnology and its Applications"],
        "Unit X: Ecology and Environment": ["Organisms and Populations", "Ecosystem", "Biodiversity and Conservation", "Environmental Issues"]
    }
};

function isChapterMatch(quizChap, targetChap) {
    if (!quizChap || !targetChap) return false;
    const clean = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
    return clean(quizChap).includes(clean(targetChap)) || clean(targetChap).includes(clean(quizChap));
}

function getBackupStorageKey() {
    const norm = MainNav.normalizeRoute(CURRENT_ROUTE);
    return `pioneers_backup_state_${norm}`;
}

function updateState() {
    if (isRestoringSession) return;
    const extraData = {
        selectedClassName,
        selectedSubjectName,
        currentQuestionsCount,
        questionCache,
        selectedNotesClass,
        selectedNotesSubject,
        selectedDescriptiveClass,
        selectedDescriptiveSubject,
        selectedNeetUnit,
        selectedNeetChapter,
        activeQuizEvalType,
        activeSegmentStartTime,
        segmentRemainingSeconds
    };
    try {
        MainNav.saveSessionState(
            CURRENT_ROUTE, currentQuizId, activeQuizTitle, currentQuestionIndex,
            timeRemaining, quizDuration, serverStartTime, timerSignature,
            userAnswers, skippedQuestions, screenHistory,
            extraData
        );
    } catch (e) {}
    try {
        const activeScr = document.querySelector('.app-screen:not(.hidden)')?.id || 'home-dashboard';
        localStorage.setItem(getBackupStorageKey(), JSON.stringify({
            route: MainNav.normalizeRoute(CURRENT_ROUTE),
            activeScreen: activeScr,
            currentQuizId,
            activeQuizTitle,
            quizDuration,
            ...extraData
        }));
    } catch (e) {}
}

// Strict URL-slug helpers & allowlist resolvers (Prevents path tampering / invalid states)
function toRouteSlug(str) {
    return String(str || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 80);
}

function getBaseRouteForNormalized(normalizedRoute) {
    if (normalizedRoute === '/test-portal.html') return '/mock-tests';
    if (normalizedRoute === '/notes.html') return '/study-notes';
    if (normalizedRoute === '/descriptive.html') return '/descriptive-papers';
    return '/';
}

function resolveFullLengthClassArg() {
    try {
        const btns = document.querySelectorAll('[data-action="select-class"], [data-csp-action*="selectClass"]');
        for (const btn of btns) {
            const arg = (btn.getAttribute('data-arg') || '').trim();
            const txt = (btn.textContent || '').trim();
            if (arg && (/full/i.test(arg) || /full/i.test(txt))) return arg;
            const csp = btn.getAttribute('data-csp-action') || '';
            const m = csp.match(/selectClass\(\s*['"]([^'"]+)['"]\s*\)/i);
            if (m && (/full/i.test(m[1]) || /full/i.test(txt))) return m[1];
        }
    } catch (e) {}
    if (Array.isArray(dynamicQuizzes)) {
        const fq = dynamicQuizzes.find(q =>
            (q.category || '').toLowerCase() === 'neet' && /full/i.test(String(q.classLevel || ''))
        );
        if (fq && fq.classLevel) return fq.classLevel;
    }
    return 'Full Length';
}

function resolveClassFromSlug(rawSlug, normalizedRoute) {
    const s = toRouteSlug(rawSlug);
    if (!s) return null;
    if (normalizedRoute === '/test-portal.html') {
        const map = {
            'class-ix': 'IX', 'ix': 'IX', 'icse-ix': 'IX', 'class-9': 'IX', '9': 'IX',
            'class-x': 'X', 'x': 'X', 'icse-x': 'X', 'class-10': 'X', '10': 'X',
            'neet-xi': 'XI', 'class-xi': 'XI', 'xi': 'XI', 'class-11': 'XI', '11': 'XI',
            'neet-xii': 'XII', 'class-xii': 'XII', 'xii': 'XII', 'class-12': 'XII', '12': 'XII',
            'wb-xi': 'WB XI', 'wbchse-xi': 'WB XI', 'wb-class-xi': 'WB XI',
            'wb-xii': 'WB XII', 'wbchse-xii': 'WB XII', 'wb-class-xii': 'WB XII',
            'isc-xi': 'ISC XI', 'isc-cbse-xi': 'ISC XI', 'cbse-xi': 'ISC XI', 'isc-class-xi': 'ISC XI',
            'isc-xii': 'ISC XII', 'isc-cbse-xii': 'ISC XII', 'cbse-xii': 'ISC XII', 'isc-class-xii': 'ISC XII'
        };
        if (map[s]) return map[s];
        if (s === 'neet-full-length' || s === 'full-length' || s === 'full' || s === 'neet-full') {
            return resolveFullLengthClassArg();
        }
        return null;
    }
    const stdMap = {
        'class-ix': 'IX', 'ix': 'IX', 'class-9': 'IX', '9': 'IX',
        'class-x': 'X', 'x': 'X', 'class-10': 'X', '10': 'X',
        'class-xi': 'XI', 'xi': 'XI', 'neet-xi': 'XI', 'class-11': 'XI', '11': 'XI',
        'class-xii': 'XII', 'xii': 'XII', 'neet-xii': 'XII', 'class-12': 'XII', '12': 'XII'
    };
    return stdMap[s] || null;
}

function resolveSubjectFromSlug(rawSlug, className) {
    const s = toRouteSlug(rawSlug);
    const allowed = (className === 'IX' || className === 'X')
        ? { 'physics': 'Physics', 'chemistry': 'Chemistry', 'biology': 'Biology' }
        : { 'biology': 'Biology' };
    return allowed[s] || null;
}

function resolveNeetUnitFromSlug(rawSlug, className) {
    const s = toRouteSlug(rawSlug);
    if (!s) return null;
    const baseClass = String(className || '').includes('XII') ? 'XII' : 'XI';
    const units = Object.keys(neetHierarchy[baseClass] || {});
    return units.find(u => toRouteSlug(u) === s) || null;
}

function resolveNeetChapterFromSlug(rawSlug, className, unitName) {
    const s = toRouteSlug(rawSlug);
    if (!s) return null;
    const baseClass = String(className || '').includes('XII') ? 'XII' : 'XI';
    const candidateUnits = unitName && neetHierarchy[baseClass]?.[unitName]
        ? [unitName]
        : Object.keys(neetHierarchy[baseClass] || {});
    for (const u of candidateUnits) {
        const found = (neetHierarchy[baseClass][u] || []).find(ch => toRouteSlug(ch) === s);
        if (found) return { unit: u, chapter: found };
    }
    return null;
}

// Parse class-scoped & legacy direct URLs into a validated route state object
function parseRouteFromUrlPath(normalizedRoute) {
    const baseRoute = getBaseRouteForNormalized(normalizedRoute);
    const rawPath = window.location.pathname.replace(/\/+$/, '');
    const lowerPath = rawPath.toLowerCase();

    if (!lowerPath || lowerPath === baseRoute || lowerPath.endsWith('.html')) return null;
    if (!lowerPath.startsWith(baseRoute + '/')) return null;

    const rawSegments = rawPath.slice(baseRoute.length + 1).split('/').filter(Boolean);
    if (rawSegments.length === 0 || rawSegments.length > 5) return { invalid: true };

    const segments = [];
    for (const seg of rawSegments) {
        try {
            const decoded = decodeURIComponent(seg).trim();
            if (!decoded || decoded.length > 120 || decoded.includes('..') || /[\x00-\x1f\x7f<>]/.test(decoded)) {
                return { invalid: true };
            }
            segments.push(toRouteSlug(decoded));
        } catch (e) {
            return { invalid: true };
        }
    }

    const last = segments[segments.length - 1];
    const first = segments[0];

    // 1. DESCRIPTIVE PAPERS PORTAL
    if (normalizedRoute === '/descriptive.html') {
        if (segments.length === 1) {
            if (last === 'select-subject') return { activeScreen: 'descriptive-subject-screen' };
            if (last === 'question-papers') return { activeScreen: 'descriptive-list-screen' };
            if (last === 'live-assessment') return { activeScreen: 'quiz-screen' };
            if (last === 'scorecard') return { activeScreen: 'result-screen' };
            const clsOnly = resolveClassFromSlug(first, normalizedRoute);
            if (clsOnly) return { activeScreen: 'descriptive-subject-screen', selectedDescriptiveClass: clsOnly };
            return { invalid: true };
        }
        const cls = resolveClassFromSlug(first, normalizedRoute);
        if (!cls) return { invalid: true };
        if (last === 'live-assessment') return { activeScreen: 'quiz-screen', selectedDescriptiveClass: cls };
        if (last === 'scorecard') return { activeScreen: 'result-screen', selectedDescriptiveClass: cls };
        if (last === 'select-subject' && segments.length === 2) {
            return { activeScreen: 'descriptive-subject-screen', selectedDescriptiveClass: cls };
        }
        if (segments.length === 2) {
            if (last === 'question-papers') return { activeScreen: 'descriptive-list-screen', selectedDescriptiveClass: cls };
            const subShort = resolveSubjectFromSlug(segments[1], cls);
            if (subShort) return { activeScreen: 'descriptive-list-screen', selectedDescriptiveClass: cls, selectedDescriptiveSubject: subShort };
            return { invalid: true };
        }
        if (segments.length === 3 && last === 'question-papers') {
            const sub = resolveSubjectFromSlug(segments[1], cls);
            if (!sub) return { invalid: true };
            return { activeScreen: 'descriptive-list-screen', selectedDescriptiveClass: cls, selectedDescriptiveSubject: sub };
        }
        return { invalid: true };
    }

    // 2. STUDY NOTES PORTAL
    if (normalizedRoute === '/notes.html') {
        if (segments.length === 1) {
            if (last === 'select-subject') return { activeScreen: 'notes-subject-screen' };
            if (last === 'study-materials') return { activeScreen: 'notes-list-screen' };
            const clsOnly = resolveClassFromSlug(first, normalizedRoute);
            if (clsOnly) return { activeScreen: 'notes-subject-screen', selectedNotesClass: clsOnly };
            return { invalid: true };
        }
        const cls = resolveClassFromSlug(first, normalizedRoute);
        if (!cls) return { invalid: true };
        if (last === 'select-subject' && segments.length === 2) {
            return { activeScreen: 'notes-subject-screen', selectedNotesClass: cls };
        }
        if (segments.length === 2) {
            if (last === 'study-materials') return { activeScreen: 'notes-list-screen', selectedNotesClass: cls };
            const subShort = resolveSubjectFromSlug(segments[1], cls);
            if (subShort) return { activeScreen: 'notes-list-screen', selectedNotesClass: cls, selectedNotesSubject: subShort };
            return { invalid: true };
        }
        if (segments.length === 3 && last === 'study-materials') {
            const sub = resolveSubjectFromSlug(segments[1], cls);
            if (!sub) return { invalid: true };
            return { activeScreen: 'notes-list-screen', selectedNotesClass: cls, selectedNotesSubject: sub };
        }
        return { invalid: true };
    }

    // 3. MOCK TESTS PORTAL
    if (normalizedRoute === '/test-portal.html') {
        if (segments.length === 1) {
            if (last === 'select-subject') return { activeScreen: 'subject-select-screen' };
            if (last === 'select-unit') return { activeScreen: 'neet-unit-screen' };
            if (last === 'select-chapter') return { activeScreen: 'SELECT_CHAPTER_SCREEN' };
            if (last === 'select-topic') return { activeScreen: 'neet-topic-screen' };
            if (last === 'live-assessment') return { activeScreen: 'quiz-screen' };
            if (last === 'scorecard') return { activeScreen: 'result-screen' };
            const clsOnly = resolveClassFromSlug(first, normalizedRoute);
            if (clsOnly) {
                if (clsOnly === 'IX' || clsOnly === 'X') return { activeScreen: 'subject-select-screen', selectedClassName: clsOnly };
                if (['XI', 'XII', 'ISC XI', 'ISC XII'].includes(clsOnly)) return { activeScreen: 'neet-unit-screen', selectedClassName: clsOnly };
                return { activeScreen: 'ix-x-chapter-screen', selectedClassName: clsOnly };
            }
            return { invalid: true };
        }

        const cls = resolveClassFromSlug(first, normalizedRoute);
        if (!cls) return { invalid: true };

        if (last === 'live-assessment') return { activeScreen: 'quiz-screen', selectedClassName: cls };
        if (last === 'scorecard') return { activeScreen: 'result-screen', selectedClassName: cls };

        // Foundation (ICSE / CBSE) Class IX & X
        if (cls === 'IX' || cls === 'X') {
            if (segments.length === 2) {
                if (last === 'select-subject') return { activeScreen: 'subject-select-screen', selectedClassName: cls };
                if (last === 'select-chapter') return { activeScreen: 'subject-select-screen', selectedClassName: cls };
                const subShort = resolveSubjectFromSlug(segments[1], cls);
                if (subShort) return { activeScreen: 'ix-x-chapter-screen', selectedClassName: cls, selectedSubjectName: subShort };
                return { invalid: true };
            }
            if (segments.length === 3 && last === 'select-chapter') {
                const sub = resolveSubjectFromSlug(segments[1], cls);
                if (!sub) return { invalid: true };
                return { activeScreen: 'ix-x-chapter-screen', selectedClassName: cls, selectedSubjectName: sub };
            }
            return { invalid: true };
        }

        // NEET XI / XII & ISC/CBSE XI / XII (Unit -> Chapter -> Topic hierarchy)
        if (['XI', 'XII', 'ISC XI', 'ISC XII'].includes(cls)) {
            if (segments.length === 2) {
                if (last === 'select-unit') return { activeScreen: 'neet-unit-screen', selectedClassName: cls };
                if (last === 'select-chapter') return { activeScreen: 'neet-chapter-screen', selectedClassName: cls };
                if (last === 'select-topic') return { activeScreen: 'neet-topic-screen', selectedClassName: cls };
                const uShort = resolveNeetUnitFromSlug(segments[1], cls);
                if (uShort) return { activeScreen: 'neet-chapter-screen', selectedClassName: cls, selectedNeetUnit: uShort };
                return { invalid: true };
            }
            if (segments.length === 3) {
                if (last === 'select-chapter') {
                    const u = resolveNeetUnitFromSlug(segments[1], cls);
                    if (!u) return { invalid: true };
                    return { activeScreen: 'neet-chapter-screen', selectedClassName: cls, selectedNeetUnit: u };
                }
                if (last === 'select-topic') {
                    const found = resolveNeetChapterFromSlug(segments[1], cls, null);
                    if (!found) return { invalid: true };
                    return { activeScreen: 'neet-topic-screen', selectedClassName: cls, selectedNeetUnit: found.unit, selectedNeetChapter: found.chapter };
                }
                const uShort = resolveNeetUnitFromSlug(segments[1], cls);
                if (uShort) {
                    const found = resolveNeetChapterFromSlug(segments[2], cls, uShort);
                    if (found) return { activeScreen: 'neet-topic-screen', selectedClassName: cls, selectedNeetUnit: found.unit, selectedNeetChapter: found.chapter };
                }
                return { invalid: true };
            }
            if (segments.length === 4 && last === 'select-topic') {
                const u = resolveNeetUnitFromSlug(segments[1], cls);
                if (!u) return { invalid: true };
                const found = resolveNeetChapterFromSlug(segments[2], cls, u);
                if (!found) return { invalid: true };
                return { activeScreen: 'neet-topic-screen', selectedClassName: cls, selectedNeetUnit: found.unit, selectedNeetChapter: found.chapter };
            }
            return { invalid: true };
        }

        // WBCHSE XI / XII & NEET Full Length (Direct test list)
        if (segments.length === 2 && last === 'select-chapter') {
            return { activeScreen: 'ix-x-chapter-screen', selectedClassName: cls };
        }
        return { invalid: true };
    }

    return null;
}

function getBackupOrSavedState() {
    let savedState = MainNav.getSavedState(CURRENT_ROUTE);
    if (!savedState) {
        try {
            const rawBackup = localStorage.getItem(getBackupStorageKey());
            if (rawBackup) savedState = JSON.parse(rawBackup);
        } catch (e) {}
    }
    return savedState;
}

window.__ppHandleUrlNavigation = async function() {
    const normalizedRoute = MainNav.normalizeRoute(CURRENT_ROUTE);
    const urlRoute = parseRouteFromUrlPath(normalizedRoute);
    if (!urlRoute) {
        isRestoringSession = true;
        try {
            screenHistory = [];
            showScreen('home-dashboard');
        } finally {
            isRestoringSession = false;
            updateState();
        }
        return;
    }
    if (urlRoute.invalid) {
        window.history.replaceState({}, document.title, getBaseRouteForNormalized(normalizedRoute));
        showScreen('home-dashboard');
        return;
    }
    const savedState = getBackupOrSavedState();
    const stateToRestore = Object.assign({}, savedState || {}, urlRoute);
    if (stateToRestore.activeScreen === 'SELECT_CHAPTER_SCREEN') {
        const cls = stateToRestore.selectedClassName || 'IX';
        const isNeetOrIsc = ['XI', 'XII', 'ISC XI', 'ISC XII'].includes(cls);
        stateToRestore.activeScreen = isNeetOrIsc ? 'neet-chapter-screen' : 'ix-x-chapter-screen';
    }
    await restoreSessionState(stateToRestore);
};

window.addEventListener('DOMContentLoaded', async () => {
    const token = localStorage.getItem('pp_id_token');
    if (!token) {
        handleExpiredSession();
        return;
    }

    const normalizedRoute = MainNav.normalizeRoute(CURRENT_ROUTE);

    if (normalizedRoute === '/test-portal.html') {
        try {
            const res = await fetch('/api/quizzes', {
                credentials: 'same-origin',
                headers: { 'Authorization': `Bearer ${token}` }
            });
            if (res.status === 401) {
                handleExpiredSession();
                return;
            }
            const data = await res.json();
            if (data.success) dynamicQuizzes = data.quizzes;
        } catch (e) {}
    }

    const params = new URLSearchParams(window.location.search);
    const rawQueryClass = params.get('class');
    const rawQuerySubject = params.get('subject');
    const rawQueryUnit = params.get('unit');
    const rawQueryChapter = params.get('chapter');
    const rawQueryQuiz = params.get('quiz');

    const queryClass = rawQueryClass ? resolveClassFromSlug(rawQueryClass, normalizedRoute) : null;
    const urlRoute = parseRouteFromUrlPath(normalizedRoute);
    const savedState = getBackupOrSavedState();

    const navEntries = window.performance?.getEntriesByType?.('navigation') || [];
    const isReload = (navEntries[0]?.type === 'reload');

    // Invalid or tampered sub-route URL -> cleanly reset to portal dashboard
    if (urlRoute && urlRoute.invalid) {
        window.history.replaceState({}, document.title, getBaseRouteForNormalized(normalizedRoute));
        showScreen('home-dashboard');
        return;
    }

    // Direct or shared deep URL (URL segments take authoritative priority over cached state)
    if (urlRoute && urlRoute.activeScreen) {
        const stateToRestore = Object.assign({}, savedState || {});
        if (queryClass) {
            stateToRestore.selectedClassName = queryClass;
            stateToRestore.selectedNotesClass = queryClass;
            stateToRestore.selectedDescriptiveClass = queryClass;
        }
        if (rawQuerySubject) {
            const subResolved = resolveSubjectFromSlug(rawQuerySubject, queryClass || stateToRestore.selectedClassName || 'IX');
            if (subResolved) {
                stateToRestore.selectedSubjectName = subResolved;
                stateToRestore.selectedNotesSubject = subResolved;
                stateToRestore.selectedDescriptiveSubject = subResolved;
            }
        }
        if (rawQueryUnit) {
            const uResolved = resolveNeetUnitFromSlug(rawQueryUnit, queryClass || stateToRestore.selectedClassName || 'XI');
            if (uResolved) stateToRestore.selectedNeetUnit = uResolved;
        }
        if (rawQueryChapter) {
            const chResolved = resolveNeetChapterFromSlug(rawQueryChapter, queryClass || stateToRestore.selectedClassName || 'XI', stateToRestore.selectedNeetUnit);
            if (chResolved) {
                stateToRestore.selectedNeetUnit = chResolved.unit;
                stateToRestore.selectedNeetChapter = chResolved.chapter;
            }
        }
        if (rawQueryQuiz && /^[a-zA-Z0-9_\-\s\(\)\.]+$/.test(rawQueryQuiz.trim())) {
            stateToRestore.currentQuizId = rawQueryQuiz.trim();
        }

        // URL path fields override any older cached state from another class/subject
        Object.assign(stateToRestore, urlRoute);

        if (stateToRestore.activeScreen === 'SELECT_CHAPTER_SCREEN') {
            const cls = stateToRestore.selectedClassName || 'IX';
            const isNeetOrIsc = ['XI', 'XII', 'ISC XI', 'ISC XII'].includes(cls);
            stateToRestore.activeScreen = isNeetOrIsc ? 'neet-chapter-screen' : 'ix-x-chapter-screen';
        }

        await restoreSessionState(stateToRestore);
        return;
    }

    // Legacy ?class=... query param entry
    if (queryClass) {
        window.history.replaceState({}, document.title, getBaseRouteForNormalized(normalizedRoute));
        if (normalizedRoute === '/test-portal.html') selectClass(queryClass);
        else if (normalizedRoute === '/notes.html') selectNotesClass(queryClass);
        else if (normalizedRoute === '/descriptive.html') selectDescriptiveClass(queryClass);
        return;
    }

    // F5 refresh on the base route with active state
    if (isReload && savedState && savedState.activeScreen && savedState.activeScreen !== 'home-dashboard') {
        await restoreSessionState(savedState);
        return;
    }

    // Root dashboard for the portal
    showScreen('home-dashboard');
});

async function restoreSessionState(state) {
    try {
        isRestoringSession = true;
        selectedClassName = state.selectedClassName || '';
        selectedSubjectName = state.selectedSubjectName || '';
        selectedNotesClass = state.selectedNotesClass || '';
        selectedNotesSubject = state.selectedNotesSubject || '';
        selectedDescriptiveClass = state.selectedDescriptiveClass || '';
        selectedDescriptiveSubject = state.selectedDescriptiveSubject || '';
        selectedNeetUnit = state.selectedNeetUnit || '';
        selectedNeetChapter = state.selectedNeetChapter || '';
        currentQuizId = state.currentQuizId || '';
        activeQuizTitle = state.activeQuizTitle || '';
        currentQuestionIndex = state.currentQuestionIndex || 0;
        timeRemaining = state.timeRemaining || 900;
        quizDuration = state.quizDuration || 900;
        serverStartTime = state.serverStartTime || 0;
        activeSegmentStartTime = state.activeSegmentStartTime || serverStartTime || 0;
        segmentRemainingSeconds = state.segmentRemainingSeconds || quizDuration || 900;
        activeQuizEvalType = state.activeQuizEvalType || 'student';
        timerSignature = state.timerSignature || '';
        currentQuestionsCount = state.currentQuestionsCount || 0;
        questionCache = state.questionCache || {};
        userAnswers = state.userAnswers || {};
        skippedQuestions = new Set(state.skippedQuestions || []);

        const targetScreen = state.activeScreen || 'home-dashboard';

        // 1. DESCRIPTIVE PORTAL DEEP-URL & STATE RESTORATION
        if (targetScreen === 'descriptive-subject-screen') {
            if (!['IX', 'X', 'XI', 'XII'].includes(selectedDescriptiveClass)) selectedDescriptiveClass = 'IX';
            buildDescriptiveSubjectDOM(selectedDescriptiveClass);
            screenHistory = ['home-dashboard'];
            showScreen('descriptive-subject-screen');
            return;
        }
        if (targetScreen === 'descriptive-list-screen') {
            if (!['IX', 'X', 'XI', 'XII'].includes(selectedDescriptiveClass)) selectedDescriptiveClass = 'IX';
            const validDescSubs = (selectedDescriptiveClass === 'IX' || selectedDescriptiveClass === 'X')
                ? ['Physics', 'Chemistry', 'Biology']
                : ['Biology'];
            if (!validDescSubs.includes(selectedDescriptiveSubject)) {
                selectedDescriptiveSubject = validDescSubs[0];
            }
            buildDescriptiveSubjectDOM(selectedDescriptiveClass);
            const heading = document.getElementById('descriptive-screen-heading');
            if (heading) heading.innerText = `Class ${selectedDescriptiveClass} ${selectedDescriptiveSubject} Papers`;
            screenHistory = ['home-dashboard', 'descriptive-subject-screen'];
            showScreen('descriptive-list-screen');
            await populateDescriptiveList(selectedDescriptiveClass, selectedDescriptiveSubject);
            return;
        }

        // 2. STUDY NOTES PORTAL DEEP-URL & STATE RESTORATION
        if (targetScreen === 'notes-subject-screen') {
            if (!['IX', 'X', 'XI', 'XII'].includes(selectedNotesClass)) selectedNotesClass = 'IX';
            buildNotesSubjectDOM(selectedNotesClass);
            screenHistory = ['home-dashboard'];
            showScreen('notes-subject-screen');
            return;
        }
        if (targetScreen === 'notes-list-screen') {
            if (!['IX', 'X', 'XI', 'XII'].includes(selectedNotesClass)) selectedNotesClass = 'IX';
            const validNoteSubs = (selectedNotesClass === 'IX' || selectedNotesClass === 'X')
                ? ['Physics', 'Chemistry', 'Biology']
                : ['Biology'];
            if (!validNoteSubs.includes(selectedNotesSubject)) {
                selectedNotesSubject = validNoteSubs[0];
            }
            buildNotesSubjectDOM(selectedNotesClass);
            screenHistory = ['home-dashboard', 'notes-subject-screen'];
            showScreen('notes-list-screen');
            await populateNotesList(selectedNotesClass, selectedNotesSubject);
            return;
        }

        // 3. MOCK TESTS PORTAL DEEP-URL & STATE RESTORATION
        if (targetScreen === 'subject-select-screen') {
            if (selectedClassName !== 'IX' && selectedClassName !== 'X') selectedClassName = 'IX';
            screenHistory = ['home-dashboard'];
            showScreen('subject-select-screen');
            return;
        }
        if (targetScreen === 'neet-unit-screen') {
            if (!['XI', 'XII', 'ISC XI', 'ISC XII'].includes(selectedClassName)) selectedClassName = 'XI';
            buildNeetUnitsDOM(selectedClassName);
            screenHistory = ['home-dashboard'];
            showScreen('neet-unit-screen');
            return;
        }
        if (targetScreen === 'neet-chapter-screen') {
            if (!['XI', 'XII', 'ISC XI', 'ISC XII'].includes(selectedClassName)) selectedClassName = 'XI';
            const baseClass = selectedClassName.includes('XII') ? 'XII' : 'XI';
            if (!selectedNeetUnit || !neetHierarchy[baseClass]?.[selectedNeetUnit]) {
                selectedNeetUnit = Object.keys(neetHierarchy[baseClass])[0];
            }
            buildNeetUnitsDOM(selectedClassName);
            buildNeetChaptersDOM(selectedClassName, selectedNeetUnit);
            screenHistory = ['home-dashboard', 'neet-unit-screen'];
            showScreen('neet-chapter-screen');
            return;
        }
        if (targetScreen === 'neet-topic-screen') {
            if (!['XI', 'XII', 'ISC XI', 'ISC XII'].includes(selectedClassName)) selectedClassName = 'XI';
            const baseClass = selectedClassName.includes('XII') ? 'XII' : 'XI';
            if (!selectedNeetUnit || !neetHierarchy[baseClass]?.[selectedNeetUnit]) {
                selectedNeetUnit = Object.keys(neetHierarchy[baseClass])[0];
            }
            const unitChapters = neetHierarchy[baseClass][selectedNeetUnit] || [];
            if (!selectedNeetChapter || !unitChapters.includes(selectedNeetChapter)) {
                selectedNeetChapter = unitChapters[0] || '';
            }
            buildNeetUnitsDOM(selectedClassName);
            buildNeetChaptersDOM(selectedClassName, selectedNeetUnit);
            buildNeetTopicsDOM(selectedClassName, selectedNeetUnit, selectedNeetChapter);
            screenHistory = ['home-dashboard', 'neet-unit-screen', 'neet-chapter-screen'];
            showScreen('neet-topic-screen');
            return;
        }
        if (targetScreen === 'ix-x-chapter-screen') {
            if (!selectedClassName) selectedClassName = 'IX';
            if (selectedClassName === 'IX' || selectedClassName === 'X') {
                if (!['Physics', 'Chemistry', 'Biology'].includes(selectedSubjectName)) selectedSubjectName = 'Physics';
                buildIxXChapterDOM(selectedClassName, selectedSubjectName);
                screenHistory = ['home-dashboard', 'subject-select-screen'];
            } else {
                buildDynamicChaptersDOM(selectedClassName);
                screenHistory = ['home-dashboard'];
            }
            showScreen('ix-x-chapter-screen');
            return;
        }

        // 4. ACTIVE QUIZ OR SCORECARD DEEP-URL RESTORATION (Enforces Auth, Purchase & Availability)
        if (targetScreen === 'quiz-screen' && currentQuizId) {
            if (serverStartTime && timerSignature && quizDuration) {
                const token = localStorage.getItem('pp_id_token');
                const qRes = await fetch('/api/quiz/' + encodeURIComponent(currentQuizId), {
                    credentials: 'same-origin',
                    headers: {
                        'X-Requested-With': 'PioneersPrepApp',
                        'Authorization': `Bearer ${token}`
                    }
                });
                if (qRes.status === 401) {
                    handleExpiredSession();
                    return;
                }
                if (qRes.status === 402 || qRes.status === 403 || !qRes.ok) {
                    isRestoringSession = false;
                    prepareQuiz({ id: currentQuizId, title: activeQuizTitle || currentQuizId, duration: quizDuration });
                    return;
                }
                const metaData = await qRes.json();
                currentQuestionsCount = metaData.totalQuestions || currentQuestionsCount;
                activeQuizEvalType = metaData.evaluationType || activeQuizEvalType || 'student';

                if (metaData.isPaused) {
                    timeRemaining = Number(metaData.remainingSeconds) || timeRemaining;
                    showScreen('quiz-screen');
                    showPausedOverlay(timeRemaining);
                    return;
                }

                timeRemaining = metaData.remainingSeconds !== undefined
                    ? Math.max(0, Number(metaData.remainingSeconds))
                    : Math.max(0, segmentRemainingSeconds - Math.floor((Date.now() - activeSegmentStartTime) / 1000));
                showScreen('quiz-screen');
                ensurePauseButton();
                await renderQuestion();
                startTimer();
            } else {
                isRestoringSession = false;
                prepareQuiz({ id: currentQuizId, title: activeQuizTitle || currentQuizId, duration: quizDuration });
            }
            return;
        }

        if (targetScreen === 'result-screen' && currentQuizId) {
            const token = localStorage.getItem('pp_id_token');
            const qRes = await fetch('/api/quiz/' + encodeURIComponent(currentQuizId), {
                credentials: 'same-origin',
                headers: {
                    'X-Requested-With': 'PioneersPrepApp',
                    'Authorization': `Bearer ${token}`
                }
            });
            if (qRes.status === 401) {
                handleExpiredSession();
                return;
            }
            showScreen('result-screen');
            return;
        }

        showScreen('home-dashboard');
    } catch (e) {
        showScreen('home-dashboard');
    } finally {
        isRestoringSession = false;
        updateState();
    }
}

function showScreen(screenId) {
    const target = document.getElementById(screenId);
    if (!target) return;
    const current = document.querySelector('.app-screen:not(.hidden)');
    if (!isRestoringSession && current && current.id !== screenId) screenHistory.push(current.id);
    document.querySelectorAll('.app-screen').forEach(s => s.classList.add('hidden'));
    target.classList.remove('hidden');

    if (screenId === 'quiz-screen') MainNav.applyExamMode();
    else MainNav.clearExamMode();

    if (!isRestoringSession) updateState();
}

function goBack() {
    if (screenHistory.length > 0) {
        const prev = screenHistory.pop();
        document.querySelectorAll('.app-screen').forEach(s => s.classList.add('hidden'));
        const target = document.getElementById(prev);
        if (target) {
            target.classList.remove('hidden');
            MainNav.clearExamMode();
        } else {
            goHome();
        }
        updateState();
    } else {
        goHome();
    }
}

function goHome() {
    screenHistory = [];
    clearInterval(timerInterval);
    isQuizPaused = false;
    removePausedOverlay();
    userAnswers = {};
    skippedQuestions = new Set();
    activePremiumPdf = null;
    activePremiumType = null;
    MainNav.clearExamMode();
    sessionStorage.removeItem('pioneers_prep_state');
    document.querySelectorAll('.app-screen').forEach(s => s.classList.add('hidden'));
    document.getElementById('home-dashboard')?.classList.remove('hidden');
    updateState();
}

// ----------------------------------------------------------------------------
// UNIVERSAL CONTENT CARD RENDERER
// ----------------------------------------------------------------------------
function createContentCard(item, type, container) {
    const card = document.createElement(item.isAvailable === false ? 'div' : 'a');
    let icon = '';
    if (type === 'descriptive') icon = '📝 ';
    if (type === 'notes') icon = '📚 ';
    const title = type === 'quiz' ? (item.title || item.topic || item.id) : (icon + item.name);

    if (item.isAvailable === false) {
        card.className = type === 'quiz' ? 'card' : 'card card-yellow';
        card.style.opacity = '0.55';
        card.style.cursor = 'not-allowed';
        card.style.backgroundColor = '#f8fafc';
        card.innerHTML = `${escapeClientHtml(title)} <br><span style="font-size: 13px; color: #dc2626; font-weight: 700; margin-top: 6px; display: inline-block;">⏳ Coming Soon</span>`;
        card.addEventListener('click', (e) => {
            e.preventDefault();
            alert('This content is currently under preparation and will be available soon.');
        });
    } else {
        card.className = type === 'quiz' ? 'card' : (type === 'descriptive' ? 'card card-yellow' : 'card');
        if (item.isPremium || item.isUltra) {
            const badgeColor = item.isUltra ? '#9333ea' : '#b45309';
            const badgeLabel = item.isUltra ? 'Exclusive' : 'Premium';
            card.innerHTML = `${escapeClientHtml(title)} <br><span style="font-size: 13px; color: ${badgeColor}; font-weight: 700; margin-top: 6px; display: inline-block;">🔒 ${badgeLabel} (₹${item.price || 49})</span>`;
        } else {
            card.innerText = title;
        }

        if (type === 'quiz' || item.isJsonQuiz) {
            card.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                prepareQuiz({ 
                    id: item.id || item.fileName.replace('.json', ''), 
                    title: item.title || item.name, 
                    duration: item.duration 
                });
            });
        } else {
            if (item.isPremium || item.isUltra) {
                card.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    preparePremiumPdf(item, type);
                });
            } else {
                card.href = (type === 'notes' ? '/api/download-note/' : '/api/download-descriptive/') + encodeURIComponent(item.fileName);
            }
        }
    }
    container.appendChild(card);
}

// ----------------------------------------------------------------------------
// DESCRIPTIVE PAPERS DOM BUILDERS
// ----------------------------------------------------------------------------
function buildDescriptiveSubjectDOM(cName) {
    const container = document.getElementById('descriptive-subject-container');
    if (!container) return;
    container.innerHTML = '';
    const subjects = (cName === 'IX' || cName === 'X') ? ['Physics', 'Chemistry', 'Biology'] : ['Biology'];
    subjects.forEach(sub => {
        const card = document.createElement('div');
        card.className = 'card card-yellow';
        card.innerText = sub;
        card.addEventListener('click', () => selectDescriptiveSubject(sub));
        container.appendChild(card);
    });
}
function selectDescriptiveClass(cName) {
    selectedDescriptiveClass = cName;
    buildDescriptiveSubjectDOM(cName);
    showScreen('descriptive-subject-screen');
}
async function populateDescriptiveList(cName, subject) {
    const container = document.getElementById('descriptive-list-container');
    if (!container) return;
    const token = localStorage.getItem('pp_id_token');
    try {
        const res = await fetch('/api/descriptive-questions', {
            credentials: 'same-origin',
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (res.status === 401) {
            handleExpiredSession();
            return;
        }
        const list = await res.json();
        const matched = list.find(n => n.class === cName && n.subject.toLowerCase() === subject.toLowerCase());
        container.innerHTML = '';
        if (matched?.papers?.length > 0) {
            matched.papers.forEach(item => createContentCard(item, 'descriptive', container));
        } else {
            container.innerHTML = `<p style="text-align:center; color:#854d0e;">No question papers available for ${escapeClientHtml(subject)} yet.</p>`;
        }
    } catch {
        container.innerHTML = '<p style="text-align:center; color:red;">Failed to load papers.</p>';
    }
}
async function selectDescriptiveSubject(subject) {
    selectedDescriptiveSubject = subject;
    const heading = document.getElementById('descriptive-screen-heading');
    if (heading) heading.innerText = `Class ${selectedDescriptiveClass} ${subject} Papers`;
    const container = document.getElementById('descriptive-list-container');
    if (container) container.innerHTML = '<p style="text-align:center;">Loading question papers...</p>';
    showScreen('descriptive-list-screen');
    await populateDescriptiveList(selectedDescriptiveClass, subject);
    updateState();
}

// ----------------------------------------------------------------------------
// STUDY NOTES DOM BUILDERS
// ----------------------------------------------------------------------------
function buildNotesSubjectDOM(cName) {
    const container = document.getElementById('notes-subject-container');
    if (!container) return;
    container.innerHTML = '';
    const subjects = (cName === 'IX' || cName === 'X') ? ['Physics', 'Chemistry', 'Biology'] : ['Biology'];
    subjects.forEach(sub => {
        const card = document.createElement('div');
        card.className = 'card';
        card.innerText = sub;
        card.addEventListener('click', () => selectNotesSubject(sub));
        container.appendChild(card);
    });
}
function selectNotesClass(cName) {
    selectedNotesClass = cName;
    buildNotesSubjectDOM(cName);
    showScreen('notes-subject-screen');
}
async function populateNotesList(cName, subject) {
    const container = document.getElementById('notes-list-container');
    if (!container) return;
    const token = localStorage.getItem('pp_id_token');
    try {
        const res = await fetch('/api/notes', {
            credentials: 'same-origin',
            headers: { 'Authorization': `Bearer ${token}` }
        });
        if (res.status === 401) {
            handleExpiredSession();
            return;
        }
        const list = await res.json();
        const matched = list.find(n => n.class === cName && n.subject.toLowerCase() === subject.toLowerCase());
        container.innerHTML = '';
        if (matched?.notes?.length > 0) {
            matched.notes.forEach(note => createContentCard(note, 'notes', container));
        } else {
            container.innerHTML = '<p style="text-align:center;">No notes available for this subject yet.</p>';
        }
    } catch {
        container.innerHTML = '<p style="text-align:center; color:red;">Failed to load notes.</p>';
    }
}
async function selectNotesSubject(subject) {
    selectedNotesSubject = subject;
    const container = document.getElementById('notes-list-container');
    if (container) container.innerHTML = '<p style="text-align:center;">Loading notes...</p>';
    showScreen('notes-list-screen');
    await populateNotesList(selectedNotesClass, subject);
    updateState();
}

// ----------------------------------------------------------------------------
// MOCK TESTS DOM BUILDERS
// ----------------------------------------------------------------------------
function selectClass(cName) {
    selectedClassName = cName;
    if (cName === 'IX' || cName === 'X') showScreen('subject-select-screen');
    else if (cName === 'XI' || cName === 'XII' || cName === 'ISC XI' || cName === 'ISC XII') {
        buildNeetUnitsDOM(cName);
        showScreen('neet-unit-screen');
    } else {
        buildDynamicChaptersDOM(cName);
        showScreen('ix-x-chapter-screen');
    }
}

function buildNeetUnitsDOM(cName) {
    const container = document.getElementById('neet-unit-container');
    if (!container) return;
    container.innerHTML = '';
    const baseClass = cName.includes('XII') ? 'XII' : 'XI';
    const units = neetHierarchy[baseClass] || {};
    Object.keys(units).forEach(uName => {
        const card = document.createElement('div');
        card.className = 'card';
        card.innerText = uName;
        card.addEventListener('click', () => selectNeetUnit(cName, uName));
        container.appendChild(card);
    });
}
function selectNeetUnit(cName, uName) {
    selectedNeetUnit = uName;
    buildNeetChaptersDOM(cName, uName);
    showScreen('neet-chapter-screen');
}

function buildNeetChaptersDOM(cName, uName) {
    const container = document.getElementById('neet-chapter-container');
    if (!container) return;
    container.innerHTML = '';
    const baseClass = cName.includes('XII') ? 'XII' : 'XI';
    const chapters = neetHierarchy[baseClass]?.[uName] || [];
    if (chapters.length === 0) {
        container.innerHTML = '<p style="text-align:center;">No chapters found.</p>';
    } else {
        chapters.forEach(chap => {
            const card = document.createElement('div');
            card.className = 'card';
            card.innerText = chap;
            card.addEventListener('click', () => selectNeetChapter(cName, uName, chap));
            container.appendChild(card);
        });
    }
}
function selectNeetChapter(cName, uName, chap) {
    selectedNeetChapter = chap;
    buildNeetTopicsDOM(cName, uName, chap);
    showScreen('neet-topic-screen');
}

function buildNeetTopicsDOM(cName, uName, chap) {
    const container = document.getElementById('neet-topic-container');
    if (!container) return;
    container.innerHTML = '';
    const upperCName = String(cName).toUpperCase();
    const targetCategory = upperCName.startsWith('ISC') ? 'isc' : 'neet';
    const targetClass = upperCName.includes('XII') ? 'xii' : 'xi';
    const matched = dynamicQuizzes.filter(q => 
        (q.category || '').toLowerCase() === targetCategory && 
        (q.classLevel || '').toLowerCase() === targetClass && 
        isChapterMatch(q.chapter, chap)
    );
    if (matched.length === 0) {
        container.innerHTML = '<p style="text-align:center;">No tests found for this chapter yet.</p>';
    } else {
        matched.forEach(q => createContentCard(q, 'quiz', container));
    }
}

function selectSubject(sub) {
    selectedSubjectName = sub;
    buildIxXChapterDOM(selectedClassName, sub);
    showScreen('ix-x-chapter-screen');
}
function buildIxXChapterDOM(cName, sub) {
    const container = document.getElementById('ix-x-chapter-container');
    if (!container) return;
    container.innerHTML = '';
    const matched = dynamicQuizzes.filter(q => q.category === 'icse' && q.classLevel.toLowerCase() === cName.toLowerCase() && q.subject.toLowerCase() === sub.toLowerCase());
    if (matched.length === 0) {
        container.innerHTML = `<p style="text-align:center;">No tests found for ${escapeClientHtml(sub)} yet.</p>`;
    } else {
        matched.forEach(q => createContentCard(q, 'quiz', container));
    }
}

function buildDynamicChaptersDOM(cName) {
    const container = document.getElementById('ix-x-chapter-container');
    if (!container) return;
    container.innerHTML = '';
    let targetCategory = 'neet';
    let cleanClassLevel = cName;
    if (cName.toUpperCase().startsWith('WB ')) {
        targetCategory = 'wb';
        cleanClassLevel = cName.substring(3).trim();
    } else if (cName.toUpperCase().startsWith('ISC ')) {
        targetCategory = 'isc';
        cleanClassLevel = cName.substring(4).trim();
    }
    const matched = dynamicQuizzes.filter(q => 
        (q.category || '').toLowerCase() === targetCategory && 
        (q.classLevel || '').toLowerCase() === cleanClassLevel.toLowerCase()
    );
    if (matched.length === 0) {
        container.innerHTML = '<p style="text-align:center;">No tests found.</p>';
    } else {
        matched.forEach(q => createContentCard(q, 'quiz', container));
    }
}

// ----------------------------------------------------------------------------
// GLOBAL SSO BYPASS & CONTENT ENTRY
// ----------------------------------------------------------------------------
function prepareQuiz(quiz) {
    const token = localStorage.getItem('pp_id_token');
    if (!token) {
        sessionStorage.setItem('force_login_open', 'true');
        alert('Please sign in on the homepage first.');
        window.location.replace('/');
        return;
    }

    activePremiumPdf = null;
    activePremiumType = null;
    currentQuizId = quiz.id;
    activeQuizTitle = quiz.title;
    timeRemaining = quiz.duration || 900;
    quizDuration = timeRemaining;

    attemptQuizStart();
}

function preparePremiumPdf(item, type) {
    const token = localStorage.getItem('pp_id_token');
    if (!token) {
        sessionStorage.setItem('force_login_open', 'true');
        alert('Please sign in on the homepage first.');
        window.location.replace('/');
        return;
    }

    currentQuizId = "";
    activePremiumPdf = item;
    activePremiumType = type;

    attemptPdfDownload();
}

// ----------------------------------------------------------------------------
// RAZORPAY CHECKOUT ENGINE
// ----------------------------------------------------------------------------
async function initiateRazorpayPayment(itemId, amount, email, firstName, lastName, onSuccessCallback) {
    try {
        const token = localStorage.getItem('pp_id_token');
        const orderRes = await fetch('/api/create-order', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}` 
            },
            body: JSON.stringify({ itemId })
        });
        if (orderRes.status === 401) {
            handleExpiredSession();
            return;
        }
        const orderData = await orderRes.json();

        if (!orderRes.ok) {
            alert(orderData.error || 'Failed to create payment order.');
            return;
        }

        const options = {
            key: orderData.keyId,
            amount: orderData.amount,
            currency: "INR",
            name: "Pioneers Prep",
            description: "Premium Content Access",
            order_id: orderData.orderId,
            handler: async function (response) {
                const verifyRes = await fetch('/api/verify-payment', {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: { 
                        'Content-Type': 'application/json',
                        'Authorization': `Bearer ${token}`
                    },
                    body: JSON.stringify({
                        razorpay_order_id: response.razorpay_order_id,
                        razorpay_payment_id: response.razorpay_payment_id,
                        razorpay_signature: response.razorpay_signature
                    })
                });
                const verifyData = await verifyRes.json();
                if (verifyRes.ok && verifyData.success) {
                    alert('Payment successful! Content unlocked.');
                    onSuccessCallback();
                } else {
                    alert('Payment verification failed. Please contact support.');
                }
            },
            prefill: { name: firstName + ' ' + lastName, email: email },
            theme: { color: "#ca8a04" }
        };
        const rzp = new Razorpay(options);
        rzp.on('payment.failed', function (response) {
            alert('Payment failed: ' + response.error.description);
        });
        rzp.open();
    } catch (err) {
        alert('Network error during payment initialization.');
    }
}

// ----------------------------------------------------------------------------
// PRIMARY ACCESS FLOW (PAYWALL -> CONTENT)
// ----------------------------------------------------------------------------
async function attemptQuizStart() {
    const token = localStorage.getItem('pp_id_token');
    const first = localStorage.getItem('pp_fname');
    const last = localStorage.getItem('pp_lname');
    const email = localStorage.getItem('pp_email');

    try {
        const startRes = await fetch('/api/start-quiz', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}` 
            },
            body: JSON.stringify({ quizId: currentQuizId, duration: timeRemaining })
        });
        const startData = await startRes.json();

        if (startRes.status === 401) {
            handleExpiredSession();
            return;
        }

        if (startRes.status === 402) {
            const qz = dynamicQuizzes.find(q => q.id === currentQuizId);
            const price = qz ? qz.price : 49;
            initiateRazorpayPayment(currentQuizId, price, email, first, last, () => attemptQuizStart());
            return;
        }
        
        if (startRes.status === 403) {
            alert(startData.error || 'Access denied. Your email is not whitelisted or this test is not yet available.');
            return;
        }

        if (!startRes.ok) {
            alert(startData.error || 'Verification Error.');
            return;
        }

        serverStartTime = startData.startTime;
        activeSegmentStartTime = startData.activeSegmentStartTime || Date.now();
        timerSignature = startData.signature;
        quizDuration = startData.duration || timeRemaining;
        segmentRemainingSeconds = startData.remainingSeconds !== undefined ? Number(startData.remainingSeconds) : quizDuration;
        timeRemaining = segmentRemainingSeconds;
        activeQuizEvalType = startData.evaluationType || 'student';
        isQuizPaused = false;
        removePausedOverlay();

        const qRes = await fetch('/api/quiz/' + encodeURIComponent(currentQuizId), {
            credentials: 'same-origin',
            headers: { 
                'X-Requested-With': 'PioneersPrepApp',
                'Authorization': `Bearer ${token}` 
            }
        });
        if (qRes.status === 401) {
            handleExpiredSession();
            return;
        }
        const metaData = await qRes.json();
        currentQuestionsCount = metaData.totalQuestions || 0;

        if (startData.resumed) {
            currentQuestionIndex = Math.min(
                Math.max(0, Number(startData.currentQuestionIndex) || 0),
                Math.max(0, currentQuestionsCount - 1)
            );
            userAnswers = startData.savedAnswers || {};
            skippedQuestions = new Set(startData.skippedQuestions || []);
        } else {
            currentQuestionIndex = 0;
            userAnswers = {};
            skippedQuestions = new Set();
        }
        screenHistory = [];
        questionCache = {};

        const qBox = document.getElementById('question-box');
        const oBox = document.getElementById('options-container');
        if (qBox) qBox.innerText = `Loading Question ${currentQuestionIndex + 1}...`;
        if (oBox) oBox.innerHTML = '';

        showScreen('quiz-screen');
        ensurePauseButton();
        await renderQuestion();
        startTimer();

        if (startData.resumed) {
            const rm = Math.floor(timeRemaining / 60).toString().padStart(2, '0');
            const rs = (timeRemaining % 60).toString().padStart(2, '0');
            alert(`Test resumed from Question ${currentQuestionIndex + 1} with ${rm}:${rs} remaining.`);
        }
    } catch (err) {
        alert('Network error while starting quiz. Please try again.');
    }
}
function ensurePauseButton() {
    let pauseBtn = document.getElementById('pause-quiz-btn');
    if (!pauseBtn) {
        pauseBtn = document.createElement('button');
        pauseBtn.id = 'pause-quiz-btn';
        pauseBtn.type = 'button';
        pauseBtn.innerText = '⏸ Pause Test';
        pauseBtn.style.cssText = 'padding:7px 14px;background:#f59e0b;color:#0f172a;border:none;border-radius:6px;font-weight:700;font-size:13px;cursor:pointer;margin-left:10px;vertical-align:middle;';
        pauseBtn.addEventListener('click', pauseQuiz);

        const timeEl = document.getElementById('time-left');
        const submitBtn = document.getElementById('submit-btn');
        if (timeEl && timeEl.parentNode) {
            timeEl.insertAdjacentElement('afterend', pauseBtn);
        } else if (submitBtn && submitBtn.parentNode) {
            submitBtn.insertAdjacentElement('beforebegin', pauseBtn);
        }
    }
    pauseBtn.disabled = false;
    pauseBtn.innerText = '⏸ Pause Test';
    pauseBtn.style.display = 'inline-block';
}

function removePausedOverlay() {
    const existing = document.getElementById('quiz-paused-overlay');
    if (existing) existing.remove();
}

function showPausedOverlay(remSec) {
    isQuizPaused = true;
    clearInterval(timerInterval);
    MainNav.clearExamMode();
    removePausedOverlay();

    const m = Math.floor(Math.max(0, remSec) / 60).toString().padStart(2, '0');
    const s = (Math.max(0, remSec) % 60).toString().padStart(2, '0');

    const overlay = document.createElement('div');
    overlay.id = 'quiz-paused-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,0.85);z-index:2147483645;display:flex;align-items:center;justify-content:center;padding:16px;font-family:sans-serif;backdrop-filter:blur(4px);';
    overlay.innerHTML =
        '<div style="background:#ffffff;max-width:440px;width:100%;border-radius:14px;padding:28px 24px;text-align:center;box-shadow:0 20px 45px rgba(0,0,0,0.35);">' +
            '<div style="font-size:44px;margin-bottom:8px;">⏸️</div>' +
            '<h2 style="margin:0 0 8px 0;color:#1e3a8a;">Test Paused</h2>' +
            '<p style="margin:0 0 12px 0;color:#475569;font-size:14px;line-height:1.5;">Your answers and remaining time have been safely saved on the server. You can resume right now or return later from the portal.</p>' +
            '<div style="display:inline-block;background:#eff6ff;color:#1d4ed8;border:1px solid #bfdbfe;padding:8px 18px;border-radius:20px;font-weight:800;font-size:16px;margin-bottom:22px;">⏱ Time Remaining: ' + m + ':' + s + '</div>' +
            '<div style="display:flex;flex-direction:column;gap:10px;">' +
                '<button id="btn-resume-paused-now" type="button" style="width:100%;padding:12px;background:#10b981;color:#ffffff;border:none;border-radius:8px;font-weight:700;font-size:15px;cursor:pointer;">▶ Resume Test Now</button>' +
                '<button id="btn-exit-paused-later" type="button" style="width:100%;padding:11px;background:#e2e8f0;color:#1e293b;border:none;border-radius:8px;font-weight:700;font-size:14px;cursor:pointer;">🏠 Exit & Resume Later</button>' +
            '</div>' +
        '</div>';

    document.body.appendChild(overlay);

    document.getElementById('btn-resume-paused-now')?.addEventListener('click', () => {
        removePausedOverlay();
        attemptQuizStart();
    });
    document.getElementById('btn-exit-paused-later')?.addEventListener('click', () => {
        removePausedOverlay();
        sessionStorage.removeItem('pioneers_prep_state');
        try { localStorage.removeItem(getBackupStorageKey()); } catch (e) {}
        goHome();
    });
}

async function pauseQuiz() {
    if (isQuizPaused || !currentQuizId) return;
    const pauseBtn = document.getElementById('pause-quiz-btn');
    if (pauseBtn) {
        pauseBtn.disabled = true;
        pauseBtn.innerText = 'Pausing...';
    }
    clearInterval(timerInterval);

    const token = localStorage.getItem('pp_id_token');
    try {
        const res = await fetch('/api/pause-quiz', {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({
                quizId: currentQuizId,
                currentQuestionIndex,
                userAnswers,
                skippedQuestions: Array.from(skippedQuestions)
            })
        });
        if (res.status === 401) {
            handleExpiredSession();
            return;
        }
        const data = await res.json();
        if (!res.ok || !data.success) {
            alert(data.error || 'Could not pause test right now.');
            if (pauseBtn) {
                pauseBtn.disabled = false;
                pauseBtn.innerText = '⏸ Pause Test';
            }
            startTimer();
            return;
        }

        timeRemaining = Number(data.remainingSeconds) || timeRemaining;
        sessionStorage.removeItem('pioneers_prep_state');
        showPausedOverlay(timeRemaining);
    } catch (err) {
        alert('Network error while pausing test. Please try again.');
        if (pauseBtn) {
            pauseBtn.disabled = false;
            pauseBtn.innerText = '⏸ Pause Test';
        }
        startTimer();
    }
}
async function attemptPdfDownload() {
    const token = localStorage.getItem('pp_id_token');
    const first = localStorage.getItem('pp_fname');
    const last = localStorage.getItem('pp_lname');
    const email = localStorage.getItem('pp_email');

    const endpoint = activePremiumType === 'notes' ? '/api/download-note/' : '/api/download-descriptive/';
    const url = endpoint + encodeURIComponent(activePremiumPdf.fileName);

    const res = await fetch(url, { 
        credentials: 'same-origin',
        headers: {
            'Authorization': `Bearer ${token}`
        }
    });

    if (res.status === 401) {
        handleExpiredSession();
        return;
    }

    if (res.status === 402 || res.status === 403) {
        initiateRazorpayPayment(activePremiumPdf.fileName, activePremiumPdf.price || 49, email, first, last, () => {
            window.location.href = url;
        });
        return;
    }

    if (!res.ok) {
        alert('Failed to access file. Error ' + res.status);
        return;
    }

    window.location.href = url;
}

function updateQuizStats() {
    const total = currentQuestionsCount;
    const attemptedCount = Object.keys(userAnswers).length;
    let skipped = 0;
    skippedQuestions.forEach(idx => { if (userAnswers[idx] === undefined) skipped++; });

    const statsEl = document.getElementById('quiz-stats');
    if (statsEl) statsEl.innerText = `Attempted: ${attemptedCount} / ${total} | Skipped: ${skipped}`;
    const bar = document.getElementById('progress-bar');
    if (bar && total > 0) bar.style.width = `${(attemptedCount / total) * 100}%`;
    updateState();
}

async function renderQuestion() {
    document.getElementById('quiz-screen-heading').innerText = activeQuizTitle;
    const container = document.getElementById('options-container');
    const questionBox = document.getElementById('question-box');
    const token = localStorage.getItem('pp_id_token');

    if (!questionCache[currentQuestionIndex]) {
        questionBox.innerText = `Loading Question ${currentQuestionIndex + 1}...`;
        container.innerHTML = '';
        try {
            const res = await fetch(`/api/quiz/${encodeURIComponent(currentQuizId)}/question/${currentQuestionIndex}`, {
                credentials: 'same-origin',
                headers: { 
                    'X-Requested-With': 'PioneersPrepApp',
                    'Authorization': `Bearer ${token}` 
                }
            });
            if (res.status === 401) {
                handleExpiredSession();
                return;
            }
            const data = await res.json();
            if (data.payload) {
                questionCache[currentQuestionIndex] = JSON.parse(xorDecipher(data.payload, timerSignature));
            } else {
                throw new Error("Invalid payload");
            }
        } catch (e) {
            questionBox.innerText = "Connection error. Please check your internet and try again.";
            return;
        }
    }

    const q = questionCache[currentQuestionIndex];
    const qType = String(q.type || 'mcq').trim().toLowerCase();

    let secBanner = document.getElementById('quiz-section-banner');
    if (q.section && q.section.letter && q.section.title) {
        if (!secBanner) {
            secBanner = document.createElement('div');
            secBanner.id = 'quiz-section-banner';
            questionBox.insertAdjacentElement('beforebegin', secBanner);
        }
        const theme = q.section.key === 'mcq'
            ? { bg: '#eff6ff', border: '#93c5fd', text: '#1e3a8a', pillBg: '#dbeafe' }
            : (q.section.key === 'fib'
                ? { bg: '#fffbeb', border: '#fcd34d', text: '#92400e', pillBg: '#fef3c7' }
                : { bg: '#f5f3ff', border: '#c4b5fd', text: '#5b21b6', pillBg: '#ede9fe' });

        secBanner.style.cssText = `display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;padding:10px 14px;margin-bottom:14px;border-radius:8px;background:${theme.bg};border:1px solid ${theme.border};color:${theme.text};font-size:13.5px;font-weight:700;`;
        secBanner.innerHTML = '';

        const leftSpan = document.createElement('span');
        leftSpan.textContent = `SECTION ${q.section.letter} — ${q.section.title}`;

        const rightSpan = document.createElement('span');
        rightSpan.style.cssText = `background:${theme.pillBg};padding:3px 10px;border-radius:14px;font-size:12px;font-weight:700;`;
        const marksText = q.marks ? ` • ${q.marks} Mark${q.marks === 1 ? '' : 's'}` : '';
        rightSpan.textContent = `${q.section.range}${marksText}`;

        secBanner.appendChild(leftSpan);
        secBanner.appendChild(rightSpan);
    } else if (secBanner) {
        secBanner.style.display = 'none';
    }

    questionBox.innerText = `Q.${currentQuestionIndex + 1}: ${q.question}`;
    container.innerHTML = '';
    ensurePauseButton();

    if (qType === 'fill_in_the_blanks' || qType === 'fib') {
        const input = document.createElement('input');
        input.type = 'text';
        input.placeholder = 'Type your answer here...';
        input.style.cssText = 'width:100%;padding:12px 14px;border:2px solid #cbd5e1;border-radius:8px;font-size:15px;box-sizing:border-box;';
        if (userAnswers[currentQuestionIndex] !== undefined) input.value = userAnswers[currentQuestionIndex];
        input.addEventListener('input', e => {
            const v = e.target.value.trim();
            if (v === '') delete userAnswers[currentQuestionIndex];
            else { userAnswers[currentQuestionIndex] = v; skippedQuestions.delete(currentQuestionIndex); }
            updateQuizStats();
        });
        container.appendChild(input);
    } else if (qType === 'mcq') {
        (q.options || []).forEach((opt, idx) => {
            const btn = document.createElement('button');
            btn.className = `option-btn${userAnswers[currentQuestionIndex] === idx ? ' selected' : ''}`;
            btn.innerText = opt;
            btn.addEventListener('click', () => {
                document.querySelectorAll('.option-btn').forEach(b => b.classList.remove('selected'));
                btn.classList.add('selected');
                userAnswers[currentQuestionIndex] = idx;
                skippedQuestions.delete(currentQuestionIndex);
                updateQuizStats();
            });
            container.appendChild(btn);
        });
    } else {
        // ALL other non-MCQ types -> Multi-Page Camera Capture + Multi-File Upload + Auto-Stitch
        const MAX_PAGES = 5;
        const targetIdx = currentQuestionIndex;
        const pageCache = (window.__ppAnswerPages = window.__ppAnswerPages || {});
        const pageKey = `${currentQuizId}::${timerSignature}::${targetIdx}`;
        const isMobileDevice = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '') ||
            (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

        // Keep page cache in sync with Clear Response and F5 reloads
        if (userAnswers[targetIdx] === undefined) {
            delete pageCache[pageKey];
        } else if (!Array.isArray(pageCache[pageKey]) && typeof userAnswers[targetIdx] === 'string' && userAnswers[targetIdx].startsWith('data:image/')) {
            pageCache[pageKey] = [{ dataUrl: userAnswers[targetIdx] }];
        }
        if (!Array.isArray(pageCache[pageKey])) pageCache[pageKey] = [];

        const getPages = () => pageCache[pageKey];
        let isProcessing = false;

        const wrap = document.createElement('div');
        wrap.className = 'answer-upload-wrap';
        wrap.style.cssText = 'background:#f8fafc;border:2px dashed #94a3b8;border-radius:10px;padding:18px;text-align:center;';

        const label = document.createElement('p');
        label.innerText = qType === 'diagram'
            ? `Take photo(s) or upload your drawn diagram (up to ${MAX_PAGES} pages):`
            : `Take photo(s) or upload your handwritten answer (up to ${MAX_PAGES} pages):`;
        label.style.cssText = 'margin:0 0 12px 0;font-weight:600;color:#334155;font-size:14px;';

        const cameraInput = document.createElement('input');
        cameraInput.type = 'file';
        cameraInput.accept = 'image/*';
        cameraInput.setAttribute('capture', 'environment');
        cameraInput.style.display = 'none';

        const fileInput = document.createElement('input');
        fileInput.type = 'file';
        fileInput.accept = 'image/*';
        fileInput.multiple = true;
        fileInput.style.display = 'none';

        const btnRow = document.createElement('div');
        btnRow.style.cssText = 'display:flex;justify-content:center;gap:10px;flex-wrap:wrap;';

        const cameraBtn = document.createElement('button');
        cameraBtn.type = 'button';
        cameraBtn.style.cssText = 'padding:11px 18px;background:#059669;color:#ffffff;border:none;border-radius:8px;font-weight:700;font-size:14px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;box-shadow:0 3px 8px rgba(5,150,105,0.25);';

        const uploadBtn = document.createElement('button');
        uploadBtn.type = 'button';
        uploadBtn.style.cssText = 'padding:11px 18px;background:#2563eb;color:#ffffff;border:none;border-radius:8px;font-weight:700;font-size:14px;cursor:pointer;display:inline-flex;align-items:center;gap:6px;box-shadow:0 3px 8px rgba(37,99,235,0.25);';

        const previewBox = document.createElement('div');
        previewBox.className = 'upload-preview-box';
        previewBox.style.marginTop = '12px';

        const loadImageObj = (src) => new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => resolve(img);
            img.onerror = reject;
            img.src = src;
        });

        const normalizeSourceToPage = (sourceEl, srcW, srcH) => {
            if (!srcW || !srcH) return null;
            const canvas = document.createElement('canvas');
            let w = srcW, h = srcH;
            const maxDim = 960;
            if (w > h && w > maxDim) { h = Math.round((h * maxDim) / w); w = maxDim; }
            else if (h > maxDim) { w = Math.round((w * maxDim) / h); h = maxDim; }
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, w, h);
            ctx.drawImage(sourceEl, 0, 0, w, h);
            // Canvas re-encoding strips EXIF/GPS metadata & guarantees clean JPEG bytes
            const dataUrl = canvas.toDataURL('image/jpeg', 0.78);
            canvas.width = 0;
            canvas.height = 0;
            return (dataUrl && dataUrl.startsWith('data:image/jpeg;base64,')) ? { dataUrl, width: w, height: h } : null;
        };

        const rebuildStitchedAnswer = async () => {
            const pages = getPages();
            if (pages.length === 0) {
                delete userAnswers[targetIdx];
                renderUploadPreview();
                updateQuizStats();
                return true;
            }

            if (pages.length === 1 && pages[0].dataUrl.length <= 850000) {
                userAnswers[targetIdx] = pages[0].dataUrl;
                skippedQuestions.delete(targetIdx);
                renderUploadPreview();
                updateQuizStats();
                return true;
            }

            const imgs = await Promise.all(pages.map(p => loadImageObj(p.dataUrl)));
            let targetW = pages.length <= 2 ? 900 : (pages.length <= 3 ? 820 : 740);
            const bannerH = pages.length > 1 ? 30 : 0;

            const calcLayout = (w) => {
                const heights = imgs.map(im => Math.max(1, Math.round((im.naturalHeight || im.height) * (w / (im.naturalWidth || im.width)))));
                const totalH = heights.reduce((acc, h) => acc + h + bannerH, 0);
                return { heights, totalH };
            };

            let layout = calcLayout(targetW);
            const maxCanvasPixels = 7500000; // Safe under iOS Safari's 16.7M pixel limit
            if (targetW * layout.totalH > maxCanvasPixels) {
                const ratio = Math.sqrt(maxCanvasPixels / (targetW * layout.totalH));
                targetW = Math.max(460, Math.floor(targetW * ratio));
                layout = calcLayout(targetW);
            }

            const canvas = document.createElement('canvas');
            canvas.width = targetW;
            canvas.height = layout.totalH;
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, targetW, layout.totalH);

            let y = 0;
            for (let i = 0; i < imgs.length; i++) {
                if (bannerH > 0) {
                    ctx.fillStyle = '#1e293b';
                    ctx.fillRect(0, y, targetW, bannerH);
                    ctx.fillStyle = '#ffffff';
                    ctx.font = 'bold 14px sans-serif';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(`Page ${i + 1} of ${imgs.length}`, 12, y + Math.round(bannerH / 2));
                    y += bannerH;
                }
                ctx.drawImage(imgs[i], 0, y, targetW, layout.heights[i]);
                y += layout.heights[i];
            }

            // Adaptive JPEG compression guarantees payload stays safely under 850 KB (Upstash 1 MB cap)
            let finalUrl = '';
            for (const q of [0.74, 0.64, 0.54, 0.45, 0.38]) {
                finalUrl = canvas.toDataURL('image/jpeg', q);
                if (finalUrl.length <= 850000) break;
            }
            canvas.width = 0;
            canvas.height = 0;

            if (!finalUrl || !finalUrl.startsWith('data:image/jpeg;base64,')) return false;
            userAnswers[targetIdx] = finalUrl;
            skippedQuestions.delete(targetIdx);
            renderUploadPreview();
            updateQuizStats();
            return true;
        };

        const renderUploadPreview = () => {
            if (currentQuestionIndex !== targetIdx) return;
            const pages = getPages();
            const existingVal = userAnswers[targetIdx];
            const atLimit = pages.length >= MAX_PAGES;

            cameraBtn.disabled = isProcessing || atLimit;
            uploadBtn.disabled = isProcessing || atLimit;
            cameraBtn.style.opacity = cameraBtn.disabled ? '0.6' : '1';
            uploadBtn.style.opacity = uploadBtn.disabled ? '0.6' : '1';

            if (isProcessing) {
                cameraBtn.innerText = 'Processing...';
                uploadBtn.innerText = 'Processing...';
            } else if (atLimit) {
                cameraBtn.innerText = `Max ${MAX_PAGES} Pages Added`;
                uploadBtn.innerText = `Max ${MAX_PAGES} Pages Added`;
            } else if (pages.length > 0) {
                cameraBtn.innerText = `📸 Add Page ${pages.length + 1} (Camera)`;
                uploadBtn.innerText = `📁 Add More Pages (${pages.length}/${MAX_PAGES})`;
            } else if (typeof existingVal === 'string' && existingVal.startsWith('IMG_REF::')) {
                cameraBtn.innerText = '📸 Retake Photo';
                uploadBtn.innerText = '📁 Replace Image(s)';
            } else {
                cameraBtn.innerText = '📸 Take Photo';
                uploadBtn.innerText = '📁 Upload Image(s)';
            }

            previewBox.innerHTML = '';
            if (pages.length > 0) {
                const statusP = document.createElement('p');
                statusP.style.cssText = 'color:#15803d;font-weight:700;font-size:13.5px;margin:0 0 10px 0;';
                statusP.textContent = `✅ ${pages.length} page${pages.length === 1 ? '' : 's'} attached (submitted together in order):`;
                previewBox.appendChild(statusP);

                const grid = document.createElement('div');
                grid.style.cssText = 'display:flex;flex-wrap:wrap;justify-content:center;gap:10px;';

                pages.forEach((p, pIdx) => {
                    const card = document.createElement('div');
                    card.style.cssText = 'position:relative;width:132px;background:#ffffff;border:1px solid #cbd5e1;border-radius:8px;padding:6px;box-shadow:0 2px 6px rgba(0,0,0,0.06);';

                    const badge = document.createElement('div');
                    badge.textContent = `Page ${pIdx + 1}`;
                    badge.style.cssText = 'font-size:11px;font-weight:700;color:#1e3a8a;margin-bottom:4px;text-align:left;';

                    const rmBtn = document.createElement('button');
                    rmBtn.type = 'button';
                    rmBtn.textContent = '✕';
                    rmBtn.title = `Remove Page ${pIdx + 1}`;
                    rmBtn.style.cssText = 'position:absolute;top:4px;right:4px;width:22px;height:22px;padding:0;border:none;border-radius:50%;background:#dc2626;color:#ffffff;font-size:12px;font-weight:700;cursor:pointer;line-height:22px;';
                    rmBtn.addEventListener('click', async () => {
                        if (isProcessing) return;
                        isProcessing = true;
                        renderUploadPreview();
                        try {
                            getPages().splice(pIdx, 1);
                            await rebuildStitchedAnswer();
                        } finally {
                            isProcessing = false;
                            renderUploadPreview();
                        }
                    });

                    const thumb = document.createElement('img');
                    thumb.src = p.dataUrl;
                    thumb.alt = `Page ${pIdx + 1} preview`;
                    thumb.style.cssText = 'width:100%;height:140px;object-fit:cover;border-radius:5px;display:block;border:1px solid #e2e8f0;';

                    card.appendChild(badge);
                    card.appendChild(rmBtn);
                    card.appendChild(thumb);
                    grid.appendChild(card);
                });
                previewBox.appendChild(grid);
            } else if (typeof existingVal === 'string' && existingVal.startsWith('IMG_REF::')) {
                const statusP = document.createElement('p');
                statusP.style.cssText = 'color:#15803d;font-weight:700;font-size:13.5px;margin:0;';
                statusP.textContent = '✅ Previously saved answer photo(s) are safely attached. Capture or upload new photo(s) only to replace them.';
                previewBox.appendChild(statusP);
            }
        };

        const readFileAsDataUrl = (file) => new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = ev => resolve(ev.target.result);
            reader.onerror = reject;
            reader.readAsDataURL(file);
        });

        const handleSelectedFiles = async (fileList, inputEl) => {
            const files = Array.from(fileList || []);
            if (inputEl) inputEl.value = '';
            if (files.length === 0 || isProcessing) return;

            const remainingSlots = MAX_PAGES - getPages().length;
            if (remainingSlots <= 0) {
                alert(`Maximum ${MAX_PAGES} pages allowed per question.`);
                return;
            }
            const toProcess = files.slice(0, remainingSlots);
            if (files.length > remainingSlots) {
                alert(`Maximum ${MAX_PAGES} pages allowed per question. Adding the first ${remainingSlots} image(s).`);
            }

            isProcessing = true;
            renderUploadPreview();
            let addedCount = 0;
            try {
                for (const file of toProcess) {
                    if (file.type && !file.type.startsWith('image/')) continue;
                    if (file.size > 15 * 1024 * 1024) {
                        alert(`"${file.name}" is over 15 MB and was skipped.`);
                        continue;
                    }
                    try {
                        const rawUrl = await readFileAsDataUrl(file);
                        const img = await loadImageObj(rawUrl);
                        const pageObj = normalizeSourceToPage(img, img.naturalWidth || img.width, img.naturalHeight || img.height);
                        if (pageObj) {
                            getPages().push(pageObj);
                            addedCount++;
                        }
                    } catch (e) {}
                }
                if (addedCount > 0) {
                    const ok = await rebuildStitchedAnswer();
                    if (!ok) alert('Could not process the selected image(s). Please try again.');
                } else {
                    alert('Could not read the selected image(s). Please select valid photo files.');
                }
            } finally {
                isProcessing = false;
                renderUploadPreview();
            }
        };

        const openDesktopCameraModal = async () => {
            if (isProcessing || getPages().length >= MAX_PAGES) return;
            if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
                cameraInput.click();
                return;
            }
            let stream = null;
            try {
                stream = await navigator.mediaDevices.getUserMedia({
                    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 960 } },
                    audio: false
                });
            } catch (err) {
                try {
                    stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
                } catch (e2) {
                    alert('Camera access was denied or no camera was detected. You can use "Upload Image(s)" instead.');
                    return;
                }
            }

            const overlay = document.createElement('div');
            overlay.id = 'answer-camera-modal';
            overlay.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,0.88);z-index:2147483646;display:flex;align-items:center;justify-content:center;padding:16px;';

            const card = document.createElement('div');
            card.style.cssText = 'background:#ffffff;max-width:560px;width:100%;border-radius:12px;padding:16px;text-align:center;box-shadow:0 20px 45px rgba(0,0,0,0.4);';

            const title = document.createElement('h3');
            title.textContent = `📸 Capture Page ${getPages().length + 1} of ${MAX_PAGES}`;
            title.style.cssText = 'margin:0 0 10px 0;color:#1e3a8a;font-size:17px;';

            const video = document.createElement('video');
            video.autoplay = true;
            video.playsInline = true;
            video.muted = true;
            video.style.cssText = 'width:100%;max-height:60vh;background:#000;border-radius:8px;object-fit:contain;display:block;margin-bottom:12px;';
            video.srcObject = stream;

            const actions = document.createElement('div');
            actions.style.cssText = 'display:flex;justify-content:center;gap:10px;flex-wrap:wrap;';

            const snapBtn = document.createElement('button');
            snapBtn.type = 'button';
            snapBtn.textContent = '📷 Capture Page';
            snapBtn.disabled = true;
            snapBtn.style.cssText = 'padding:10px 22px;background:#059669;color:#ffffff;border:none;border-radius:8px;font-weight:700;font-size:14px;cursor:pointer;opacity:0.65;';

            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.textContent = 'Cancel';
            cancelBtn.style.cssText = 'padding:10px 18px;background:#e2e8f0;color:#1e293b;border:none;border-radius:8px;font-weight:700;font-size:14px;cursor:pointer;';

            let closed = false;
            const quizScreenEl = document.getElementById('quiz-screen');
            let screenObs = null;

            const closeModal = () => {
                if (closed) return;
                closed = true;
                if (screenObs) { try { screenObs.disconnect(); } catch (e) {} screenObs = null; }
                window.removeEventListener('keydown', onKeyDown);
                window.removeEventListener('pagehide', closeModal);
                window.removeEventListener('beforeunload', closeModal);
                try { stream.getTracks().forEach(t => t.stop()); } catch (e) {}
                try { video.pause(); video.srcObject = null; } catch (e) {}
                overlay.remove();
            };

            const onKeyDown = (ev) => { if (ev.key === 'Escape') closeModal(); };
            window.addEventListener('keydown', onKeyDown);
            window.addEventListener('pagehide', closeModal);
            window.addEventListener('beforeunload', closeModal);

            if (quizScreenEl) {
                screenObs = new MutationObserver(() => {
                    if (quizScreenEl.classList.contains('hidden')) closeModal();
                });
                screenObs.observe(quizScreenEl, { attributes: true, attributeFilter: ['class'] });
            }

            const enableSnap = () => {
                if (video.videoWidth > 0 && video.videoHeight > 0) {
                    snapBtn.disabled = false;
                    snapBtn.style.opacity = '1';
                }
            };
            video.addEventListener('loadedmetadata', enableSnap);
            video.addEventListener('playing', enableSnap);

            snapBtn.addEventListener('click', async () => {
                const pageObj = normalizeSourceToPage(video, video.videoWidth, video.videoHeight);
                closeModal();
                if (!pageObj) {
                    alert('Camera frame was not ready. Please try again.');
                    return;
                }
                isProcessing = true;
                renderUploadPreview();
                try {
                    getPages().push(pageObj);
                    await rebuildStitchedAnswer();
                } finally {
                    isProcessing = false;
                    renderUploadPreview();
                }
            });
            cancelBtn.addEventListener('click', closeModal);
            overlay.addEventListener('click', (ev) => { if (ev.target === overlay) closeModal(); });

            actions.appendChild(snapBtn);
            actions.appendChild(cancelBtn);
            card.appendChild(title);
            card.appendChild(video);
            card.appendChild(actions);
            overlay.appendChild(card);
            document.body.appendChild(overlay);
            video.play().catch(() => {});
        };

        cameraBtn.addEventListener('click', () => {
            if (isProcessing || getPages().length >= MAX_PAGES) return;
            if (isMobileDevice) cameraInput.click();
            else openDesktopCameraModal();
        });
        uploadBtn.addEventListener('click', () => {
            if (isProcessing || getPages().length >= MAX_PAGES) return;
            fileInput.click();
        });

        cameraInput.addEventListener('change', e => handleSelectedFiles(e.target.files, cameraInput));
        fileInput.addEventListener('change', e => handleSelectedFiles(e.target.files, fileInput));

        renderUploadPreview();
        btnRow.appendChild(cameraBtn);
        btnRow.appendChild(uploadBtn);
        wrap.appendChild(label);
        wrap.appendChild(cameraInput);
        wrap.appendChild(fileInput);
        wrap.appendChild(btnRow);
        wrap.appendChild(previewBox);
        container.appendChild(wrap);
    }
    updateQuizStats();
}

async function nextQuestion() {
    if (userAnswers[currentQuestionIndex] === undefined) skippedQuestions.add(currentQuestionIndex);
    if (currentQuestionIndex < currentQuestionsCount - 1) { 
        currentQuestionIndex++; 
        await renderQuestion(); 
    } else { 
        updateQuizStats(); 
    }
    updateState();
}

async function prevQuestion() {
    if (currentQuestionIndex > 0) { 
        currentQuestionIndex--; 
        await renderQuestion(); 
    }
    updateState();
}

function clearResponse() {
    delete userAnswers[currentQuestionIndex];
    document.querySelectorAll('.option-btn').forEach(b => b.classList.remove('selected'));
    const input = document.querySelector('#options-container input');
    if (input) input.value = '';
    const uploadWrap = document.querySelector('#options-container .answer-upload-wrap');
    if (uploadWrap) {
        renderQuestion();
        return;
    }
    updateQuizStats();
}

function startTimer() {
    clearInterval(timerInterval);
    const segOrigin = Date.now();
    const segBudget = Math.max(0, Number(timeRemaining) || 0);
    const renderClock = () => {
        const elapsed = Math.floor((Date.now() - segOrigin) / 1000);
        timeRemaining = Math.max(0, segBudget - elapsed);
        let m = Math.floor(timeRemaining / 60).toString().padStart(2, '0');
        let s = (timeRemaining % 60).toString().padStart(2, '0');
        const el = document.getElementById('time-left');
        if (el) el.innerText = `Time Left: ${m}:${s}`;
    };
    renderClock();
    updateState();
    timerInterval = setInterval(() => {
        renderClock();
        if (timeRemaining <= 0) {
            clearInterval(timerInterval);
            submitQuiz(true);
            return;
        }
        updateState();
    }, 1000);
}

let isSubmittingQuiz = false;

async function submitQuiz(isAuto = false) {
    if (isSubmittingQuiz) return;
    const answeredCount = Object.keys(userAnswers).length;
    const total = currentQuestionsCount;
    if (!isAuto && answeredCount < total) {
        alert(`Please answer all questions before submitting. You have answered ${answeredCount} out of ${total}.`);
        return;
    }

    isSubmittingQuiz = true;
    clearInterval(timerInterval);
    const submitBtn = document.getElementById('submit-btn');
    if (submitBtn) { submitBtn.innerText = 'Submitting...'; submitBtn.disabled = true; }

    const token = localStorage.getItem('pp_id_token');
    const first = localStorage.getItem('pp_fname') || 'STUDENT';
    const last = localStorage.getItem('pp_lname') || '';
    const email = localStorage.getItem('pp_email') || '';

    try {
        const res = await fetch('/api/submit', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}` 
            },
            body: JSON.stringify({
                firstName: first, lastName: last, email,
                className: selectedClassName, chapterTitle: activeQuizTitle, quizId: currentQuizId,
                userAnswers, serverStartTime, timerSignature, quizDuration, isAutoSubmit: isAuto
            })
        });
        if (res.status === 401) {
            handleExpiredSession();
            return;
        }
        const data = await res.json();
        if (res.ok && data.success) {
            isQuizPaused = false;
            removePausedOverlay();
            sessionStorage.removeItem('pioneers_prep_state');
            try { localStorage.removeItem(getBackupStorageKey()); } catch (e) {}
            let resultScreen = document.getElementById('result-screen');
            if (!resultScreen) {
                const mainEl = document.querySelector('main.site-main') || document.body;
                resultScreen = document.createElement('div');
                resultScreen.id = 'result-screen';
                resultScreen.className = 'app-screen hidden';
                mainEl.appendChild(resultScreen);
            }
            screenHistory = [];
            showScreen('result-screen');
            try {
                const resultState = {
                    activeScreen: 'result-screen',
                    screenHistory: [],
                    currentQuizId: currentQuizId,
                    activeQuizTitle: activeQuizTitle
                };
                sessionStorage.setItem('pioneers_prep_state', JSON.stringify(resultState));
            } catch (err) {}
            if (data.evaluationType !== 'administrator') {
                triggerCelebration();
            }
        } else {
            alert(data.error || 'Submission failed.');
            goHome();
        }
    } catch {
        alert('Network error while submitting quiz.');
    } finally {
        isSubmittingQuiz = false;
        if (submitBtn) { submitBtn.innerText = 'Submit Quiz'; submitBtn.disabled = false; }
    }
}

// ============================================================================
// MOBILE QUIZ SCREEN OPTIMIZER
// ============================================================================
(function optimizeMobileQuiz() {
    const isMobile = /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
    if (!isMobile) return;

    const mobileQuizStyles = `
        #quiz-screen:not(.hidden) {
            padding: 15px 10px !important;
            border-radius: 0 !important;
            min-height: 100vh !important;
            box-shadow: none !important;
        }
        #question-box {
            font-size: 17px !important;
            line-height: 1.5 !important;
            margin-bottom: 20px !important;
        }
        .option-btn {
            padding: 14px 16px !important;
            font-size: 15px !important;
            margin-bottom: 10px !important;
            border-radius: 8px !important;
        }
        .quiz-nav-container {
            flex-direction: column !important;
            gap: 10px !important;
            margin-top: 20px !important;
        }
        .quiz-nav-container button {
            width: 100% !important;
            max-width: 100% !important;
            padding: 12px !important;
            font-size: 15px !important;
        }
    `;

    window.addEventListener('DOMContentLoaded', () => {
        const styleElement = document.createElement('style');
        styleElement.id = 'mobile-quiz-custom-styles';
        styleElement.innerHTML = mobileQuizStyles;
        document.head.appendChild(styleElement);
    });
})();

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