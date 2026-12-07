// src/config/cdn.js
// Pinned immutable third-party CDN assets with verified SHA-384 Subresource Integrity (SRI) hashes.
// Run `node scripts/sync-sri.js` after bumping any version below to regenerate exact cryptographic hashes.
// Note: Google GSI (accounts.google.com/gsi/client) and Razorpay Checkout (checkout.razorpay.com/v1/checkout.js)
// are intentionally excluded because those providers ship rolling updates to evergreen URLs.

const CDN_ASSETS = {
    dompurify: {
        url: 'https://cdnjs.cloudflare.com/ajax/libs/dompurify/3.0.6/purify.min.js',
        integrity: 'sha384-cwS6YdhLI7XS60eoDiC+egV0qHp8zI+Cms46R0nbn8JrmoAzV9uFL60etMZhAnSu'
    },
    confetti: {
        url: 'https://cdn.jsdelivr.net/npm/canvas-confetti@1.5.1/dist/confetti.browser.min.js',
        integrity: 'sha384-hbhUBXITXDJbdxAutkRZOGlStNARd6f3N2y0fDfrBwMhXEaeaCrpNu7g24F/vYDq'
    },
    pdfjs: {
        url: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js',
        integrity: 'sha384-/1qUCSGwTur9vjf/z9lmu/eCUYbpOTgSjmpbMQZ1/CtX2v/WcAIKqRv+U1DUCG6e'
    },
    pdfjsWorker: {
        url: 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js',
        integrity: 'sha384-SnzOobpRMLXZ52iJvZm/C0fYw0OQemTXzTjIsdsfMcrCtCEe9qgzxTd3RSklO5x2'
    },
    livekit: {
        url: 'https://cdn.jsdelivr.net/npm/livekit-client@2.26.2/dist/livekit-client.umd.min.js',
        integrity: 'sha384-ZrKjU9ULBPICOxqGHDfsyEAoLG0E4n77bGyLEOUUY016H9IrUevRgvF5oKF3yQhc'
    }
};

function buildCdnScriptTag(asset, nonce, extraAttrs = '') {
    const attrs = [];
    if (nonce) attrs.push(`nonce="${nonce}"`);
    attrs.push(`src="${asset.url}"`);
    if (asset.integrity && asset.integrity.startsWith('sha384-')) {
        attrs.push(`integrity="${asset.integrity}"`);
    }
    attrs.push('crossorigin="anonymous"');
    attrs.push('referrerpolicy="no-referrer"');
    if (extraAttrs) attrs.push(extraAttrs.trim());
    return `<script ${attrs.join(' ')}></script>`;
}

module.exports = {
    CDN_ASSETS,
    buildCdnScriptTag
};