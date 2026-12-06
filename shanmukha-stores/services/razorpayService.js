const crypto = require("crypto");
const Razorpay = require("razorpay");
const { paymentCircuitBreaker } = require("../utils/circuitBreaker");
const { sendOrderConfirmationEmail } = require("../utils/mailer");

let razorpaySchemaReadyPromise = null;

/**
 * Returns active Razorpay credentials from environment variables.
 */
function getRazorpayConfig() {
  const keyId = String(process.env.RAZORPAY_KEY_ID || "").trim();
  const keySecret = String(process.env.RAZORPAY_KEY_SECRET || "").trim();
  const webhookSecret = String(process.env.RAZORPAY_WEBHOOK_SECRET || "").trim();
  const isPlaceholder =
    !keyId ||
    !keySecret ||
    keyId.includes("your_razorpay") ||
    keySecret.includes("your_razorpay");

  return {
    keyId,
    keySecret,
    webhookSecret,
    configured: !isPlaceholder,
  };
}

/**
 * Ensures Razorpay-related columns and unique indexes exist on orders (safe for serverless cold starts).
 */
async function ensureRazorpaySchema(pool) {
  if (!razorpaySchemaReadyPromise) {
    razorpaySchemaReadyPromise = (async () => {
      const statements = [
        "ALTER TABLE orders ADD COLUMN IF NOT EXISTS transaction_id VARCHAR(255)",
        "ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_status VARCHAR(50) DEFAULT 'pending'",
        "ALTER TABLE orders ADD COLUMN IF NOT EXISTS gateway_order_id VARCHAR(100)",
        "ALTER TABLE orders ADD COLUMN IF NOT EXISTS gateway_payment_id VARCHAR(100)",
        "ALTER TABLE orders ADD COLUMN IF NOT EXISTS gateway_signature VARCHAR(255)",
        "ALTER TABLE orders ADD COLUMN IF NOT EXISTS paid_at TIMESTAMP",
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_gateway_order_id ON orders (gateway_order_id) WHERE gateway_order_id IS NOT NULL",
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_gateway_payment_id ON orders (gateway_payment_id) WHERE gateway_payment_id IS NOT NULL",
      ];
      for (const sql of statements) {
        await pool.query(sql);
      }
    })().catch((err) => {
      razorpaySchemaReadyPromise = null;
      throw err;
    });
  }
  return razorpaySchemaReadyPromise;
}

/**
 * Constant-time hex signature comparison.
 */
function timingSafeEqualHex(expectedHex, providedHex) {
  if (
    typeof expectedHex !== "string" ||
    typeof providedHex !== "string" ||
    !expectedHex ||
    !providedHex ||
    expectedHex.length !== providedHex.length
  ) {
    return false;
  }
  return crypto.timingSafeEqual(
    Buffer.from(expectedHex, "utf8"),
    Buffer.from(providedHex, "utf8")
  );
}

/**
 * Returns an initialized Razorpay SDK instance using environment variables.
 */
function getRazorpayClient() {
  const { keyId, keySecret, configured } = getRazorpayConfig();
  if (!configured) {
    const err = new Error("Razorpay credentials are not configured on the server.");
    err.statusCode = 401;
    throw err;
  }
  return new Razorpay({
    key_id: keyId,
    key_secret: keySecret,
  });
}

/**
 * Normalizes Razorpay SDK errors while preserving HTTP statusCode (e.g. 401).
 */
function normalizeRazorpayError(err, fallbackMsg) {
  const statusCode = err && (err.statusCode || (err.response && err.response.status)) || 500;
  const description =
    (err && err.error && err.error.description) ||
    (err && err.message) ||
    fallbackMsg;
  const wrapped = new Error(description);
  wrapped.statusCode = statusCode;
  return wrapped;
}

/**
 * Creates a Razorpay order for the exact server-computed amount in paise.
 */
