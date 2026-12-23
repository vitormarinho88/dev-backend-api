import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import Product from "../src/app/models/product.js";
import User from "../src/app/models/user.js";
import Order from "../src/app/schemas/order.js";
import PaymentEvent from "../src/app/schemas/paymentEvent.js";
import { createPaymentIndexes } from "../src/app/services/paymentIndexes.js";
import {
  claim,
  markDispatch,
  release,
  retryWindowMs,
} from "../src/app/services/paymentLease.js";

const child = process.argv[2] === "--reserve";
const origin = "http://localhost:5173";
const db = child
  ? process.argv[3]
  : `be09_sim_${randomUUID().replaceAll("-", "")}`;
assert.match(db, /^be09_sim_[0-9a-f]{32}$/);
const connect = () =>
  mongoose.connect(`mongodb://127.0.0.1:27017/${db}`, {
    serverSelectionTimeoutMS: 3000,
  });
if (!child)
  Object.assign(process.env, {
    NODE_ENV: "test",
    CORS_ALLOWED_ORIGINS: origin,
    JWT_SECRET: randomBytes(32).toString("hex"),
    CSRF_SECRET: randomBytes(32).toString("base64url"),
    STRIPE_SECRET_KEY: `sk_test_${randomBytes(32).toString("hex")}`,
    STRIPE_WEBHOOK_SECRET: `whsec_${randomBytes(32).toString("hex")}`,
  });
const { stripe, webhookSecret } = await import("../src/config/stripe.js");
const { default: app } = await import("../src/app.js");
const { reserve } = await import("../src/app/services/checkoutAttempt.js");
const { recoverOrder, recoverReviewed, createParams, creationClient } =
  await import("../src/app/services/paymentRecovery.js");
const { processEvent } = await import("../src/app/services/paymentEvents.js");
const { runBatch } = await import("../scripts/paymentRecoveryWorker.js");
const products = [7, 9].map((id) => ({ id, quantity: 1 }));
const catalog = async () =>
  products.map(({ id }) => ({
    id,
    name: "Fixture",
    category: { name: "Test" },
    url: "/x",
    price: 500,
  }));
