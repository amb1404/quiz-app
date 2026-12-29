// src/views/htmlRenderer.js
const fs = require('fs');
const path = require('path');

const {
    ROOT_DIR,
    APP_VERSION,
    AUTH_COOKIE_NAME
} = require('../config');

const {
    CDN_ASSETS,
    buildCdnScriptTag
} = require('../config/cdn');

const {
    escapeHtml,
    extractAuthToken,
    verifyAuthToken,
    getStudentCookieOptions
} = require('../middleware/security');

const {
    generateStudentId,
    getRegisteredStudentProfile
} = require('../services/storage');

const NONCE_PLACEHOLDER = '__PP_CSP_NONCE__';
const compiledTemplateCache = new Map();

const FOOTER_HTML = `
            <div class="footer-profile-container">
                <div class="footer-brand-info">
                    <h3>Pioneers Prep</h3>
                    <p>Founded and managed by <strong>Aniruddha Banerjee</strong>. We deliver specialized online tutoring, custom study notes, and secure mock examination portals for secondary and higher secondary science students.</p>
                </div>
                <div class="footer-contact">
                    <h4>Educator Profile & Contact</h4>
                    <a href="tel:+917407191899" class="contact-item">
                        <svg class="contact-icon" viewBox="0 0 24 24"><path d="M6.62 10.79c1.44 2.83 3.76 5.14 6.59 6.59l2.2-2.2c.27-.27.67-.36 1.02-.24 1.12.37 2.33.57 3.57.57.55 0 1 .45 1 1V20c0 .55-.45 1-1 1-9.39 0-17-7.61-17-17 0-.55.45-1 1-1h3.5c.55 0 1 .45 1 1 0 1.25.2 2.45.57 3.57.11.35.03.74-.25 1.02l-2.2 2.2z"/></svg>
                        <span>+91 74071 91899 (Call)</span>
                    </a>
                    <a href="https://wa.me/917407191899" target="_blank" class="contact-item">
                        <svg class="contact-icon" viewBox="0 0 24 24"><path d="M12.012 2c-5.506 0-9.989 4.478-9.99 9.984a9.964 9.964 0 0 0 1.333 4.976L1.92 22.07l5.244-1.376a9.972 9.972 0 0 0 4.847 1.259h.004c5.505 0 9.988-4.478 9.989-9.984 0-2.669-1.037-5.176-2.924-7.063A9.925 9.925 0 0 0 12.012 2zm0 18.283h-.003a8.272 8.272 0 0 1-4.22-1.155l-.303-.179-3.136.822.84-3.056-.197-.313a8.28 8.28 0 0 1-1.267-4.418c.001-4.57 3.72-8.288 8.293-8.288 2.215 0 4.298.863 5.864 2.428a8.236 8.236 0 0 1 2.426 5.866c-.002 4.568-3.721 8.286-8.297 8.288zm4.544-6.196c-.249-.125-1.474-.728-1.703-.811-.23-.083-.398-.124-.564.124-.167.249-.644.811-.79.77-.145-.164-.291-.207-.54-.332-1.398-.698-3.328-1.545-4.226-3.1-.096-.164-.011-.253.113-.377.111-.11.249-.29.373-.435.124-.146.166-.249.249-.415.083-.166.042-.311-.021-.436-.062-.124-.564-1.36-.773-1.865-.203-.49-.408-.424-.564-.432l-.481-.007c-.166 0-.435.062-.663.311s-.871.851-.871 2.074c0 1.223.892 2.405 1.016 2.571.124.166 1.753 2.676 4.246 3.753 1.54.665 2.112.72 2.871.603.861-.131 2.671-1.092 3.045-2.149.373-1.058.373-1.966.262-2.149-.112-.185-.415-.291-.664-.415z"/></svg>
                        <span>+91 74071 91899 (WhatsApp)</span>
                    </a>
                    <a href="mailto:anibanerjee5@gmail.com" class="contact-item">
                        <svg class="contact-icon" viewBox="0 0 24 24"><path d="M20 4H4c-1.1 0-1.99.9-1.99 2L2 18c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 4l-8 5-8-5V6l8 5 8-5v2z"/></svg>
                        <span>anibanerjee5@gmail.com</span>
                    </a>
                    <div class="contact-item no-hover" style="cursor: default;">
                        <svg class="contact-icon" viewBox="0 0 24 24"><path d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7zm0 9.5c-1.38 0-2.5-1.12-2.5-2.5s1.12-2.5 2.5-2.5 2.5 1.12 2.5 2.5-1.12 2.5-2.5 2.5z"/></svg>
                        <span>Berhampore, Murshidabad, West Bengal</span>
                    </div>
                </div>
            </div>
            <div class="footer-bottom">
                <div class="footer-bottom-text">
                    <strong style="font-size: 15px;">Pioneers Prep</strong> — Mentored by <strong>Aniruddha Banerjee</strong><br>
                    Online Mock Tests, Study Notes & Descriptive Worksheets for NEET, ICSE & WBCHSE.
                </div>
                <div class="footer-links" style="display: flex; gap: 14px; flex-wrap: wrap; align-items: center;">
                    <a href="/privacy-policy">Privacy Policy</a>
                    <span style="color: #64748b;">|</span>
                    <a href="/terms-of-service">Terms of Service</a>
                    <span style="color: #64748b;">|</span>
                    <a href="/sitemap.xml">Sitemap</a>
                </div>
            </div>
        `;

const NOSCRIPT_BLOCK = `<noscript>
            <style>
                body { background-color: #f1f5f9; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; font-family: sans-serif; }
                .app-screen, .site-header, .site-footer, .nav-container { display: none !important; }
            </style>
            <div style="background: white; padding: 40px; border-radius: 8px; box-shadow: 0 4px 6px rgba(0,0,0,0.1); max-width: 500px; text-align: center;">
                <h1 style="color: #dc2626; margin-top: 0;">Security Violation</h1>
                <p style="color: #475569; line-height: 1.6;">JavaScript must be enabled in your browser to access this secure examination portal. Please enable JavaScript and refresh the page.</p>
            </div>
        </noscript>`;

