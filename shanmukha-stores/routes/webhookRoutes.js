const express = require("express");
const pool = require("../config/db");
const {
  ensureRazorpaySchema,
  verifyWebhookSignature,
  finalizeRazorpayOrderPayment,
  sendPostPaymentNotificationsAndEmail,
} = require("../services/razorpayService");

const router = express.Router();

/**
 * Razorpay Webhook Endpoint
 * Verifies X-Razorpay-Signature against req.rawBody using RAZORPAY_WEBHOOK_SECRET.
 */
router.post("/razorpay", async (req, res) => {
  try {
    const signature = req.get("x-razorpay-signature");
    const rawBody = req.rawBody || "";

    if (!process.env.RAZORPAY_WEBHOOK_SECRET) {
      return res.status(503).json({ ok: false, error: "Webhook secret not configured" });
    }

    if (!verifyWebhookSignature({ rawBody, signature })) {
      return res.status(400).json({ ok: false, error: "Invalid webhook signature" });
    }

    await ensureRazorpaySchema(pool);

    const event = req.body || {};
    const eventType = String(event.event || "");
    const paymentEntity = event.payload && event.payload.payment && event.payload.payment.entity;
    const orderEntity = event.payload && event.payload.order && event.payload.order.entity;

    if (eventType === "payment.captured" || eventType === "order.paid") {
      if (!paymentEntity || !paymentEntity.id || !paymentEntity.order_id) {
        return res.status(400).json({ ok: false, error: "Missing payment entity fields" });
      }

      const client = await pool.connect();
      let committed = false;
      try {
        await client.query("BEGIN");
        const result = await finalizeRazorpayOrderPayment({
          client,
          gatewayOrderId: paymentEntity.order_id,
          paymentId: paymentEntity.id,
          amountPaise: paymentEntity.amount,
        });

        if (!result.ok) {
          await client.query("ROLLBACK");
          return res.status(result.notFound ? 404 : 400).json({ ok: false, error: result.error });
        }

        await client.query("COMMIT");
        committed = true;

        if (!result.alreadyPaid) {
          setImmediate(() => {
            sendPostPaymentNotificationsAndEmail({
              pool,
              order: result.order,
              items: result.items,
            });
          });
        }

        return res.json({ ok: true, orderId: result.order.id, alreadyPaid: result.alreadyPaid });
      } catch (err) {
        if (!committed) {
          try { await client.query("ROLLBACK"); } catch (_e) {}
        }
        console.error("Razorpay webhook finalization error:", err.message);
        return res.status(500).json({ ok: false, error: "Webhook processing error" });
      } finally {
        client.release();
      }
    }

    if (eventType === "payment.failed" && paymentEntity && paymentEntity.order_id) {
      await pool.query(
        `UPDATE orders
         SET payment_status = CASE WHEN payment_status = 'pending' THEN 'failed' ELSE payment_status END
         WHERE gateway_order_id = $1 AND payment_method = 'razorpay'`,
        [paymentEntity.order_id]
      );
      return res.json({ ok: true, recorded: "payment_failed" });
    }

    if (orderEntity && orderEntity.id) {
      return res.json({ ok: true, ignored: eventType });
    }

    return res.json({ ok: true, ignored: eventType });
  } catch (err) {
    console.error("Razorpay webhook error:", err.message);
    return res.status(500).json({ ok: false, error: "Webhook handler failed" });
  }
});

module.exports = router;