async function createRazorpayOrder({ amountPaise, currency = "INR", receipt, notes = {} }) {
  const paise = Math.round(Number(amountPaise));
  if (!Number.isInteger(paise) || paise < 100) {
    const err = new Error("Online payment requires an order total of at least Rs 1.00.");
    err.statusCode = 400;
    throw err;
  }

  const client = getRazorpayClient();
  return paymentCircuitBreaker.executeWithResilience(
    async () => {
      try {
        return await client.orders.create({
          amount: paise,
          currency,
          receipt: String(receipt).slice(0, 40),
          payment_capture: 1,
          notes,
        });
      } catch (sdkErr) {
        throw normalizeRazorpayError(sdkErr, "Razorpay order creation failed");
      }
    },
    { timeout: 9000, retries: 1, retryDelayMs: 500 }
  );
}

/**
 * Fetches a Razorpay payment record directly from Razorpay API for server-side verification.
 */
async function fetchRazorpayPayment(paymentId) {
  const client = getRazorpayClient();
  try {
    return await client.payments.fetch(String(paymentId || "").trim());
  } catch (sdkErr) {
    throw normalizeRazorpayError(sdkErr, "Failed to fetch Razorpay payment");
  }
}

/**
 * Verifies Razorpay Checkout callback signature (HMAC-SHA256 of order_id|payment_id).
 */
function verifyCheckoutSignature({ razorpayOrderId, razorpayPaymentId, razorpaySignature }) {
  const { keySecret, configured } = getRazorpayConfig();
  if (!configured || !razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
    return false;
  }
  const expected = crypto
    .createHmac("sha256", keySecret)
    .update(`${razorpayOrderId}|${razorpayPaymentId}`)
    .digest("hex");
  return timingSafeEqualHex(expected, String(razorpaySignature).trim());
}

/**
 * Verifies Razorpay Webhook signature using raw request body and RAZORPAY_WEBHOOK_SECRET.
 */
function verifyWebhookSignature({ rawBody, signature }) {
  const { webhookSecret } = getRazorpayConfig();
  if (!webhookSecret || !rawBody || !signature) {
    return false;
  }
  const expected = crypto
    .createHmac("sha256", webhookSecret)
    .update(rawBody)
    .digest("hex");
  return timingSafeEqualHex(expected, String(signature).trim());
}

/**
 * Idempotently finalizes a Razorpay order inside an active DB transaction:
 * locks the order row, verifies amount, atomically deducts stock, records coupon usage,
 * clears user's cart, and marks order paid.
 */
async function finalizeRazorpayOrderPayment({
  client,
  orderId = null,
  gatewayOrderId = null,
  paymentId,
  signature = null,
  amountPaise = null,
}) {
  let orderQuery;
  if (orderId && gatewayOrderId) {
    orderQuery = await client.query(
      "SELECT * FROM orders WHERE id = $1 AND gateway_order_id = $2 FOR UPDATE",
      [orderId, gatewayOrderId]
    );
  } else if (gatewayOrderId) {
    orderQuery = await client.query(
      "SELECT * FROM orders WHERE gateway_order_id = $1 FOR UPDATE",
      [gatewayOrderId]
    );
  } else if (orderId) {
    orderQuery = await client.query(
      "SELECT * FROM orders WHERE id = $1 FOR UPDATE",
      [orderId]
    );
  } else {
    throw new Error("Order identifier is required");
  }

  if (orderQuery.rows.length === 0) {
    return { ok: false, notFound: true, error: "Order not found" };
  }

  const order = orderQuery.rows[0];
  if (order.payment_method !== "razorpay") {
    return { ok: false, error: "Invalid payment method for this order" };
  }

  if (order.payment_status === "paid") {
    return { ok: true, order, items: [], alreadyPaid: true };
  }

  if (order.status === "Cancelled") {
    return { ok: false, error: "Order has been cancelled" };
  }

  const expectedPaise = Math.round(Number(order.total_amount) * 100);
  if (amountPaise !== null && amountPaise !== undefined && Number(amountPaise) !== expectedPaise) {
    return { ok: false, error: "Payment amount mismatch" };
  }

  const itemsResult = await client.query(
    `SELECT oi.product_id, oi.quantity, oi.price, oi.selected_weight, p.name
     FROM order_items oi
     JOIN products p ON p.id = oi.product_id
     WHERE oi.order_id = $1`,
    [order.id]
  );

  for (const item of itemsResult.rows) {
    const stockRes = await client.query(
      "UPDATE products SET stock = stock - $1 WHERE id = $2 AND stock >= $1 RETURNING stock",
      [item.quantity, item.product_id]
    );
    if (stockRes.rows.length === 0) {
      const err = new Error(`"${item.name}" no longer has enough stock.`);
      err.code = "INSUFFICIENT_STOCK";
      throw err;
    }
  }

  const updatedOrderRes = await client.query(
    `UPDATE orders
     SET status = CASE WHEN status = 'Awaiting Payment' THEN 'Pending' ELSE status END,
         payment_status = 'paid',
         transaction_id = $1,
         gateway_payment_id = $1,
         gateway_signature = COALESCE($2, gateway_signature),
         paid_at = COALESCE(paid_at, NOW())
     WHERE id = $3
     RETURNING *`,
    [paymentId, signature, order.id]
  );

  if (order.coupon_id) {
    const existingUsage = await client.query(
      "SELECT id FROM coupon_usages WHERE order_id = $1 LIMIT 1",
      [order.id]
    );
    if (existingUsage.rows.length === 0) {
      await client.query(
        "UPDATE coupons SET used_count = COALESCE(used_count, 0) + 1 WHERE id = $1",
        [order.coupon_id]
      );
      await client.query(
        "INSERT INTO coupon_usages (coupon_id, user_id, order_id, discount_amount) VALUES ($1, $2, $3, $4)",
        [order.coupon_id, order.user_id, order.id, Number(order.coupon_discount || 0)]
      );
    }
  }

  const cartRes = await client.query("SELECT id FROM carts WHERE user_id = $1", [order.user_id]);
  if (cartRes.rows.length > 0) {
    await client.query("DELETE FROM cart_items WHERE cart_id = $1", [cartRes.rows[0].id]);
  }

  return {
    ok: true,
    order: updatedOrderRes.rows[0],
    items: itemsResult.rows,
    alreadyPaid: false,
  };
}