async function getCompiledHtmlTemplate(fileName) {
    const safeName = path.basename(String(fileName || ''));
    if (compiledTemplateCache.has(safeName)) {
        return compiledTemplateCache.get(safeName);
    }

    const filePath = path.join(ROOT_DIR, 'public', safeName);
    const rawHtml = await fs.promises.readFile(filePath, 'utf8');

    const compiled = rawHtml
        .replace(/\sonclick="([^"]*)"/gi, ' data-csp-action="$1"')
        .replace(/Live\s+One\s+to\s+One\s+Test/gi, 'Join Room')
        .replace(/<script(?![^>]*\bnonce=)/gi, `<script nonce="${NONCE_PLACEHOLDER}"`)
        .replace(/<body[^>]*>/i, match => `${match}\n${NOSCRIPT_BLOCK}`)
        .replace(/(['"\s=])\/?test-portal\.html/gi, '$1/mock-tests')
        .replace(/(['"\s=])\/?notes\.html/gi, '$1/study-notes')
        .replace(/(['"\s=])\/?descriptive\.html/gi, '$1/descriptive-papers')
        .replace(/(['"\s=])\/?(?:live-test|livetest\.html)/gi, '$1/live-room')
        .replace(/(['"\s=])\/?index\.html/gi, '$1/')
        .replace(/Live One to One Test/gi, 'Live Room')
        .replace(/(src="\/js\/main\.js)([^"]*)(")/g, `$1?v=${APP_VERSION}$3`)
        .replace(/(src="\/js\/quiz\.js)([^"]*)(")/g, `$1?v=${APP_VERSION}$3`)
        .replace(/(src="\/js\/livetest\.js)([^"]*)(")/g, `$1?v=${APP_VERSION}$3`)
        .replace(/(src="\/js\/admin-live\.js)([^"]*)(")/g, `$1?v=${APP_VERSION}$3`)
        .replace(/(href="\/css\/style\.css)([^"]*)(")/g, `$1?v=${APP_VERSION}$3`)
        .replace(
            /<script[^>]*src="https:\/\/cdn\.jsdelivr\.net\/npm\/canvas-confetti@1\.5\.1\/dist\/confetti\.browser\.min\.js"[^>]*><\/script>/gi,
            () => buildCdnScriptTag(CDN_ASSETS.confetti, NONCE_PLACEHOLDER)
        )
        .replace(
            /<script[^>]*src="https:\/\/cdn\.jsdelivr\.net\/npm\/pdfjs-dist@3\.11\.174\/build\/pdf\.min\.js"[^>]*><\/script>/gi,
            () => buildCdnScriptTag(CDN_ASSETS.pdfjs, NONCE_PLACEHOLDER)
        )
        .replace(
            /<script[^>]*src="https:\/\/cdn\.jsdelivr\.net\/npm\/pdfjs-dist@3\.11\.174\/build\/pdf\.worker\.min\.js"[^>]*><\/script>/gi,
            () => buildCdnScriptTag(CDN_ASSETS.pdfjsWorker, NONCE_PLACEHOLDER)
        )
        .replace(
            /<script[^>]*src="https:\/\/cdn\.jsdelivr\.net\/npm\/livekit-client(?:@[^/"]+)?\/dist\/livekit-client\.umd\.min\.js"[^>]*><\/script>/gi,
            () => buildCdnScriptTag(CDN_ASSETS.livekit, NONCE_PLACEHOLDER)
        )
        .replace(
            /<meta name="viewport"[^>]*>/i,
            `<meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">\n    <meta name="apple-mobile-web-app-capable" content="yes">\n    <meta name="mobile-web-app-capable" content="yes">\n    <meta name="apple-mobile-web-app-title" content="Pioneers">\n    <meta name="apple-mobile-web-app-status-bar-style" content="default">\n    <link rel="icon" type="image/png" sizes="32x32" href="/favicon.png?v=${APP_VERSION}">\n    <link rel="manifest" href="/manifest.json?v=${APP_VERSION}">\n    <meta name="theme-color" content="#2563eb">\n    <script nonce="${NONCE_PLACEHOLDER}" src="/js/pwa-register.js?v=${APP_VERSION}"></script>\n    <link rel="apple-touch-icon" sizes="192x192" href="/icon-192.png?v=${APP_VERSION}">\n    <link rel="alternate icon" href="/favicon.ico?v=${APP_VERSION}">`
        )
        .replace(/<footer id="site-footer"[^>]*>.*?<\/footer>/is, () => `<footer id="site-footer" class="site-footer">${FOOTER_HTML}</footer>`);

    compiledTemplateCache.set(safeName, compiled);
    return compiled;
}

function buildLiveRoomEnhancements(nonce) {
    return `
<style id="pp-live-option-highlight-css">
    .option-btn,
    .live-option-btn,
    [id*="option" i] button:not([id*="speak" i]):not([id*="mic" i]):not([id*="zoom" i]):not([id*="close" i]) {
        filter: none !important;
        -webkit-filter: none !important;
        transition: background-color 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease, opacity 0.15s ease;
    }
    .option-btn:disabled:not(.selected):not(.chosen):not(.answered):not([data-pp-live-selected="true"]),
    .live-option-btn:disabled:not(.selected):not(.chosen):not(.answered):not([data-pp-live-selected="true"]),
    [id*="option" i] button:disabled:not(.selected):not(.chosen):not(.answered):not([data-pp-live-selected="true"]) {
        opacity: 0.62 !important;
        filter: none !important;
        -webkit-filter: none !important;
        cursor: not-allowed !important;
    }
    .option-btn.selected,
    .option-btn.selected:disabled,
    .option-btn.chosen,
    .option-btn.chosen:disabled,
    .option-btn.answered,
    .option-btn.answered:disabled,
    .live-option-btn.selected,
    .live-option-btn.selected:disabled,
    button[data-pp-live-selected="true"],
    button[data-pp-live-selected="true"]:disabled {
        background: #059669 !important;
        background-color: #059669 !important;
        background-image: none !important;
        color: #ffffff !important;
        -webkit-text-fill-color: #ffffff !important;
        border: 2px solid #047857 !important;
        box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.35), 0 4px 10px rgba(5, 150, 105, 0.28) !important;
        opacity: 1 !important;
        filter: none !important;
        -webkit-filter: none !important;
        font-weight: 700 !important;
        cursor: not-allowed !important;
    }
</style>
<script nonce="${nonce}">
    (function initLiveOptionHighlight() {
        var EXCLUDE_ID_RE = /(speak|mic|audio|video|join|leave|exit|back|home|print|zoom|close|retry|logout|signin|pwa|submit)/i;
        function isOptionBtn(el) {
            if (!el || el.tagName !== 'BUTTON') return false;
            if (el.id && EXCLUDE_ID_RE.test(el.id)) return false;
            if (el.classList.contains('option-btn') || el.classList.contains('live-option-btn') || el.classList.contains('mcq-option')) return true;
            var parent = el.parentElement;
            if (parent && ((parent.id && /option/i.test(parent.id)) || (parent.className && /option/i.test(String(parent.className))))) return true;
            return false;
        }
        function getOptionScope(btn) {
            if (!btn) return null;
            return (btn.closest && btn.closest('[id*="option" i], .options-container')) || btn.parentElement;
        }
        function getScopedOptionBtns(scope) {
            if (!scope) return [];
            return Array.prototype.filter.call(scope.querySelectorAll('button'), isOptionBtn);
        }
        function syncLockedHighlights() {
            var seenScopes = new Set();
            document.querySelectorAll('button').forEach(function(btn) {
                if (!isOptionBtn(btn)) return;
                if (btn.disabled) {
                    btn.dataset.ppWasLocked = '1';
                } else if (btn.dataset.ppWasLocked === '1') {
                    delete btn.dataset.ppWasLocked;
                    btn.removeAttribute('data-pp-live-selected');
                    return;
                }
                if (btn.classList.contains('selected') || btn.classList.contains('chosen') || btn.classList.contains('answered') || btn.getAttribute('aria-pressed') === 'true') {
                    btn.setAttribute('data-pp-live-selected', 'true');
                }
                var scope = getOptionScope(btn);
                if (scope) seenScopes.add(scope);
            });
            seenScopes.forEach(function(scope) {
                var btns = getScopedOptionBtns(scope);
                if (btns.length < 3 || !btns.every(function(b) { return b.disabled; })) return;
                if (btns.some(function(b) { return b.getAttribute('data-pp-live-selected') === 'true'; })) return;
                var counts = {};
                var sigs = btns.map(function(b) {
                    var sig = b.className + '|' + (b.getAttribute('style') || '');
                    counts[sig] = (counts[sig] || 0) + 1;
                    return sig;
                });
                var uniqueIdx = -1;
                for (var i = 0; i < sigs.length; i++) {
                    if (counts[sigs[i]] === 1) {
                        if (uniqueIdx !== -1) { uniqueIdx = -1; break; }
                        uniqueIdx = i;
                    }
                }
                if (uniqueIdx !== -1) {
                    btns[uniqueIdx].setAttribute('data-pp-live-selected', 'true');
                }
            });
        }
        document.addEventListener('click', function(e) {
            var btn = e.target && e.target.closest ? e.target.closest('button') : null;
            if (!isOptionBtn(btn) || btn.disabled) return;
            var siblings = getScopedOptionBtns(getOptionScope(btn));
            if (siblings.some(function(b) { return b.disabled; })) return;
            siblings.forEach(function(b) { b.removeAttribute('data-pp-live-selected'); });
            btn.setAttribute('data-pp-live-selected', 'true');
        }, true);
        window.addEventListener('DOMContentLoaded', function() {
            syncLockedHighlights();
            var mo = new MutationObserver(syncLockedHighlights);
            mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'class', 'style'] });
        });
    })();
</script>
<style id="pp-ppt-fullscreen-css">
    html.pp-ppt-fs-body,
    body.pp-ppt-fs-body {
        overflow: hidden !important;
        overscroll-behavior: none !important;
        touch-action: none !important;
    }
    [data-pp-ppt-fs="1"],
    [data-pp-ppt-fs="1"]:fullscreen,
    [data-pp-ppt-fs="1"]:-webkit-full-screen,
    [data-pp-ppt-fs="1"]:-moz-full-screen {
        position: fixed !important;
        inset: 0 !important;
        top: 0 !important;
        left: 0 !important;
        right: 0 !important;
        bottom: 0 !important;
        width: 100vw !important;
        width: 100dvw !important;
        height: 100vh !important;
        height: 100dvh !important;
        max-width: none !important;
        max-height: none !important;
        min-width: 0 !important;
        min-height: 0 !important;
        margin: 0 !important;
        padding: 0 !important;
        border: none !important;
        border-radius: 0 !important;
        box-shadow: none !important;
        background: #000000 !important;
        overflow: hidden !important;
        display: block !important;
        z-index: 2147483645 !important;
    }
    [data-pp-ppt-fs="1"]:fullscreen,
    [data-pp-ppt-fs="1"]:-webkit-full-screen {
        width: 100% !important;
        height: 100% !important;
    }
    [data-pp-ppt-fs="1"]::backdrop {
        background: #000000 !important;
    }
    [data-pp-ppt-fs="1"][data-pp-ppt-fs-rotated="1"] {
        top: 50% !important;
        left: 50% !important;
        right: auto !important;
        bottom: auto !important;
        width: 100vh !important;
        width: 100dvh !important;
        height: 100vw !important;
        height: 100dvw !important;
        transform: translate(-50%, -50%) rotate(90deg) !important;
        transform-origin: center center !important;
    }
    [data-pp-ppt-fs="1"] > :not([data-pp-ppt-fs-keep="1"]):not(#pp-ppt-fs-exit-btn):not([data-pp-security-wm="1"]) {
        display: none !important;
    }
    [data-pp-ppt-fs="1"] [data-pp-ppt-fs-keep="1"]:not([data-pp-ppt-fs-video="1"]) {
        position: absolute !important;
        inset: 0 !important;
        width: 100% !important;
        height: 100% !important;
        max-width: none !important;
        max-height: none !important;
        min-width: 0 !important;
        min-height: 0 !important;
        margin: 0 !important;
        padding: 0 !important;
        border: none !important;
        border-radius: 0 !important;
        background: transparent !important;
        overflow: hidden !important;
        display: block !important;
    }
    [data-pp-ppt-fs="1"] [data-pp-ppt-fs-video="1"],
    video[data-pp-ppt-fs="1"],
    video[data-pp-ppt-fs-video="1"]:fullscreen,
    video[data-pp-ppt-fs-video="1"]:-webkit-full-screen {
        position: absolute !important;
        inset: 0 !important;
        top: 0 !important;
        left: 0 !important;
        width: 100% !important;
        height: 100% !important;
        max-width: none !important;
        max-height: none !important;
        min-width: 100% !important;
        min-height: 100% !important;
        margin: 0 !important;
        padding: 0 !important;
        border: none !important;
        border-radius: 0 !important;
        object-fit: fill !important;
        object-position: center center !important;
        display: block !important;
        background: #000000 !important;
    }
    #pp-ppt-fs-exit-btn {
        position: absolute !important;
        top: 12px !important;
        right: 12px !important;
        z-index: 2147483647 !important;
        background: rgba(15, 23, 42, 0.72) !important;
        color: #ffffff !important;
        border: 1px solid rgba(255, 255, 255, 0.35) !important;
        border-radius: 20px !important;
        padding: 6px 13px !important;
        font-family: system-ui, -apple-system, sans-serif !important;
        font-size: 12.5px !important;
        font-weight: 700 !important;
        cursor: pointer !important;
        opacity: 0.7 !important;
        backdrop-filter: blur(4px) !important;
        -webkit-backdrop-filter: blur(4px) !important;
    }
    #pp-ppt-fs-exit-btn:hover,
    #pp-ppt-fs-exit-btn:active {
        opacity: 1 !important;
        background: rgba(220, 38, 38, 0.92) !important;
    }
</style>
<script nonce="${nonce}">
    (function initPptLandscapeFullscreen() {
        var activeFs = null;
        var fsVisibilityTimer = null;
        var rotateCheckTimer = null;

        function isMobileOrTouch() {
            var ua = navigator.userAgent || '';
            return /Android|iPhone|iPad|iPod|Mobile/i.test(ua) ||
                (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) ||
                Boolean(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
        }

        function getNativeFsEl() {
            return document.fullscreenElement ||
                document.webkitFullscreenElement ||
                document.mozFullScreenElement ||
                document.msFullscreenElement ||
                null;
        }

        function isInsidePip(el) {
            var cur = el;
            while (cur && cur !== document.body && cur !== document.documentElement) {
                var idCls = ((cur.id || '') + ' ' + String(cur.className || '')).toLowerCase();
                if (idCls.indexOf('pip') !== -1 || idCls.indexOf('self-video') !== -1) return true;
                var firstChild = cur.firstElementChild;
                if (firstChild && (firstChild.textContent || '').toLowerCase().indexOf('drag video') !== -1) return true;
                cur = cur.parentElement;
            }
            return false;
        }

        function isFullscreenTrigger(el) {
            if (!el || el.id === 'pp-ppt-fs-exit-btn') return false;
            var tag = (el.tagName || '').toUpperCase();
            if (tag !== 'BUTTON' && el.getAttribute('role') !== 'button') return false;
            var txt = (el.textContent || '').trim().toLowerCase();
            var id = (el.id || '').toLowerCase();
            var cls = String(el.className || '').toLowerCase();
            var title = (el.getAttribute('title') || '').toLowerCase();
            var aria = (el.getAttribute('aria-label') || '').toLowerCase();
            var combined = txt + ' ' + id + ' ' + cls + ' ' + title + ' ' + aria;
            if (/(zoom|speak|mic|audio|leave|logout|signin|pwa|submit|print|close-live)/i.test(id + ' ' + cls)) return false;
            return /full[-_ ]?screen|⛶/.test(combined) || /(^|[-_ ])(fs|ppt-fs|screen-fs)($|[-_ ])/.test(id + ' ' + cls);
        }

        function pickBestPptVideo(list) {
            var candidates = Array.prototype.filter.call(list || [], function(v) {
                return v && v.tagName === 'VIDEO' && !isInsidePip(v);
            });
            if (candidates.length === 0) return null;
            for (var i = 0; i < candidates.length; i++) {
                var v = candidates[i];
                var idCls = ((v.id || '') + ' ' + String(v.className || '')).toLowerCase();
                if (/ppt|screen|present|slide|share|stage/.test(idCls)) return v;
            }
            for (var j = 0; j < candidates.length; j++) {
                if (candidates[j].srcObject || candidates[j].videoWidth > 0) return candidates[j];
            }
            return candidates[0];
        }

        function findPptTarget(btn) {
            if (!btn || isInsidePip(btn)) return null;
            var cur = btn.parentElement;
            var hops = 0;
            while (cur && cur !== document.body && cur !== document.documentElement && cur.tagName !== 'MAIN' && hops < 5) {
                var vid = pickBestPptVideo(cur.querySelectorAll('video'));
                if (vid) {
                    return { container: cur, video: vid };
                }
                cur = cur.parentElement;
                hops++;
            }
            var btnHint = ((btn.id || '') + ' ' + String(btn.className || '') + ' ' + (btn.textContent || '') + ' ' + (btn.getAttribute('title') || '')).toLowerCase();
            if (btnHint.indexOf('pdf') !== -1) return null;
            var globalVid = pickBestPptVideo(document.querySelectorAll('video'));
            if (!globalVid) return null;
            var wrap = globalVid.closest('[id*="ppt" i], [id*="present" i], [id*="screen" i], [class*="ppt" i], [class*="present" i], [class*="screen" i]') || globalVid.parentElement;
            if (!wrap || wrap === document.body || wrap.tagName === 'MAIN') wrap = globalVid;
            return { container: wrap, video: globalVid };
        }

        function lockLandscapeOrientation() {
            try {
                if (screen.orientation && typeof screen.orientation.lock === 'function') {
                    var p = screen.orientation.lock('landscape');
                    if (p && typeof p.catch === 'function') {
                        p.catch(function() {
                            try {
                                var p2 = screen.orientation.lock('landscape-primary');
                                if (p2 && typeof p2.catch === 'function') p2.catch(function() {});
                            } catch (e2) {}
                        });
                    }
                }
            } catch (e) {}
        }

        function unlockOrientation() {
            try {
                if (screen.orientation && typeof screen.orientation.unlock === 'function') {
                    screen.orientation.unlock();
                }
            } catch (e) {}
        }

        function syncLandscapeFallback() {
            if (!activeFs || !activeFs.container) return;
            var isPortrait = window.innerHeight > window.innerWidth;
            if (isMobileOrTouch() && isPortrait) {
                activeFs.container.setAttribute('data-pp-ppt-fs-rotated', '1');
            } else {
                activeFs.container.removeAttribute('data-pp-ppt-fs-rotated');
            }
        }

        function applyFsAttributes(container, video) {
            container.setAttribute('data-pp-ppt-fs', '1');
            if (video) {
                video.setAttribute('data-pp-ppt-fs-video', '1');
                video.dataset.ppOrigControls = video.controls ? '1' : '0';
                video.controls = false;
                var node = video;
                while (node && node !== container && node !== document.body) {
                    node.setAttribute('data-pp-ppt-fs-keep', '1');
                    node = node.parentElement;
                }
            }
            document.documentElement.classList.add('pp-ppt-fs-body');
            document.body.classList.add('pp-ppt-fs-body');

            if (container.tagName !== 'VIDEO' && !container.querySelector('#pp-ppt-fs-exit-btn')) {
                var exitBtn = document.createElement('button');
                exitBtn.id = 'pp-ppt-fs-exit-btn';
                exitBtn.type = 'button';
                exitBtn.textContent = '✕ Exit';
                exitBtn.addEventListener('click', function(ev) {
                    ev.preventDefault();
                    ev.stopPropagation();
                    exitPptFullscreen();
                });
                container.appendChild(exitBtn);
            }
        }

        function cleanupPptFullscreen() {
            if (fsVisibilityTimer) { clearInterval(fsVisibilityTimer); fsVisibilityTimer = null; }
            if (rotateCheckTimer) { clearTimeout(rotateCheckTimer); rotateCheckTimer = null; }
            unlockOrientation();

            var exitBtn = document.getElementById('pp-ppt-fs-exit-btn');
            if (exitBtn) exitBtn.remove();

            document.querySelectorAll('[data-pp-ppt-fs="1"]').forEach(function(el) {
                el.removeAttribute('data-pp-ppt-fs');
                el.removeAttribute('data-pp-ppt-fs-rotated');
            });
            document.querySelectorAll('[data-pp-ppt-fs-keep="1"]').forEach(function(el) {
                el.removeAttribute('data-pp-ppt-fs-keep');
            });
            document.querySelectorAll('[data-pp-ppt-fs-video="1"]').forEach(function(vid) {
                if (vid.dataset && vid.dataset.ppOrigControls === '1') vid.controls = true;
                if (vid.dataset) delete vid.dataset.ppOrigControls;
                vid.removeAttribute('data-pp-ppt-fs-video');
            });

            document.documentElement.classList.remove('pp-ppt-fs-body');
            document.body.classList.remove('pp-ppt-fs-body');
            activeFs = null;
        }

        function exitPptFullscreen() {
            var nativeEl = getNativeFsEl();
            if (nativeEl) {
                var exitFn = document.exitFullscreen || document.webkitExitFullscreen || document.mozCancelFullScreen || document.msExitFullscreen;
                if (exitFn) {
                    try {
                        var p = exitFn.call(document);
                        if (p && typeof p.catch === 'function') p.catch(function() {});
                    } catch (e) {}
                }
            }
            cleanupPptFullscreen();
        }

        function startVisibilityWatch() {
            if (fsVisibilityTimer) clearInterval(fsVisibilityTimer);
            fsVisibilityTimer = setInterval(function() {
                if (!activeFs) {
                    clearInterval(fsVisibilityTimer);
                    fsVisibilityTimer = null;
                    return;
                }
                var c = activeFs.container;
                if (!c || !document.contains(c) || c.classList.contains('hidden') || c.style.display === 'none') {
                    exitPptFullscreen();
                }
            }, 900);
        }

        function enterPptFullscreen(container, video) {
            if (activeFs && activeFs.container === container) {
                exitPptFullscreen();
                return;
            }
            if (activeFs) exitPptFullscreen();

            activeFs = { container: container, video: video, native: false };
            applyFsAttributes(container, video);
            startVisibilityWatch();

            if (video && typeof video.play === 'function') {
                try { video.play().catch(function() {}); } catch (e) {}
            }

            var reqFn = container.requestFullscreen ||
                container.webkitRequestFullscreen ||
                container.mozRequestFullScreen ||
                container.msRequestFullscreen;

            var activateCssFallback = function() {
                if (!activeFs) return;
                activeFs.native = false;
                syncLandscapeFallback();
                try { window.scrollTo(0, 1); } catch (e) {}
            };

            if (reqFn) {
                var reqPromise = null;
                try {
                    reqPromise = reqFn.call(container, { navigationUI: 'hide' });
                } catch (e1) {
                    try { reqPromise = reqFn.call(container); } catch (e2) { activateCssFallback(); return; }
                }

                var onNativeEntered = function() {
                    if (!activeFs) return;
                    activeFs.native = true;
                    lockLandscapeOrientation();
                    if (rotateCheckTimer) clearTimeout(rotateCheckTimer);
                    rotateCheckTimer = setTimeout(syncLandscapeFallback, 350);
                };

                if (reqPromise && typeof reqPromise.then === 'function') {
                    reqPromise.then(onNativeEntered).catch(activateCssFallback);
                } else {
                    onNativeEntered();
                }
            } else {
                activateCssFallback();
            }
        }

        document.addEventListener('click', function(e) {
            var btn = e.target && e.target.closest ? e.target.closest('button, [role="button"]') : null;
            if (!isFullscreenTrigger(btn)) return;
            var target = findPptTarget(btn);
            if (!target) return;
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            enterPptFullscreen(target.container, target.video);
        }, true);

        function handleNativeFsChange() {
            var fsEl = getNativeFsEl();
            if (!fsEl) {
                if (activeFs && activeFs.native) cleanupPptFullscreen();
                return;
            }
            if (activeFs && activeFs.container === fsEl) {
                activeFs.native = true;
                lockLandscapeOrientation();
                if (rotateCheckTimer) clearTimeout(rotateCheckTimer);
                rotateCheckTimer = setTimeout(syncLandscapeFallback, 350);
                return;
            }
            // Catch fullscreen triggered directly on a PPT element by any other path
            var vid = fsEl.tagName === 'VIDEO'
                ? (!isInsidePip(fsEl) ? fsEl : null)
                : pickBestPptVideo(fsEl.querySelectorAll('video'));
            if (vid) {
                activeFs = { container: fsEl, video: vid, native: true };
                applyFsAttributes(fsEl, vid);
                startVisibilityWatch();
                lockLandscapeOrientation();
                if (rotateCheckTimer) clearTimeout(rotateCheckTimer);
                rotateCheckTimer = setTimeout(syncLandscapeFallback, 350);
            }
        }

        document.addEventListener('fullscreenchange', handleNativeFsChange);
        document.addEventListener('webkitfullscreenchange', handleNativeFsChange);
        document.addEventListener('mozfullscreenchange', handleNativeFsChange);

        window.addEventListener('resize', function() {
            if (activeFs) syncLandscapeFallback();
        });
        window.addEventListener('orientationchange', function() {
            if (activeFs) setTimeout(syncLandscapeFallback, 150);
        });
        window.addEventListener('keydown', function(e) {
            if (e.key === 'Escape' && activeFs && !getNativeFsEl()) {
                exitPptFullscreen();
            }
        });
    })();
</script>`;
}

function buildAdminOralScoreScript(nonce) {
    const oralScoreClientScript = `<script nonce="${nonce}">
(function initLiveRosterOralScoring() {
    var liveOralState = { screen1: null, screen2: null };
    var draftScores = {};
    var syncTimer = null;
    var lastFocused = null;
    var isSyncingDom = false;

    function getAdminCredsSafe() {
        var quizId = '';
        try {
            if (typeof getAdminCreds === 'function') {
                var c = getAdminCreds() || {};
                quizId = c.quizId || '';
            }
        } catch (e) {}
        if (!quizId) {
            try {
                var saved = JSON.parse(sessionStorage.getItem('live_admin_session') || '{}');
                quizId = saved.quizId || (document.getElementById('quiz-id') && document.getElementById('quiz-id').value.trim()) || '';
            } catch (e) {}
        }
        return { quizId: quizId };
    }

    function isBoardActive() {
        var bp = document.getElementById('board-panel');
        return Boolean(bp && bp.style.display !== 'none');
    }

    function findScoreForStudent(scoresObj, studentName) {
        if (!scoresObj) return undefined;
        if (scoresObj[studentName] !== undefined) return scoresObj[studentName];
        var lower = String(studentName || '').trim().toLowerCase();
        var keys = Object.keys(scoresObj);
        for (var i = 0; i < keys.length; i++) {
            if (keys[i].trim().toLowerCase() === lower) return scoresObj[keys[i]];
        }
        return undefined;
    }

    function extractRowStudentName(row) {
        var modBtn = row.querySelector('.btn-student-moderate');
        if (modBtn) {
            var attr = (modBtn.getAttribute('data-student') || '').trim();
            if (attr) return attr;
        }
        var firstTd = row.querySelector('td');
        if (!firstTd) return '';
        var clone = firstTd.cloneNode(true);
        var dots = clone.querySelectorAll('.student-mic-dot');
        for (var i = 0; i < dots.length; i++) dots[i].remove();
        return (clone.textContent || '').trim();
    }

    async function submitStudentOralScore(screenNum, qIdx, studentName, rawVal, inputEl, statusEl) {
        var creds = getAdminCredsSafe();
        if (!creds.quizId) return;
        var trimmed = String(rawVal === null || rawVal === undefined ? '' : rawVal).trim();
        var payloadMarks = '';
        if (trimmed !== '') {
            var num = Number(trimmed);
            if (!isFinite(num) || num < 0 || num > 1) {
                if (statusEl) {
                    statusEl.textContent = '0 to 1 only';
                    statusEl.style.color = '#f87171';
                }
                if (inputEl) inputEl.style.borderColor = '#ef4444';
                return;
            }
            payloadMarks = Math.round(num * 100) / 100;
        }

        if (statusEl) {
            statusEl.textContent = 'Saving...';
            statusEl.style.color = '#93c5fd';
        }
        try {
            var res = await fetch('/api/live/admin/manual-score', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    mode: 'save',
                    quizId: creds.quizId,
                    screen: screenNum,
                    index: qIdx,
                    studentName: studentName,
                    marks: payloadMarks
                })
            });
            var data = await res.json().catch(function() { return {}; });
            if (!res.ok || !data.success) {
                if (statusEl) {
                    statusEl.textContent = data.error || 'Error';
                    statusEl.style.color = '#f87171';
                }
                return;
            }
            var slotObj = screenNum === 2 ? liveOralState.screen2 : liveOralState.screen1;
            if (slotObj && slotObj.scores) {
                if (data.marks === null) delete slotObj.scores[data.studentName || studentName];
                else slotObj.scores[data.studentName || studentName] = data.marks;
            }
            var dKey = screenNum + ':' + qIdx + ':' + studentName.toLowerCase();
            delete draftScores[dKey];

            if (inputEl) {
                inputEl.style.borderColor = data.marks === null ? '#475569' : '#10b981';
                inputEl.value = data.marks === null ? '' : String(data.marks);
            }
            if (statusEl) {
                statusEl.textContent = data.marks === null ? 'Cleared' : ('✓ ' + data.marks + '/1');
                statusEl.style.color = data.marks === null ? '#94a3b8' : (data.marks > 0 ? '#34d399' : '#f87171');
            }
        } catch (err) {
            if (statusEl) {
                statusEl.textContent = 'Network err';
                statusEl.style.color = '#f87171';
            }
        }
    }

    function buildScreenInputRow(screenNum, slotObj, studentName, showScreenPrefix) {
        var qIdx = Number(slotObj.index) || 0;
        var dKey = screenNum + ':' + qIdx + ':' + studentName.toLowerCase();
        var savedVal = findScoreForStudent(slotObj.scores, studentName);
        var displayVal = draftScores[dKey] !== undefined ? draftScores[dKey] : (savedVal !== undefined ? String(savedVal) : '');

        var rowDiv = document.createElement('div');
        rowDiv.style.cssText = 'display:inline-flex;align-items:center;gap:5px;margin-top:4px;flex-wrap:wrap;';

        var lbl = document.createElement('span');
        lbl.textContent = showScreenPrefix ? ('S' + screenNum + ' Marks:') : 'Marks (0-1):';
        lbl.style.cssText = 'font-size:11px;font-weight:700;color:#93c5fd;';

        var inp = document.createElement('input');
        inp.type = 'number';
        inp.min = '0';
        inp.max = '1';
        inp.step = '0.5';
        inp.placeholder = '0-1';
        inp.value = displayVal;
        inp.setAttribute('data-pp-oral-input', dKey);
        inp.style.cssText = 'width:58px;padding:3px 6px;font-size:12px;font-weight:700;text-align:center;background:#0f172a;color:#f8fafc;border:1px solid ' + (savedVal !== undefined ? '#10b981' : '#475569') + ';border-radius:5px;';

        var btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = '✓';
        btn.title = 'Save marks (0 to 1)';
        btn.style.cssText = 'padding:3px 8px;font-size:11px;font-weight:700;background:#059669;color:#ffffff;border:none;border-radius:5px;cursor:pointer;';

        var stat = document.createElement('span');
        stat.style.cssText = 'font-size:11px;font-weight:700;color:' + (savedVal !== undefined ? (savedVal > 0 ? '#34d399' : '#f87171') : '#94a3b8') + ';';
        stat.textContent = savedVal !== undefined ? ('✓ ' + savedVal + '/1') : '';

        inp.addEventListener('focus', function() { lastFocused = dKey; });
        inp.addEventListener('blur', function() {
            if (lastFocused === dKey) lastFocused = null;
            var cur = inp.value.trim();
            var prev = savedVal !== undefined ? String(savedVal) : '';
            if (cur !== prev) {
                submitStudentOralScore(screenNum, qIdx, studentName, cur, inp, stat);
            }
        });
        inp.addEventListener('input', function() {
            draftScores[dKey] = inp.value;
            inp.style.borderColor = '#60a5fa';
        });
        inp.addEventListener('keydown', function(ev) {
            ev.stopPropagation();
            if (ev.key === 'Enter') {
                ev.preventDefault();
                submitStudentOralScore(screenNum, qIdx, studentName, inp.value, inp, stat);
            }
        });
        inp.addEventListener('click', function(ev) { ev.stopPropagation(); });

        btn.addEventListener('click', function(ev) {
            ev.preventDefault();
            ev.stopPropagation();
            submitStudentOralScore(screenNum, qIdx, studentName, inp.value, inp, stat);
        });

        rowDiv.appendChild(lbl);
        rowDiv.appendChild(inp);
        rowDiv.appendChild(btn);
        rowDiv.appendChild(stat);
        return rowDiv;
    }

    function syncManualInputsToRoster() {
        if (isSyncingDom) return;
        isSyncingDom = true;
        try {
            var tbody = document.getElementById('board-body');
            if (!tbody) return;

            var s1Active = Boolean(liveOralState.screen1 && liveOralState.screen1.isNonMcq);
            var s2Active = Boolean(liveOralState.screen2 && liveOralState.screen2.isNonMcq);

            if (!s1Active && !s2Active) {
                var oldWraps = tbody.querySelectorAll('.pp-oral-score-wrap');
                for (var i = 0; i < oldWraps.length; i++) oldWraps[i].remove();
                return;
            }

            var bothActive = s1Active && s2Active;
            var rows = tbody.querySelectorAll('tr');
            for (var r = 0; r < rows.length; r++) {
                var row = rows[r];
                if (row.querySelector('td[colspan]')) continue;
                var tds = row.querySelectorAll('td');
                if (tds.length < 2) continue;

                var studentName = extractRowStudentName(row);
                if (!studentName) continue;

                var statusTd = tds[1];
                var sig = (s1Active ? ('1:' + liveOralState.screen1.index) : '') + '|' + (s2Active ? ('2:' + liveOralState.screen2.index) : '') + '|' + studentName;
                var existingWrap = statusTd.querySelector('.pp-oral-score-wrap');
                if (existingWrap && existingWrap.getAttribute('data-sig') === sig) {
                    continue;
                }
                if (existingWrap) existingWrap.remove();

                var wrap = document.createElement('div');
                wrap.className = 'pp-oral-score-wrap';
                wrap.setAttribute('data-sig', sig);
                wrap.style.cssText = 'display:flex;flex-direction:column;gap:3px;margin-top:4px;';

                if (s1Active) wrap.appendChild(buildScreenInputRow(1, liveOralState.screen1, studentName, bothActive));
                if (s2Active) wrap.appendChild(buildScreenInputRow(2, liveOralState.screen2, studentName, bothActive));

                statusTd.appendChild(wrap);
            }

            if (lastFocused && (!document.activeElement || document.activeElement === document.body)) {
                var activeInp = tbody.querySelector('input[data-pp-oral-input="' + lastFocused.replace(/"/g, '\\"') + '"]');
                if (activeInp) activeInp.focus();
            }
        } finally {
            isSyncingDom = false;
        }
    }

    async function fetchLiveOralState() {
        if (!isBoardActive()) return;
        var creds = getAdminCredsSafe();
        if (!creds.quizId || !window.isAdminAuthenticated) return;

        try {
            var res = await fetch('/api/live/admin/manual-score', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    mode: 'state',
                    quizId: creds.quizId
                })
            });
            if (!res.ok) return;
            var data = await res.json();
            if (data && data.success) {
                liveOralState.screen1 = data.screen1 || null;
                liveOralState.screen2 = data.screen2 || null;
                syncManualInputsToRoster();
            }
        } catch (e) {}
    }

    function scheduleStateSync(delayMs) {
        if (syncTimer) clearTimeout(syncTimer);
        syncTimer = setTimeout(function() {
            syncTimer = null;
            fetchLiveOralState();
        }, delayMs || 180);
    }

    window.addEventListener('DOMContentLoaded', function() {
        var tbody = document.getElementById('board-body');
        if (tbody) {
            new MutationObserver(function() {
                syncManualInputsToRoster();
            }).observe(tbody, { childList: true });
        }

        ['q-counter', 'q-counter-2', 'dash-title'].forEach(function(id) {
            var el = document.getElementById(id);
            if (el) {
                new MutationObserver(function() { scheduleStateSync(150); }).observe(el, { childList: true, characterData: true, subtree: true });
            }
        });

        var bp = document.getElementById('board-panel');
        if (bp) {
            new MutationObserver(function() {
                if (isBoardActive()) scheduleStateSync(200);
            }).observe(bp, { attributes: true, attributeFilter: ['style'] });
        }

        ['admin-quiz-select', 'admin-quiz-select-2'].forEach(function(id) {
            var sel = document.getElementById(id);
            if (sel) sel.addEventListener('change', function() { scheduleStateSync(300); });
        });

        ['prev-btn', 'next-btn', 'prev-btn-2', 'next-btn-2', 'clear-responses-btn', 'clear-responses-btn-2', 'start-btn'].forEach(function(id) {
            var btn = document.getElementById(id);
            if (btn) btn.addEventListener('click', function() { scheduleStateSync(300); });
        });

        setTimeout(fetchLiveOralState, 1200);
    });
})();
</script>`;
    return oralScoreClientScript;
}

async function serveDynamicHtml(req, res, fileName, canonicalBaseRoute) {
    const isHome = canonicalBaseRoute === '/';
    const nonce = res.locals.cspNonce || '';

    // Validate 30-day HttpOnly auth cookie (never expose raw token to client HTML or JS)
    let serverRestoredSession = null;
    try {
        const cookieToken = extractAuthToken(req);
        if (cookieToken) {
            const authCheck = await verifyAuthToken(cookieToken, null, false);
            if (authCheck && authCheck.valid) {
                let resolvedStudentId = authCheck.studentId || '';
                if (!resolvedStudentId && authCheck.email) {
                    const prof = await getRegisteredStudentProfile(authCheck.email);
                    if (prof && prof.studentId) {
                        resolvedStudentId = prof.studentId;
                    } else {
                        const fullN = authCheck.lastName && authCheck.lastName !== '.'
                            ? `${authCheck.firstName} ${authCheck.lastName}`
                            : authCheck.firstName;
                        resolvedStudentId = generateStudentId(fullN, authCheck.email);
                    }
                }
                serverRestoredSession = {
                    firstName: authCheck.firstName || '',
                    lastName: authCheck.lastName || '',
                    email: authCheck.email || '',
                    studentId: resolvedStudentId
                };
                // Silently upgrade any legacy SameSite=Strict mobile cookies to SameSite=Lax
                res.cookie(AUTH_COOKIE_NAME, cookieToken, getStudentCookieOptions(req));
            } else {
                res.clearCookie(AUTH_COOKIE_NAME, getStudentCookieOptions(req, true));
            }
        }
    } catch (e) {}

    let baseTemplate;
    try {
        baseTemplate = await getCompiledHtmlTemplate(fileName);
    } catch (err) {
        return res.status(500).send('Page not found');
    }

    const isTests = canonicalBaseRoute === '/mock-tests';
    const isNotes = canonicalBaseRoute === '/study-notes';
    const isDesc = canonicalBaseRoute === '/descriptive-papers';

        const headerHTML = `
            <style>
                @media (max-width: 768px) {
                    .site-header { padding: 8px 10px !important; }
                    .nav-container {
                        flex-direction: column !important;
                        align-items: center !important;
                        padding: 0 !important;
                        gap: 8px !important;
                    }
                    .brand-title { font-size: 22px !important; line-height: 1 !important; }
                    .brand-subtitle { display: none !important; /* Hides subtitle on mobile to save space */ }
                    .site-nav {
                        flex-wrap: wrap !important;
                        justify-content: center !important;
                        gap: 6px !important;
                        margin-top: 0 !important;
                    }
                    .nav-link {
                        padding: 6px 10px !important;
                        font-size: 13px !important;
                        margin: 0 !important;
                    }
                    #auth-ui-container {
                        margin-left: 0 !important;
                        padding-left: 0 !important;
                        border-left: none !important;
                        margin-top: 4px !important;
                        width: 100% !important;
                        justify-content: center !important;
                    }
                    #nav-profile-badge { gap: 8px !important; }
                    #nav-avatar { width: 26px !important; height: 26px !important; font-size: 11px !important; }
                    #nav-name { font-size: 12px !important; }
                    #nav-logout-btn { font-size: 12px !important; }
                    #pwa-download-btn { padding: 6px 10px !important; font-size: 12px !important; }
                }
            </style>
            <div class="nav-container">
                <a href="/" class="brand-logo" data-action="clear-session">
                    <span class="brand-title">PIONEERS PREP</span>
                    <span class="brand-subtitle">Guided by <strong>Aniruddha Banerjee</strong>, with an experience of 8+ years in coaching.</span>
                </a>
                <nav class="site-nav" aria-label="Main Navigation">
                    <a href="/" class="nav-link ${isHome ? 'active' : ''}" data-action="clear-session">Home</a>
                    <a href="/mock-tests" class="nav-link ${isTests ? 'active' : ''}" data-action="clear-session">Mock Tests</a>
                    <a href="/study-notes" class="nav-link ${isNotes ? 'active' : ''}" data-action="clear-session">Study Notes</a>
                    <a href="/descriptive-papers" class="nav-link nav-link-yellow ${isDesc ? 'active' : ''}" data-action="clear-session">Descriptive Papers</a>
                    <button id="pwa-download-btn" type="button" style="background: linear-gradient(135deg, #059669, #10b981); color: #ffffff; border: none; padding: 8px 14px; border-radius: 6px; font-weight: 700; font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; box-shadow: 0 2px 6px rgba(16, 185, 129, 0.25);">
                        📲 Download App
                    </button>
                    
                    <!-- Global Auth UI (Pre-Rendered From HttpOnly Cookie) -->
                    <div id="auth-ui-container" style="margin-left: 15px; padding-left: 15px; border-left: 2px solid #e2e8f0; display: flex; align-items: center;">
                        <button id="nav-signin-btn" style="background: #2563eb; color: white; border: none; padding: 8px 16px; border-radius: 6px; font-weight: bold; cursor: pointer; display: ${serverRestoredSession ? 'none' : 'block'};">Sign In</button>
                        <div id="nav-profile-badge" style="display: ${serverRestoredSession ? 'flex' : 'none'}; align-items: center; gap: 10px; flex-wrap: wrap; justify-content: center;">
                            <div id="nav-avatar" style="width: 32px; height: 32px; background: #1e3a8a; color: white; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-weight: bold; font-size: 13px;">${serverRestoredSession ? escapeHtml(((!serverRestoredSession.lastName || serverRestoredSession.lastName === '.') ? (serverRestoredSession.firstName || 'S').slice(0, 2) : ((serverRestoredSession.firstName || 'S').charAt(0) + serverRestoredSession.lastName.charAt(0))).toUpperCase()) : ''}</div>
                            <div style="display: flex; flex-direction: column; align-items: flex-start; line-height: 1.2;">
                                <span id="nav-name" style="font-weight: bold; color: #1e293b; font-size: 13px;">${serverRestoredSession ? escapeHtml(((!serverRestoredSession.lastName || serverRestoredSession.lastName === '.') ? (serverRestoredSession.firstName || '') : `${serverRestoredSession.firstName || ''} ${serverRestoredSession.lastName || ''}`).trim().toUpperCase()) : ''}</span>
                                <span id="nav-student-id" style="font-size: 10.5px; font-weight: 700; color: #1d4ed8; font-family: monospace; display: ${serverRestoredSession && serverRestoredSession.studentId ? 'inline-block' : 'none'};">${serverRestoredSession && serverRestoredSession.studentId ? escapeHtml(`ID: ${serverRestoredSession.studentId}`) : ''}</span>
                            </div>
                            <button id="nav-logout-btn" style="background: none; border: none; color: #ef4444; font-size: 12px; cursor: pointer; text-decoration: underline; padding: 0;">Logout</button>
                        </div>
                    </div>
                </nav>
            </div>
        `;

        const safeClientSessionJson = JSON.stringify(
            serverRestoredSession
                ? {
                    authenticated: true,
                    firstName: serverRestoredSession.firstName,
                    lastName: serverRestoredSession.lastName,
                    email: serverRestoredSession.email,
                    studentId: serverRestoredSession.studentId || ''
                }
                : { authenticated: false, firstName: '', lastName: '', email: '', studentId: '' }
        ).replace(/</g, '\\u003c');

        const headRouteGuardScript = `<base href="/">
        ${buildCdnScriptTag(CDN_ASSETS.dompurify, nonce, 'defer')}
        <script nonce="${nonce}" src="https://checkout.razorpay.com/v1/checkout.js" defer></script>
        <script nonce="${nonce}">
            (function() {
                var baseRoute = '${canonicalBaseRoute}';
                var isHome = (baseRoute === '/');
                window.__PP_USER = ${safeClientSessionJson};
                try {
                    // Purge any legacy token from localStorage; auth lives strictly in HttpOnly cookies
                    localStorage.removeItem('pp_id_token');
                    localStorage.removeItem('pp_auth_provider');

                    var savePendingRedirect = function(targetPath) {
                        if (!targetPath || targetPath.indexOf('/') !== 0 || targetPath === '/') return;
                        try { sessionStorage.setItem('pp_post_login_redirect', targetPath); } catch (e) {}
                        try { localStorage.setItem('pp_post_login_redirect_v2', JSON.stringify({ url: targetPath, ts: Date.now() })); } catch (e) {}
                    };
                    var consumePendingRedirect = function() {
                        var dest = '';
                        try {
                            dest = sessionStorage.getItem('pp_post_login_redirect') || '';
                            sessionStorage.removeItem('pp_post_login_redirect');
                        } catch (e) {}
                        try {
                            var rawLs = localStorage.getItem('pp_post_login_redirect_v2');
                            localStorage.removeItem('pp_post_login_redirect_v2');
                            if (!dest && rawLs) {
                                var parsed = JSON.parse(rawLs);
                                if (parsed && parsed.url && (Date.now() - Number(parsed.ts || 0)) < 5 * 60 * 1000) {
                                    dest = String(parsed.url);
                                }
                            }
                        } catch (e) {}
                        return (dest && dest.indexOf('/') === 0 && dest.indexOf('//') !== 0 && dest !== '/') ? dest : '';
                    };

                    var isAuthed = Boolean(window.__PP_USER && window.__PP_USER.authenticated);
                    if (isAuthed) {
                        localStorage.setItem('pp_fname', window.__PP_USER.firstName || '');
                        localStorage.setItem('pp_lname', window.__PP_USER.lastName || '');
                        localStorage.setItem('pp_email', window.__PP_USER.email || '');
                        if (window.__PP_USER.studentId) localStorage.setItem('pp_student_id', window.__PP_USER.studentId);
                        sessionStorage.removeItem('force_login_open');
                        sessionStorage.removeItem('pp_open_google_auth');

                        // Resume direct URL immediately if mobile SameSite hop bounced through '/'
                        if (isHome) {
                            var pendingDeepUrl = consumePendingRedirect();
                            if (pendingDeepUrl) {
                                window.location.replace(pendingDeepUrl);
                                return;
                            }
                        }
                    } else {
                        localStorage.removeItem('pp_fname');
                        localStorage.removeItem('pp_lname');
                        localStorage.removeItem('pp_email');
                        localStorage.removeItem('pp_student_id');
                        if (sessionStorage.getItem('force_login_open') === 'true') {
                            sessionStorage.removeItem('force_login_open');
                            sessionStorage.setItem('pp_open_google_auth', 'true');
                        }
                    }

                    // GLOBAL SSO GUARD: Save target deep URL and send unauthenticated users to Sign-In
                    var isExemptAdmin = (baseRoute === '/admin-live');
                    if (!isHome && !isExemptAdmin && !isAuthed) {
                        savePendingRedirect(window.location.pathname + window.location.search);
                        sessionStorage.removeItem('force_login_open');
                        sessionStorage.setItem('pp_open_google_auth', 'true');
                        window.location.replace('/');
                        return;
                    }

                    if (isHome) {
                        sessionStorage.setItem('pioneers_active_route', '/');
                        if (window.location.pathname !== '/') {
                            history.replaceState({ app: 'pioneers' }, document.title, '/' + window.location.search + window.location.hash);
                        }
                    } else {
                        sessionStorage.setItem('pioneers_active_route', baseRoute);
                        // Preserve deep sub-routes case-insensitively and across short aliases (/notes/..., /descriptive/...)
                        var curPath = window.location.pathname || baseRoute;
                        var lowerCur = curPath.toLowerCase();
                        var normalizedPath = curPath;
                        if (lowerCur === baseRoute || lowerCur.indexOf(baseRoute + '/') === 0) {
                            normalizedPath = baseRoute + curPath.slice(baseRoute.length);
                        } else if (baseRoute === '/study-notes' && (lowerCur === '/notes' || lowerCur.indexOf('/notes/') === 0)) {
                            normalizedPath = '/study-notes' + curPath.slice('/notes'.length);
                        } else if (baseRoute === '/descriptive-papers' && (lowerCur === '/descriptive' || lowerCur.indexOf('/descriptive/') === 0)) {
                            normalizedPath = '/descriptive-papers' + curPath.slice('/descriptive'.length);
                        } else if (baseRoute === '/live-room' && (lowerCur === '/live-test' || lowerCur.indexOf('/live-test/') === 0)) {
                            normalizedPath = '/live-room' + curPath.slice('/live-test'.length);
                        } else {
                            normalizedPath = baseRoute;
                        }
                        if (curPath !== normalizedPath) {
                            history.replaceState({ app: 'pioneers' }, document.title, normalizedPath + window.location.search);
                        }
                    }
                } catch (e) {}
            })();
        </script>`;

        const clientIntegrationScript = `<script nonce="${nonce}">
            (function() {
                var baseRoute = '${canonicalBaseRoute}';
                if (typeof MainNav !== 'undefined') {
                    MainNav.normalizeRoute = function(route) {
                        if (!route) return '/';
                        var r = String(route).toLowerCase();
                        if (r.indexOf('/mock-tests') === 0 || r.indexOf('test-portal') !== -1) return '/test-portal.html';
                        if (r.indexOf('/study-notes') === 0 || r.indexOf('/notes') !== -1) return '/notes.html';
                        if (r.indexOf('/descriptive') === 0 || r.indexOf('descriptive') !== -1) return '/descriptive.html';
                        return '/';
                    };
                }

                function ensureRazorpaySdkLoaded() {
                    if (typeof window.Razorpay === 'function') return Promise.resolve(true);
                    return new Promise(function(resolve) {
                        var injectFresh = function() {
                            var s = document.createElement('script');
                            s.src = 'https://checkout.razorpay.com/v1/checkout.js';
                            s.setAttribute('nonce', '${nonce}');
                            s.onload = function() { resolve(typeof window.Razorpay === 'function'); };
                            s.onerror = function() { resolve(false); };
                            document.head.appendChild(s);
                        };
                        var existing = document.querySelector('script[src*="checkout.razorpay.com/v1/checkout.js"]');
                        if (!existing) return injectFresh();
                        var waited = 0;
                        var timer = setInterval(function() {
                            waited += 100;
                            if (typeof window.Razorpay === 'function') {
                                clearInterval(timer);
                                resolve(true);
                            } else if (waited >= 3000) {
                                clearInterval(timer);
                                injectFresh();
                            }
                        }, 100);
                    });
                }

                // Clean Fetch Intercept (Preserves headers & auth without forcing unwanted screen replays)
                var originalFetch = window.fetch;
                if (originalFetch) {
                    window.fetch = function(input, init) {
                        var url = '';
                        try {
                            url = (typeof input === 'string') ? input : (input && input.url ? input.url : '');
                            if (url.indexOf('/api/') !== -1) {
                                init = init || {};
                                init.credentials = 'same-origin';
                                if (init.headers) {
                                    var h = new Headers(init.headers);
                                    var authVal = h.get('Authorization');
                                    if (authVal && authVal.indexOf('|||') === -1) {
                                        h.delete('Authorization');
                                    }
                                    init.headers = h;
                                }
                            }
                        } catch (e) {}
                        var p = originalFetch.call(this, input, init);

                        if (url.indexOf('/api/create-order') !== -1) {
                            return Promise.all([p, ensureRazorpaySdkLoaded()]).then(function(results) {
                                var response = results[0];
                                var sdkReady = results[1];
                                if (!sdkReady) {
                                    return new Response(JSON.stringify({
                                        success: false,
                                        error: 'Payment gateway script was blocked or failed to load. Please disable ad-blocker / tracking prevention or try Chrome.'
                                    }), { status: 503, headers: { 'Content-Type': 'application/json' } });
                                }
                                return response;
                            });
                        }

                        if (url.indexOf('/api/start-quiz') !== -1 || (url.indexOf('/api/quiz/') !== -1 && url.indexOf('/question/') === -1)) {
                            return p.then(async function(response) {
                                try {
                                    var clone = response.clone();
                                    var data = await clone.json();
                                    if (data && data.alreadyAttempted) {
                                        if (data.evaluationType === 'administrator') {
                                            if (data.resultPublished && data.publishedPdfUrl) {
                                                renderAdminPublishedResultScreen(data);
                                            } else {
                                                renderAdminPendingThankYouScreen(data, true);
                                            }
                                        } else {
                                            renderComprehensiveResultScreen(data, true);
                                        }
                                        return new Promise(function() {}); 
                                    }
                                } catch (e) {}
                                return response;
                            });
                        }

                        if (url.indexOf('/api/submit') !== -1) {
                            p.then(function(response) {
                                return response.clone().json();
                            }).then(function(data) {
                                if (data && data.success && data.evaluationType === 'administrator') {
                                    setTimeout(function() {
                                        renderAdminPendingThankYouScreen(data, false);
                                    }, 120);
                                } else if (data && data.success && Array.isArray(data.breakdownItems)) {
                                    setTimeout(function() {
                                        renderComprehensiveResultScreen(data, false);
                                    }, 120);
                                }
                            }).catch(function() {});
                        }
                        return p;
                    };
                }

            function escHtml(str) {
                var d = document.createElement('div');
                d.textContent = String(str === null || str === undefined ? '' : str);
                return d.innerHTML;
            }

            function renderAdminPendingThankYouScreen(data, isSavedAttempt) {
                try {
                    document.body.classList.remove('exam-mode');
                    var pageIntro = document.querySelector('.page-intro');
                    if (pageIntro) pageIntro.style.display = 'none';
                    var resultScreen = document.getElementById('result-screen');
                    if (!resultScreen) {
                        var mainEl = document.querySelector('main.site-main') || document.body;
                        resultScreen = document.createElement('div');
                        resultScreen.id = 'result-screen';
                        resultScreen.className = 'app-screen hidden';
                        mainEl.appendChild(resultScreen);
                    }

                    document.querySelectorAll('.app-screen').forEach(function(scr) {
                        if (scr.id === 'result-screen') scr.classList.remove('hidden');
                        else scr.classList.add('hidden');
                    });

                    var total = Number(data.total) || 0;
                    var attempted = Number(data.attemptedCount !== undefined ? data.attemptedCount : 0);
                    var submittedOn = data.timestamp ? new Date(data.timestamp).toLocaleString('en-IN') : new Date().toLocaleString('en-IN');
                    var statusBadge = isSavedAttempt
                        ? '📌 Submission Already Recorded'
                        : '✅ Submitted Successfully';

                    resultScreen.innerHTML =
                        '<div style="max-width:620px;margin:24px auto;padding:34px 26px;font-family:sans-serif;background:#ffffff;border:1px solid #e2e8f0;border-radius:14px;box-shadow:0 8px 24px rgba(15,23,42,0.08);text-align:center;">' +
                            '<div style="display:inline-block;background:#dcfce7;color:#15803d;border:1px solid #bbf7d0;padding:6px 16px;border-radius:20px;font-size:13px;font-weight:700;margin-bottom:16px;">' + statusBadge + '</div>' +
                            '<div style="font-size:52px;line-height:1;margin-bottom:12px;">🎉</div>' +
                            '<h2 style="margin:0 0 8px 0;color:#1e3a8a;font-size:26px;">Thank You for Submitting!</h2>' +
                            '<p style="margin:0 0 18px 0;color:#0f172a;font-weight:700;font-size:16px;">' + escHtml(data.chapterTitle || 'Assessment') + '</p>' +
                            '<div style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:10px;padding:18px;margin-bottom:22px;color:#334155;font-size:15px;line-height:1.6;">' +
                                'Your answers have been safely received.<br>' +
                                '<strong>Your result will be available soon once the administrator reviews and releases the results.</strong>' +
                            '</div>' +
                            '<div style="display:flex;justify-content:center;gap:14px;flex-wrap:wrap;margin-bottom:24px;font-size:13px;color:#475569;">' +
                                '<span style="background:#eff6ff;color:#1d4ed8;padding:6px 14px;border-radius:20px;font-weight:600;">Answered: ' + attempted + ' / ' + total + '</span>' +
                                '<span style="background:#f1f5f9;color:#475569;padding:6px 14px;border-radius:20px;font-weight:600;">Submitted: ' + escHtml(submittedOn) + '</span>' +
                            '</div>' +
                            '<button id="btn-admin-thankyou-home" type="button" style="padding:12px 24px;background:#2563eb;color:#ffffff;border:none;border-radius:8px;cursor:pointer;font-weight:700;font-size:15px;box-shadow:0 4px 10px rgba(37,99,235,0.22);">&larr; Return to Homepage</button>' +
                        '</div>';

                    var homeBtn = document.getElementById('btn-admin-thankyou-home');
                    if (homeBtn) {
                        homeBtn.addEventListener('click', function() {
                            try { sessionStorage.removeItem('pioneers_prep_state'); } catch (e) {}
                            window.location.href = '/';
                        });
                    }

                    window.scrollTo({ top: 0, behavior: 'smooth' });
                } catch (e) {}
            }

            function ensureStudentPdfJsLoaded() {
                if (window.pdfjsLib || window['pdfjs-dist/build/pdf']) return Promise.resolve(window.pdfjsLib || window['pdfjs-dist/build/pdf']);
                function loadScript(src, integrity) {
                    return new Promise(function(resolve, reject) {
                        var s = document.createElement('script');
                        s.src = src;
                        s.setAttribute('nonce', '${nonce}');
                        if (integrity) s.integrity = integrity;
                        s.crossOrigin = 'anonymous';
                        s.referrerPolicy = 'no-referrer';
                        s.onload = resolve;
                        s.onerror = reject;
                        document.head.appendChild(s);
                    });
                }
                return loadScript('${CDN_ASSETS.pdfjs.url}', '${CDN_ASSETS.pdfjs.integrity}')
                    .then(function() {
                        return loadScript('${CDN_ASSETS.pdfjsWorker.url}', '${CDN_ASSETS.pdfjsWorker.integrity}');
                    })
                    .then(function() {
                        return window.pdfjsLib || window['pdfjs-dist/build/pdf'] || null;
                    })
                    .catch(function() { return null; });
            }

            function renderAdminPublishedResultScreen(data) {
                try {
                    document.body.classList.remove('exam-mode');
                    var pageIntro = document.querySelector('.page-intro');
                    if (pageIntro) pageIntro.style.display = 'none';
                    var resultScreen = document.getElementById('result-screen');
                    if (!resultScreen) {
                        var mainEl = document.querySelector('main.site-main') || document.body;
                        resultScreen = document.createElement('div');
                        resultScreen.id = 'result-screen';
                        resultScreen.className = 'app-screen hidden';
                        mainEl.appendChild(resultScreen);
                    }

                    document.querySelectorAll('.app-screen').forEach(function(scr) {
                        if (scr.id === 'result-screen') scr.classList.remove('hidden');
                        else scr.classList.add('hidden');
                    });

                    var publishedOn = data.publishedAt ? new Date(data.publishedAt).toLocaleString('en-IN') : '';
                    var submittedOn = data.timestamp ? new Date(data.timestamp).toLocaleString('en-IN') : '';
                    var safeFileName = String(data.publishedFileName || 'Checked_Result.pdf');

                    resultScreen.innerHTML =
                        '<div style="max-width:940px;margin:0 auto;padding:20px;font-family:sans-serif;background:#ffffff;border-radius:12px;text-align:left;">' +
                            '<div class="no-print" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:18px;">' +
                                '<button id="btn-pub-return-home" type="button" style="padding:10px 18px;background:#1e293b;color:#ffffff;border:none;border-radius:6px;cursor:pointer;font-weight:bold;font-size:14px;">&larr; Return to Homepage</button>' +
                                '<div style="display:flex;gap:8px;flex-wrap:wrap;">' +
                                    '<button id="btn-pub-open-pdf" type="button" disabled style="padding:10px 16px;background:#2563eb;color:#ffffff;border:none;border-radius:6px;cursor:pointer;font-weight:bold;font-size:14px;opacity:0.7;">🔍 Open Full PDF</button>' +
                                    '<button id="btn-pub-download-pdf" type="button" disabled style="padding:10px 18px;background:#059669;color:#ffffff;border:none;border-radius:6px;cursor:pointer;font-weight:bold;font-size:14px;opacity:0.7;">⬇️ Download Checked PDF</button>' +
                                '</div>' +
                            '</div>' +
                            '<div style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:12px;padding:18px 20px;text-align:center;margin-bottom:18px;">' +
                                '<div style="display:inline-block;background:#dcfce7;color:#15803d;padding:5px 14px;border-radius:20px;font-size:12px;font-weight:800;margin-bottom:8px;">✅ Result Published by Administrator</div>' +
                                '<h2 style="margin:0 0 6px 0;color:#1e3a8a;font-size:21px;">' + escHtml(data.chapterTitle || 'Evaluated Assessment') + '</h2>' +
                                '<div style="font-size:13px;color:#475569;">' +
                                    (publishedOn ? 'Published: <strong>' + escHtml(publishedOn) + '</strong>' : '') +
                                    (publishedOn && submittedOn ? ' &nbsp;•&nbsp; ' : '') +
                                    (submittedOn ? 'Submitted: ' + escHtml(submittedOn) : '') +
                                '</div>' +
                            '</div>' +
                            '<div id="pub-pdf-toolbar" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:10px;">' +
                                '<span id="pub-pdf-page-info" style="font-size:13px;font-weight:700;color:#334155;">Loading your checked result PDF...</span>' +
                                '<div style="display:flex;align-items:center;gap:6px;">' +
                                    '<button id="btn-pub-zoom-out" type="button" style="padding:4px 10px;border:1px solid #cbd5e1;border-radius:6px;background:#f8fafc;color:#0f172a;font-weight:bold;cursor:pointer;">−</button>' +
                                    '<button id="btn-pub-zoom-reset" type="button" style="padding:4px 10px;border:1px solid #cbd5e1;border-radius:6px;background:#ffffff;color:#1e3a8a;font-weight:bold;font-size:12px;cursor:pointer;min-width:52px;">100%</button>' +
                                    '<button id="btn-pub-zoom-in" type="button" style="padding:4px 10px;border:1px solid #cbd5e1;border-radius:6px;background:#f8fafc;color:#0f172a;font-weight:bold;cursor:pointer;">+</button>' +
                                '</div>' +
                            '</div>' +
                            '<div id="pub-pdf-viewer" style="width:100%;max-height:78vh;overflow:auto;-webkit-overflow-scrolling:touch;background:#e2e8f0;border:1px solid #cbd5e1;border-radius:10px;padding:12px;box-sizing:border-box;text-align:center;">' +
                                '<div id="pub-pdf-pages" style="width:100%;margin:0 auto;"></div>' +
                            '</div>' +
                        '</div>';

                    var homeBtn = document.getElementById('btn-pub-return-home');
                    if (homeBtn) {
                        homeBtn.addEventListener('click', function() {
                            try { sessionStorage.removeItem('pioneers_prep_state'); } catch (e) {}
                            window.location.href = '/';
                        });
                    }

                    var zoomLevel = 1;
                    var pagesWrap = document.getElementById('pub-pdf-pages');
                    var zoomResetBtn = document.getElementById('btn-pub-zoom-reset');
                    function setPubZoom(next) {
                        zoomLevel = Math.max(1, Math.min(2.5, Math.round(next * 100) / 100));
                        if (pagesWrap) pagesWrap.style.width = (zoomLevel * 100) + '%';
                        if (zoomResetBtn) zoomResetBtn.textContent = Math.round(zoomLevel * 100) + '%';
                    }
                    document.getElementById('btn-pub-zoom-out')?.addEventListener('click', function() { setPubZoom(zoomLevel - 0.25); });
                    document.getElementById('btn-pub-zoom-reset')?.addEventListener('click', function() { setPubZoom(1); });
                    document.getElementById('btn-pub-zoom-in')?.addEventListener('click', function() { setPubZoom(zoomLevel + 0.25); });

                    var pdfBlobUrl = null;
                    var pageInfoEl = document.getElementById('pub-pdf-page-info');
                    var dlBtn = document.getElementById('btn-pub-download-pdf');
                    var openBtn = document.getElementById('btn-pub-open-pdf');

                    fetch(data.publishedPdfUrl, {
                        credentials: 'same-origin'
                    })
                    .then(function(r) {
                        if (!r.ok) throw new Error('HTTP ' + r.status);
                        return r.arrayBuffer();
                    })
                    .then(async function(arrayBuf) {
                        var blob = new Blob([arrayBuf], { type: 'application/pdf' });
                        pdfBlobUrl = URL.createObjectURL(blob);

                        if (dlBtn) {
                            dlBtn.disabled = false;
                            dlBtn.style.opacity = '1';
                            dlBtn.addEventListener('click', function() {
                                var a = document.createElement('a');
                                a.href = pdfBlobUrl;
                                a.download = safeFileName;
                                document.body.appendChild(a);
                                a.click();
                                a.remove();
                            });
                        }
                        if (openBtn) {
                            openBtn.disabled = false;
                            openBtn.style.opacity = '1';
                            openBtn.addEventListener('click', function() {
                                window.open(pdfBlobUrl, '_blank', 'noopener');
                            });
                        }

                        var pdfLib = await ensureStudentPdfJsLoaded();
                        if (!pdfLib) {
                            if (pageInfoEl) pageInfoEl.textContent = 'Checked PDF ready — click Download or Open Full PDF above.';
                            return;
                        }
                        if (pdfLib.GlobalWorkerOptions && !pdfLib.GlobalWorkerOptions.workerSrc) {
                            pdfLib.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';
                        }

                        var pdfDoc = await pdfLib.getDocument({
                            data: new Uint8Array(arrayBuf),
                            isEvalSupported: false,
                            useSystemFonts: true
                        }).promise;

                        if (pageInfoEl) {
                            pageInfoEl.textContent = '📄 Checked Answer Sheet (' + pdfDoc.numPages + ' Page' + (pdfDoc.numPages === 1 ? '' : 's') + ')';
                        }

                        var viewerEl = document.getElementById('pub-pdf-viewer');
                        var dpr = Math.min(window.devicePixelRatio || 1, 2.5);
                        var targetCssW = Math.max(280, ((viewerEl && viewerEl.clientWidth > 120) ? (viewerEl.clientWidth - 28) : Math.min(window.innerWidth - 48, 860)));

                        for (var pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
                            var page = await pdfDoc.getPage(pageNum);
                            var baseVp = page.getViewport({ scale: 1 });
                            var scale = Math.min((targetCssW / baseVp.width) * dpr, 2400 / baseVp.width, 3400 / baseVp.height);
                            var vp = page.getViewport({ scale: Math.max(0.75, scale) });

                            var canvas = document.createElement('canvas');
                            canvas.width = Math.round(vp.width);
                            canvas.height = Math.round(vp.height);
                            canvas.style.cssText = 'width:100%;height:auto;display:block;margin:0 auto 14px auto;border-radius:6px;background:#ffffff;box-shadow:0 2px 10px rgba(15,23,42,0.14);';
                            if (pagesWrap) pagesWrap.appendChild(canvas);

                            await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
                        }
                    })
                    .catch(function() {
                        if (pageInfoEl) {
                            pageInfoEl.style.color = '#dc2626';
                            pageInfoEl.textContent = 'Could not load the checked PDF. Please refresh and try again.';
                        }
                    });

                    window.scrollTo({ top: 0, behavior: 'smooth' });
                } catch (e) {}
            }

            var ppScorecardPdfBlobUrl = null;
            var ppPdfLibsPromise = null;

            function ensureScorecardPdfLibsLoaded() {
                if (window.html2canvas && window.jspdf && window.jspdf.jsPDF) {
                    return Promise.resolve(true);
                }
                if (ppPdfLibsPromise) return ppPdfLibsPromise;
                function loadLib(src) {
                    return new Promise(function(resolve, reject) {
                        var existing = document.querySelector('script[src="' + src + '"]');
                        if (existing && existing.getAttribute('data-loaded') === '1') return resolve();
                        var s = document.createElement('script');
                        s.src = src;
                        s.setAttribute('nonce', '${nonce}');
                        s.crossOrigin = 'anonymous';
                        s.referrerPolicy = 'no-referrer';
                        s.onload = function() {
                            s.setAttribute('data-loaded', '1');
                            resolve();
                        };
                        s.onerror = reject;
                        document.head.appendChild(s);
                    });
                }
                ppPdfLibsPromise = Promise.all([
                    loadLib('https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/dist/html2canvas.min.js'),
                    loadLib('https://cdn.jsdelivr.net/npm/jspdf@2.5.1/dist/jspdf.umd.min.js')
                ]).then(function() {
                    return Boolean(window.html2canvas && window.jspdf && window.jspdf.jsPDF);
                }).catch(function() {
                    ppPdfLibsPromise = null;
                    return false;
                });
                return ppPdfLibsPromise;
            }

            function getActiveStudentId(overrideId) {
                return String(
                    overrideId ||
                    (window.__PP_USER && window.__PP_USER.studentId) ||
                    localStorage.getItem('pp_student_id') ||
                    ''
                ).trim();
            }

            async function buildAutoScorecardPdf(sourceRootEl, fileBaseName, studentIdOverride) {
                var libsOk = await ensureScorecardPdfLibsLoaded();
                if (!libsOk || !sourceRootEl) {
                    throw new Error('PDF generator library could not load.');
                }

                var studentId = getActiveStudentId(studentIdOverride);
                var cloneHost = document.createElement('div');
                cloneHost.style.cssText = 'position:fixed;left:-100000px;top:0;width:900px;background:#ffffff;padding:12px 16px;box-sizing:border-box;z-index:-1;pointer-events:none;';

                var clone = sourceRootEl.cloneNode(true);
                clone.style.maxWidth = 'none';
                clone.style.width = '100%';
                clone.style.margin = '0';
                clone.style.padding = '0';
                clone.style.boxShadow = 'none';
                clone.style.borderRadius = '0';
                clone.style.background = '#ffffff';

                clone.querySelectorAll('.no-print').forEach(function(el) { el.remove(); });
                clone.querySelectorAll('.print-only-header').forEach(function(el) {
                    el.style.display = 'block';
                });
                clone.querySelectorAll('div').forEach(function(d) {
                    if (d.style && (d.style.overflowX === 'auto' || d.style.overflowX === 'scroll')) {
                        d.style.overflowX = 'visible';
                    }
                });
                clone.querySelectorAll('td, th').forEach(function(cell) {
                    cell.style.border = '1px solid #cbd5e1';
                });

                cloneHost.appendChild(clone);
                document.body.appendChild(cloneHost);

                try {
                    await new Promise(function(r) { setTimeout(r, 60); });

                    var hostRect = cloneHost.getBoundingClientRect();
                    var totalCssW = Math.max(cloneHost.scrollWidth || 900, 900);
                    var totalCssH = Math.max(cloneHost.scrollHeight || hostRect.height || 100, 100);

                    // Row-safe vertical break points (never slices a table row or orphans a table header)
                    var breakSet = new Set([0, totalCssH]);
                    var summaryCard = clone.querySelector('[data-pp-pdf-block="summary"]');
                    if (summaryCard) {
                        var sRect = summaryCard.getBoundingClientRect();
                        var sBot = Math.round(sRect.bottom - hostRect.top);
                        if (sBot > 20 && sBot < totalCssH) breakSet.add(sBot);
                    }
                    clone.querySelectorAll('table').forEach(function(tbl) {
                        var rows = tbl.querySelectorAll('tr');
                        for (var r = 1; r < rows.length; r++) {
                            var rRect = rows[r].getBoundingClientRect();
                            var rBot = Math.round(rRect.bottom - hostRect.top);
                            if (rBot > 20 && rBot < totalCssH) breakSet.add(rBot);
                        }
                    });
                    var breakPoints = Array.from(breakSet).sort(function(a, b) { return a - b; });

                    // Stay safely under mobile/iOS Safari 16M pixel canvas ceiling
                    var maxPixels = 12000000;
                    var captureScale = Math.min(2, Math.sqrt(maxPixels / Math.max(1, totalCssW * totalCssH)), 10000 / Math.max(1, totalCssH));
                    captureScale = Math.max(1, Math.round(captureScale * 100) / 100);

                    var fullCanvas = await window.html2canvas(cloneHost, {
                        scale: captureScale,
                        useCORS: true,
                        backgroundColor: '#ffffff',
                        logging: false,
                        width: totalCssW,
                        height: totalCssH,
                        windowWidth: totalCssW
                    });

                    var jsPDFCtor = window.jspdf.jsPDF;
                    var pdf = new jsPDFCtor({ orientation: 'portrait', unit: 'mm', format: 'a4', compress: true });

                    var pageW = 210;
                    var pageH = 297;
                    var marginLeft = 10;
                    var marginRight = 10;
                    var marginTop = 14;
                    var marginBottom = 12;
                    var contentW = pageW - marginLeft - marginRight;
                    var maxContentH = pageH - marginTop - marginBottom;

                    var pxToMm = contentW / fullCanvas.width;
                    var cssToCanvasY = fullCanvas.height / totalCssH;
                    var maxCssHPerPage = (maxContentH / pxToMm) / cssToCanvasY;

                    var curCssY = 0;
                    var pageIndex = 0;

                    while (curCssY < totalCssH - 2) {
                        var targetMaxCssY = curCssY + maxCssHPerPage;
                        var nextCssY = totalCssH;

                        if (targetMaxCssY < totalCssH) {
                            var chosen = -1;
                            for (var bi = 0; bi < breakPoints.length; bi++) {
                                var bp = breakPoints[bi];
                                if (bp > curCssY + 24 && bp <= targetMaxCssY) {
                                    chosen = bp;
                                }
                            }
                            nextCssY = chosen !== -1 ? chosen : Math.min(totalCssH, Math.floor(targetMaxCssY));
                        }

                        var srcY = Math.max(0, Math.floor(curCssY * cssToCanvasY));
                        var srcBottom = Math.min(fullCanvas.height, Math.ceil(nextCssY * cssToCanvasY));
                        var srcH = srcBottom - srcY;
                        if (srcH <= 2) break;

                        var sliceCanvas = document.createElement('canvas');
                        sliceCanvas.width = fullCanvas.width;
                        sliceCanvas.height = srcH;
                        var sCtx = sliceCanvas.getContext('2d');
                        sCtx.fillStyle = '#ffffff';
                        sCtx.fillRect(0, 0, sliceCanvas.width, sliceCanvas.height);
                        sCtx.drawImage(fullCanvas, 0, srcY, fullCanvas.width, srcH, 0, 0, fullCanvas.width, srcH);

                        if (pageIndex > 0) pdf.addPage();
                        var sliceImgData = sliceCanvas.toDataURL('image/jpeg', 0.92);
                        var renderH = srcH * pxToMm;
                        pdf.addImage(sliceImgData, 'JPEG', marginLeft, marginTop, contentW, renderH, undefined, 'FAST');

                        // Stamp unique Student ID on top-right of every page OUTSIDE the margin
                        if (studentId) {
                            pdf.setFont('courier', 'bold');
                            pdf.setFontSize(8.5);
                            pdf.setTextColor(71, 85, 105);
                            pdf.text('ID: ' + studentId, pageW - 5, 7, { align: 'right' });
                        }

                        curCssY = nextCssY;
                        pageIndex++;
                    }

                    var pdfBlob = pdf.output('blob');
                    var safeName = String(fileBaseName || 'Pioneers_Prep_Scorecard')
                        .replace(/[^a-zA-Z0-9_\\-\\s]/g, '')
                        .trim()
                        .replace(/\\s+/g, '_')
                        .slice(0, 80) || 'Pioneers_Prep_Scorecard';
                    return {
                        blob: pdfBlob,
                        fileName: safeName + '.pdf'
                    };
                } finally {
                    cloneHost.remove();
                }
            }
            window.__ppBuildScorecardPdf = buildAutoScorecardPdf;

            function renderComprehensiveResultScreen(data, isSavedAttempt) {
                try {
                    document.body.classList.remove('exam-mode');
                    var pageIntro = document.querySelector('.page-intro');
                    if (pageIntro) pageIntro.style.display = 'none';
                    var resultScreen = document.getElementById('result-screen');
                    if (!resultScreen) {
                        var mainEl = document.querySelector('main.site-main') || document.body;
                        resultScreen = document.createElement('div');
                        resultScreen.id = 'result-screen';
                        resultScreen.className = 'app-screen hidden';
                        mainEl.appendChild(resultScreen);
                    }

                    document.querySelectorAll('.app-screen').forEach(function(scr) {
                        if (scr.id === 'result-screen') scr.classList.remove('hidden');
                        else scr.classList.add('hidden');
                    });

                    var total = Number(data.total) || 0;
                    var correct = Number(data.correct !== undefined ? data.correct : data.score) || 0;
                    var attempted = Number(data.attemptedCount !== undefined ? data.attemptedCount : (total - (Number(data.skipped) || 0)));
                    var incorrect = Number(data.incorrect !== undefined ? data.incorrect : Math.max(0, attempted - correct));
                    var skipped = Number(data.skipped !== undefined ? data.skipped : Math.max(0, total - attempted));

                    var scorePct = data.scorePercentage !== undefined
                        ? Number(data.scorePercentage).toFixed(1)
                        : (total > 0 ? ((correct / total) * 100).toFixed(1) : '0.0');
                    var accuracyPct = data.accuracyPercentage !== undefined
                        ? Number(data.accuracyPercentage).toFixed(1)
                        : (attempted > 0 ? ((correct / attempted) * 100).toFixed(1) : '0.0');
                    var percentile = data.percentile !== undefined ? Number(data.percentile).toFixed(1) : '100.0';
                    var dateBanner = isSavedAttempt && data.timestamp
                        ? '<div style="display:inline-block;background:#eff6ff;color:#1d4ed8;border:1px solid #bfdbfe;padding:5px 14px;border-radius:20px;font-size:12px;font-weight:bold;margin-bottom:12px;">📌 Completed Attempt Record (' + new Date(data.timestamp).toLocaleDateString('en-IN') + ')</div>'
                        : '<div style="display:inline-block;background:#dcfce7;color:#15803d;border:1px solid #bbf7d0;padding:5px 14px;border-radius:20px;font-size:12px;font-weight:bold;margin-bottom:12px;">✅ Assessment Submitted Successfully</div>';

                    var leaderboardRows = '';
                    if (Array.isArray(data.leaderboard) && data.leaderboard.length > 0) {
                        leaderboardRows = data.leaderboard.map(function(row, idx) {
                            var rankBadge = idx === 0 ? '🥇 1' : (idx === 1 ? '🥈 2' : (idx === 2 ? '🥉 3' : (idx + 1)));
                            var rTotal = Number(row.total) || total || 1;
                            var rScorePct = row.scorePercentage !== undefined ? Number(row.scorePercentage).toFixed(1) + '%' : ((Number(row.score) / rTotal) * 100).toFixed(1) + '%';
                            var rAccPct = row.accuracyPercentage !== undefined ? Number(row.accuracyPercentage).toFixed(1) + '%' : '-';
                            return '<tr style="border-bottom:1px solid #e2e8f0;">' +
                                '<td style="padding:10px 12px;font-weight:bold;color:#1e3a8a;">' + rankBadge + '</td>' +
                                '<td style="padding:10px 12px;font-weight:600;color:#0f172a;">' + escHtml(row.name) + '</td>' +
                                '<td style="padding:10px 12px;font-weight:bold;color:#2563eb;">' + row.score + ' / ' + rTotal + '</td>' +
                                '<td style="padding:10px 12px;color:#059669;font-weight:600;">' + rScorePct + '</td>' +
                                '<td style="padding:10px 12px;color:#7c3aed;font-weight:600;">' + rAccPct + '</td>' +
                            '</tr>';
                        }).join('');
                    } else {
                        leaderboardRows = '<tr><td colspan="5" style="padding:14px;text-align:center;color:#64748b;">First submission recorded for this test!</td></tr>';
                    }

                    var breakdownRows = '';
                    if (Array.isArray(data.breakdownItems)) {
                        breakdownRows = data.breakdownItems.map(function(item) {
                            var statusColor = item.status === 'Correct' ? '#10b981' : (item.status === 'Incorrect' ? '#ef4444' : '#eab308');
                            var statusBg = item.status === 'Correct' ? '#dcfce7' : (item.status === 'Incorrect' ? '#fee2e2' : '#fef9c3');
                            var selColor = item.status === 'Correct' ? '#15803d' : (item.status === 'Incorrect' ? '#991b1b' : '#64748b');
                            var expHtml = item.explanation
                                ? '<div style="margin-top:8px;font-size:13px;color:#15803d;background:#f0fdf4;padding:10px;border-radius:6px;border-left:4px solid #16a34a;"><strong>Explanation:</strong> ' + escHtml(item.explanation) + '</div>'
                                : '';

                            return '<tr style="border-bottom:1px solid #e2e8f0;">' +
                                '<td style="padding:14px;vertical-align:top;font-weight:bold;color:#475569;">' + item.qNum + '</td>' +
                                '<td style="padding:14px;vertical-align:top;"><div style="color:#1e293b;font-weight:500;font-size:15px;">' + escHtml(item.question) + '</div>' + expHtml + '</td>' +
                                '<td style="padding:14px;vertical-align:top;color:' + selColor + ';font-weight:600;">' + escHtml(item.selectedText) + '</td>' +
                                '<td style="padding:14px;vertical-align:top;color:#15803d;font-weight:600;">' + escHtml(item.correctText) + '</td>' +
                                '<td style="padding:14px;vertical-align:top;text-align:center;"><span style="background:' + statusBg + ';color:' + statusColor + ';padding:5px 10px;border-radius:6px;font-weight:bold;font-size:12px;">' + escHtml(item.status) + '</span></td>' +
                            '</tr>';
                        }).join('');
                    }

                    var ppStudentFn = String((window.__PP_USER && window.__PP_USER.firstName) || localStorage.getItem('pp_fname') || (data && data.firstName) || '').trim();
                    var ppStudentLn = String((window.__PP_USER && window.__PP_USER.lastName) || localStorage.getItem('pp_lname') || (data && data.lastName) || '').trim();
                    var ppLiveFull = (ppStudentLn && ppStudentLn !== '.') ? (ppStudentFn + ' ' + ppStudentLn) : ppStudentFn;
                    var ppStudentNameDisplay = String(ppLiveFull || (data && data.studentName) || '').replace(/\\s+\\.$/, '').trim().toUpperCase() || 'STUDENT';
                    var ppStudentEmailDisplay = String((window.__PP_USER && window.__PP_USER.email) || localStorage.getItem('pp_email') || (data && data.email) || '').trim().toLowerCase();
                    var ppMockDateText = new Date((data && data.timestamp) || Date.now()).toLocaleString('en-IN');
                    var ppMockContextLabel = 'Mock Test • ' + escHtml(data.chapterTitle || 'Mock Assessment') + ' • ' + escHtml(ppMockDateText);

                    resultScreen.innerHTML =
                        '<div id="pp-scorecard-report-root" style="max-width:900px;margin:0 auto;padding:20px;font-family:sans-serif;background:#fff;border-radius:12px;text-align:left;color:#0f172a;">' +
                            '<div class="print-only-header" style="display:none;text-align:center;margin-bottom:25px;">' +
                                '<h1 style="color:#1e3a8a;margin:0;">Pioneers Prep - Mock Test Report</h1>' +
                                '<p style="color:#64748b;margin-top:5px;">Candidate Performance Breakdown</p>' +
                            '</div>' +
                            '<div class="no-print" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:22px;">' +
                                '<button id="btn-return-home" type="button" style="padding:10px 18px;background:#1e293b;color:#ffffff;border:none;border-radius:6px;cursor:pointer;font-weight:bold;font-size:14px;">&larr; Return to Homepage</button>' +
                                '<button id="btn-download-report-pdf" type="button" disabled style="padding:10px 20px;background:#2563eb;color:#ffffff;border:none;border-radius:6px;cursor:wait;font-weight:bold;font-size:14px;opacity:0.75;box-shadow:0 4px 6px rgba(37,99,235,0.2);">⏳ Preparing PDF...</button>' +
                            '</div>' +
                            '<div data-pp-pdf-block="summary" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:26px;text-align:center;margin-bottom:30px;box-shadow:0 4px 6px rgba(0,0,0,0.02);">' +
                                '<div style="font-size:14px;font-weight:700;color:#1e3a8a;margin-bottom:4px;">' + escHtml(ppStudentNameDisplay) + (ppStudentEmailDisplay ? ' • ' + escHtml(ppStudentEmailDisplay) : '') + '</div>' +
                                '<div style="font-size:13px;color:#64748b;margin-bottom:14px;">' + ppMockContextLabel + '</div>' +
                                '<h2 style="margin:0 0 10px 0;color:#334155;">Final Scorecard</h2>' +
                                '<div style="font-size:50px;font-weight:800;color:#2563eb;line-height:1.1;margin:8px 0;">' + scorePct + '%</div>' +
                                '<div style="font-size:17px;font-weight:bold;color:#0f172a;margin-bottom:18px;">Score: ' + correct + ' / ' + total + '</div>' +
                                '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;max-width:680px;margin:0 auto 18px auto;">' +
                                    '<div style="background:#ffffff;border:1px solid #cbd5e1;border-radius:8px;padding:12px;"><div style="font-size:12px;color:#64748b;font-weight:bold;text-transform:uppercase;">Score Percentage</div><div style="font-size:22px;font-weight:800;color:#2563eb;margin-top:4px;">' + scorePct + '%</div></div>' +
                                    '<div style="background:#ffffff;border:1px solid #cbd5e1;border-radius:8px;padding:12px;"><div style="font-size:12px;color:#64748b;font-weight:bold;text-transform:uppercase;">Accuracy</div><div style="font-size:22px;font-weight:800;color:#059669;margin-top:4px;">' + accuracyPct + '%</div></div>' +
                                    '<div style="background:#ffffff;border:1px solid #cbd5e1;border-radius:8px;padding:12px;"><div style="font-size:12px;color:#64748b;font-weight:bold;text-transform:uppercase;">Percentile</div><div style="font-size:22px;font-weight:800;color:#7c3aed;margin-top:4px;">' + percentile + '%ile</div></div>' +
                                '</div>' +
                                '<div style="display:flex;justify-content:center;gap:12px;flex-wrap:wrap;">' +
                                    '<span style="background:#dcfce7;color:#166534;padding:7px 14px;border-radius:20px;font-weight:bold;font-size:14px;">✅ Correct: ' + correct + '</span>' +
                                    '<span style="background:#fee2e2;color:#991b1b;padding:7px 14px;border-radius:20px;font-weight:bold;font-size:14px;">❌ Incorrect: ' + incorrect + '</span>' +
                                    '<span style="background:#fef9c3;color:#854d0e;padding:7px 14px;border-radius:20px;font-weight:bold;font-size:14px;">⚠️ Skipped: ' + skipped + '</span>' +
                                '</div>' +
                            '</div>' +
                            '<h3 style="color:#1e293b;border-bottom:2px solid #e2e8f0;padding-bottom:10px;margin-bottom:12px;">🏆 Top Performers Leaderboard</h3>' +
                            '<div style="overflow-x:auto;margin-bottom:30px;">' +
                                '<table style="width:100%;border-collapse:collapse;font-size:14px;text-align:left;">' +
                                    '<tr style="background:#1e3a8a;color:white;">' +
                                        '<th style="padding:10px 12px;border-radius:6px 0 0 0;">Rank</th>' +
                                        '<th style="padding:10px 12px;">Student Name</th>' +
                                        '<th style="padding:10px 12px;">Score</th>' +
                                        '<th style="padding:10px 12px;">Score %</th>' +
                                        '<th style="padding:10px 12px;border-radius:0 6px 0 0;">Accuracy %</th>' +
                                    '</tr>' +
                                    leaderboardRows +
                                '</table>' +
                            '</div>' +
                            '<h3 style="color:#1e293b;border-bottom:2px solid #e2e8f0;padding-bottom:10px;margin-bottom:12px;">📋 Detailed Question-by-Question Breakdown</h3>' +
                            '<div style="overflow-x:auto;">' +
                                '<table style="width:100%;border-collapse:collapse;font-size:14px;text-align:left;">' +
                                    '<tr style="background:#1e293b;color:white;">' +
                                        '<th style="padding:12px;width:6%;">#</th>' +
                                        '<th style="padding:12px;width:44%;">Question & Explanation</th>' +
                                        '<th style="padding:12px;width:20%;">Your Answer</th>' +
                                        '<th style="padding:12px;width:20%;">Correct Answer</th>' +
                                        '<th style="padding:12px;width:10%;text-align:center;">Status</th>' +
                                    '</tr>' +
                                    breakdownRows +
                                '</table>' +
                            '</div>' +
                        '</div>' +
                        '<style>' +
                            '@media print {' +
                                '.site-header, .site-footer, .no-print { display: none !important; }' +
                                '.print-only-header { display: block !important; }' +
                                'body, main, #result-screen { background: #fff !important; margin: 0 !important; padding: 0 !important; box-shadow: none !important; }' +
                                'table { page-break-inside: auto; }' +
                                'tr { page-break-inside: avoid; page-break-after: auto; }' +
                                '* { -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }' +
                            '}' +
                        '</style>';

                    var homeBtn = document.getElementById('btn-return-home');
                    if (homeBtn) {
                        homeBtn.addEventListener('click', function() {
                            try {
                                sessionStorage.removeItem('pioneers_prep_state');
                            } catch (e) {}
                            window.location.href = '/';
                        });
                    }

                    var dlPdfBtn = document.getElementById('btn-download-report-pdf');
                    var reportRoot = document.getElementById('pp-scorecard-report-root');
                    if (dlPdfBtn && reportRoot) {
                        if (ppScorecardPdfBlobUrl) {
                            try { URL.revokeObjectURL(ppScorecardPdfBlobUrl); } catch (e) {}
                            ppScorecardPdfBlobUrl = null;
                        }
                        var readyFileName = 'Pioneers_Prep_Scorecard.pdf';

                        var triggerBlobDownload = function() {
                            if (!ppScorecardPdfBlobUrl) return;
                            var a = document.createElement('a');
                            a.href = ppScorecardPdfBlobUrl;
                            a.download = readyFileName;
                            document.body.appendChild(a);
                            a.click();
                            a.remove();
                        };

                        var prepareScorecardPdf = function(autoDownloadAfter) {
                            dlPdfBtn.disabled = true;
                            dlPdfBtn.style.cursor = 'wait';
                            dlPdfBtn.style.opacity = '0.75';
                            dlPdfBtn.textContent = '⏳ Preparing PDF...';

                            var safePdfStudent = ppStudentNameDisplay.replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'Student';
                            var safePdfQuiz = String(data.chapterTitle || 'MockTest').replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'MockTest';
                            buildAutoScorecardPdf(reportRoot, 'PioneersPrep_' + safePdfStudent + '_' + safePdfQuiz, data.studentId)
                                .then(function(pdfResult) {
                                    ppScorecardPdfBlobUrl = URL.createObjectURL(pdfResult.blob);
                                    readyFileName = pdfResult.fileName;
                                    dlPdfBtn.disabled = false;
                                    dlPdfBtn.style.cursor = 'pointer';
                                    dlPdfBtn.style.opacity = '1';
                                    dlPdfBtn.style.background = '#059669';
                                    dlPdfBtn.textContent = '⬇️ Download PDF';
                                    if (autoDownloadAfter) triggerBlobDownload();
                                })
                                .catch(function() {
                                    dlPdfBtn.disabled = false;
                                    dlPdfBtn.style.cursor = 'pointer';
                                    dlPdfBtn.style.opacity = '1';
                                    dlPdfBtn.style.background = '#2563eb';
                                    dlPdfBtn.textContent = '⬇️ Download PDF';
                                });
                        };

                        dlPdfBtn.addEventListener('click', function() {
                            if (ppScorecardPdfBlobUrl) {
                                triggerBlobDownload();
                            } else {
                                prepareScorecardPdf(true);
                            }
                        });

                        // Auto-generate the readymade PDF immediately after scorecard render
                        setTimeout(function() { prepareScorecardPdf(false); }, 180);
                    }

                    window.scrollTo({ top: 0, behavior: 'smooth' });
                } catch (e) {}
            }

            (function initTamperProofWatermark() {
                var wmEl = null;
                var posTick = 0;

                function getWatermarkLabel() {
                    var fn = (localStorage.getItem('pp_fname') || '').trim();
                    var ln = (localStorage.getItem('pp_lname') || '').trim();
                    var em = (localStorage.getItem('pp_email') || '').trim();
                    var sid = (localStorage.getItem('pp_student_id') || (window.__PP_USER && window.__PP_USER.studentId) || '').trim();
                    if (!em && !fn) return '';
                    var fullName = (!ln || ln === '.') ? fn : (fn + ' ' + ln).trim();
                    return fullName + (sid ? (' • ' + sid) : '') + ' • ' + em + ' • Pioneers Prep';
                }

                function getTargetStage() {
                    if (baseRoute === '/live-room' || baseRoute === '/live-test') {
                        return document.getElementById('video-container') ||
                               document.getElementById('live-stage') ||
                               document.querySelector('.live-container') ||
                               document.body;
                    }
                    var quizScr = document.getElementById('quiz-screen');
                    if (quizScr && !quizScr.classList.contains('hidden')) {
                        return quizScr;
                    }
                    return null;
                }

                function enforceWatermark() {
                    try {
                        var stage = getTargetStage();
                        var label = getWatermarkLabel();
                        if (!stage || !label) {
                            if (wmEl && wmEl.parentNode) wmEl.parentNode.removeChild(wmEl);
                            return;
                        }

                        if (stage !== document.body && window.getComputedStyle(stage).position === 'static') {
                            stage.style.position = 'relative';
                        }

                        if (!wmEl || !stage.contains(wmEl)) {
                            if (wmEl && wmEl.parentNode) wmEl.parentNode.removeChild(wmEl);
                            wmEl = document.createElement('div');
                            wmEl.setAttribute('data-pp-security-wm', '1');
                            stage.appendChild(wmEl);
                        }

                        wmEl.textContent = label;
                        var positions = [
                            { top: '18%', left: '12%' },
                            { top: '68%', left: '48%' },
                            { top: '32%', left: '52%' },
                            { top: '74%', left: '15%' },
                            { top: '45%', left: '28%' }
                        ];
                        var pos = positions[posTick % positions.length];
                        posTick++;

                        wmEl.style.cssText = [
                            'position:' + (stage === document.body ? 'fixed' : 'absolute') + ' !important',
                            'top:' + pos.top + ' !important',
                            'left:' + pos.left + ' !important',
                            'pointer-events:none !important',
                            'z-index:2147483640 !important',
                            'opacity:0.20 !important',
                            'color:#64748b !important',
                            'font-family:monospace,sans-serif !important',
                            'font-size:13px !important',
                            'font-weight:700 !important',
                            'transform:rotate(-14deg) !important',
                            'user-select:none !important',
                            '-webkit-user-select:none !important',
                            'white-space:nowrap !important',
                            'display:block !important',
                            'visibility:visible !important'
                        ].join(';');
                    } catch (e) {}
                }

                setInterval(enforceWatermark, 3500);
                document.addEventListener('DOMContentLoaded', function() {
                    setTimeout(enforceWatermark, 600);
                });
            })();

                // Global Event Delegation for static data-actions (Home, Back, Select Class buttons)
                document.addEventListener('click', function(e) {
                    var target = e.target ? e.target.closest('[data-action]') : null;
                    if (!target) return;

                    var action = target.getAttribute('data-action');
                    var arg = target.getAttribute('data-arg');
                    if (action) {
                        if (action === 'clear-session') {
                            try { sessionStorage.removeItem('pioneers_prep_state'); } catch (err) {}
                        } else if (action === 'select-class' && typeof selectClass === 'function') {
                            selectClass(arg);
                        } else if (action === 'select-subject' && typeof selectSubject === 'function') {
                            selectSubject(arg);
                        } else if (action === 'select-notes-class' && typeof selectNotesClass === 'function') {
                            selectNotesClass(arg);
                        } else if (action === 'select-descriptive-class' && typeof selectDescriptiveClass === 'function') {
                            selectDescriptiveClass(arg);
                        } else if (action === 'go-back' && typeof goBack === 'function') {
                            e.preventDefault();
                            goBack();
                        } else if (action === 'go-home' && typeof goHome === 'function') {
                            e.preventDefault();
                            goHome();
                        } else if (action === 'start-quiz' && typeof startQuiz === 'function') {
                            startQuiz();
                        } else if (action === 'submit-quiz' && typeof submitQuiz === 'function') {
                            submitQuiz(false);
                        } else if (action === 'prev-question' && typeof prevQuestion === 'function') {
                            prevQuestion();
                        } else if (action === 'clear-response' && typeof clearResponse === 'function') {
                            clearResponse();
                        } else if (action === 'next-question' && typeof nextQuestion === 'function') {
                            nextQuestion();
                        }
                    }
                }, true);

                window.addEventListener('DOMContentLoaded', function() {
                    var backEventTriggered = false;
                    var screenSlugMap = {
                        'home-dashboard': '',
                        'subject-screen': '/select-subject',
                        'subject-select-screen': '/select-subject',
                        'ix-x-chapter-screen': '/select-chapter',
                        'unit-screen': '/select-unit',
                        'neet-unit-screen': '/select-unit',
                        'chapter-screen': '/select-chapter',
                        'neet-chapter-screen': '/select-chapter',
                        'topic-screen': '/select-topic',
                        'neet-topic-screen': '/select-topic',
                        'user-info-screen': '/candidate-verification',
                        'name-screen': '/candidate-verification',
                        'quiz-screen': '/live-assessment',
                        'result-screen': '/scorecard',
                        'notes-display-screen': '/study-materials',
                        'notes-subject-screen': '/select-subject',
                        'notes-list-screen': '/study-materials',
                        'descriptive-subject-screen': '/select-subject',
                        'descriptive-list-screen': '/question-papers'
                    };

                    function toUrlSlug(str) {
                        return String(str || '')
                            .toLowerCase()
                            .replace(/[^a-z0-9]+/g, '-')
                            .replace(/^-+|-+$/g, '')
                            .slice(0, 80);
                    }

                    function classToUrlSlug(rawClass, route) {
                        var c = String(rawClass || '').trim().toUpperCase();
                        if (!c) return '';
                        if (c === 'IX') return 'class-ix';
                        if (c === 'X') return 'class-x';
                        if (route === '/mock-tests') {
                            if (c === 'XI') return 'neet-xi';
                            if (c === 'XII') return 'neet-xii';
                            if (c === 'WB XI') return 'wb-xi';
                            if (c === 'WB XII') return 'wb-xii';
                            if (c === 'ISC XI') return 'isc-xi';
                            if (c === 'ISC XII') return 'isc-xii';
                            if (c.indexOf('FULL') !== -1) return 'neet-full-length';
                        } else {
                            if (c === 'XI') return 'class-xi';
                            if (c === 'XII') return 'class-xii';
                        }
                        return toUrlSlug(c);
                    }

                    function readPortalContext() {
                        var ctx = { cls: '', sub: '', unit: '', chap: '' };
                        try {
                            if (baseRoute === '/study-notes') {
                                ctx.cls = typeof selectedNotesClass !== 'undefined' ? selectedNotesClass : '';
                                ctx.sub = typeof selectedNotesSubject !== 'undefined' ? selectedNotesSubject : '';
                            } else if (baseRoute === '/descriptive-papers') {
                                ctx.cls = typeof selectedDescriptiveClass !== 'undefined' ? selectedDescriptiveClass : '';
                                ctx.sub = typeof selectedDescriptiveSubject !== 'undefined' ? selectedDescriptiveSubject : '';
                            } else if (baseRoute === '/mock-tests') {
                                ctx.cls = typeof selectedClassName !== 'undefined' ? selectedClassName : '';
                                ctx.sub = typeof selectedSubjectName !== 'undefined' ? selectedSubjectName : '';
                                ctx.unit = typeof selectedNeetUnit !== 'undefined' ? selectedNeetUnit : '';
                                ctx.chap = typeof selectedNeetChapter !== 'undefined' ? selectedNeetChapter : '';
                            }
                        } catch (e) {}
                        return ctx;
                    }

                    function getCleanUrlForScreen(screenId) {
                        if (baseRoute === '/') return '/';
                        if (!screenId || screenId === 'home-dashboard') return baseRoute;

                        var ctx = readPortalContext();
                        var clsSlug = classToUrlSlug(ctx.cls, baseRoute);
                        var subSlug = toUrlSlug(ctx.sub);
                        var unitSlug = toUrlSlug(ctx.unit);
                        var chapSlug = toUrlSlug(ctx.chap);

                        if (baseRoute === '/mock-tests') {
                            if (screenId === 'subject-select-screen') {
                                return clsSlug ? (baseRoute + '/' + clsSlug + '/select-subject') : (baseRoute + '/select-subject');
                            }
                            if (screenId === 'ix-x-chapter-screen') {
                                var isFoundation = (String(ctx.cls || '').trim().toUpperCase() === 'IX' || String(ctx.cls || '').trim().toUpperCase() === 'X');
                                if (clsSlug && isFoundation && subSlug) {
                                    return baseRoute + '/' + clsSlug + '/' + subSlug + '/select-chapter';
                                }
                                return clsSlug ? (baseRoute + '/' + clsSlug + '/select-chapter') : (baseRoute + '/select-chapter');
                            }
                            if (screenId === 'neet-unit-screen') {
                                return clsSlug ? (baseRoute + '/' + clsSlug + '/select-unit') : (baseRoute + '/select-unit');
                            }
                            if (screenId === 'neet-chapter-screen') {
                                if (clsSlug && unitSlug) return baseRoute + '/' + clsSlug + '/' + unitSlug + '/select-chapter';
                                return clsSlug ? (baseRoute + '/' + clsSlug + '/select-chapter') : (baseRoute + '/select-chapter');
                            }
                            if (screenId === 'neet-topic-screen') {
                                if (clsSlug && unitSlug && chapSlug) return baseRoute + '/' + clsSlug + '/' + unitSlug + '/' + chapSlug + '/select-topic';
                                if (clsSlug && chapSlug) return baseRoute + '/' + clsSlug + '/' + chapSlug + '/select-topic';
                                return clsSlug ? (baseRoute + '/' + clsSlug + '/select-topic') : (baseRoute + '/select-topic');
                            }
                        } else if (baseRoute === '/study-notes') {
                            if (screenId === 'notes-subject-screen') {
                                return clsSlug ? (baseRoute + '/' + clsSlug + '/select-subject') : (baseRoute + '/select-subject');
                            }
                            if (screenId === 'notes-list-screen') {
                                if (clsSlug && subSlug) return baseRoute + '/' + clsSlug + '/' + subSlug + '/study-materials';
                                return clsSlug ? (baseRoute + '/' + clsSlug + '/study-materials') : (baseRoute + '/study-materials');
                            }
                        } else if (baseRoute === '/descriptive-papers') {
                            if (screenId === 'descriptive-subject-screen') {
                                return clsSlug ? (baseRoute + '/' + clsSlug + '/select-subject') : (baseRoute + '/select-subject');
                            }
                            if (screenId === 'descriptive-list-screen') {
                                if (clsSlug && subSlug) return baseRoute + '/' + clsSlug + '/' + subSlug + '/question-papers';
                                return clsSlug ? (baseRoute + '/' + clsSlug + '/question-papers') : (baseRoute + '/question-papers');
                            }
                        }

                        if (screenId === 'quiz-screen') {
                            return clsSlug ? (baseRoute + '/' + clsSlug + '/live-assessment') : (baseRoute + '/live-assessment');
                        }
                        if (screenId === 'result-screen') {
                            return clsSlug ? (baseRoute + '/' + clsSlug + '/scorecard') : (baseRoute + '/scorecard');
                        }

                        var slug = screenSlugMap[screenId];
                        if (slug === undefined) {
                            slug = '/' + screenId.replace(/-screen$/i, '');
                        }
                        return baseRoute + slug;
                    }

                    var observer = new MutationObserver(function(mutations) {
                        mutations.forEach(function(m) {
                            var el = m.target;
                            if (el.classList.contains('app-screen') && !el.classList.contains('hidden')) {
                                var introEl = document.querySelector('.page-intro');
                                if (introEl && baseRoute !== '/') {
                                    introEl.style.display = (el.id === 'result-screen' || el.id === 'quiz-screen') ? 'none' : '';
                                }
                                var cleanPath = getCleanUrlForScreen(el.id);
                                if (window.location.pathname === cleanPath) {
                                    history.replaceState({ app: 'pioneers', screen: el.id }, document.title, cleanPath);
                                } else if (backEventTriggered) {
                                    backEventTriggered = false;
                                    history.replaceState({ app: 'pioneers', screen: el.id }, document.title, cleanPath);
                                } else if (el.id !== 'home-dashboard' && el.id !== 'result-screen') {
                                    history.pushState({ app: 'pioneers', screen: el.id }, document.title, cleanPath);
                                } else {
                                    history.replaceState({ app: 'pioneers', screen: el.id }, document.title, cleanPath);
                                }
                            }
                        });
                    });

                    document.querySelectorAll('.app-screen').forEach(function(s) {
                        observer.observe(s, { attributes: true, attributeFilter: ['class'] });
                    });

                    // Normalize shorthand direct URLs without wiping deep sub-routes while async data is still loading on mobile
                    var initialActive = document.querySelector('.app-screen:not(.hidden)');
                    if (initialActive && baseRoute !== '/' && initialActive.id !== 'home-dashboard') {
                        var initCleanPath = getCleanUrlForScreen(initialActive.id);
                        if (initCleanPath && window.location.pathname !== initCleanPath) {
                            history.replaceState({ app: 'pioneers', screen: initialActive.id }, document.title, initCleanPath);
                        }
                    }

                    window.addEventListener('popstate', function() {
                        var activeScreen = document.querySelector('.app-screen:not(.hidden)');
                        if (activeScreen && (activeScreen.id === 'quiz-screen' || activeScreen.id === 'result-screen')) {
                            history.pushState({ app: 'pioneers', screen: activeScreen.id }, document.title, getCleanUrlForScreen(activeScreen.id));
                            alert("Please use the 'Submit Quiz' button to exit.");
                            return;
                        }
                        if (typeof window.__ppHandleUrlNavigation === 'function') {
                            backEventTriggered = true;
                            window.__ppHandleUrlNavigation();
                            return;
                        }
                        if (activeScreen && activeScreen.id !== 'home-dashboard') {
                            var backBtn = activeScreen.querySelector('.back-btn');
                            if (backBtn) {
                                backEventTriggered = true;
                                backBtn.click();
                            }
                        }
                    });

                    document.addEventListener('click', function(e) {
                        if (e.target && e.target.classList && e.target.classList.contains('back-btn')) {
                            backEventTriggered = true;
                        }
                    }, true);
                });

                // ============================================================
                // UNIVERSAL STANDALONE APP INSTALLER (APK + WEBAPK + CHROME INTENT)
                // ============================================================
                (function initPwaDownloadButton() {
                    var deferredPrompt = null;
                    var apkAvailable = null;

                    function isRunningStandalone() {
                        return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
                               window.navigator.standalone === true ||
                               (document.referrer && document.referrer.indexOf('android-app://') === 0);
                    }

                    function isAndroid() {
                        return /Android/i.test(navigator.userAgent || '');
                    }

                    function isAndroidNonChrome() {
                        var ua = navigator.userAgent || '';
                        if (!/Android/i.test(ua)) return false;
                        var altTokens = ['EdgA', 'Firefox', 'OPR', 'Opera', 'MiuiBrowser', 'HeyTapBrowser', 'VivoBrowser', 'UCBrowser', 'Brave', 'wv', 'FBAN', 'FBAV', 'Instagram', 'WhatsApp', 'SamsungBrowser'];
                        for (var i = 0; i < altTokens.length; i++) {
                            if (ua.indexOf(altTokens[i]) !== -1) return true;
                        }
                        return ua.indexOf('Chrome/') === -1;
                    }

                    async function checkApkAvailability() {
                        if (apkAvailable !== null) return apkAvailable;
                        try {
                            var res = await fetch('/download/pioneers-prep.apk', { method: 'HEAD', cache: 'no-store' });
                            apkAvailable = res.ok;
                        } catch (e) {
                            apkAvailable = false;
                        }
                        return apkAvailable;
                    }

                    function openInAndroidChromeForInstall() {
                        var hostAndPath = window.location.host + '/?install_app=1';
                        var fallback = encodeURIComponent(window.location.origin + '/?install_app=1');
                        window.location.href = 'intent://' + hostAndPath + '#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=' + fallback + ';end';
                    }

                    function updateInstallButtonVisibility() {
                        var btn = document.getElementById('pwa-download-btn');
                        if (!btn) return;
                        if (isRunningStandalone()) {
                            btn.style.display = 'none';
                        }
                    }

                    if ('serviceWorker' in navigator) {
                        window.addEventListener('load', function() {
                            navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' })
                                .then(function(reg) { reg.update(); })
                                .catch(function() {});
                        });
                    }

                    window.addEventListener('beforeinstallprompt', function(e) {
                        e.preventDefault();
                        deferredPrompt = e;
                        updateInstallButtonVisibility();
                        try {
                            var sp = new URLSearchParams(window.location.search);
                            if (sp.get('install_app') === '1') {
                                sp.delete('install_app');
                                var q = sp.toString();
                                history.replaceState(null, document.title, window.location.pathname + (q ? '?' + q : ''));
                                showAndroidUniversalModal(false, true);
                            }
                        } catch (err) {}
                    });

                    window.addEventListener('appinstalled', function() {
                        deferredPrompt = null;
                        var btn = document.getElementById('pwa-download-btn');
                        if (btn) btn.style.display = 'none';
                        var modal = document.getElementById('pwa-install-helper-modal');
                        if (modal) modal.remove();
                    });

                    function showAndroidUniversalModal(hasApk, hasNativePrompt) {
                        var existing = document.getElementById('pwa-install-helper-modal');
                        if (existing) existing.remove();

                        var overlay = document.createElement('div');
                        overlay.id = 'pwa-install-helper-modal';
                        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,0.72);z-index:2147483645;display:flex;align-items:center;justify-content:center;padding:16px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;';

                        var card = document.createElement('div');
                        card.style.cssText = 'background:#ffffff;max-width:400px;width:100%;border-radius:14px;padding:22px;box-shadow:0 20px 35px rgba(0,0,0,0.28);text-align:center;';

                        var img = document.createElement('img');
                        img.src = '/favicon.png?v=${APP_VERSION}';
                        img.alt = 'Pioneers Prep';
                        img.style.cssText = 'width:56px;height:56px;border-radius:12px;margin-bottom:10px;object-fit:contain;';

                        var title = document.createElement('h3');
                        title.style.cssText = 'margin:0 0 6px 0;color:#0f172a;font-size:18px;font-weight:800;';
                        title.textContent = 'Install Pioneers Prep App';

                        var desc = document.createElement('p');
                        desc.style.cssText = 'margin:0 0 14px 0;color:#475569;font-size:13.5px;line-height:1.5;';
                        desc.textContent = hasApk
                            ? 'Download the standalone Android app (.apk) directly from this browser — installs to your main App Drawer with no browser badge.'
                            : 'This browser only creates a shortcut. Open in Google Chrome to install the standalone Pioneers Prep app into your App Drawer.';

                        card.appendChild(img);
                        card.appendChild(title);
                        card.appendChild(desc);

                        if (hasNativePrompt && deferredPrompt) {
                            var nativeBtn = document.createElement('button');
                            nativeBtn.type = 'button';
                            nativeBtn.style.cssText = 'width:100%;padding:12px;margin-bottom:8px;background:#059669;color:#ffffff;border:none;border-radius:9px;font-weight:700;font-size:14.5px;cursor:pointer;';
                            nativeBtn.textContent = '📲 Install Standalone App Now';
                            nativeBtn.addEventListener('click', async function() {
                                if (!deferredPrompt) return;
                                try {
                                    deferredPrompt.prompt();
                                    var choice = await deferredPrompt.userChoice;
                                    if (choice && choice.outcome === 'accepted') overlay.remove();
                                } catch (e) {}
                                deferredPrompt = null;
                            });
                            card.appendChild(nativeBtn);
                        }

                        if (hasApk) {
                            var apkLink = document.createElement('a');
                            apkLink.href = '/download/pioneers-prep.apk';
                            apkLink.setAttribute('download', 'PioneersPrep.apk');
                            apkLink.style.cssText = 'display:block;width:100%;box-sizing:border-box;padding:12px;margin-bottom:8px;background:#059669;color:#ffffff;text-decoration:none;border-radius:9px;font-weight:700;font-size:14.5px;box-shadow:0 4px 10px rgba(5,150,105,0.25);';
                            apkLink.textContent = '⬇️ Download Android App (.apk)';

                            var note = document.createElement('p');
                            note.style.cssText = 'margin:4px 0 10px 0;color:#64748b;font-size:12px;line-height:1.45;';
                            note.textContent = 'After download finishes, tap the file and choose Install (allow "Install unknown apps" for this browser if prompted).';

                            card.appendChild(apkLink);
                            card.appendChild(note);
                        }

                        if (isAndroidNonChrome()) {
                            var chromeBtn = document.createElement('button');
                            chromeBtn.type = 'button';
                            chromeBtn.style.cssText = 'width:100%;padding:11px;margin-bottom:8px;background:#2563eb;color:#ffffff;border:none;border-radius:9px;font-weight:700;font-size:14px;cursor:pointer;';
                            chromeBtn.textContent = hasApk ? 'Or Open in Chrome (No Sideloading)' : '🚀 Open in Chrome to Install App';
                            chromeBtn.addEventListener('click', openInAndroidChromeForInstall);
                            card.appendChild(chromeBtn);
                        }

                        var closeBtn = document.createElement('button');
                        closeBtn.id = 'pwa-modal-close-btn';
                        closeBtn.type = 'button';
                        closeBtn.style.cssText = 'width:100%;padding:9px;background:#e2e8f0;color:#334155;border:none;border-radius:8px;font-weight:700;font-size:13.5px;cursor:pointer;';
                        closeBtn.textContent = 'Close';
                        card.appendChild(closeBtn);

                        overlay.appendChild(card);
                        document.body.appendChild(overlay);
                        overlay.addEventListener('click', function(ev) {
                            if (ev.target === overlay || ev.target.id === 'pwa-modal-close-btn') {
                                overlay.remove();
                            }
                        });
                    }

                    function showInstantInstallGuide() {
                        var existing = document.getElementById('pwa-install-helper-modal');
                        if (existing) existing.remove();

                        var ua = navigator.userAgent || '';
                        var isIos = /iphone|ipad|ipod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
                        var isIosInApp = isIos && /WhatsApp|FBAN|FBAV|Instagram|Line\/|Telegram/i.test(ua);
                        var isIosThirdParty = isIos && /CriOS|EdgiOS|FxiOS/i.test(ua);
                        var stepsHtml = isIos
                            ? (isIosInApp
                                ? '<ol style="text-align:left;color:#334155;font-size:14px;line-height:1.7;margin:12px 0;padding-left:20px;">' +
                                    '<li>Tap the <strong>Safari (🧭)</strong> or <strong>⋯</strong> button to open this page in Safari first.</li>' +
                                    '<li>In Safari, tap <strong>Share (⬆️)</strong> (or <strong>⋯ → Share</strong>).</li>' +
                                    '<li>Scroll down, tap <strong>"Add to Home Screen"</strong>, keep <strong>Open as Web App</strong> ON, and tap <strong>Add</strong>.</li>' +
                                  '</ol>'
                                : (isIosThirdParty
                                    ? '<ol style="text-align:left;color:#334155;font-size:14px;line-height:1.7;margin:12px 0;padding-left:20px;">' +
                                        '<li>Tap the <strong>Share (⬆️)</strong> button next to the address bar (or in the bottom bar).</li>' +
                                        '<li>Scroll down and tap <strong>"Add to Home Screen"</strong>.</li>' +
                                        '<li>Leave <strong>Open as Web App</strong> turned ON and tap <strong>Add</strong>.</li>' +
                                      '</ol>'
                                    : '<ol style="text-align:left;color:#334155;font-size:14px;line-height:1.7;margin:12px 0;padding-left:20px;">' +
                                        '<li>Tap the <strong>Share (⬆️)</strong> button (on newer iOS, tap <strong>⋯ / Page Menu</strong> next to the address bar, then <strong>Share</strong>).</li>' +
                                        '<li>Scroll down and tap <strong>"Add to Home Screen"</strong>.</li>' +
                                        '<li>Leave <strong>Open as Web App</strong> turned ON and tap <strong>Add</strong>.</li>' +
                                      '</ol>'))
                            : '<ol style="text-align:left;color:#334155;font-size:14px;line-height:1.7;margin:12px 0;padding-left:20px;">' +
                                '<li>Tap the browser menu icon (<strong>⋮</strong> or <strong>⋯</strong>) in the corner of your screen (or the install icon in the address bar).</li>' +
                                '<li>Select <strong>"Install app"</strong> (not "Create shortcut").</li>' +
                                '<li>Tap <strong>Install</strong> to add Pioneers Prep to your App Drawer.</li>' +
                              '</ol>';

                        var overlay = document.createElement('div');
                        overlay.id = 'pwa-install-helper-modal';
                        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,0.65);z-index:2147483645;display:flex;align-items:center;justify-content:center;padding:16px;font-family:sans-serif;';
                        overlay.innerHTML =
                            '<div style="background:#ffffff;max-width:400px;width:100%;border-radius:12px;padding:22px;box-shadow:0 20px 35px rgba(0,0,0,0.25);text-align:center;">' +
                                '<img src="/favicon.png?v=${APP_VERSION}" alt="Pioneers Prep" style="width:56px;height:56px;border-radius:12px;margin-bottom:10px;object-fit:contain;">' +
                                '<h3 style="margin:0 0 6px 0;color:#1e293b;font-size:18px;">Install Pioneers Prep App</h3>' +
                                '<p style="margin:0 0 10px 0;color:#64748b;font-size:13px;">Install the official app for full-screen mock tests and live classes:</p>' +
                                stepsHtml +
                                '<button id="pwa-modal-close-btn" type="button" style="margin-top:10px;width:100%;padding:10px;background:#2563eb;color:#ffffff;border:none;border-radius:8px;font-weight:bold;font-size:14px;cursor:pointer;">Got It</button>' +
                            '</div>';

                        document.body.appendChild(overlay);
                        overlay.addEventListener('click', function(ev) {
                            if (ev.target === overlay || ev.target.id === 'pwa-modal-close-btn') {
                                overlay.remove();
                            }
                        });
                    }

                    document.addEventListener('click', async function(e) {
                        var btn = e.target ? e.target.closest('#pwa-download-btn') : null;
                        if (!btn) return;
                        e.preventDefault();

                        // On Android non-Chrome browsers (Edge, Firefox, WhatsApp, etc.), never rely on shortcut prompt
                        if (isAndroidNonChrome()) {
                            var hasApk = await checkApkAvailability();
                            showAndroidUniversalModal(hasApk, false);
                            return;
                        }

                        if (deferredPrompt) {
                            try {
                                deferredPrompt.prompt();
                                var choice = await deferredPrompt.userChoice;
                                if (choice && choice.outcome === 'accepted') {
                                    btn.style.display = 'none';
                                }
                            } catch (err) {}
                            deferredPrompt = null;
                            return;
                        }

                        if (isAndroid()) {
                            var androidHasApk = await checkApkAvailability();
                            if (androidHasApk) {
                                showAndroidUniversalModal(true, false);
                                return;
                            }
                        }

                        showInstantInstallGuide();
                    });

                    document.addEventListener('DOMContentLoaded', updateInstallButtonVisibility);
                    updateInstallButtonVisibility();
                })();

                // ============================================================
                // UNIFIED NAME + EMAIL + PHONE -> EMAIL OTP SIGN-IN & UNIQUE STUDENT ID
                // ============================================================
                (function initUniversalOtpSignIn() {
                    var resendTimer = null;

                    function isUserSignedIn() {
                        return Boolean(window.__PP_USER && window.__PP_USER.authenticated);
                    }

                    function formatDisplayName(fn, ln) {
                        var f = String(fn || '').trim();
                        var l = String(ln || '').trim();
                        if (!l || l === '.') return f.toUpperCase();
                        return (f + ' ' + l).trim().toUpperCase();
                    }

                    function formatAvatarInitials(fn, ln) {
                        var f = String(fn || 'S').trim();
                        var l = String(ln || '').trim();
                        if (!l || l === '.') return f.slice(0, 2).toUpperCase();
                        return (f.charAt(0) + l.charAt(0)).toUpperCase();
                    }

                    function syncNavAuthBadge() {
                        var signinBtn = document.getElementById('nav-signin-btn');
                        var badge = document.getElementById('nav-profile-badge');
                        var avatar = document.getElementById('nav-avatar');
                        var nameEl = document.getElementById('nav-name');
                        var sidEl = document.getElementById('nav-student-id');
                        if (isUserSignedIn()) {
                            var fn = (window.__PP_USER.firstName || 'S').trim();
                            var ln = (window.__PP_USER.lastName || '').trim();
                            var sid = (window.__PP_USER.studentId || localStorage.getItem('pp_student_id') || '').trim();
                            if (signinBtn) signinBtn.style.display = 'none';
                            if (badge) badge.style.display = 'flex';
                            if (avatar) avatar.textContent = formatAvatarInitials(fn, ln);
                            if (nameEl) nameEl.textContent = formatDisplayName(fn, ln);
                            if (sidEl) {
                                sidEl.textContent = sid ? ('ID: ' + sid) : '';
                                sidEl.style.display = sid ? 'inline-block' : 'none';
                            }
                        } else {
                            if (signinBtn) signinBtn.style.display = 'block';
                            if (badge) badge.style.display = 'none';
                        }
                    }

                    function stopResendCountdown() {
                        if (resendTimer) {
                            clearInterval(resendTimer);
                            resendTimer = null;
                        }
                    }

                    function completePortalLogin(data) {
                        stopResendCountdown();
                        if (!data || !data.success) {
                            var statusEl = document.getElementById('pp-otp-auth-status');
                            if (statusEl) {
                                statusEl.style.color = '#dc2626';
                                statusEl.textContent = (data && data.error) ? data.error : 'Sign-In failed. Please try again.';
                            } else {
                                alert((data && data.error) ? data.error : 'Sign-In failed. Please try again.');
                            }
                            return;
                        }

                        var allottedId = String(data.studentId || '').trim();
                        window.__PP_USER = {
                            authenticated: true,
                            firstName: data.firstName || '',
                            lastName: data.lastName || '',
                            email: data.email || '',
                            studentId: allottedId
                        };
                        localStorage.removeItem('pp_id_token');
                        localStorage.removeItem('pp_auth_provider');
                        localStorage.setItem('pp_fname', data.firstName || '');
                        localStorage.setItem('pp_lname', data.lastName || '');
                        localStorage.setItem('pp_email', data.email || '');
                        if (allottedId) localStorage.setItem('pp_student_id', allottedId);
                        sessionStorage.removeItem('force_login_open');
                        sessionStorage.removeItem('pp_open_google_auth');

                        var statusOk = document.getElementById('pp-otp-auth-status');
                        if (statusOk) {
                            statusOk.style.color = '#059669';
                            statusOk.textContent = allottedId
                                ? ('Signed in! Your Student ID: ' + allottedId)
                                : 'Signed in successfully!';
                        }

                        var savedTarget = sessionStorage.getItem('pp_post_login_redirect') || '';
                        sessionStorage.removeItem('pp_post_login_redirect');
                        try {
                            var rawLsTarget = localStorage.getItem('pp_post_login_redirect_v2');
                            localStorage.removeItem('pp_post_login_redirect_v2');
                            if (!savedTarget && rawLsTarget) {
                                var parsedLs = JSON.parse(rawLsTarget);
                                if (parsedLs && parsedLs.url && (Date.now() - Number(parsedLs.ts || 0)) < 5 * 60 * 1000) {
                                    savedTarget = String(parsedLs.url);
                                }
                            }
                        } catch (e) {}

                        var currentFull = window.location.pathname + window.location.search;
                        setTimeout(function() {
                            var modal = document.getElementById('pp-universal-auth-modal');
                            if (modal) modal.remove();
                            if (savedTarget && savedTarget.indexOf('/') === 0 && savedTarget.indexOf('//') !== 0 && savedTarget !== currentFull) {
                                window.location.replace(savedTarget);
                            } else {
                                window.location.reload();
                            }
                        }, 900);
                    }

                    function killLegacyOtpModal() {
                        var knownModals = document.querySelectorAll('.modal, #auth-modal, #login-modal, #otp-modal, #sso-modal');
                        for (var i = 0; i < knownModals.length; i++) {
                            if (knownModals[i].id !== 'pp-universal-auth-modal') {
                                knownModals[i].remove();
                            }
                        }
                    }

                    function openUniversalSignInModal() {
                        killLegacyOtpModal();

                        if (isUserSignedIn()) {
                            sessionStorage.removeItem('pp_open_google_auth');
                            sessionStorage.removeItem('force_login_open');
                            var existingModal = document.getElementById('pp-universal-auth-modal');
                            if (existingModal) existingModal.remove();
                            return;
                        }

                        if (document.getElementById('pp-universal-auth-modal')) return;

                        var overlay = document.createElement('div');
                        overlay.id = 'pp-universal-auth-modal';
                        overlay.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,0.75);z-index:2147483646;display:flex;align-items:center;justify-content:center;padding:16px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;backdrop-filter:blur(3px);';

                        var card = document.createElement('div');
                        card.style.cssText = 'background:#ffffff;max-width:420px;width:100%;border-radius:16px;padding:26px 22px;box-shadow:0 25px 50px rgba(0,0,0,0.35);text-align:center;position:relative;border:1px solid #e2e8f0;';

                        var closeBtn = document.createElement('button');
                        closeBtn.id = 'pp-auth-close-btn';
                        closeBtn.type = 'button';
                        closeBtn.setAttribute('aria-label', 'Close');
                        closeBtn.style.cssText = 'position:absolute;top:12px;right:14px;background:#f1f5f9;border:none;width:32px;height:32px;min-width:0;padding:0;display:flex;align-items:center;justify-content:center;border-radius:50%;font-size:16px;font-weight:bold;color:#475569;cursor:pointer;line-height:1;';
                        closeBtn.textContent = '✕';

                        var logoImg = document.createElement('img');
                        logoImg.src = '/favicon.png?v=${APP_VERSION}';
                        logoImg.alt = 'Pioneers Prep';
                        logoImg.style.cssText = 'width:50px;height:50px;border-radius:12px;margin-bottom:8px;object-fit:contain;';

                        var heading = document.createElement('h3');
                        heading.style.cssText = 'margin:0 0 6px 0;color:#0f172a;font-size:20px;font-weight:800;';
                        heading.textContent = 'Sign in to Pioneers Prep';

                        var subtitle = document.createElement('p');
                        subtitle.style.cssText = 'margin:0 0 14px 0;color:#475569;font-size:13px;line-height:1.45;';
                        subtitle.textContent = 'Enter your details below to receive a 6-digit verification OTP on your email.';

                        var form = document.createElement('form');
                        form.id = 'pp-otp-signin-form';
                        form.noValidate = true;
                        form.style.cssText = 'text-align:left;background:#f8fafc;padding:15px;border-radius:12px;border:1px solid #cbd5e1;';

                        function makeFieldLabel(text) {
                            var lbl = document.createElement('label');
                            lbl.style.cssText = 'display:block;font-size:11.5px;font-weight:700;color:#334155;margin:0 0 4px 2px;text-transform:uppercase;letter-spacing:0.3px;';
                            lbl.textContent = text;
                            return lbl;
                        }

                        var inputBaseCss = 'width:100%;padding:10px 12px;border:1px solid #94a3b8;border-radius:8px;font-size:14.5px;box-sizing:border-box;margin-bottom:10px;background:#ffffff;color:#0f172a;';

                        // 1. Full Name (Forced default UPPERCASE)
                        var nameLabel = makeFieldLabel('Full Name');
                        var nameInp = document.createElement('input');
                        nameInp.id = 'pp-signin-name';
                        nameInp.type = 'text';
                        nameInp.autocomplete = 'name';
                        nameInp.autocapitalize = 'characters';
                        nameInp.spellcheck = false;
                        nameInp.maxLength = 80;
                        nameInp.placeholder = 'FULL NAME';
                        nameInp.style.cssText = inputBaseCss + 'text-transform:uppercase;font-weight:600;';
                        nameInp.addEventListener('input', function() {
                            var start = this.selectionStart;
                            var end = this.selectionEnd;
                            var upper = this.value.toUpperCase();
                            if (this.value !== upper) {
                                this.value = upper;
                                try { this.setSelectionRange(start, end); } catch (e) {}
                            }
                        });

                        // 2. Email Address (Forced default lowercase)
                        var emailLabel = makeFieldLabel('Email Address');
                        var emailInp = document.createElement('input');
                        emailInp.id = 'pp-signin-email';
                        emailInp.type = 'email';
                        emailInp.autocomplete = 'email';
                        emailInp.inputMode = 'email';
                        emailInp.autocapitalize = 'none';
                        emailInp.setAttribute('autocorrect', 'off');
                        emailInp.spellcheck = false;
                        emailInp.maxLength = 120;
                        emailInp.placeholder = 'student@gmail.com';
                        emailInp.style.cssText = inputBaseCss + 'text-transform:lowercase;';
                        emailInp.addEventListener('input', function() {
                            var start = this.selectionStart;
                            var end = this.selectionEnd;
                            var lower = this.value.toLowerCase();
                            if (this.value !== lower) {
                                this.value = lower;
                                try { this.setSelectionRange(start, end); } catch (e) {}
                            }
                        });

                        // 3. Phone Number (+91 10-digit)
                        var phoneLabel = makeFieldLabel('Phone Number');
                        var phoneWrap = document.createElement('div');
                        phoneWrap.style.cssText = 'display:flex;align-items:center;border:1px solid #94a3b8;border-radius:8px;background:#ffffff;margin-bottom:10px;overflow:hidden;';

                        var phonePrefix = document.createElement('span');
                        phonePrefix.style.cssText = 'padding:10px 10px;background:#e2e8f0;color:#1e293b;font-weight:700;font-size:14px;border-right:1px solid #cbd5e1;user-select:none;';
                        phonePrefix.textContent = '+91';

                        var phoneInp = document.createElement('input');
                        phoneInp.id = 'pp-signin-phone';
                        phoneInp.type = 'tel';
                        phoneInp.autocomplete = 'tel-national';
                        phoneInp.inputMode = 'numeric';
                        phoneInp.maxLength = 10;
                        phoneInp.placeholder = '10-digit mobile number';
                        phoneInp.style.cssText = 'flex:1;padding:10px 12px;border:none;outline:none;font-size:14.5px;background:#ffffff;color:#0f172a;letter-spacing:0.5px;';
                        phoneInp.addEventListener('input', function() {
                            var digits = this.value.replace(/\\D/g, '');
                            if (digits.length === 12 && digits.indexOf('91') === 0) digits = digits.slice(2);
                            else if (digits.length === 11 && digits.indexOf('0') === 0) digits = digits.slice(1);
                            this.value = digits.slice(0, 10);
                        });
                        phoneWrap.appendChild(phonePrefix);
                        phoneWrap.appendChild(phoneInp);

                        // 4. OTP Step Box (Revealed after Email OTP is sent)
                        var otpBox = document.createElement('div');
                        otpBox.id = 'pp-otp-verify-box';
                        otpBox.style.cssText = 'display:none;margin-top:4px;padding-top:10px;border-top:1px dashed #cbd5e1;';

                        var otpLabel = makeFieldLabel('Enter 6-Digit Email OTP');
                        var codeInp = document.createElement('input');
                        codeInp.id = 'pp-signin-otp';
                        codeInp.type = 'text';
                        codeInp.autocomplete = 'one-time-code';
                        codeInp.inputMode = 'numeric';
                        codeInp.maxLength = 6;
                        codeInp.placeholder = '● ● ● ● ● ●';
                        codeInp.style.cssText = 'width:100%;padding:11px 12px;border:2px solid #2563eb;border-radius:8px;font-size:18px;font-weight:800;text-align:center;letter-spacing:6px;box-sizing:border-box;margin-bottom:8px;background:#ffffff;color:#0f172a;';
                        codeInp.addEventListener('input', function() {
                            this.value = this.value.replace(/\\D/g, '').slice(0, 6);
                        });

                        var otpHelperRow = document.createElement('div');
                        otpHelperRow.style.cssText = 'display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;font-size:12px;';

                        var editDetailsBtn = document.createElement('button');
                        editDetailsBtn.type = 'button';
                        editDetailsBtn.style.cssText = 'background:none;border:none;color:#475569;text-decoration:underline;cursor:pointer;padding:0;font-size:12px;font-weight:600;';
                        editDetailsBtn.textContent = 'Edit details';

                        var resendBtn = document.createElement('button');
                        resendBtn.type = 'button';
                        resendBtn.disabled = true;
                        resendBtn.style.cssText = 'background:none;border:none;color:#2563eb;cursor:pointer;padding:0;font-size:12px;font-weight:700;opacity:0.6;';
                        resendBtn.textContent = 'Resend OTP (60s)';

                        otpHelperRow.appendChild(editDetailsBtn);
                        otpHelperRow.appendChild(resendBtn);
                        otpBox.appendChild(otpLabel);
                        otpBox.appendChild(codeInp);
                        otpBox.appendChild(otpHelperRow);

                        // Submit Button
                        var submitBtn = document.createElement('button');
                        submitBtn.id = 'pp-otp-submit-btn';
                        submitBtn.type = 'submit';
                        submitBtn.style.cssText = 'width:100%;padding:12px 14px;background:#2563eb;color:#ffffff;border:none;border-radius:9px;font-weight:700;font-size:15px;cursor:pointer;box-shadow:0 4px 10px rgba(37,99,235,0.25);';
                        submitBtn.textContent = 'Sign In';

                        var statusEl = document.createElement('div');
                        statusEl.id = 'pp-otp-auth-status';
                        statusEl.style.cssText = 'margin-top:10px;font-size:12.5px;font-weight:600;color:#2563eb;min-height:18px;line-height:1.4;';

                        form.appendChild(nameLabel);
                        form.appendChild(nameInp);
                        form.appendChild(emailLabel);
                        form.appendChild(emailInp);
                        form.appendChild(phoneLabel);
                        form.appendChild(phoneWrap);
                        form.appendChild(otpBox);
                        form.appendChild(submitBtn);

                        card.appendChild(closeBtn);
                        card.appendChild(logoImg);
                        card.appendChild(heading);
                        card.appendChild(subtitle);
                        card.appendChild(form);
                        card.appendChild(statusEl);
                        overlay.appendChild(card);
                        document.body.appendChild(overlay);

                        var step = 'send';

                        function setStatus(msg, color) {
                            statusEl.style.color = color || '#2563eb';
                            statusEl.textContent = msg;
                        }

                        function startResendCountdown(seconds) {
                            stopResendCountdown();
                            var left = Number(seconds) || 60;
                            resendBtn.disabled = true;
                            resendBtn.style.opacity = '0.6';
                            resendBtn.textContent = 'Resend OTP (' + left + 's)';
                            resendTimer = setInterval(function() {
                                left--;
                                if (left <= 0) {
                                    stopResendCountdown();
                                    resendBtn.disabled = false;
                                    resendBtn.style.opacity = '1';
                                    resendBtn.textContent = 'Resend OTP';
                                } else {
                                    resendBtn.textContent = 'Resend OTP (' + left + 's)';
                                }
                            }, 1000);
                        }

                        function sendOtpRequest() {
                            var fullNameVal = (nameInp.value || '').trim().replace(/\\s+/g, ' ').toUpperCase();
                            var emailVal = (emailInp.value || '').trim().toLowerCase();
                            var phoneVal = (phoneInp.value || '').replace(/\\D/g, '');

                            nameInp.value = fullNameVal;
                            emailInp.value = emailVal;
                            phoneInp.value = phoneVal;

                            if (fullNameVal.length < 2 || !/^[A-Z][A-Z\\s.]{1,79}$/.test(fullNameVal)) {
                                setStatus('Please enter your full name (letters only).', '#dc2626');
                                nameInp.focus();
                                return;
                            }
                            if (!emailVal || emailVal.indexOf('@') === -1 || emailVal.indexOf('.') === -1) {
                                setStatus('Please enter a valid email address.', '#dc2626');
                                emailInp.focus();
                                return;
                            }
                            if (!/^[6-9]\\d{9}$/.test(phoneVal)) {
                                setStatus('Please enter a valid 10-digit Indian mobile number.', '#dc2626');
                                phoneInp.focus();
                                return;
                            }

                            submitBtn.disabled = true;
                            resendBtn.disabled = true;
                            submitBtn.textContent = 'Sending OTP to Email...';
                            setStatus('Sending 6-digit verification code to ' + emailVal + '...', '#2563eb');

                            fetch('/api/auth/otp/send', {
                                method: 'POST',
                                credentials: 'same-origin',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({
                                    fullName: fullNameVal,
                                    email: emailVal,
                                    phone: '+91' + phoneVal
                                })
                            })
                            .then(function(r) { return r.json(); })
                            .then(function(d) {
                                submitBtn.disabled = false;
                                if (!d || !d.success) {
                                    submitBtn.textContent = step === 'verify' ? 'Verify OTP & Sign In' : 'Sign In';
                                    setStatus((d && d.error) ? d.error : 'Could not send OTP. Please try again.', '#dc2626');
                                    if (step === 'verify') {
                                        resendBtn.disabled = false;
                                        resendBtn.style.opacity = '1';
                                    }
                                    return;
                                }
                                step = 'verify';
                                nameInp.readOnly = true;
                                emailInp.readOnly = true;
                                phoneInp.readOnly = true;
                                nameInp.style.background = '#f1f5f9';
                                emailInp.style.background = '#f1f5f9';
                                phoneInp.style.background = '#f1f5f9';
                                otpBox.style.display = 'block';
                                submitBtn.style.background = '#059669';
                                submitBtn.textContent = 'Verify OTP & Sign In';
                                setStatus('6-digit OTP sent to ' + emailVal + '. Check your Inbox or Spam folder.', '#059669');
                                startResendCountdown(d.cooldownSec || 60);
                                codeInp.value = '';
                                codeInp.focus();
                            })
                            .catch(function() {
                                submitBtn.disabled = false;
                                submitBtn.textContent = step === 'verify' ? 'Verify OTP & Sign In' : 'Sign In';
                                setStatus('Network error sending OTP. Please try again.', '#dc2626');
                            });
                        }

                        function verifyOtpRequest() {
                            var emailVal = (emailInp.value || '').trim().toLowerCase();
                            var phoneVal = (phoneInp.value || '').replace(/\\D/g, '');
                            var codeVal = (codeInp.value || '').replace(/\\D/g, '');

                            if (codeVal.length !== 6) {
                                setStatus('Please enter the 6-digit OTP sent to your email.', '#dc2626');
                                codeInp.focus();
                                return;
                            }

                            submitBtn.disabled = true;
                            submitBtn.textContent = 'Verifying OTP...';
                            setStatus('Verifying your OTP and generating Student ID...', '#2563eb');

                            fetch('/api/auth/otp/verify', {
                                method: 'POST',
                                credentials: 'same-origin',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({
                                    email: emailVal,
                                    phone: '+91' + phoneVal,
                                    code: codeVal
                                })
                            })
                            .then(function(r) { return r.json(); })
                            .then(function(d) {
                                if (!d || !d.success) {
                                    submitBtn.disabled = false;
                                    submitBtn.textContent = 'Verify OTP & Sign In';
                                    setStatus((d && d.error) ? d.error : 'Invalid or expired OTP.', '#dc2626');
                                    return;
                                }
                                completePortalLogin(d);
                            })
                            .catch(function() {
                                submitBtn.disabled = false;
                                submitBtn.textContent = 'Verify OTP & Sign In';
                                setStatus('Network error verifying OTP. Please try again.', '#dc2626');
                            });
                        }

                        form.addEventListener('submit', function(ev) {
                            ev.preventDefault();
                            if (step === 'send') sendOtpRequest();
                            else verifyOtpRequest();
                        });

                        editDetailsBtn.addEventListener('click', function() {
                            stopResendCountdown();
                            step = 'send';
                            nameInp.readOnly = false;
                            emailInp.readOnly = false;
                            phoneInp.readOnly = false;
                            nameInp.style.background = '#ffffff';
                            emailInp.style.background = '#ffffff';
                            phoneInp.style.background = '#ffffff';
                            otpBox.style.display = 'none';
                            submitBtn.style.background = '#2563eb';
                            submitBtn.textContent = 'Sign In';
                            setStatus('', '#2563eb');
                            nameInp.focus();
                        });

                        resendBtn.addEventListener('click', function() {
                            if (resendBtn.disabled) return;
                            sendOtpRequest();
                        });

                        overlay.addEventListener('click', function(ev) {
                            if (ev.target === overlay || ev.target.id === 'pp-auth-close-btn') {
                                stopResendCountdown();
                                overlay.remove();
                            }
                        });

                        setTimeout(function() { nameInp.focus(); }, 60);
                    }

                    document.addEventListener('click', function(e) {
                        var logoutBtn = e.target ? e.target.closest('#nav-logout-btn') : null;
                        if (logoutBtn) {
                            e.preventDefault();
                            e.stopPropagation();
                            e.stopImmediatePropagation();
                            window.__PP_USER = { authenticated: false, firstName: '', lastName: '', email: '', studentId: '' };
                            localStorage.removeItem('pp_auth_provider');
                            localStorage.removeItem('pp_id_token');
                            localStorage.removeItem('pp_fname');
                            localStorage.removeItem('pp_lname');
                            localStorage.removeItem('pp_email');
                            localStorage.removeItem('pp_student_id');
                            sessionStorage.clear();
                            fetch('/api/logout', { method: 'POST', credentials: 'same-origin' }).finally(function() {
                                window.location.replace('/');
                            });
                            return;
                        }

                        var signInBtn = e.target ? e.target.closest('#nav-signin-btn') : null;
                        if (signInBtn) {
                            e.preventDefault();
                            e.stopPropagation();
                            e.stopImmediatePropagation();
                            openUniversalSignInModal();
                            return;
                        }

                        if (!isUserSignedIn() && baseRoute !== '/admin-live') {
                            var clickedInsideAuth = e.target ? e.target.closest('#pp-universal-auth-modal, #pwa-download-btn, #pwa-install-helper-modal, .footer-contact, .footer-links') : null;
                            if (clickedInsideAuth) return;

                            var portalLink = e.target ? e.target.closest('a[href*="/mock-tests"], a[href*="/study-notes"], a[href*="/descriptive"], a[href*="/live-room"], .card, [data-action^="select-"]') : null;
                            if (portalLink) {
                                e.preventDefault();
                                e.stopPropagation();
                                e.stopImmediatePropagation();
                                var href = portalLink.getAttribute('href');
                                if (href && href.indexOf('/') === 0) {
                                    sessionStorage.setItem('pp_post_login_redirect', href);
                                }
                                openUniversalSignInModal();
                            }
                        }
                    }, true);

                    window.addEventListener('DOMContentLoaded', function() {
                        killLegacyOtpModal();
                        syncNavAuthBadge();

                        if (isUserSignedIn()) {
                            sessionStorage.removeItem('pp_open_google_auth');
                            sessionStorage.removeItem('force_login_open');
                            return;
                        }

                        if (sessionStorage.getItem('pp_open_google_auth') === 'true' || sessionStorage.getItem('force_login_open') === 'true') {
                            sessionStorage.removeItem('pp_open_google_auth');
                            sessionStorage.removeItem('force_login_open');
                            openUniversalSignInModal();
                        }
                    });
                })();
            })();
        </script>`;

        const antiCheatScript = `<script nonce="${nonce}">
            (function enforceSecurity() {
                setInterval(function() {
                    if (!document.body.classList.contains('exam-mode')) return;
                    const start = performance.now();
                    debugger; 
                    if (performance.now() - start > 100) {
                        if (typeof submitQuiz === 'function') submitQuiz(true);
                        window.location.replace('/');
                    }
                }, 1500);

                window.addEventListener('resize', function() {
                    if (document.body.classList.contains('exam-mode')) {
                        const widthDiff = window.outerWidth - window.innerWidth;
                        const heightDiff = window.outerHeight - window.innerHeight;
                        if (widthDiff > 200 || heightDiff > 200) {
                            if (typeof submitQuiz === 'function') submitQuiz(true);
                            window.location.replace('/');
                        }
                    }
                });
                console.log = console.warn = console.error = console.info = function() {};
            })();
        </script>`;

        // Implementation 4: Added cache busting for livetest.js / admin-live.js & fixed Confetti SRI integrity block

    const liveRoomAddon = canonicalBaseRoute === '/live-room' ? buildLiveRoomEnhancements(nonce) : '';
    const adminOralAddon = (canonicalBaseRoute === '/admin-live' || fileName === 'admin-live.html')
        ? `\n${buildAdminOralScoreScript(nonce)}`
        : '';

    let dynamicHtml = baseTemplate
        .split(NONCE_PLACEHOLDER).join(nonce)
        .replace(/<head>/i, () => `<head>\n${headRouteGuardScript}\n${antiCheatScript}`)
        .replace(/<header id="site-header"[^>]*>.*?<\/header>/is, () => `<header id="site-header" class="site-header">${headerHTML}</header>`)
        .replace('</body>', () => `${clientIntegrationScript}${liveRoomAddon}${adminOralAddon}\n</body>`);

    const cleanReqPath = req.path.replace(/\/+$/, '').toLowerCase();
    const aliasPrefixes = {
        '/study-notes': ['/study-notes/', '/notes/'],
        '/descriptive-papers': ['/descriptive-papers/', '/descriptive/'],
        '/mock-tests': ['/mock-tests/'],
        '/live-room': ['/live-room/', '/live-test/']
    };
    const validPrefixes = aliasPrefixes[canonicalBaseRoute] || [`${canonicalBaseRoute}/`];
    const isSubScreenUrl = cleanReqPath !== canonicalBaseRoute &&
        !cleanReqPath.endsWith('.html') &&
        validPrefixes.some(prefix => cleanReqPath.startsWith(prefix));
    if ((req.query && req.query.class) || isSubScreenUrl) {
        dynamicHtml = dynamicHtml
            .replace(/id="home-dashboard"([^>]*?)class="app-screen"/g, 'id="home-dashboard"$1class="app-screen hidden"')
            .replace(/class="app-screen"([^>]*?)id="home-dashboard"/g, 'class="app-screen hidden"$1id="home-dashboard"');
    }

    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Content-Type', 'text/html');
    res.send(dynamicHtml);
}

function clearHtmlTemplateCache() {
    compiledTemplateCache.clear();
}

module.exports = {
    serveDynamicHtml,
    clearHtmlTemplateCache
};