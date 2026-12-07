// scripts/sync-sri.js
// Downloads each pinned immutable CDN script in src/config/cdn.js, computes its exact SHA-384
// Subresource Integrity (SRI) hash, and writes verified hashes back into src/config/cdn.js.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const cdnConfigPath = path.resolve(__dirname, '..', 'src', 'config', 'cdn.js');
const { CDN_ASSETS } = require(cdnConfigPath);

async function computeSha384(url) {
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) {
        throw new Error(`HTTP ${res.status} fetching ${url}`);
    }
    const contentType = String(res.headers.get('content-type') || '').toLowerCase();
    const arrayBuf = await res.arrayBuffer();
    const buf = Buffer.from(arrayBuf);

    if (buf.length < 500) {
        throw new Error(`Suspiciously small payload (${buf.length} bytes) from ${url}`);
    }
    const headSnippet = buf.subarray(0, 64).toString('utf8').trim().toLowerCase();
    if (headSnippet.startsWith('<!doctype') || headSnippet.startsWith('<html') || contentType.includes('text/html')) {
        throw new Error(`Received HTML instead of JavaScript from ${url}`);
    }

    const hash = crypto.createHash('sha384').update(buf).digest('base64');
    return { integrity: `sha384-${hash}`, bytes: buf.length };
}

(async () => {
    let source = fs.readFileSync(cdnConfigPath, 'utf8');

    for (const [name, asset] of Object.entries(CDN_ASSETS)) {
        process.stdout.write(`Computing SHA-384 for ${name} (${asset.url}) ... `);
        const { integrity, bytes } = await computeSha384(asset.url);
        console.log(`OK (${bytes} bytes)`);
        console.log(`  -> ${integrity}`);

        const escapedUrl = asset.url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const blockRe = new RegExp(`(url:\\s*'${escapedUrl}',\\s*\\r?\\n\\s*integrity:\\s*')[^']*(')`);
        if (!blockRe.test(source)) {
            throw new Error(`Could not locate integrity field for ${name} in src/config/cdn.js`);
        }
        source = source.replace(blockRe, `$1${integrity}$2`);
    }

    fs.writeFileSync(cdnConfigPath, source, 'utf8');
    console.log('\n[Done] All verified SHA-384 SRI hashes written to src/config/cdn.js.');
})().catch((err) => {
    console.error('\n[SRI Sync Failed]:', err.message);
    process.exit(1);
});