/**
 * Dispatches post-payment notifications and confirmation email asynchronously.
 */
async function sendPostPaymentNotificationsAndEmail({ pool, order, items }) {
  try {
    await pool.query(
      "INSERT INTO notifications (user_id, title, message, type) VALUES ($1, $2, $3, $4)",
      [
        order.user_id,
        `Payment received #${order.id}`,
        `We received your online payment of Rs ${Number(order.total_amount).toLocaleString("en-IN")} for Order #${order.id}.`,
        "order",
      ]
    );

    const opsUsers = await pool.query(
      "SELECT id FROM users WHERE role IN ('admin', 'staff') AND COALESCE(is_blocked, false) = false"
    );
    for (const u of opsUsers.rows) {
      await pool.query(
        "INSERT INTO notifications (user_id, title, message, type) VALUES ($1, $2, $3, $4)",
        [
          u.id,
          `Paid online order #${order.id}`,
          `Order #${order.id} paid via Razorpay (Rs ${Number(order.total_amount).toLocaleString("en-IN")}).`,
          "order",
        ]
      );
    }

    await pool.query(
      "INSERT INTO staff_activities (user_id, action, details) SELECT id, 'Razorpay Order Paid', $1::jsonb FROM users WHERE role IN ('admin','staff')",
      [
        JSON.stringify({
          orderId: order.id,
          total: Number(order.total_amount),
          userId: order.user_id,
          paymentId: order.gateway_payment_id,
        }),
      ]
    );
  } catch (notifyErr) {
    console.error("Post-payment async notify error:", notifyErr.message);
  }

  try {
    const userResult = await pool.query("SELECT email, full_name FROM users WHERE id = $1", [order.user_id]);
    if (userResult.rows.length > 0) {
      await sendOrderConfirmationEmail(
        userResult.rows[0].email,
        userResult.rows[0].full_name,
        order,
        items
      );
    }
  } catch (mailErr) {
    console.error("Post-payment async mail error:", mailErr.message);
  }
}

module.exports = {
  getRazorpayConfig,
  ensureRazorpaySchema,
  createRazorpayOrder,
  fetchRazorpayPayment,
  verifyCheckoutSignature,
  verifyWebhookSignature,
  finalizeRazorpayOrderPayment,
  sendPostPaymentNotificationsAndEmail,
};
