// src/routes/public.js
const express = require('express');
const fs = require('fs');
const path = require('path');

const {
    ROOT_DIR,
    SITE_URL,
    APP_VERSION
} = require('../config');

const { serveDynamicHtml } = require('../views/htmlRenderer');

const PP_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <defs>
    <linearGradient id="ppGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#1e3a8a"/>
      <stop offset="100%" stop-color="#2563eb"/>
    </linearGradient>
  </defs>
  <rect width="64" height="64" rx="14" fill="url(#ppGrad)"/>
  <rect x="3" y="3" width="58" height="58" rx="11" fill="none" stroke="#f59e0b" stroke-width="2.5" stroke-opacity="0.85"/>
  <text x="32" y="42" font-family="Arial, sans-serif" font-size="28" font-weight="900" fill="#ffffff" text-anchor="middle" letter-spacing="1">PP</text>
</svg>`;

function registerPublicRoutes(app) {
    // Primary HTML page routes (must run before express.static so HTML is served with fresh CSP nonces)
    app.get('/', (req, res) => serveDynamicHtml(req, res, 'index.html', '/'));
    app.get('/index.html', (req, res) => serveDynamicHtml(req, res, 'index.html', '/'));
    app.get('/live-room', (req, res) => serveDynamicHtml(req, res, 'livetest.html', '/live-room'));
    app.get('/live-test', (req, res) => serveDynamicHtml(req, res, 'livetest.html', '/live-room'));
    app.get('/livetest.html', (req, res) => serveDynamicHtml(req, res, 'livetest.html', '/live-room'));
    app.get('/mock-tests', (req, res) => serveDynamicHtml(req, res, 'test-portal.html', '/mock-tests'));
    app.get('/test-portal.html', (req, res) => serveDynamicHtml(req, res, 'test-portal.html', '/mock-tests'));
    app.get('/study-notes', (req, res) => serveDynamicHtml(req, res, 'notes.html', '/study-notes'));
    app.get('/notes', (req, res) => serveDynamicHtml(req, res, 'notes.html', '/study-notes'));
    app.get('/notes.html', (req, res) => serveDynamicHtml(req, res, 'notes.html', '/study-notes'));
    app.get('/descriptive-papers', (req, res) => serveDynamicHtml(req, res, 'descriptive.html', '/descriptive-papers'));
    app.get('/descriptive', (req, res) => serveDynamicHtml(req, res, 'descriptive.html', '/descriptive-papers'));
    app.get('/descriptive.html', (req, res) => serveDynamicHtml(req, res, 'descriptive.html', '/descriptive-papers'));

    // Admin Dashboard clean routes
    app.get('/admin-live', (req, res) => serveDynamicHtml(req, res, 'admin-live.html', '/admin-live'));
    app.get('/admin-live.html', (req, res) => serveDynamicHtml(req, res, 'admin-live.html', '/admin-live'));

    // Static assets (force browser revalidation on JS/CSS updates)
    app.use(express.static(path.join(ROOT_DIR, 'public'), {
        index: false,
        setHeaders: (res, filePath) => {
            if (filePath.endsWith('.js') || filePath.endsWith('.css')) {
                res.setHeader('Cache-Control', 'no-cache, must-revalidate');
            }
        }
    }));

    // SEO, Legal, Health & Favicon endpoints
    app.get('/robots.txt', (req, res) => {
        res.type('text/plain');
        res.send(`User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${SITE_URL}/sitemap.xml\n`);
    });

    app.get('/sitemap.xml', (req, res) => {
        const today = new Date().toISOString().split('T')[0];
        const urls = [
            { loc: '/', priority: '1.0' },
            { loc: '/mock-tests', priority: '0.9' },
            { loc: '/study-notes', priority: '0.9' },
            { loc: '/descriptive-papers', priority: '0.8' },
            { loc: '/privacy-policy', priority: '0.5' },
            { loc: '/terms-of-service', priority: '0.5' }
        ];
        const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
            urls.map(u => `  <url>\n    <loc>${SITE_URL}${u.loc}</loc>\n    <lastmod>${today}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>${u.priority}</priority>\n  </url>`).join('\n') +
            `\n</urlset>`;
        res.header('Content-Type', 'application/xml');
        res.send(xml);
    });

    app.get('/privacy-policy', (req, res) => {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.send(`<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Privacy Policy — Pioneers Prep</title>
    <link rel="icon" type="image/png" sizes="32x32" href="/favicon.png?v=${APP_VERSION}">
    <link rel="stylesheet" href="/css/style.css?v=${APP_VERSION}">
    <style>
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8fafc; color: #1e293b; margin: 0; padding: 0; line-height: 1.7; }
        .legal-wrap { max-width: 820px; margin: 40px auto; background: #ffffff; padding: 36px; border-radius: 12px; box-shadow: 0 4px 12px rgba(0,0,0,0.06); border: 1px solid #e2e8f0; }
        h1 { color: #1e3a8a; margin-top: 0; }
        h2 { color: #0f172a; margin-top: 24px; font-size: 18px; }
        a.back-home { display: inline-block; margin-bottom: 20px; color: #2563eb; font-weight: 700; text-decoration: none; }
    </style>
</head>
<body>
    <div class="legal-wrap">
        <a href="/" class="back-home">&larr; Back to Pioneers Prep Home</a>
        <h1>Privacy Policy</h1>
        <p><strong>Effective Date:</strong> November 15, 2026</p>
        <p>Welcome to <strong>Pioneers Prep</strong> (<a href="https://pioneersprep.in">https://pioneersprep.in</a>), founded and managed by <strong>Aniruddha Banerjee</strong> in Berhampore, Murshidabad, West Bengal. We respect your privacy and are committed to protecting the personal information of our students and users.</p>

        <h2>1. Information We Collect</h2>
        <p>When you sign in using Google Sign-In or register on Pioneers Prep, we collect only your basic profile details provided by Google: your <strong>full name</strong> and <strong>verified email address</strong>. We also record your mock test submissions, scores, and live classroom participation to generate performance scorecards and leaderboards.</p>

        <h2>2. How We Use Your Information</h2>
        <ul>
            <li>To authenticate your student account and maintain secure session access across mock tests, study notes, and live classes.</li>
            <li>To generate personalized assessment scorecards, question-by-question breakdowns, and competitive leaderboards.</li>
            <li>To verify access to purchased or whitelisted study materials via Razorpay.</li>
        </ul>

        <h2>3. Data Protection & Third-Party Sharing</h2>
        <p>We do <strong>not</strong> sell, rent, or trade your personal data or Google user data to any third parties. Payment transactions are processed securely through Razorpay, and live classroom audio/video streams are transmitted securely over encrypted WebRTC connections.</p>

        <h2>4. Data Retention & Deletion Requests</h2>
        <p>Your account profile and test records are retained to provide continuous access to your academic progress. You may request complete deletion of your account data at any time by contacting us at <a href="mailto:anibanerjee5@gmail.com">anibanerjee5@gmail.com</a>.</p>

        <h2>5. Contact Us</h2>
        <p>If you have any questions about this Privacy Policy, please contact:<br>
        <strong>Aniruddha Banerjee</strong> — Pioneers Prep<br>
        Email: <a href="mailto:anibanerjee5@gmail.com">anibanerjee5@gmail.com</a><br>
        Location: Berhampore, Murshidabad, West Bengal, India</p>
    </div>
</body>
</html>`);
    });

    app.get('/terms-of-service', (req, res) => {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.send(`<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Terms of Service — Pioneers Prep</title>
    <link rel="icon" type="image/png" sizes="32x32" href="/favicon.png?v=${APP_VERSION}">
    <link rel="stylesheet" href="/css/style.css?v=${APP_VERSION}">
    <style>
        body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8fafc; color: #1e293b; margin: 0; padding: 0; line-height: 1.7; }
        .legal-wrap { max-width: 820px; margin: 40px auto; background: #ffffff; padding: 36px; border-radius: 12px; box-shadow: 0 4px 12px rgba(0,0,0,0.06); border: 1px solid #e2e8f0; }
        h1 { color: #1e3a8a; margin-top: 0; }
        h2 { color: #0f172a; margin-top: 24px; font-size: 18px; }
        a.back-home { display: inline-block; margin-bottom: 20px; color: #2563eb; font-weight: 700; text-decoration: none; }
    </style>
</head>
<body>
    <div class="legal-wrap">
        <a href="/" class="back-home">&larr; Back to Pioneers Prep Home</a>
        <h1>Terms of Service</h1>
        <p><strong>Effective Date:</strong> November 15, 2026</p>
        <p>By accessing or using <strong>Pioneers Prep</strong> (<a href="https://pioneersprep.in">https://pioneersprep.in</a>), operated by <strong>Aniruddha Banerjee</strong>, you agree to comply with and be bound by the following Terms of Service.</p>

        <h2>1. Use of Educational Portal & Intellectual Property</h2>
        <p>All mock tests, questions, explanations, study notes (PDFs), descriptive worksheets, and live classroom broadcasts on Pioneers Prep are the exclusive intellectual property of Pioneers Prep and Aniruddha Banerjee. Copying, scraping, screen-recording, redistributing, or sharing portal content is strictly prohibited and protected by forensic watermarking.</p>

        <h2>2. Student Accounts & Conduct</h2>
        <p>You agree to sign in using your own authentic Google account. Sharing account access across multiple users or attempting to tamper with exam timers, client scripts, or live classroom sessions will result in immediate account suspension.</p>

        <h2>3. Premium Content & Payments</h2>
        <p>Certain mock tests, study notes, and worksheets require whitelisting or a one-time purchase via Razorpay. Once digital study materials or tests are unlocked or downloaded, fees are non-refundable except in cases of duplicate technical charges.</p>

        <h2>4. Limitation of Liability</h2>
        <p>Pioneers Prep provides educational preparation materials for ICSE, CBSE, WBCHSE, and NEET students on an "as-is" basis. While we strive for 100% accuracy and uptime, we are not liable for external network interruptions on a user's device during online assessments.</p>

        <h2>5. Contact Information</h2>
        <p>For support or inquiries regarding these Terms:<br>
        <strong>Aniruddha Banerjee</strong> — Pioneers Prep<br>
        Email: <a href="mailto:anibanerjee5@gmail.com">anibanerjee5@gmail.com</a><br>
        Location: Berhampore, Murshidabad, West Bengal, India</p>
    </div>
</body>
</html>`);
    });

    app.get('/ping', (req, res) => res.status(200).send('Awake'));

    // Digital Asset Links for Android TWA (Reads directly so Express res.sendFile's dotfile filter cannot return 404)
 app.get('/.well-known/assetlinks.json', async (req, res) => {
     const assetLinksPath = path.join(ROOT_DIR, 'public', '.well-known', 'assetlinks.json');
     try {
         const rawJson = await fs.promises.readFile(assetLinksPath, 'utf8');
         res.setHeader('Content-Type', 'application/json; charset=utf-8');
         res.setHeader('Cache-Control', 'public, max-age=3600');
         return res.status(200).send(rawJson);
     } catch (err) {
         return res.status(404).type('application/json').send('[]');
     }
 });

    // Direct Standalone Android App (.apk) Download Route (Works from Edge, Firefox, Opera, WhatsApp, etc.)
    const resolveAndroidApkSource = () => {
        const externalUrl = (process.env.ANDROID_APK_URL || '').trim();
        if (externalUrl && /^https:\/\//i.test(externalUrl)) {
            return { type: 'redirect', target: externalUrl };
        }
        const localApkPath = path.join(ROOT_DIR, 'public', 'downloads', 'PioneersPrep.apk');
        if (fs.existsSync(localApkPath)) {
            return { type: 'file', target: localApkPath };
        }
        return null;
    };

    app.head('/download/pioneers-prep.apk', (req, res) => {
        const src = resolveAndroidApkSource();
        if (!src) return res.status(404).end();
        res.setHeader('Content-Type', 'application/vnd.android.package-archive');
        res.setHeader('Cache-Control', 'no-cache');
        return res.status(200).end();
    });

    app.get('/download/pioneers-prep.apk', (req, res) => {
        const src = resolveAndroidApkSource();
        if (!src) {
            return res.status(404).send('Android APK package is not uploaded yet.');
        }
        res.setHeader('Cache-Control', 'no-cache');
        if (src.type === 'redirect') {
            return res.redirect(302, src.target);
        }
        res.setHeader('Content-Type', 'application/vnd.android.package-archive');
        res.setHeader('Content-Disposition', 'attachment; filename="PioneersPrep.apk"');
        return res.sendFile(src.target);
    });

    // Global Favicon Handler (Serves custom public/favicon.png if present, or crisp 'PP' SVG badge)
    app.get(['/favicon.ico', '/favicon.svg'], (req, res) => {
        const customPng = path.join(ROOT_DIR, 'public', 'favicon.png');
        const customIco = path.join(ROOT_DIR, 'public', 'favicon.ico');
        if (fs.existsSync(customPng)) {
            res.setHeader('Cache-Control', 'public, max-age=86400');
            return res.sendFile(customPng);
        }
        if (fs.existsSync(customIco)) {
            res.setHeader('Cache-Control', 'public, max-age=86400');
            return res.sendFile(customIco);
        }
        res.setHeader('Content-Type', 'image/svg+xml');
        res.setHeader('Cache-Control', 'public, max-age=86400');
        return res.status(200).send(PP_FAVICON_SVG);
    });
}

module.exports = { registerPublicRoutes };