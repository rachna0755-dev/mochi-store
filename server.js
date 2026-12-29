import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
  randomUUID,
} from "node:crypto";
import { mkdir, readFile, writeFile, unlink, chmod } from "node:fs/promises";
import { resolve, extname, basename } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));

if (typeof process.loadEnvFile === "function") {
  try {
    process.loadEnvFile(resolve(root, ".env"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

const dataDir = resolve(process.env.MOCHI_DATA_DIR || resolve(root, "data"));
const uploadDir = resolve(dataDir, "uploads");
const port = Number(process.env.PORT || 3000);
const sessionLifetime = 8 * 60 * 60 * 1000;
const maxImageBytes = 5 * 1024 * 1024;
const maxBodyBytes = 7 * 1024 * 1024;
const paymentWindowMs = 15 * 60 * 1000;
const loginAttempts = new Map();
const checkoutAttempts = new Map();
const cookieSecure = process.env.MOCHI_COOKIE_SECURE
  ? process.env.MOCHI_COOKIE_SECURE === "true"
  : process.env.NODE_ENV === "production";
const cookieName = cookieSecure ? "__Host-mochi_session" : "mochi_session";

await mkdir(uploadDir, { recursive: true, mode: 0o700 });
await chmod(dataDir, 0o700);
await chmod(uploadDir, 0o700);
const db = new DatabaseSync(resolve(dataDir, "mochi.sqlite"));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS products (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    description TEXT NOT NULL,
    price_paise INTEGER NOT NULL CHECK (price_paise > 0),
    stock INTEGER NOT NULL CHECK (stock >= 0),
    delivery_info TEXT NOT NULL,
    photo_name TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id_hash TEXT PRIMARY KEY,
    csrf_token TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    access_hash TEXT NOT NULL,
    name_cipher TEXT NOT NULL,
    email_cipher TEXT NOT NULL,
    phone_cipher TEXT NOT NULL,
    address_cipher TEXT NOT NULL,
    postal_code_cipher TEXT NOT NULL,
    subtotal_paise INTEGER NOT NULL,
    shipping_paise INTEGER NOT NULL,
    total_paise INTEGER NOT NULL,
    shipping_provider TEXT NOT NULL,
    status TEXT NOT NULL,
    gateway_order_id TEXT NOT NULL UNIQUE,
    gateway_payment_id TEXT,
    tracking_number TEXT,
    tracking_url TEXT,
    created_at TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS order_items (
    order_id TEXT NOT NULL REFERENCES orders(id),
    product_id TEXT NOT NULL,
    product_name TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    unit_price_paise INTEGER NOT NULL,
    PRIMARY KEY (order_id, product_id)
  );
  CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
  CREATE INDEX IF NOT EXISTS orders_created ON orders(created_at DESC);
  CREATE INDEX IF NOT EXISTS orders_expiry ON orders(status, expires_at);
`);
await chmod(resolve(dataDir, "mochi.sqlite"), 0o600).catch(() => {});

function configuredShippingFee() {
  const raw = process.env.MOCHI_SHIPPING_FEE_PAISE;
  if (!raw || !/^\d+$/.test(raw)) return null;
  const fee = Number(raw);
  return Number.isSafeInteger(fee) && fee <= 100_000_000 ? fee : null;
}

function paymentConfigured() {
  return Boolean(
    process.env.RAZORPAY_KEY_ID &&
    process.env.RAZORPAY_KEY_SECRET &&
    process.env.RAZORPAY_WEBHOOK_SECRET,
  );
}

function encryptionKey() {
  const raw = process.env.MOCHI_ENCRYPTION_KEY || "";
  if (!/^[\da-f]{64}$/i.test(raw)) return null;
  return Buffer.from(raw, "hex");
}

function jsonResponse(res, status, payload, headers = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(JSON.stringify(payload));
}

function fail(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

async function readBody(req, limit = maxBodyBytes) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) throw fail(413, "Request is too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const type = req.headers["content-type"] || "";
  if (!type.toLowerCase().startsWith("application/json")) {
    throw fail(415, "Send JSON data with this request.");
  }
  try {
    return JSON.parse((await readBody(req)).toString("utf8"));
  } catch (error) {
    if (error.status) throw error;
    throw fail(400, "The request data is not valid JSON.");
  }
}

function requiredText(value, field, max, min = 1) {
  if (typeof value !== "string") throw fail(400, `${field} is required.`);
  const text = value.trim();
  if (text.length < min || text.length > max) {
    throw fail(400, `${field} must be between ${min} and ${max} characters.`);
  }
  return text;
}

function parsePrice(value) {
  if (typeof value !== "string" && typeof value !== "number") {
    throw fail(400, "Enter a valid product price.");
  }
  const text = String(value).trim();
  if (!/^(?:0|[1-9]\d{0,6})(?:\.\d{1,2})?$/.test(text)) {
    throw fail(400, "Price must be a positive amount in rupees with up to two decimals.");
  }
  const [whole, fraction = ""] = text.split(".");
  const paise = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(paise) || paise <= 0) throw fail(400, "Price must be greater than zero.");
  return paise;
}

function parseStock(value) {
  const stock = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(stock) || stock < 0 || stock > 1_000_000) {
    throw fail(400, "Stock must be a whole number between 0 and 1,000,000.");
  }
  return stock;
}

function encryptValue(value) {
  const key = encryptionKey();
  if (!key) throw fail(503, "Secure customer-data storage is not configured.");
  const iv = randomBytes(12);
  const encryptor = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([encryptor.update(value, "utf8"), encryptor.final()]);
  return `v1:${iv.toString("hex")}:${encryptor.getAuthTag().toString("hex")}:${encrypted.toString("hex")}`;
}

function decryptValue(value) {
  const key = encryptionKey();
  if (!key) throw fail(503, "Secure customer-data storage is not configured.");
  const [version, ivHex, tagHex, dataHex] = value.split(":");
  if (version !== "v1" || !/^[\da-f]{24}$/i.test(ivHex) || !/^[\da-f]{32}$/i.test(tagHex)) {
    throw fail(500, "Stored customer information could not be decrypted.");
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
    decipher.setAuthTag(Buffer.from(tagHex, "hex"));
    return Buffer.concat([
      decipher.update(Buffer.from(dataHex, "hex")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    throw fail(500, "Stored customer information could not be decrypted.");
  }
}

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

function secureEqual(left, right) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function cookieValue(req, name) {
  const header = req.headers.cookie || "";
  for (const part of header.split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return "";
}

function managerSession(req) {
  const token = cookieValue(req, cookieName);
  if (!/^[\da-f]{64}$/i.test(token)) return null;
  const session = db.prepare("SELECT csrf_token, expires_at FROM sessions WHERE id_hash = ?").get(hash(token));
  if (!session || session.expires_at <= Date.now()) return null;
  return { token, ...session };
}

function assertSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    throw fail(403, "This request origin is not allowed.");
  }
  if (parsed.host !== req.headers.host) throw fail(403, "This request origin is not allowed.");
}

function requireManager(req) {
  assertSameOrigin(req);
  const session = managerSession(req);
  if (!session) throw fail(401, "Please sign in again.");
  if (!secureEqual(req.headers["x-csrf-token"] || "", session.csrf_token)) {
    throw fail(403, "Your session has expired. Refresh and try again.");
  }
  return session;
}

function setSessionCookie(res, value, maxAge) {
  const flags = [
    `${cookieName}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAge}`,
  ];
  if (cookieSecure) flags.push("Secure");
  res.setHeader("Set-Cookie", flags.join("; "));
}

function getClientKey(req) {
  return req.socket.remoteAddress || "unknown";
}

function enforceLoginLimit(req) {
  const key = getClientKey(req);
  const now = Date.now();
  const record = loginAttempts.get(key);
  if (record && record.blockedUntil > now) throw fail(429, "Too many sign-in attempts. Try again in a few minutes.");
  if (!record || now - record.startedAt > 15 * 60 * 1000) {
    loginAttempts.set(key, { count: 0, startedAt: now, blockedUntil: 0 });
  }
  const current = loginAttempts.get(key);
  current.count += 1;
  if (current.count > 8) {
    current.blockedUntil = now + 15 * 60 * 1000;
    throw fail(429, "Too many sign-in attempts. Try again in a few minutes.");
  }
}

function resetLoginLimit(req) {
  loginAttempts.delete(getClientKey(req));
}

function enforceCheckoutLimit(req) {
  const key = getClientKey(req);
  const now = Date.now();
  const record = checkoutAttempts.get(key);
  if (!record || now - record.startedAt > 10 * 60 * 1000) {
    checkoutAttempts.set(key, { startedAt: now, count: 0 });
  }
  const current = checkoutAttempts.get(key);
  current.count += 1;
  if (current.count > 6) throw fail(429, "Too many checkout attempts. Please wait a few minutes and try again.");
}

function verifyManagerPassword(password) {
  const encoded = process.env.MOCHI_MANAGER_PASSWORD_HASH || "";
  const [scheme, saltHex, digestHex] = encoded.split("$");
  if (scheme !== "scrypt" || !/^[\da-f]{32}$/i.test(saltHex) || !/^[\da-f]{128}$/i.test(digestHex)) {
    throw fail(503, "Manager sign-in is unavailable until a password hash is configured.");
  }
  const actual = scryptSync(password, Buffer.from(saltHex, "hex"), 64);
  return secureEqual(actual, Buffer.from(digestHex, "hex"));
}

function photoFromDataUrl(value) {
  if (typeof value !== "string") throw fail(400, "Upload a real product photograph.");
  const match = /^data:image\/(jpeg|png|webp);base64,([a-z0-9+/]+={0,2})$/i.exec(value);
  if (!match) throw fail(400, "Use a JPEG, PNG or WebP product photograph.");
  const bytes = Buffer.from(match[2], "base64");
  if (!bytes.length || bytes.length > maxImageBytes || bytes.toString("base64") !== match[2]) {
    throw fail(400, "Photograph must be no larger than 5 MB.");
  }
  const format = match[1].toLowerCase();
  const valid = format === "jpeg"
    ? bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    : format === "png"
      ? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      : bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
  if (!valid) throw fail(400, "The uploaded file does not match its image format.");
  return { bytes, extension: format === "jpeg" ? ".jpg" : `.${format}` };
}

async function savePhoto(dataUrl) {
  const { bytes, extension } = photoFromDataUrl(dataUrl);
  const fileName = `${randomUUID()}${extension}`;
  await writeFile(resolve(uploadDir, fileName), bytes, { flag: "wx", mode: 0o600 });
  return fileName;
}

function productInput(input, existing = null) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw fail(400, "Enter the product details.");
  return {
    name: requiredText(input.name, "Name", 100),
    category: requiredText(input.category, "Category", 60),
    description: requiredText(input.description, "Description", 1200),
    pricePaise: parsePrice(input.price),
    stock: parseStock(input.stock),
    deliveryInfo: requiredText(input.deliveryInfo, "Delivery information", 250),
    photoDataUrl: input.photoDataUrl || null,
    existingPhoto: existing?.photo_name || null,
  };
}

function publicProduct(row) {
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    description: row.description,
    pricePaise: row.price_paise,
    stock: row.stock,
    deliveryInfo: row.delivery_info,
    photoUrl: `/media/${row.photo_name}`,
  };
}

async function razorpayRequest(path, { method = "GET", payload } = {}) {
  const auth = Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString("base64");
  const response = await fetch(`https://api.razorpay.com/v1/${path}`, {
    method,
    headers: {
      Authorization: `Basic ${auth}`,
      ...(payload ? { "Content-Type": "application/json" } : {}),
    },
    ...(payload ? { body: JSON.stringify(payload) } : {}),
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw fail(502, "The payment provider could not complete this request. No order has been placed.");
  return response.json();
}

function checkoutReadiness() {
  const fee = configuredShippingFee();
  const providerName = (process.env.MOCHI_SHIPPING_PROVIDER_NAME || "").trim();
  const shippingReady = fee !== null && providerName.length > 0;
  const paymentsReady = paymentConfigured();
  const encryptionReady = Boolean(encryptionKey());
  const managerReady = Boolean(process.env.MOCHI_MANAGER_PASSWORD_HASH);
  return {
    paymentsReady,
    shippingReady,
    encryptionReady,
    checkoutReady: paymentsReady && shippingReady && encryptionReady && managerReady,
    paymentProvider: "Razorpay",
    paymentMethods: ["UPI", "Debit and credit cards", "Net banking"],
    shippingProvider: shippingReady ? providerName : null,
    shippingFeePaise: fee,
  };
}

function transaction(work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

async function createOrder(input) {
  const readiness = checkoutReadiness();
  if (!readiness.checkoutReady) throw fail(503, "Checkout is not ready. The shop must finish its payment, delivery and secure-storage setup first.");
  if (!input || !Array.isArray(input.items) || input.items.length < 1 || input.items.length > 30) {
    throw fail(400, "Your bag is empty or contains too many different products.");
  }
  const customer = {
    name: requiredText(input.name, "Name", 120),
    email: requiredText(input.email, "Email", 254).toLowerCase(),
    phone: requiredText(input.phone, "Phone", 20),
    address: requiredText(input.address, "Delivery address", 600),
    postalCode: requiredText(input.postalCode, "PIN code", 6),
  };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email)) throw fail(400, "Enter a valid email address.");
  if (!/^[0-9+() -]{8,20}$/.test(customer.phone)) throw fail(400, "Enter a valid phone number.");
  if (!/^\d{6}$/.test(customer.postalCode)) throw fail(400, "Enter a valid six-digit Indian PIN code.");

  const quantities = new Map();
  for (const item of input.items) {
    if (!item || typeof item.id !== "string" || !/^[\da-f-]{36}$/i.test(item.id)) throw fail(400, "A product in your bag is no longer available.");
    const quantity = Number(item.quantity);
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10) throw fail(400, "Product quantities must be between 1 and 10.");
    quantities.set(item.id, (quantities.get(item.id) || 0) + quantity);
  }
  if ([...quantities.values()].some((quantity) => quantity > 10)) throw fail(400, "A product quantity cannot exceed 10.");

  const ids = [...quantities.keys()];
  const products = ids.map((id) => db.prepare("SELECT id, name, price_paise, stock, active FROM products WHERE id = ?").get(id));
  if (products.some((product) => !product || !product.active)) throw fail(409, "A product in your bag is no longer available. Refresh the shop and try again.");
  if (products.some((product) => product.stock < quantities.get(product.id))) throw fail(409, "A product in your bag no longer has enough stock.");
  const subtotal = products.reduce((sum, product) => sum + product.price_paise * quantities.get(product.id), 0);
  if (!Number.isSafeInteger(subtotal) || subtotal <= 0) throw fail(400, "The order total is invalid.");
  const shipping = readiness.shippingFeePaise;
  const total = subtotal + shipping;
  if (!Number.isSafeInteger(total) || total > 100_000_000) throw fail(400, "The order total exceeds the supported limit.");
  const id = randomUUID();
  const accessToken = randomBytes(32).toString("hex");
  const expiresAt = Date.now() + paymentWindowMs;
  const gatewayOrder = await razorpayRequest("orders", {
    method: "POST",
    payload: {
      amount: total,
      currency: "INR",
      receipt: `mochi_${id.replaceAll("-", "")}`,
      notes: { store_order_id: id },
      expire_by: Math.floor(expiresAt / 1000),
    },
  });
  if (!gatewayOrder?.id || gatewayOrder.amount !== total || gatewayOrder.currency !== "INR") {
    throw fail(502, "The payment provider returned an invalid order. Please try again.");
  }

  transaction(() => {
    for (const product of products) {
      const quantity = quantities.get(product.id);
      const result = db.prepare("UPDATE products SET stock = stock - ?, updated_at = ? WHERE id = ? AND active = 1 AND stock >= ? AND price_paise = ?")
        .run(quantity, new Date().toISOString(), product.id, quantity, product.price_paise);
      if (result.changes !== 1) throw fail(409, "Product availability changed. Refresh your bag and try again.");
    }
    db.prepare(`
      INSERT INTO orders (
        id, access_hash, name_cipher, email_cipher, phone_cipher, address_cipher, postal_code_cipher,
        subtotal_paise, shipping_paise, total_paise, shipping_provider, status, gateway_order_id, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_payment', ?, ?, ?)
    `).run(
      id, hash(accessToken), encryptValue(customer.name), encryptValue(customer.email),
      encryptValue(customer.phone), encryptValue(customer.address), encryptValue(customer.postalCode),
      subtotal, shipping, total, readiness.shippingProvider, gatewayOrder.id, new Date().toISOString(), expiresAt,
    );
    const addLine = db.prepare("INSERT INTO order_items (order_id, product_id, product_name, quantity, unit_price_paise) VALUES (?, ?, ?, ?, ?)");
    for (const product of products) addLine.run(id, product.id, product.name, quantities.get(product.id), product.price_paise);
  });

  return {
    id,
    accessToken,
    expiresAt: new Date(expiresAt).toISOString(),
    amountPaise: total,
    subtotalPaise: subtotal,
    shippingPaise: shipping,
    providerOrderId: gatewayOrder.id,
    keyId: process.env.RAZORPAY_KEY_ID,
    customer: { name: customer.name, email: customer.email, phone: customer.phone },
  };
}

async function verifyPayment(input) {
  if (!input || typeof input !== "object") throw fail(400, "Payment verification data is missing.");
  const orderId = requiredText(input.orderId, "Order", 36);
  const accessToken = requiredText(input.accessToken, "Order access token", 64);
  const paymentId = requiredText(input.razorpay_payment_id, "Payment reference", 100);
  const providerOrderId = requiredText(input.razorpay_order_id, "Payment order reference", 100);
  const signature = requiredText(input.razorpay_signature, "Payment signature", 128);
  if (!/^[\da-f]{64}$/i.test(accessToken) || !/^[\da-f]{64}$/i.test(signature)) throw fail(400, "Payment verification could not be completed.");
  const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(orderId);
  if (!order || !secureEqual(order.access_hash, hash(accessToken))) throw fail(404, "Order not found.");
  if (order.status === "paid" || order.status === "processing" || order.status === "shipped" || order.status === "delivered") {
    return { id: order.id, status: order.status };
  }
  if (order.status !== "awaiting_payment" && order.status !== "payment_review" && order.status !== "payment_expired") {
    throw fail(409, "This payment session has expired. Please start checkout again.");
  }
  if (!secureEqual(order.gateway_order_id, providerOrderId)) throw fail(400, "Payment order reference does not match.");
  const expected = createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
    .update(`${providerOrderId}|${paymentId}`)
    .digest("hex");
  if (!secureEqual(expected, signature)) throw fail(400, "Payment signature verification failed.");

  const payment = await razorpayRequest(`payments/${encodeURIComponent(paymentId)}`);
  if (
    payment.order_id !== order.gateway_order_id ||
    payment.amount !== order.total_paise ||
    payment.currency !== "INR" ||
    payment.status !== "captured" ||
    payment.captured !== true
  ) {
    throw fail(409, "The payment provider has not confirmed a captured payment. Your order is not marked paid.");
  }
  if (order.status === "payment_review") return { id: order.id, status: order.status };
  if (order.status === "payment_expired" || order.expires_at <= Date.now()) {
    db.prepare("UPDATE orders SET status = 'payment_review', gateway_payment_id = ? WHERE id = ? AND status IN ('awaiting_payment', 'payment_expired')")
      .run(paymentId, order.id);
    return { id: order.id, status: "payment_review" };
  }
  db.prepare("UPDATE orders SET status = 'paid', gateway_payment_id = ? WHERE id = ? AND status = 'awaiting_payment'")
    .run(paymentId, order.id);
  const updated = db.prepare("SELECT status FROM orders WHERE id = ?").get(order.id);
  return { id: order.id, status: updated.status };
}

async function handleRazorpayWebhook(req) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET || "";
  if (!secret) throw fail(503, "Payment webhook verification is not configured.");
  const signature = req.headers["x-razorpay-signature"] || "";
  if (!/^[\da-f]{64}$/i.test(signature)) throw fail(400, "Payment webhook signature is missing.");
  const rawBody = await readBody(req, 1024 * 1024);
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  if (!secureEqual(expected, signature)) throw fail(400, "Payment webhook signature is invalid.");
  let event;
  try {
    event = JSON.parse(rawBody.toString("utf8"));
  } catch {
    throw fail(400, "Payment webhook data is invalid.");
  }
  if (event.event !== "payment.captured") return { received: true };
  const payment = event.payload?.payment?.entity;
  if (!payment || typeof payment.id !== "string" || typeof payment.order_id !== "string") {
    throw fail(400, "Captured payment details are incomplete.");
  }
  const order = db.prepare("SELECT * FROM orders WHERE gateway_order_id = ?").get(payment.order_id);
  if (!order) throw fail(404, "Payment order was not found.");
  if (
    payment.amount !== order.total_paise ||
    payment.currency !== "INR" ||
    payment.status !== "captured" ||
    payment.captured !== true
  ) {
    throw fail(409, "Captured payment does not match the order.");
  }
  if (["paid", "processing", "shipped", "delivered"].includes(order.status)) return { received: true };
  if (order.status === "payment_review") return { received: true };
  if (order.status === "payment_expired") {
    db.prepare("UPDATE orders SET status = 'payment_review', gateway_payment_id = ? WHERE id = ? AND status = 'payment_expired'")
      .run(payment.id, order.id);
    return { received: true, reviewRequired: true };
  }
  if (order.status !== "awaiting_payment") return { received: true };
  if (order.expires_at <= Date.now()) {
    db.prepare("UPDATE orders SET status = 'payment_review', gateway_payment_id = ? WHERE id = ? AND status = 'awaiting_payment'")
      .run(payment.id, order.id);
    return { received: true, reviewRequired: true };
  }
  db.prepare("UPDATE orders SET status = 'paid', gateway_payment_id = ? WHERE id = ? AND status = 'awaiting_payment'")
    .run(payment.id, order.id);
  return { received: true };
}