const input = (userId = randomUUID(), attemptId = randomUUID()) => ({
  userId,
  userName: "Buyer",
  checkout: {
    attemptId,
    quantities: new Map([
      [7, 1],
      [9, 1],
    ]),
  },
});
if (child) {
  await connect();
  Product.findAll = catalog;
  const { order } = await reserve(input(process.argv[4], process.argv[5]));
  await mongoose.disconnect();
  process.send({ checkoutId: order.checkoutId });
} else {
  let base, server, create, read, price, owner, other, reference;
  const intents = new Map();
  function fixture(params) {
    const id = `pi_${randomUUID().replaceAll("-", "")}`;
    return {
      ...params,
      id,
      livemode: false,
      object: "payment_intent",
      status: "requires_payment_method",
      amount_received: 0,
      client_secret: `${id}_secret_fixture`,
    };
  }
  async function auth(id) {
    const token = jwt.sign(
      { id, name: "Buyer", admin: false },
      process.env.JWT_SECRET,
      { jwtid: randomUUID(), expiresIn: "1h" },
    );
    const Cookie = `devgamers_session=${token}`;
    const csrf = await fetch(`${base}/sessions/csrf`, {
      headers: { Cookie, Origin: origin },
    });
    return {
      Cookie: `${Cookie}; ${csrf.headers.getSetCookie()[0].split(";")[0]}`,
      Origin: origin,
      "X-CSRF-Token": (await csrf.json()).csrfToken,
      "Content-Type": "application/json",
      "Idempotency-Key": reference,
    };
  }
  const call = (path, headers = owner, body) =>
    fetch(base + path, {
      method: body ? "POST" : "GET",
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
  const post = (headers = owner, cart = products) =>
    call("/create-payment-intent", headers, { products: cart });
  const get = (id) => Order.findOne({ checkoutId: id }).lean();
  const due = async (id) => {
    await Order.collection.updateOne(
      { checkoutId: id },
      { $set: { "recovery.nextRetryAt": new Date(0) } },
    );
    return get(id);
  };
  const fresh = async () => (await reserve(input())).order;
  before(async () => {
    await connect();
    await createPaymentIndexes();
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    server?.close();
    if (mongoose.connection.name === db && db.startsWith("be09_sim_")) {
      await Order.collection.drop();
      await PaymentEvent.collection.drop();
    }
    await mongoose.disconnect();
  });
  beforeEach(async (t) => {
    reference = randomUUID();
    owner = await auth(randomUUID());
    other = await auth(randomUUID());
    t.mock.method(User, "findByPk", async (id) => ({ id }));
    price = t.mock.method(Product, "findAll", catalog);
    create = t.mock.method(
      creationClient.paymentIntents,
      "create",
      async (params, { idempotencyKey: key }) => {
        if (!intents.has(key)) intents.set(key, fixture(params));
        return intents.get(key);
      },
    );
    read = t.mock.method(stripe.paymentIntents, "retrieve", async (id) =>
      [...intents.values()].find((i) => i.id === id),
    );
    t.mock.method(stripe.events, "list", async () => ({
      data: [],
      has_more: false,
    }));
    t.mock.method(console, "error", () => {});
  });
  test("separate Node processes reserve one durable snapshot", async () => {
    const id = randomUUID();
    const results = await Promise.all(
      Array.from({ length: 3 }, async () => {
        const worker = fork(
          new URL(import.meta.url),
          ["--reserve", db, id, reference],
          { silent: true, execArgv: [] },
        );
        const received = once(worker, "message");
        const [code] = await once(worker, "exit");
        assert.equal(code, 0);
        return (await received)[0].checkoutId;
      }),
    );
    assert.equal(new Set(results).size, 1);
    assert.equal(await Order.countDocuments({ "attempt.id": reference }), 1);
    const order = await get(results[0]);
    await recoverOrder(order);
    assert.equal(create.mock.callCount(), 1);
  });
  test("valid reference is mandatory before pricing and every response is no-store", async () => {
    const { "Idempotency-Key": unused, ...headers } = owner;
    for (const h of [headers, { ...headers, "Idempotency-Key": "invalid" }]) {
      const res = await post(h);
      assert.equal(res.status, 400);
      assert.equal(res.headers.get("cache-control"), "no-store");
    }
    assert.equal(price.mock.callCount(), 0);
    assert.equal(create.mock.callCount(), 0);
  });
  test("HTTP concurrency and another session recover one immutable checkout without repricing", async () => {
    const responses = await Promise.all(
      Array.from({ length: 10 }, () => post()),
    );
    const data = await Promise.all(responses.map((r) => r.json()));
    assert.ok(responses.every((r) => [200, 202].includes(r.status)));
    assert.equal(new Set(data.map((d) => d.checkoutId)).size, 1);
    assert.equal(create.mock.callCount(), 1);
    const id = data[0].checkoutId;
    const order = await get(id);
    price.mock.mockImplementation(async () => {
      throw new Error("Catalog offline");
    });
    const again = await auth(order.user.id);
    const replay = await post(again, [...products].reverse());
    assert.equal(replay.status, 200);
    const body = await replay.json();
    assert.ok(body.replayed && !body.clientSecret);
    assert.equal(body.amountCents, 1000);
    assert.equal((await post(again, [products[0]])).status, 409);
    assert.equal(
      (await post(again, [products[0], { id: 9, quantity: 2 }])).status,
      409,
    );
    const recovered = await call("/checkouts/by-attempt", again).then((r) =>
      r.json(),
    );
    assert.equal(recovered.checkoutId, id);
    assert.deepEqual(
      recovered.products,
      products.map((p) => ({ ...p, unitPriceCents: 500, subtotalCents: 500 })),
    );
    assert.equal((await call("/checkouts/by-attempt", other)).status, 404);
    assert.deepEqual((await get(id)).snapshot, order.snapshot);
    assert.equal(create.mock.callCount(), 1);
    await assert.rejects(
      Order.updateOne(
        { checkoutId: id },
        { $set: { "attempt.id": randomUUID() } },
      ),
    );
  });
  test("equal carts are independent across owners or references and paginated within the owner", async () => {
    const ids = [];
    for (const h of [
      owner,
      other,
      { ...owner, "Idempotency-Key": randomUUID() },
    ])
      ids.push((await (await post(h)).json()).checkoutId);
    assert.equal(new Set(ids).size, 3);
    const page = await call("/checkouts?scope=pending&limit=1").then((r) =>
      r.json(),
    );
    const next = await call(
      `/checkouts?scope=recent&limit=1&cursor=${page.nextCursor}`,
    ).then((r) => r.json());
    assert.deepEqual(
      new Set([page.items[0].checkoutId, next.items[0].checkoutId]),
      new Set([ids[0], ids[2]]),
    );
    assert.equal((await call("/checkouts?limit=21")).status, 400);
    assert.equal((await call("/checkouts?cursor=invalid")).status, 400);
  });
  test("client secret is private, requires CSRF, checks the latest provider state and is throttled", async () => {
    const { checkoutId } = await post().then((r) => r.json());
    const path = `/checkouts/${checkoutId}/client-secret`;
    assert.equal((await call(path, {}, {})).status, 401);
    assert.equal(
      (await call(path, { ...owner, "X-CSRF-Token": "bad" }, {})).status,
      403,
    );
    assert.equal((await call(path, other, {})).status, 404);
    assert.equal(read.mock.callCount(), 0);
    const secret = await call(path, owner, {});
    assert.equal(secret.status, 200);
    assert.equal(secret.headers.get("cache-control"), "no-store");
    assert.ok((await secret.json()).clientSecret);
    assert.ok(!JSON.stringify(await get(checkoutId)).includes("_secret_"));
    read.mock.mockImplementation(async () => ({
      ...intents.get(`checkout-${checkoutId}`),
      status: "succeeded",
      amount_received: 1000,
    }));
    for (let i = 0; i < 5; i++)
      assert.equal((await call(path, owner, {})).status, 409);
    assert.equal((await call(path, owner, {})).status, 429);
    assert.equal(create.mock.callCount(), 1);
  });
  test("an expired holder cannot dispatch or commit after takeover", async () => {
    const stale = await fresh();
    assert.ok(await claim(stale));
    const id = stale.checkoutId;
    await Order.collection.updateOne(
      { checkoutId: id },
      { $set: { "recovery.leaseUntil": new Date(0) } },
    );
    assert.equal(await markDispatch(stale), false);
    const winner = await get(id);
    await recoverOrder(winner);
    assert.equal(winner.recovery.leaseGeneration, 2);
    await assert.rejects(
      release(stale, { "payment.financialStatus": "creating" }),
    );
    assert.equal((await get(id)).payment.financialStatus, "awaiting_payment");
    assert.equal(create.mock.callCount(), 1);
  });
  test("lost Stripe response uses identical bounded replay after disconnect and concurrent recovery", async () => {
    const original = create.mock;
    create.mock.mockImplementationOnce(
      async (params, { idempotencyKey: key }) => {
        intents.set(key, fixture(params));
        throw new Error("offline");
      },
    );
    const response = await post();
    assert.equal(response.status, 202);
    const { checkoutId, code } = await response.json();
    assert.equal(code, "PAYMENT_RESULT_UNKNOWN");
    await post();
    assert.equal(create.mock.callCount(), 1);
    await mongoose.disconnect();
    await connect();
    await due(checkoutId);
    await Promise.all(
      Array.from({ length: 6 }, async () =>
        recoverOrder(await get(checkoutId)),
      ),
    );
    assert.equal(original.callCount(), 2);
    assert.deepEqual(original.calls[0].arguments, original.calls[1].arguments);
    const saved = await get(checkoutId);
    assert.equal(
      saved.payment.paymentIntentId,
      intents.get(`checkout-${checkoutId}`).id,
    );
    assert.equal(saved.payment.financialStatus, "awaiting_payment");
  });
  test("cached provider error, expiry and attempt ceiling never initiate an unsafe POST", async () => {
    for (const override of [
      { "recovery.firstDispatchAt": new Date(Date.now() - retryWindowMs) },
      { "recovery.dispatchCount": 3 },
      { "recovery.issue": "provider_error" },
    ]) {
      const order = await fresh();
      assert.ok(await claim(order));
      assert.ok(await markDispatch(order));
      await Order.collection.updateOne(
        { _id: order._id },
        { $set: { ...override, "recovery.leaseUntil": new Date(0) } },
      );
      await recoverOrder(await get(order.checkoutId));
      assert.equal(
        (await get(order.checkoutId)).payment.financialStatus,
        "reconciliation_required",
      );
    }
    assert.equal(create.mock.callCount(), 0);
  });
  test("unbound signed event survives reconnection, verified creation evidence binds once and worker catches up", async (t) => {
    const order = await fresh();
    await claim(order);
    await markDispatch(order);
    const intent = {
      ...fixture(createParams(order)),
      status: "succeeded",
      amount_received: 1000,
    };
    const event = {
      object: "event",
      livemode: false,
      id: "evt_early",
      type: "payment_intent.succeeded",
      data: { object: intent },
    };
    const payload = JSON.stringify(event);
    const signature = stripe.webhooks.generateTestHeaderString({
      payload,
      secret: webhookSecret,
    });
    const deliver = () =>
      fetch(`${base}/webhooks/stripe`, {
        method: "POST",
        body: payload,
        headers: {
          "Stripe-Signature": signature,
          "Content-Type": "application/json",
        },
      });
    assert.equal((await deliver()).status, 503);
    assert.equal((await deliver()).status, 503);
    assert.equal(await PaymentEvent.countDocuments(), 1);
    await mongoose.disconnect();
    await connect();
    const row = await PaymentEvent.findById(event.id).lean();
    assert.ok(!JSON.stringify(row).includes("_secret_"));
    t.mock.method(stripe.events, "retrieve", async () => event);
    stripe.events.list.mock.mockImplementation(async () => ({
      data: [
        {
          ...event,
          type: "payment_intent.created",
          request: { idempotency_key: order.attempt.stripeIdempotencyKey },
        },
      ],
    }));
    read.mock.mockImplementation(async () => intent);
    await Order.collection.updateOne(
      { _id: order._id },
      { $set: { "recovery.leaseUntil": new Date(0) } },
    );
    await recoverOrder(await get(order.checkoutId));
    await Promise.all([processEvent(row), processEvent(row)]);
    assert.equal((await PaymentEvent.findById(event.id)).status, "done");
    assert.equal(
      (await get(order.checkoutId)).payment.financialStatus,
      "confirmed",
    );
    assert.equal((await deliver()).status, 200);
    assert.equal(create.mock.callCount(), 0);
  });
  test("a missed success is reconciled without rewriting the operational status", async () => {
    const { checkoutId } = await post().then((r) => r.json());
    const intent = intents.get(`checkout-${checkoutId}`);
    Object.assign(intent, { status: "succeeded", amount_received: 1000 });
    await due(checkoutId);
    await Promise.all([runBatch(), runBatch()]);
    assert.equal(
      (await call(`/checkouts/${checkoutId}`).then((r) => r.json()))
        .financialStatus,
      "confirmed",
    );
    await Order.updateOne({ checkoutId }, { $set: { status: "Entregue" } });
    assert.equal(
      (await post().then((r) => r.json())).financialStatus,
      "confirmed",
    );
    assert.equal((await get(checkoutId)).status, "Entregue");
    assert.equal(create.mock.callCount(), 1);
  });
  test("stripe-node transport cannot resend on a closed connection", async (t) => {
    create.mock.restore();
    const http = t.mock.method(
      stripe.getApiField("httpClient"),
      "makeRequest",
      async () => {
        throw Object.assign(new Error("socket"), { code: "ECONNRESET" });
      },
    );
    const res = await post();
    assert.equal(res.status, 202);
    const { checkoutId } = await res.json();
    assert.equal(http.mock.callCount(), 1);
    const order = await get(checkoutId);
    assert.equal(order.recovery.dispatchCount, 1);
    assert.equal(order.payment.financialStatus, "association_uncertain");
    assert.equal(
      http.mock.calls[0].arguments[4]["Idempotency-Key"],
      order.attempt.stripeIdempotencyKey,
    );
  });
  test("late operator evidence can recover a quarantined payment, never another create", async () => {
    const order = await fresh();
    await claim(order);
    await markDispatch(order);
    await Order.collection.updateOne(
      { _id: order._id },
      {
        $set: {
          "recovery.firstDispatchAt": new Date(Date.now() - retryWindowMs),
          "recovery.leaseUntil": new Date(0),
        },
      },
    );
    await recoverOrder(await get(order.checkoutId));
    const underReview = await get(order.checkoutId);
    assert.equal(
      underReview.payment.financialStatus,
      "reconciliation_required",
    );
    const intent = {
      ...fixture(createParams(order)),
      status: "succeeded",
      amount_received: 1000,
    };
    stripe.events.list.mock.mockImplementation(async () => ({
      data: [
        {
          type: "payment_intent.created",
          livemode: false,
          request: { idempotency_key: order.attempt.stripeIdempotencyKey },
          data: { object: intent },
        },
      ],
    }));
    read.mock.mockImplementation(async () => intent);
    await recoverReviewed(underReview);
    assert.equal(
      (await get(order.checkoutId)).payment.financialStatus,
      "confirmed",
    );
    assert.equal(create.mock.callCount(), 0);
  });
  test("a failed read before the transport cannot reach Stripe", async (t) => {
    create.mock.restore();
    const transport = t.mock.method(
      stripe.getApiField("httpClient"),
      "makeRequest",
      async () => {
        throw new Error("unexpected");
      },
    );
    t.mock.method(Order, "exists", async () => {
      throw new Error("DB unavailable");
    });
    const response = await post();
    assert.equal(response.status, 202);
    assert.equal(transport.mock.callCount(), 0);
    assert.equal((await response.json()).clientSecret, undefined);
  });
  test("a cached server error triggers evidence checks and review without key rotation", async () => {
    create.mock.mockImplementationOnce(async () => {
      throw Object.assign(new Error("Provider"), { statusCode: 500 });
    });
    const { checkoutId } = await post().then((r) => r.json());
    assert.equal((await get(checkoutId)).recovery.issue, "provider_error");
    await recoverOrder(await due(checkoutId));
    assert.equal(
      (await get(checkoutId)).payment.financialStatus,
      "reconciliation_required",
    );
    assert.equal(create.mock.callCount(), 1);
  });
  test("a late verified payment remains recoverable after transient failures exhaust the worker", async () => {
    const { checkoutId } = await post().then((r) => r.json());
    await Order.collection.updateOne(
      { checkoutId },
      { $set: { "recovery.retryCount": 7 } },
    );
    read.mock.mockImplementationOnce(async () => {
      throw new Error("Provider offline");
    });
    await recoverOrder(await due(checkoutId));
    const order = await get(checkoutId);
    assert.equal(order.payment.financialStatus, "reconciliation_required");
    Object.assign(intents.get(order.attempt.stripeIdempotencyKey), {
      status: "succeeded",
      amount_received: 1000,
    });
    const { reconcilePayment } = await import(
      "../src/app/services/paymentConfirmation.js"
    );
    assert.equal(
      await reconcilePayment(order.payment.paymentIntentId),
      "confirmed",
    );
    assert.equal(create.mock.callCount(), 1);
  });
  for (const committed of [false, true]) {
    test(`Mongo disconnect during binding, committed=${committed}, cannot replace the original intent`, async (t) => {
      const update = Order.updateOne.bind(Order);
      let interrupted = false;
      t.mock.method(Order, "updateOne", async (filter, change) => {
        if (!interrupted && change.$set["payment.paymentIntentId"]) {
          interrupted = true;
          if (committed) await update(filter, change);
          throw new Error("Mongo offline");
        }
        return update(filter, change);
      });
      const lost = await post();
      assert.equal(lost.status, committed ? 503 : 202);
      assert.equal((await lost.json()).clientSecret, undefined);
      const { checkoutId } = await call("/checkouts/by-attempt").then((r) =>
        r.json(),
      );
      const original = await due(checkoutId);
      const intent = intents.get(original.attempt.stripeIdempotencyKey);
      if (!committed) {
        Object.assign(intent, { status: "succeeded", amount_received: 1000 });
        stripe.events.list.mock.mockImplementation(async () => ({
          data: [
            {
              type: "payment_intent.created",
              livemode: false,
              request: {
                idempotency_key: original.attempt.stripeIdempotencyKey,
              },
              data: { object: intent },
            },
          ],
        }));
        await recoverOrder(original);
      }
      const recovered = await post().then((r) => r.json());
      assert.ok(recovered.replayed);
      assert.equal(
        recovered.financialStatus,
        committed ? "awaiting_payment" : "confirmed",
      );
      const saved = await get(checkoutId);
      assert.equal(saved.payment.paymentIntentId, intent.id);
      assert.equal(create.mock.callCount(), 1);
      if (committed) await recoverOrder(saved);
    });
  }
  test("batch maximum, concurrency ceiling and persistent backoff", async () => {
    const batch = await Promise.all(Array.from({ length: 27 }, () => fresh()));
    let active = 0,
      peak = 0;
    create.mock.mockImplementation(async () => {
      peak = Math.max(++active, peak);
      await sleep(10);
      active--;
      throw new Error("socket");
    });
    const result = await runBatch();
    assert.equal(result.orders, 25);
    assert.equal(peak, 3);
    assert.equal(create.mock.callCount(), 25);
    const rows = await Order.find({
      _id: { $in: batch.map((b) => b._id) },
      "recovery.retryCount": 1,
    }).lean();
    assert.equal(rows.length, 25);
    assert.ok(rows.every((o) => o.recovery.nextRetryAt > Date.now()));
    assert.equal((await runBatch()).orders, 2);
  });
}
