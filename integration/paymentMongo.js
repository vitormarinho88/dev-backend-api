import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import Product from "../src/app/models/product.js";
import User from "../src/app/models/user.js";
import Order from "../src/app/schemas/order.js";
import PaymentEvent from "../src/app/schemas/paymentEvent.js";
import { createPaymentIndexes } from "../src/app/services/paymentIndexes.js";

const origin = "http://localhost:5173";
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = randomBytes(32).toString("hex");
process.env.CSRF_SECRET = randomBytes(32).toString("base64url");
process.env.STRIPE_SECRET_KEY = `sk_test_${randomBytes(32).toString("hex")}`;
process.env.STRIPE_WEBHOOK_SECRET = `whsec_${randomBytes(32).toString("hex")}`;
process.env.CORS_ALLOWED_ORIGINS = origin;
const { default: app } = await import("../src/app.js");
const { creationClient } = await import(
  "../src/app/services/paymentRecovery.js"
);
const { stripe, webhookSecret } = await import("../src/config/stripe.js");
const { reconcilePayment } = await import(
  "../src/app/services/paymentConfirmation.js"
);

test("real MongoDB protects snapshots, uniqueness, concurrency and owner-only access", async (t) => {
  const dbName = `be08_${randomUUID().replaceAll("-", "")}`;
  const uri = `mongodb://127.0.0.1:27017/${dbName}`;
  const connect = () =>
    mongoose.connect(uri, { serverSelectionTimeoutMS: 3000 });
  await connect();
  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    server.close();
    if (mongoose.connection.name === dbName) {
      await Order.collection.drop();
      await PaymentEvent.collection.drop();
    }
    await mongoose.disconnect();
  });
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  await mongoose.connection.db.createCollection("orders");
  const buyer = randomUUID(),
    other = randomUUID();
  const legacy = {
    user: { id: other, name: "Legacy" },
    products: [],
    status: "Entregue",
  };
  await Order.collection.insertMany([
    legacy,
    { ...legacy, _id: new mongoose.Types.ObjectId() },
  ]);
  await createPaymentIndexes();
  t.mock.method(User, "findByPk", async (id) => ({ id, admin: id === other }));
  const catalog = t.mock.method(Product, "findAll", async () => [
    {
      id: 7,
      name: "Mouse",
      url: "/mouse",
      price: 1299,
      category: { name: "Test" },
    },
  ]);
  let intent;
  t.mock.method(creationClient.paymentIntents, "create", async (params) => {
    intent = {
      ...params,
      id: "pi_test",
      object: "payment_intent",
      livemode: false,
      status: "requires_payment_method",
      amount_received: 0,
      client_secret: "pi_test_secret_example",
    };
    return intent;
  });
  t.mock.method(stripe.paymentIntents, "retrieve", async () => intent);
  async function auth(id) {
    const token = jwt.sign(
      { id, name: "Buyer", admin: false },
      process.env.JWT_SECRET,
      { algorithm: "HS256", jwtid: randomUUID(), expiresIn: "1h" },
    );
    const Cookie = `devgamers_session=${token}`;
    const response = await fetch(`${base}/sessions/csrf`, {
      headers: { Cookie, Origin: origin },
    });
    return {
      Cookie: `${Cookie}; ${response.headers.getSetCookie()[0].split(";")[0]}`,
      Origin: origin,
      "X-CSRF-Token": (await response.json()).csrfToken,
      "Content-Type": "application/json",
    };
  }
  const owner = await auth(buyer),
    admin = await auth(other);
  const request = (path, headers, method = "GET", body) =>
    fetch(base + path, { method, headers, body: JSON.stringify(body) });
  const cart = {
    products: [{ id: 7, quantity: 2, price: 1 }],
    userId: other,
    financialStatus: "confirmed",
    snapshot: { amountCents: 1 },
  };
  owner["Idempotency-Key"] = randomUUID();
  const created = await request("/create-payment-intent", owner, "POST", cart);
  assert.equal(created.status, 200);
  const { checkoutId } = await created.json();
  const path = `/checkouts/${checkoutId}`;
  const record = await Order.findOne({ checkoutId }).lean();
  assert.equal(record.snapshot.amountCents, 2598);
  assert.equal(record.user.id, buyer);
  assert.equal(record.payment.paymentIntentId, intent.id);
  assert.equal(record.status, undefined);
  assert.equal((await request(path, {})).status, 401);
  assert.equal((await request(path, admin)).status, 404);
  assert.equal(
    (await request(`/checkouts/${randomUUID()}`, owner)).status,
    404,
  );
  assert.equal((await request("/checkouts/invalid", owner)).status, 404);
  assert.equal((await (await request(path, owner)).json()).orderId, null);
  assert.equal((await (await request("/order", owner)).json()).length, 0);
  assert.equal((await (await request("/order", admin)).json()).length, 2);
  assert.equal(
    (
      await request(`/order/${record._id}`, admin, "PUT", {
        status: "Entregue",
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await request("/order", owner, "POST", {
        ...cart,
        paymentIntentId: intent.id,
      })
    ).status,
    410,
  );
  for (const key of [
    "snapshot.amountCents",
    "snapshot.products.0.quantity",
    "user.id",
    "checkoutId",
    "payment.paymentIntentId",
    "payment.financialStatus",
    "payment.livemode",
  ]) {
    await assert.rejects(
      Order.updateOne({ checkoutId }, { $set: { [key]: 1 } }),
    );
  }
  await assert.rejects(Order.replaceOne({ checkoutId }, record));
  await assert.rejects(
    Order.bulkWrite([
      {
        updateOne: {
          filter: { checkoutId },
          update: { $set: { "snapshot.products.0.quantity": 9 } },
        },
      },
    ]),
    /conditional order updates/,
  );
  await assert.rejects(
    Order.collection.insertOne({
      ...record,
      attempt: { ...record.attempt, id: randomUUID() },
      _id: new mongoose.Types.ObjectId(),
      checkoutId: randomUUID(),
    }),
    { code: 11000 },
  );
  await assert.rejects(
    Order.collection.insertOne({
      ...record,
      attempt: { ...record.attempt, id: randomUUID() },
      _id: new mongoose.Types.ObjectId(),
      payment: { ...record.payment, paymentIntentId: "pi_other" },
    }),
    { code: 11000 },
  );

  catalog.mock.mockImplementation(async () => [{ id: 7, price: 1599 }]);
  cart.products[0].quantity = 20;
  intent = { ...intent, status: "succeeded", amount_received: 2598 };
  async function send(id) {
    const payload = JSON.stringify({
      id,
      object: "event",
      livemode: false,
      type: "payment_intent.succeeded",
      data: { object: intent },
    });
    const signature = stripe.webhooks.generateTestHeaderString({
      payload,
      secret: webhookSecret,
    });
    return (
      await fetch(`${base}/webhooks/stripe`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Stripe-Signature": signature,
        },
        body: payload,
      })
    ).status;
  }
  await mongoose.disconnect();
  await connect();
  const results = await Promise.all(
    Array.from({ length: 12 }, (_, i) => send(`evt_${i % 3}`)),
  );
  assert.ok(
    results.every((status) => status === 200),
    JSON.stringify(results),
  );
  catalog.mock.mockImplementation(async () => []);
  await mongoose.disconnect();
  await connect();
  assert.equal(await send("evt_0"), 200);
  const paid = await Order.findOne({ checkoutId }).lean();
  assert.equal(paid.payment.revision, record.payment.revision + 1);
  assert.deepEqual(paid.snapshot, record.snapshot);
  assert.equal(paid.payment.financialStatus, "confirmed");
  assert.equal(paid.payment.amountReceivedCents, 2598);
  assert.equal(await Order.countDocuments({ checkoutId }), 1);
  assert.equal(catalog.mock.callCount(), 1);
  const listed = await (await request("/order", owner)).json();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].status, "Pedido Realizado");
  assert.equal(listed[0].products[0].price, "1299");
  assert.equal(listed[0].products[0].quantity, 2);
  assert.equal(listed[0].payment, undefined);
  const state = await (await request(path, owner)).json();
  assert.deepEqual(state, {
    checkoutId,
    attemptId: owner["Idempotency-Key"],
    products: [
      { id: 7, quantity: 2, unitPriceCents: 1299, subtotalCents: 2598 },
    ],
    financialStatus: "confirmed",
    orderId: String(record._id),
    currency: "brl",
    amountCents: 2598,
  });
  assert.equal(
    (
      await request(`/order/${record._id}`, admin, "PUT", {
        status: "Entregue",
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await request(`/order/${record._id}`, admin, "PUT", {
        status: "confirmed",
      })
    ).status,
    400,
  );
  assert.equal(await reconcilePayment(intent.id), "confirmed");
  assert.equal((await Order.findById(record._id)).status, "Entregue");
});
