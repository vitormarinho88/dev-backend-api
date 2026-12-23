// Explicit opt-in only. One fictitious payment, no cancellation or deletion.
import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import bcrypt from "bcrypt";
import mongoose from "mongoose";
import { Sequelize } from "sequelize";
import Category from "../src/app/models/category.js";
import Product from "../src/app/models/product.js";
import User from "../src/app/models/user.js";
import Order from "../src/app/schemas/order.js";
import PaymentEvent from "../src/app/schemas/paymentEvent.js";
import { reconcilePayment } from "../src/app/services/paymentConfirmation.js";
import { processEvent } from "../src/app/services/paymentEvents.js";
import { createPaymentIndexes } from "../src/app/services/paymentIndexes.js";
import { creationClient } from "../src/app/services/paymentRecovery.js";
import config from "../src/config/database.cjs";
import { stripe, webhookSecret } from "../src/config/stripe.js";

const origin = "http://localhost:5173";
const uri = "mongodb://127.0.0.1:27017/";
const path = fileURLToPath(import.meta.url);
const routes = "/create-payment-intent";
let stage = "startup";

async function serve() {
  const { db, ids, password, interrupt } = await once(process, "message").then(
    ([m]) => m,
  );
  assert.match(db, /^be09_stripe_[a-f0-9]{32}$/);
  const sql = new Sequelize({
    ...config,
    logging: false,
    pool: { max: 1, min: 1 },
  });
  User.init(sql);
  Product.init(sql);
  Category.init(sql);
  Product.associate(sql.models);
  // Each API process owns a private PostgreSQL temporary users table.
  await sql.query("CREATE TEMP TABLE users (LIKE public.users INCLUDING ALL)");
  for (const id of ids)
    await User.create({
      id,
      name: "BE09",
      email: `${id}@example.com`,
      password_hash: await bcrypt.hash(password, 6),
      admin: false,
    });
  const [rows] = await sql.query(
    "SELECT id,price FROM products WHERE price BETWEEN 50 AND 50000 AND category_id IS NOT NULL ORDER BY price LIMIT 1",
  );
  assert.ok(rows.length);
  await mongoose.connect(uri + db);
  const { default: app } = await import("../src/app.js");
  if (interrupt) {
    const create = creationClient.paymentIntents.create.bind(
      creationClient.paymentIntents,
    );
    creationClient.paymentIntents.create = async (...args) => {
      const result = await create(...args);
      // Terminate before any response or association can reach the client or MongoDB.
      process.send({ created: result.id }, () => process.exit(0));
      return new Promise(() => {});
    };
  }
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  process.send({ port: server.address().port, item: rows[0] });
  process.on("disconnect", () => process.exit(0));
}

