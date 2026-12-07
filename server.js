// server.js
const express = require('express');
const https = require('https');
const http = require('http');

const {
    PORT,
    TRUST_PROXY_DEPTH
} = require('./src/config');

const {
    applyCoreSecurityMiddleware,
    applyHardeningAndAdminAuth
} = require('./src/middleware/security');

const { applyRouteSchemaValidation } = require('./src/middleware/validators');

const { serveDynamicHtml } = require('./src/views/htmlRenderer');

const { registerPublicRoutes } = require('./src/routes/public');
const { registerAuthRoutes } = require('./src/routes/auth');
const { registerPaymentRoutes } = require('./src/routes/payments');
const { registerQuizRoutes } = require('./src/routes/quizzes');
const {
    registerLiveRoutes,
    buildLiveStatePayload,
    verifyLiveRoomToken,
    formatLiveStudentIdentity
} = require('./src/routes/live');
const { registerAdminRoutes } = require('./src/routes/admin');
const { initLiveSocket } = require('./src/sockets/liveSocket');

const app = express();
app.set('trust proxy', TRUST_PROXY_DEPTH);

const server = http.createServer(app);
const liveSocket = initLiveSocket(server, {
    buildLiveStatePayload,
    verifyLiveRoomToken,
    formatLiveStudentIdentity
});

// 1. Core Security Headers, CSP Nonce, JSON Depth Guard & Same-Origin CSRF Wall
applyCoreSecurityMiddleware(app);

// 2. Primary HTML Pages, Static Assets, SEO, Legal & Favicon Routes
registerPublicRoutes(app);

// 3. RAM Velocity Wall, Payload Hardening, Cookie-Only Admin Auth & Route Schema Validation
applyHardeningAndAdminAuth(app);
applyRouteSchemaValidation(app);

// 4. Modular API Subsystems
registerPaymentRoutes(app);
registerQuizRoutes(app);
registerAuthRoutes(app);
registerLiveRoutes(app, liveSocket);
registerAdminRoutes(app);

// 5. Clean SPA / Deep-URL Fallback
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

// 6. Keep-Awake Ping & Server Boot
const PING_INTERVAL = 14 * 60 * 1000;
const PING_URL = process.env.PING_URL || 'https://pioneersprep.in/ping';
setInterval(() => {
    const handler = PING_URL.startsWith('https') ? https : http;
    handler.get(PING_URL, (res) => console.log(`[Keep-Awake] Ping Status: ${res.statusCode} at ${new Date().toISOString()}`))
        .on('error', (err) => console.warn(`[Keep-Awake] Ping failed: ${err.message}`));
}, PING_INTERVAL);

server.listen(PORT, () => console.log(`Server running on port ${PORT}`));