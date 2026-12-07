// src/routes/payments.js
const path = require('path');
const crypto = require('crypto');

const {
    razorpay,
    CLEAN_RAZORPAY_KEY_ID,
    CLEAN_RAZORPAY_KEY_SECRET
} = require('../config');

const { stateStore } = require('../services/stateStore');

const {
    maskEmail,
    safeCompareHex,
    extractAuthToken,
    syncAuthCookieIfNeeded,
    verifyAuthToken
} = require('../middleware/security');

const {
    getCachedQuizContent,
    resolveSafeQuizPath,
    resolveSafeNotePath,
    resolveSafeDescriptivePath,
    parsePdfMetadata
} = require('../services/storage');

function registerPaymentRoutes(app) {
    app.post('/api/create-order', async (req, res) => {
        try {
            if (!razorpay) return res.status(503).json({ error: 'Payments are currently unavailable.' });
            const token = extractAuthToken(req);
            const authCheck = await verifyAuthToken(token);
            if (!authCheck.valid) return res.status(401).json({ error: authCheck.error });
            syncAuthCookieIfNeeded(req, res, token);

            const { itemId } = req.body;
            if (!itemId) return res.status(400).json({ error: 'Missing item ID.' });

            const cleanId = path.basename(String(itemId)).trim();
            let canonicalItemId = cleanId;
            let actualPrice = 49;

            // Verify the item actually exists on disk and read its authoritative server-side price
            if (cleanId.toUpperCase().endsWith('.PDF')) {
                const pdfPath = resolveSafeNotePath(cleanId) || resolveSafeDescriptivePath(cleanId);
                if (!pdfPath) return res.status(404).json({ error: 'Item not found.' });
                canonicalItemId = path.basename(pdfPath);
                actualPrice = parsePdfMetadata(canonicalItemId).price || 49;
            } else {
                const quizPath = resolveSafeQuizPath(cleanId);
                if (!quizPath) return res.status(404).json({ error: 'Item not found.' });
                const content = getCachedQuizContent(quizPath);
                actualPrice = Number(content.price) > 0 ? Number(content.price) : 49;
            }

            const order = await razorpay.orders.create({
                amount: Math.round(actualPrice * 100),
                currency: "INR",
                receipt: `rcpt_${Date.now().toString().slice(-8)}`,
                notes: {
                    itemId: canonicalItemId,
                    email: authCheck.email
                }
            });

            // Bind this Razorpay order ID strictly to this student email and item ID on the server
            await stateStore.set(`rzp:order:${order.id}`, {
                email: authCheck.email,
                itemId: canonicalItemId,
                amount: order.amount
            }, 60 * 60 * 24);

            res.json({ success: true, orderId: order.id, amount: order.amount, keyId: CLEAN_RAZORPAY_KEY_ID });
        } catch (err) {
            console.error('Order creation error:', err);
            const rzpErr = err?.error?.description || err?.message || 'Order creation failed.';
            res.status(500).json({ error: rzpErr });
        }
    });

    app.post('/api/verify-payment', async (req, res) => {
        try {
            const token = extractAuthToken(req);
            const authCheck = await verifyAuthToken(token);
            if (!authCheck.valid) return res.status(401).json({ error: authCheck.error });
            syncAuthCookieIfNeeded(req, res, token);

            const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
            if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
                return res.status(400).json({ error: 'Missing payment verification details.' });
            }

            const cleanOrderId = String(razorpay_order_id).trim();
            const body = `${cleanOrderId}|${String(razorpay_payment_id).trim()}`;
            const expectedSignature = crypto
                .createHmac('sha256', CLEAN_RAZORPAY_KEY_SECRET)
                .update(body)
                .digest('hex');

            if (!safeCompareHex(expectedSignature, razorpay_signature)) {
                return res.status(400).json({ error: 'Invalid payment signature.' });
            }

            // Look up the authoritative (email, itemId) bound to this order on the server — NEVER trust req.body.itemId
            let orderBinding = null;
            try {
                const rawBinding = await stateStore.get(`rzp:order:${cleanOrderId}`);
                if (rawBinding) {
                    orderBinding = typeof rawBinding === 'string' ? JSON.parse(rawBinding) : rawBinding;
                }
            } catch {}

            // Fallback to Razorpay Orders API if Redis cache expired or server restarted mid-checkout
            if ((!orderBinding || !orderBinding.itemId || !orderBinding.email) && razorpay) {
                try {
                    const fetchedOrder = await razorpay.orders.fetch(cleanOrderId);
                    if (fetchedOrder && fetchedOrder.notes && fetchedOrder.notes.itemId && fetchedOrder.notes.email) {
                        orderBinding = {
                            email: String(fetchedOrder.notes.email).trim().toLowerCase(),
                            itemId: String(fetchedOrder.notes.itemId).trim(),
                            amount: fetchedOrder.amount
                        };
                    }
                } catch {}
            }

            if (!orderBinding || !orderBinding.itemId || !orderBinding.email) {
                return res.status(400).json({ error: 'Order record not found or expired.' });
            }

            if (orderBinding.email !== authCheck.email) {
                return res.status(403).json({ error: 'Security Alert: This payment order belongs to a different account.' });
            }

            const verifiedItemId = orderBinding.itemId;
            const tenYearsSec = 60 * 60 * 24 * 365 * 10;
            const claimValue = `${authCheck.email}::${verifiedItemId}`;

            // Single-use redemption lock (prevents replaying one payment across multiple items)
            const claimed = await stateStore.setNx(`rzp:used:${cleanOrderId}`, claimValue, tenYearsSec);
            if (!claimed) {
                const existingClaim = await stateStore.get(`rzp:used:${cleanOrderId}`);
                if (existingClaim === claimValue) {
                    return res.json({ success: true });
                }
                return res.status(409).json({ error: 'This payment order has already been redeemed.' });
            }

            await stateStore.set(`user:purchases:${authCheck.email}:${verifiedItemId}`, '1', tenYearsSec);
            await stateStore.sadd(`user:purchases:${authCheck.email}`, verifiedItemId);
            await stateStore.del(`rzp:order:${cleanOrderId}`);

            res.json({ success: true });
        } catch (err) {
            console.error('Payment verification error:', err);
            res.status(500).json({ error: 'Payment verification failed.' });
        }
    });
    // Server-Side Webhook to catch dropped connections during payment
    app.post('/api/razorpay-webhook', async (req, res) => {
        try {
            const webhookSecret = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
            if (!webhookSecret) {
                return res.status(503).json({ error: 'Webhook verification not configured.' });
            }
            const signature = req.get('X-Razorpay-Signature') || '';
            const rawPayload = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
            const expectedSig = crypto.createHmac('sha256', webhookSecret).update(rawPayload).digest('hex');
            if (!safeCompareHex(signature, expectedSig)) {
                return res.status(400).json({ error: 'Invalid webhook signature' });
            }

            const event = req.body?.event;
            if (event === 'payment.captured') {
                const payment = req.body?.payload?.payment?.entity;
                const cleanEmail = String(payment?.notes?.email || payment?.email || '').trim().toLowerCase();
                const rawItemId = String(payment?.notes?.itemId || '').trim();
                const cleanId = rawItemId ? path.basename(rawItemId).trim() : '';

                if (cleanEmail && cleanId) {
                    let canonicalItemId = null;
                    let expectedPrice = 49;

                    if (cleanId.toUpperCase().endsWith('.PDF')) {
                        const pdfPath = resolveSafeNotePath(cleanId) || resolveSafeDescriptivePath(cleanId);
                        if (pdfPath) {
                            canonicalItemId = path.basename(pdfPath);
                            expectedPrice = parsePdfMetadata(canonicalItemId).price || 49;
                        }
                    } else {
                        const quizPath = resolveSafeQuizPath(cleanId);
                        if (quizPath) {
                            canonicalItemId = cleanId;
                            const content = getCachedQuizContent(quizPath);
                            expectedPrice = Number(content.price) > 0 ? Number(content.price) : 49;
                        }
                    }

                    const paidAmount = Number(payment?.amount) || 0;
                    if (canonicalItemId && paidAmount >= Math.round(expectedPrice * 100)) {
                        const tenYearsSec = 60 * 60 * 24 * 365 * 10;
                        const orderId = String(payment?.order_id || '').trim();
                        if (orderId) {
                            await stateStore.setNx(`rzp:used:${orderId}`, `${cleanEmail}::${canonicalItemId}`, tenYearsSec);
                            await stateStore.del(`rzp:order:${orderId}`);
                        }
                        await stateStore.set(`user:purchases:${cleanEmail}:${canonicalItemId}`, '1', tenYearsSec);
                        await stateStore.sadd(`user:purchases:${cleanEmail}`, canonicalItemId);
                        console.log(`[Webhook] Verified & unlocked purchase for ${maskEmail(cleanEmail)} -> ${canonicalItemId}`);
                    }
                }
            }
            res.json({ status: 'ok' });
        } catch (err) {
            res.status(500).json({ error: 'Webhook processing failed.' });
        }
    });
}

module.exports = { registerPaymentRoutes };