async function run() {
  assert.ok(stripe && process.env.STRIPE_CLI_BIN);
  const db = `be09_stripe_${randomUUID().replaceAll("-", "")}`;
  const ids = [randomUUID(), randomUUID()];
  const password = randomBytes(24).toString("hex");
  const attemptId = randomUUID();
  const workers = [];
  let listener, relay, base, delivery, created;
  const start = async (interrupt) => {
    const child = fork(path, ["--api"], {
      silent: true,
      windowsHide: true,
      env: { ...process.env, NODE_ENV: "test", CORS_ALLOWED_ORIGINS: origin },
    });
    workers.push(child);
    child.on("message", (m) => {
      if (m.created) created = m.created;
    });
    const ready = Promise.race([
      once(child, "message").then(([m]) => m),
      once(child, "exit").then(() => {
        throw new Error("API exited");
      }),
    ]);
    child.send({ db, ids, password, interrupt });
    const { port, item } = await ready;
    return { base: `http://127.0.0.1:${port}`, item };
  };
  const call = (url, headers = {}, body) =>
    fetch(url, {
      method: body ? "POST" : "GET",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
    });
  async function login(id) {
    const csrf = async (Cookie) => {
      const result = await call(`${base}/sessions/csrf`, { Cookie });
      return {
        Cookie: [Cookie, result.headers.getSetCookie()[0]?.split(";")[0]]
          .filter(Boolean)
          .join("; "),
        "X-CSRF-Token": (await result.json()).csrfToken,
      };
    };
    const login = await call(`${base}/sessions`, await csrf(""), {
      email: `${id}@example.com`,
      password,
    });
    assert.equal(login.status, 201);
    const cookies = login.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    return { ...(await csrf(cookies)), "Idempotency-Key": attemptId };
  }
  try {
    stage = "clock and test mode";
    const balance = await stripe.balance.retrieve();
    assert.equal(balance.livemode, false);
    assert.ok(
      Math.abs(Date.now() - Date.parse(balance.lastResponse.headers.date)) <
        5000,
    );
    stage = "listener";
    const forward = () =>
      fetch(`${base}/webhooks/stripe`, {
        method: "POST",
        headers: delivery.headers,
        body: delivery.body,
      }).then((r) => r.status);
    let received;
    const ack = new Promise((resolve) => {
      received = resolve;
    });
    relay = createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        const signature = req.headers["stripe-signature"];
        const event = stripe.webhooks.constructEvent(
          body,
          signature,
          webhookSecret,
        );
        if (
          event.data.object.id !== created ||
          event.type !== "payment_intent.succeeded"
        ) {
          res.writeHead(400).end();
          return;
        }
        delivery = {
          headers: {
            "Content-Type": "application/json",
            "Stripe-Signature": signature,
          },
          body,
        };
        const result = await forward();
        received({ result, id: event.id });
        res.writeHead(result).end();
      } catch {
        res.writeHead(503).end();
      }
    });
    relay.listen(0, "127.0.0.1");
    await once(relay, "listening");
    listener = spawn(
      process.env.STRIPE_CLI_BIN,
      [
        "listen",
        "--events",
        "payment_intent.succeeded,payment_intent.processing,payment_intent.payment_failed,payment_intent.canceled",
        "--forward-to",
        `http://127.0.0.1:${relay.address().port}/webhooks/stripe`,
      ],
      {
        windowsHide: true,
        env: { ...process.env, STRIPE_API_KEY: process.env.STRIPE_SECRET_KEY },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    await new Promise((resolve, reject) => {
      let output = "";
      const timer = setTimeout(
        () => reject(new Error("Listener timeout")),
        25000,
      );
      function inspect(bytes) {
        output += bytes.toString();
        const key = output.match(/whsec_[A-Za-z0-9]{24,}/)?.[0];
        if (!key) return;
        clearTimeout(timer);
        if (key !== webhookSecret) reject(new Error("Listener mismatch"));
        else resolve();
      }
      listener.on("error", reject);
      listener.on("exit", () => {
        clearTimeout(timer);
        reject(new Error("Listener closed"));
      });
      listener.stdout.on("data", inspect);
      listener.stderr.on("data", inspect);
    });
    console.log(
      "Active listener matches configured webhook secret. Test mode and clock verified.",
    );
    stage = "isolated setup";
    await mongoose.connect(uri + db);
    await createPaymentIndexes();
    const [a, b] = await Promise.all([start(true), start(true)]);
    base = a.base;
    stage = "authenticated sessions";
    const headers = await login(ids[0]);
    const cart = { products: [{ id: a.item.id, quantity: 1 }] };
    stage = "concurrent checkout and crash";
    console.log("Isolated DB", db);
    const calls = await Promise.allSettled(
      [a, b, a, b].map((api) => call(api.base + routes, headers, cart)),
    );
    assert.ok(calls.some((r) => r.status === "rejected"));
    for (const r of calls)
      if (r.status === "fulfilled") assert.equal(r.value.status, 202);
    for (let i = 0; i < 20 && !created; i++) await sleep(100);
    assert.ok(created);
    console.log("Interrupted after Stripe creation", created);
    assert.equal(await Order.countDocuments(), 1);
    const order = await Order.findOne().lean();
    assert.equal(order.payment.financialStatus, "creating");
    assert.equal(order.payment.paymentIntentId, undefined);
    for (const child of workers) if (child.connected) child.disconnect();
    stage = "restart and recovery";
    base = (await start(false)).base;
    const owner = await login(ids[0]),
      other = await login(ids[1]);
    const query = `/checkouts/${order.checkoutId}`;
    assert.equal(
      (await call(`${base}/checkouts/by-attempt`, owner)).status,
      200,
    );
    assert.equal((await call(base + query, other)).status, 404);
    const early = process.argv.includes("--early-webhook");
    async function confirm() {
      stage = "one test confirmation";
      const pi = await stripe.paymentIntents.retrieve(created);
      assert.ok(
        !pi.livemode &&
          pi.status === "requires_payment_method" &&
          pi.metadata.userId === ids[0] &&
          pi.metadata.checkoutId === order.checkoutId &&
          pi.amount === a.item.price &&
          pi.currency === "brl",
      );
      assert.equal(listener.exitCode, null);
      await stripe.paymentIntents.confirm(
        created,
        { payment_method: "pm_card_visa", return_url: `${origin}/complete` },
        { idempotencyKey: `verify-${order.checkoutId}` },
      );
      stage = "signed delivery";
      const event = await Promise.race([
        ack,
        sleep(45000, null, { ref: false }),
      ]);

      return event;
    }
    // Test client deliberately pays its own test intent before the interrupted API can bind it.
    const earlyEvent = early ? await confirm() : null;
    if (early) {
      assert.equal(earlyEvent?.result, 503);
      assert.equal(
        (await PaymentEvent.findById(earlyEvent.id)).status,
        "pending",
      );
      assert.equal(
        (await Order.findOne().lean()).payment.paymentIntentId,
        undefined,
      );
    }
    await sleep(Math.max(0, +order.recovery.leaseUntil - Date.now() + 200));
    const replay = await call(base + routes, owner, cart);
    assert.equal(replay.status, 200);
    const data = await replay.json();
    assert.equal(data.checkoutId, order.checkoutId);
    assert.ok(data.replayed && !data.clientSecret);
    const bound = await Order.findOne().lean();
    assert.equal(bound.payment.paymentIntentId, created);
    assert.equal(bound.recovery.dispatchCount, 1);
    assert.equal(
      (await call(`${base + query}/client-secret`, other, {})).status,
      404,
    );
    if (!early) {
      const secret = await call(`${base + query}/client-secret`, owner, {});
      assert.equal(secret.status, 200);
      assert.equal(secret.headers.get("cache-control"), "no-store");
      assert.ok(
        (await secret.json()).clientSecret.startsWith(`${created}_secret_`),
      );
    }
    const event = earlyEvent ?? (await confirm());
    assert.equal(event?.result, early ? 503 : 200);
    if (early) {
      assert.equal(bound.payment.financialStatus, "confirmed");
      await processEvent(await PaymentEvent.findById(event.id).lean());
      assert.equal((await PaymentEvent.findById(event.id)).status, "done");
    }
    console.log("Real signed event", event.id, event.result);
    assert.deepEqual(await Promise.all([forward(), forward()]), [200, 200]);
    const paid = await Order.findOne().lean();
    assert.equal(paid.payment.financialStatus, "confirmed");
    assert.equal(
      paid.payment.revision,
      bound.payment.revision + (early ? 0 : 1),
    );
    if (!early) assert.equal(paid.payment.lastEventId, event.id);
    assert.equal(paid.status, "Pedido Realizado");
    assert.equal(
      (await call(`${base + query}/client-secret`, owner, {})).status,
      409,
    );
    assert.equal(
      (await call(base + routes, owner, cart).then((r) => r.json()))
        .financialStatus,
      "confirmed",
    );
    assert.equal(await reconcilePayment(created), "confirmed");
    assert.equal(await Order.countDocuments(), 1);
    stage = "provider inventory";
    const matches = [];
    for await (const intent of stripe.paymentIntents.list({
      created: { gte: Math.floor(+order.createdAt / 1000) - 60 },
      limit: 100,
    })) {
      if (intent.metadata.checkoutId === order.checkoutId)
        matches.push(intent.id);
    }
    assert.deepEqual(matches, [created]);
    const verified = await stripe.paymentIntents.retrieve(created);
    assert.ok(
      verified.livemode === false &&
        verified.status === "succeeded" &&
        verified.amount_received === a.item.price,
    );
    console.log({
      checkout: order.checkoutId,
      intent: created,
      charge: verified.latest_charge,
      event: event.id,
      amount: verified.amount_received,
      currency: verified.currency,
      intents: matches.length,
      orders: 1,
      confirmed: true,
    });
  } finally {
    for (const worker of workers) if (worker.connected) worker.disconnect();
    listener?.kill();
    relay?.close();
    await mongoose.disconnect();
  }
}

if (process.argv[2] === "--api" && process.send)
  serve().catch(() => process.exit(1));
else if (process.argv[2] === "--run-test-payment")
  run().catch(() => {
    console.error("Integration failed at", stage);
    process.exitCode = 1;
  });
