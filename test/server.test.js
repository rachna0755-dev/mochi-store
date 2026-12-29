import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, scryptSync } from "node:crypto";

let server;
let baseUrl;
let tempDirectory;
let cookie;
let csrfToken;

async function unusedPort() {
  const listener = createServer();
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function waitForServer() {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) throw new Error("Store server exited before starting.");
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error("Store server did not start in time.");
}

async function call(path, { method = "GET", body, authenticated = false, origin = true } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (origin !== false && method !== "GET") headers.Origin = origin === true ? baseUrl : origin;
  if (authenticated) {
    headers.Cookie = cookie;
    headers["X-CSRF-Token"] = csrfToken;
  }
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const result = await response.json();
  return { response, result };
}

before(async () => {
  tempDirectory = await mkdtemp(join(tmpdir(), "mochi-store-test-"));
  const password = "test-manager-password-only";
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64);
  const port = await unusedPort();
  baseUrl = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ["server.js"], {
    cwd: new URL("..", import.meta.url),
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      NODE_ENV: "test",
      MOCHI_DATA_DIR: tempDirectory,
      MOCHI_MANAGER_PASSWORD_HASH: `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`,
      MOCHI_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
      MOCHI_SHIPPING_PROVIDER_NAME: "",
      MOCHI_SHIPPING_FEE_PAISE: "",
      RAZORPAY_KEY_ID: "",
      RAZORPAY_KEY_SECRET: "",
      RAZORPAY_WEBHOOK_SECRET: "",
    },
    stdio: "ignore",
  });
  await waitForServer();
});

after(async () => {
  if (server && server.exitCode === null) {
    server.kill("SIGTERM");
    await new Promise((resolve) => server.once("exit", resolve));
  }
  if (tempDirectory) await rm(tempDirectory, { recursive: true, force: true });
});

test("the public shop starts without fictional products and checkout is gated", async () => {
  const homepage = await fetch(baseUrl);
  assert.equal(homepage.status, 200);
  const html = await homepage.text();
  assert.match(html, /A softer kind of shopping/);
  assert.doesNotMatch(html, /Mochi Bottle|Momo Mini Plush|Momo Sticker Pack/);
  const products = await call("/api/products");
  assert.deepEqual(products.result, []);
  const settings = await call("/api/settings");
  assert.equal(settings.result.checkoutReady, false);
  assert.equal(settings.result.shippingProvider, null);
});

test("manager actions require login and CSRF protection", async () => {
  const unauthorized = await call("/api/manager/products");
  assert.equal(unauthorized.response.status, 401);

  const wrongOrigin = await call("/api/login", {
    method: "POST",
    body: { password: "test-manager-password-only" },
    origin: "https://attacker.example",
  });
  assert.equal(wrongOrigin.response.status, 403);
  const rejectedOrigin = await call("/api/manager/products", {
    method: "POST",
    body: {},
    authenticated: false,
  });
  assert.equal(rejectedOrigin.response.status, 401);

  const login = await call("/api/login", {
    method: "POST",
    body: { password: "test-manager-password-only" },
  });
  assert.equal(login.response.status, 200);
  cookie = login.response.headers.get("set-cookie").split(";")[0];
  csrfToken = login.result.csrfToken;
  const noCsrf = await fetch(`${baseUrl}/api/manager/products`, {
    method: "POST",
    headers: { Cookie: cookie, Origin: baseUrl, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(noCsrf.status, 403);
});

test("manager can publish, edit, and remove products with genuine image uploads", async () => {
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const product = {
    name: "Test product",
    category: "Test",
    description: "An explicitly test-only product created in temporary test storage.",
    price: "12.34",
    stock: 5,
    deliveryInfo: "Test delivery information.",
    photoDataUrl: `data:image/png;base64,${png.toString("base64")}`,
  };
  const created = await call("/api/manager/products", {
    method: "POST",
    body: product,
    authenticated: true,
  });
  assert.equal(created.response.status, 201);
  assert.equal(created.result.pricePaise, 1234);
  assert.equal(created.result.stock, 5);
  assert.match(created.result.photoUrl, /^\/media\/[\da-f-]+\.png$/i);
  assert.equal((await fetch(`${baseUrl}${created.result.photoUrl}`)).status, 200);

  const invalidPrice = await call(`/api/manager/products/${created.result.id}`, {
    method: "PUT",
    body: { ...product, price: "-1", photoDataUrl: undefined },
    authenticated: true,
  });
  assert.equal(invalidPrice.response.status, 400);

  const edited = await call(`/api/manager/products/${created.result.id}`, {
    method: "PUT",
    body: { ...product, price: "20", stock: 0, photoDataUrl: undefined },
    authenticated: true,
  });
  assert.equal(edited.response.status, 200);
  assert.equal(edited.result.pricePaise, 2000);
  assert.equal(edited.result.stock, 0);

  const removed = await call(`/api/manager/products/${created.result.id}`, {
    method: "DELETE",
    authenticated: true,
  });
  assert.equal(removed.response.status, 200);
  assert.deepEqual((await call("/api/products")).result, []);
});