function safeOrderRow(row, includeAddress = false) {
  const items = db.prepare("SELECT product_name, quantity, unit_price_paise FROM order_items WHERE order_id = ?").all(row.id);
  const result = {
    id: row.id,
    status: row.status,
    subtotalPaise: row.subtotal_paise,
    shippingPaise: row.shipping_paise,
    totalPaise: row.total_paise,
    shippingProvider: row.shipping_provider,
    createdAt: row.created_at,
    trackingNumber: row.tracking_number,
    trackingUrl: row.tracking_url,
    items: items.map((item) => ({
      name: item.product_name,
      quantity: item.quantity,
      unitPricePaise: item.unit_price_paise,
    })),
  };
  if (includeAddress) {
    Object.assign(result, {
      customerName: decryptValue(row.name_cipher),
      customerEmail: decryptValue(row.email_cipher),
      customerPhone: decryptValue(row.phone_cipher),
      deliveryAddress: decryptValue(row.address_cipher),
      postalCode: decryptValue(row.postal_code_cipher),
    });
  }
  return result;
}

async function handleApi(req, res, url) {
  const method = req.method;
  const path = url.pathname;
  const readiness = checkoutReadiness();

  if (path === "/api/health" && method === "GET") {
    return jsonResponse(res, 200, { ok: true });
  }
  if (path === "/api/settings" && method === "GET") {
    return jsonResponse(res, 200, readiness);
  }
  if (path === "/api/products" && method === "GET") {
    const rows = db.prepare("SELECT * FROM products WHERE active = 1 ORDER BY created_at DESC").all();
    return jsonResponse(res, 200, rows.map(publicProduct));
  }
  if (path === "/api/session" && method === "GET") {
    const session = managerSession(req);
    return jsonResponse(res, 200, { authenticated: Boolean(session), csrfToken: session?.csrf_token || null });
  }
  if (path === "/api/login" && method === "POST") {
    assertSameOrigin(req);
    enforceLoginLimit(req);
    const input = await readJson(req);
    if (typeof input.password !== "string" || input.password.length < 1 || input.password.length > 256) {
      throw fail(400, "Enter a valid password.");
    }
    const password = input.password;
    if (!verifyManagerPassword(password)) throw fail(401, "The password was not accepted.");
    resetLoginLimit(req);
    const token = randomBytes(32).toString("hex");
    const csrfToken = randomBytes(32).toString("hex");
    const expiresAt = Date.now() + sessionLifetime;
    db.prepare("INSERT INTO sessions (id_hash, csrf_token, expires_at) VALUES (?, ?, ?)").run(hash(token), csrfToken, expiresAt);
    setSessionCookie(res, token, Math.floor(sessionLifetime / 1000));
    return jsonResponse(res, 200, { authenticated: true, csrfToken });
  }
  if (path === "/api/logout" && method === "POST") {
    const session = requireManager(req);
    db.prepare("DELETE FROM sessions WHERE id_hash = ?").run(hash(session.token));
    setSessionCookie(res, "", 0);
    return jsonResponse(res, 200, { authenticated: false });
  }
  if (path === "/api/checkout" && method === "POST") {
    assertSameOrigin(req);
    enforceCheckoutLimit(req);
    const input = await readJson(req);
    return jsonResponse(res, 201, await createOrder(input));
  }
  if (path === "/api/webhooks/razorpay" && method === "POST") {
    return jsonResponse(res, 200, await handleRazorpayWebhook(req));
  }
  if (path === "/api/payment/verify" && method === "POST") {
    assertSameOrigin(req);
    return jsonResponse(res, 200, await verifyPayment(await readJson(req)));
  }
  const orderStatus = /^\/api\/orders\/([\da-f-]{36})\/status$/i.exec(path);
  if (orderStatus && method === "POST") {
    assertSameOrigin(req);
    const input = await readJson(req);
    const token = input.accessToken || "";
    if (!/^[\da-f]{64}$/i.test(token)) throw fail(404, "Order not found.");
    const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(orderStatus[1]);
    if (!order || !secureEqual(order.access_hash, hash(token))) throw fail(404, "Order not found.");
    return jsonResponse(res, 200, safeOrderRow(order));
  }
  if (path.startsWith("/api/manager/")) {
    requireManager(req);
    if (path === "/api/manager/products" && method === "GET") {
      const rows = db.prepare("SELECT * FROM products WHERE active = 1 ORDER BY created_at DESC").all();
      return jsonResponse(res, 200, rows.map(publicProduct));
    }
    if (path === "/api/manager/products" && method === "POST") {
      const input = productInput(await readJson(req));
      if (!input.photoDataUrl) throw fail(400, "Upload a real product photograph before publishing.");
      const photoName = await savePhoto(input.photoDataUrl);
      try {
        const now = new Date().toISOString();
        const id = randomUUID();
        db.prepare(`
          INSERT INTO products (id, name, category, description, price_paise, stock, delivery_info, photo_name, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, input.name, input.category, input.description, input.pricePaise, input.stock, input.deliveryInfo, photoName, now, now);
        const row = db.prepare("SELECT * FROM products WHERE id = ?").get(id);
        return jsonResponse(res, 201, publicProduct(row));
      } catch (error) {
        await unlink(resolve(uploadDir, photoName)).catch(() => {});
        throw error;
      }
    }
    const productRoute = /^\/api\/manager\/products\/([\da-f-]{36})$/i.exec(path);
    if (productRoute && method === "PUT") {
      const current = db.prepare("SELECT * FROM products WHERE id = ? AND active = 1").get(productRoute[1]);
      if (!current) throw fail(404, "Product not found.");
      const input = productInput(await readJson(req), current);
      const photoName = input.photoDataUrl ? await savePhoto(input.photoDataUrl) : current.photo_name;
      const now = new Date().toISOString();
      db.prepare(`
        UPDATE products SET name = ?, category = ?, description = ?, price_paise = ?, stock = ?,
        delivery_info = ?, photo_name = ?, updated_at = ? WHERE id = ? AND active = 1
      `).run(input.name, input.category, input.description, input.pricePaise, input.stock, input.deliveryInfo, photoName, now, current.id);
      return jsonResponse(res, 200, publicProduct(db.prepare("SELECT * FROM products WHERE id = ?").get(current.id)));
    }
    if (productRoute && method === "DELETE") {
      const result = db.prepare("UPDATE products SET active = 0, updated_at = ? WHERE id = ? AND active = 1")
        .run(new Date().toISOString(), productRoute[1]);
      if (result.changes !== 1) throw fail(404, "Product not found.");
      return jsonResponse(res, 200, { deleted: true });
    }
    if (path === "/api/manager/orders" && method === "GET") {
      const orders = db.prepare("SELECT * FROM orders ORDER BY created_at DESC LIMIT 100").all();
      return jsonResponse(res, 200, orders.map((order) => safeOrderRow(order, true)));
    }
    const orderRoute = /^\/api\/manager\/orders\/([\da-f-]{36})$/i.exec(path);
    if (orderRoute && method === "PATCH") {
      const input = await readJson(req);
      const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(orderRoute[1]);
      if (!order) throw fail(404, "Order not found.");
      const status = input.status;
      const transitions = {
        paid: ["processing"],
        processing: ["shipped"],
        shipped: ["delivered"],
      };
      if (!transitions[order.status]?.includes(status)) throw fail(409, "This order status cannot be changed in that way.");
      let trackingNumber = order.tracking_number;
      let trackingUrl = order.tracking_url;
      if (status === "shipped") {
        trackingNumber = requiredText(input.trackingNumber, "Tracking number", 100);
        trackingUrl = requiredText(input.trackingUrl, "Tracking URL", 500);
        let parsed;
        try {
          parsed = new URL(trackingUrl);
        } catch {
          throw fail(400, "Enter a valid tracking URL from your delivery provider.");
        }
        if (parsed.protocol !== "https:") throw fail(400, "Tracking links must use HTTPS.");
      }
      db.prepare("UPDATE orders SET status = ?, tracking_number = ?, tracking_url = ? WHERE id = ?")
        .run(status, trackingNumber, trackingUrl, order.id);
      return jsonResponse(res, 200, safeOrderRow(db.prepare("SELECT * FROM orders WHERE id = ?").get(order.id)));
    }
  }
  throw fail(404, "This page or action was not found.");
}

const staticFiles = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/style.css", ["style.css", "text/css; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
]);

async function serveStatic(req, res, url) {
  if (req.method !== "GET" && req.method !== "HEAD") throw fail(405, "This request method is not supported.");
  const media = /^\/media\/([a-f\d-]{36}\.(?:jpg|png|webp))$/i.exec(url.pathname);
  if (media) {
    const file = resolve(uploadDir, basename(media[1]));
    let bytes;
    try {
      bytes = await readFile(file);
    } catch (error) {
      if (error.code === "ENOENT") throw fail(404, "Photograph not found.");
      throw error;
    }
    const type = extname(file) === ".jpg" ? "image/jpeg" : extname(file) === ".png" ? "image/png" : "image/webp";
    res.writeHead(200, {
      "Content-Type": type,
      "Content-Length": bytes.length,
      "Cache-Control": "public, max-age=86400",
      "X-Content-Type-Options": "nosniff",
    });
    return res.end(req.method === "HEAD" ? undefined : bytes);
  }
  const entry = staticFiles.get(url.pathname);
  if (!entry) throw fail(404, "This page was not found.");
  const body = await readFile(resolve(root, entry[0]));
  res.writeHead(200, {
    "Content-Type": entry[1],
    "Content-Length": body.length,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
  });
  return res.end(req.method === "HEAD" ? undefined : body);
}

const server = createServer(async (req, res) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self' https://checkout.razorpay.com; style-src 'self'; img-src 'self' data:; connect-src 'self' https://api.razorpay.com https://checkout.razorpay.com; frame-src https://api.razorpay.com https://checkout.razorpay.com; object-src 'none'; base-uri 'self'; form-action 'self' https://api.razorpay.com https://checkout.razorpay.com; frame-ancestors 'none'",
  );
  if (process.env.NODE_ENV === "production") res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (url.pathname.startsWith("/api/")) await handleApi(req, res, url);
    else await serveStatic(req, res, url);
  } catch (error) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (error.status >= 500) console.error("[server-error]", error.message);
    jsonResponse(res, error.status || 500, {
      error: error.status ? error.message : "Something went wrong. Please try again.",
    });
  }
});

server.listen(port, process.env.HOST || "127.0.0.1", () => {
  console.log(`Mochi Store server listening on ${process.env.HOST || "127.0.0.1"}:${port}`);
});

const expiryTimer = setInterval(() => {
  try {
    db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(Date.now());
    for (const [key, record] of loginAttempts) {
      if (Date.now() - record.startedAt > 15 * 60 * 1000 && record.blockedUntil <= Date.now()) loginAttempts.delete(key);
    }
    for (const [key, record] of checkoutAttempts) {
      if (Date.now() - record.startedAt > 10 * 60 * 1000) checkoutAttempts.delete(key);
    }
    transaction(() => {
      const expired = db.prepare("SELECT id FROM orders WHERE status = 'awaiting_payment' AND expires_at <= ?").all(Date.now());
      const getItems = db.prepare("SELECT product_id, quantity FROM order_items WHERE order_id = ?");
      const restore = db.prepare("UPDATE products SET stock = stock + ?, updated_at = ? WHERE id = ?");
      for (const order of expired) {
        for (const item of getItems.all(order.id)) restore.run(item.quantity, new Date().toISOString(), item.product_id);
        db.prepare("UPDATE orders SET status = 'payment_expired' WHERE id = ? AND status = 'awaiting_payment'").run(order.id);
      }
    });
  } catch (error) {
    console.error("[maintenance-error]", error.message);
  }
}, 60_000);
expiryTimer.unref();

async function shutdown() {
  clearInterval(expiryTimer);
  server.close(() => {
    db.close();
    process.exit(0);
  });
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
