import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { after, before, beforeEach, test } from "node:test";
import User from "../src/app/models/user.js";
import Order from "../src/app/schemas/order.js";
import PaymentEvent from "../src/app/schemas/paymentEvent.js";
import { paymentIndexes } from "../src/app/services/paymentIndexes.js";

const secret = () => randomBytes(32).toString("hex");
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = secret();
process.env.CSRF_SECRET = randomBytes(32).toString("base64url");
process.env.STRIPE_SECRET_KEY = `sk_test_${secret()}`;
process.env.STRIPE_WEBHOOK_SECRET = `whsec_${secret()}`;
const { default: app } = await import("../src/app.js");
const { stripe, webhookSecret, validPaymentConfig } = await import(
  "../src/config/stripe.js"
);

const checkoutId = randomUUID();
const userId = randomUUID();
const intent = {
  id: "pi_fixture",
  object: "payment_intent",
  livemode: false,
  metadata: { userId, checkoutId },
  amount: 2598,
  currency: "brl",
  amount_received: 2598,
  status: "succeeded",
};
const event = {
  id: "evt_example",
  type: "payment_intent.succeeded",
  livemode: false,
  object: "event",
  data: { object: intent },
};
const body = JSON.stringify(event, null, 2);
const sign = (payload, options = {}) =>
  stripe.webhooks.generateTestHeaderString({
    payload,
    secret: webhookSecret,
    ...options,
  });
let server, url, order, update, read, retrieve;
before(async () => {
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  url = `http://127.0.0.1:${server.address().port}/webhooks/stripe`;
});
after(() => server.close());

beforeEach((t) => {
  order = {
    checkoutId,
    user: { id: userId, name: "Test" },
    payment: {
      provider: "stripe",
      livemode: false,
      financialStatus: "awaiting_payment",
      revision: 0,
      paymentIntentId: intent.id,
    },
    snapshot: {
      version: 1,
      currency: "brl",
      createdAt: new Date(),
      amountCents: 2598,
      products: [
        {
          id: 7,
          name: "Mouse",
          url: "/mouse",
          category: "Test",
          unitPriceCents: 1299,
          subtotalCents: 2598,
          quantity: 2,
        },
      ],
    },
  };
  t.mock.method(console, "error", () => {});
  t.mock.method(User, "findByPk", async () => ({ id: userId }));
  t.mock.method(Order.collection, "indexes", async () => paymentIndexes);
  t.mock.method(PaymentEvent, "create", async (data) => data);
  read = t.mock.method(Order, "findOne", (query) => ({
    lean: async () =>
      query["payment.paymentIntentId"] === intent.id ? order : null,
  }));
  update = t.mock.method(Order, "updateOne", async () => ({
    modifiedCount: 1,
  }));
  retrieve = t.mock.method(
    stripe.paymentIntents,
    "retrieve",
    async () => intent,
  );
});

async function deliver(
  payload = body,
  signature = sign(payload),
  target = url,
) {
  const headers = { "Content-Type": "application/json" };
  if (signature) headers["Stripe-Signature"] = signature;
  const result = await fetch(target, {
    method: "POST",
    headers,
    body: payload,
  });
  return result.status;
}
function transition() {
  return update.mock.calls[0]?.arguments[1].$set;
}

test("Stripe test configuration rejects live keys and missing or malformed secrets", () => {
  assert.ok(validPaymentConfig(process.env.STRIPE_SECRET_KEY, webhookSecret));
  assert.ok(!validPaymentConfig(`sk_live_${secret()}`, webhookSecret));
  for (const value of [
    "",
    undefined,
    "whsec_",
    "whsec_placeholder",
    secret(),
  ]) {
    assert.ok(!validPaymentConfig(process.env.STRIPE_SECRET_KEY, value));
  }
});

for (const [label, payload, signature] of [
  ["missing", body, null],
  ["malformed", body, "invalid"],
  ["altered bytes", `${body} `, sign(body)],
  [
    "expired",
    body,
    sign(body, { timestamp: Math.floor(Date.now() / 1000) - 600 }),
  ],
  [
    "future",
    body,
    sign(body, { timestamp: Math.floor(Date.now() / 1000) + 600 }),
  ],
  ["wrong secret", body, sign(body, { secret: secret() })],
  ["invalid JSON", "{"],
  ["live event", JSON.stringify({ ...event, livemode: true })],
]) {
  test(`webhook rejects ${label} before state access`, async () => {
    assert.equal(await deliver(payload, signature), 400);
    assert.equal(
      read.mock.callCount() +
        update.mock.callCount() +
        retrieve.mock.callCount(),
      0,
    );
  });
}
test("signed original bytes need no session, and cannot authorize other routes", async () => {
  assert.equal(await deliver(), 200);
  assert.equal(transition()["payment.financialStatus"], "confirmed");
  assert.equal(transition()["payment.amountReceivedCents"], 2598);
  assert.equal(transition().status, "Pedido Realizado");
  assert.deepEqual(retrieve.mock.calls[0].arguments, [intent.id]);
  for (const path of [
    "/order",
    "/create-payment-intent",
    "/webhooks/stripe/other",
  ]) {
    assert.equal(await deliver(body, sign(body), new URL(path, url)), 401);
  }
});
test("unsupported signed events have no effects", async () => {
  assert.equal(
    await deliver(JSON.stringify({ ...event, type: "charge.succeeded" })),
    200,
  );
  assert.equal(read.mock.callCount(), 0);
});
for (const [label, override] of [
  ["intent id", { id: "pi_other" }],
  ["amount", { amount: 3198 }],
  ["insufficient", { amount_received: 2597 }],
  ["excess", { amount_received: 2600 }],
  ["currency", { currency: "usd" }],
  ["environment", { livemode: true }],
  ["owner", { metadata: { checkoutId, userId: randomUUID() } }],
  ["checkout", { metadata: { userId, checkoutId: randomUUID() } }],
]) {
  test(`retrieve mismatch quarantines ${label}`, async () => {
    retrieve.mock.mockImplementation(async () => ({ ...intent, ...override }));
    assert.equal(await deliver(), 200);
    assert.equal(transition()["payment.financialStatus"], "inconsistent");
    assert.equal(transition().status, undefined);
  });
}
test("snapshot arithmetic and signed metadata must agree with the retrieved payment", async () => {
  order.snapshot.products[0].quantity = 3;
  assert.equal(await deliver(), 200);
  assert.equal(transition()["payment.financialStatus"], "inconsistent");
  order.snapshot.products[0].quantity = 2;
  update.mock.resetCalls();
  assert.equal(
    await deliver(
      JSON.stringify({
        ...event,
        data: { object: { ...intent, metadata: {} } },
      }),
    ),
    200,
  );
  assert.equal(transition()["payment.financialStatus"], "inconsistent");
});
for (const [status, type, expected] of [
  ["processing", "processing", "processing"],
  ["canceled", "canceled", "canceled"],
  ["requires_payment_method", "payment_failed", "attempt_failed"],
  ["requires_action", "processing"],
  ["requires_capture", "processing"],
  ["requires_confirmation", "processing"],
]) {
  test(`${status} cannot release an order`, async () => {
    const current = {
      ...intent,
      status,
      amount_received: 0,
      last_payment_error: status === "requires_payment_method" ? {} : null,
    };
    retrieve.mock.mockImplementation(async () => current);
    assert.equal(
      await deliver(
        JSON.stringify({
          ...event,
          type: `payment_intent.${type}`,
          data: { object: current },
        }),
      ),
      200,
    );
    assert.equal(transition()?.["payment.financialStatus"], expected);
    assert.equal(transition()?.status, undefined);
  });
}
test("unbound intent and temporary Stripe or database failures request redelivery", async () => {
  assert.equal(
    await deliver(
      JSON.stringify({
        ...event,
        data: { object: { ...intent, id: "pi_unknown" } },
      }),
    ),
    503,
  );
  retrieve.mock.mockImplementationOnce(async () => {
    throw new Error("timeout");
  });
  assert.equal(await deliver(), 503);
  assert.equal(update.mock.callCount(), 0);
  update.mock.mockImplementationOnce(async () => {
    throw new Error("timeout");
  });
  assert.equal(await deliver(), 503);
  assert.equal(await deliver(), 200);
});
test("failed attempt may succeed later but an older event never regresses a confirmed order", async () => {
  order.payment.financialStatus = "attempt_failed";
  assert.equal(await deliver(), 200);
  assert.equal(transition()["payment.financialStatus"], "confirmed");
  order.payment.financialStatus = "confirmed";
  assert.equal(
    await deliver(
      JSON.stringify({ ...event, type: "payment_intent.payment_failed" }),
    ),
    200,
  );
  assert.equal(update.mock.callCount(), 1);
});

test("a missing PaymentIntent or owner requires durable review without fulfillment", async () => {
  retrieve.mock.mockImplementationOnce(async () => {
    throw Object.assign(new Error("missing"), {
      statusCode: 404,
      code: "resource_missing",
    });
  });
  assert.equal(await deliver(), 200);
  assert.equal(transition()["payment.issue"], "missing_intent");
  assert.equal(transition()["payment.financialStatus"], "inconsistent");
  assert.equal(transition().status, undefined);
  update.mock.resetCalls();
  User.findByPk.mock.mockImplementationOnce(async () => null);
  assert.equal(await deliver(), 200);
  assert.equal(transition()["payment.issue"], "missing_owner");
  assert.equal(transition().status, undefined);
});

test("a payment without a finished binding cannot be acknowledged or confirmed", async () => {
  order.payment.financialStatus = "association_uncertain";
  assert.equal(await deliver(), 503);
  assert.equal(retrieve.mock.callCount() + update.mock.callCount(), 0);
});

test("a delayed non-success event cannot authorize a payment even if Stripe now reports success", async () => {
  assert.equal(
    await deliver(
      JSON.stringify({ ...event, type: "payment_intent.processing" }),
    ),
    200,
  );
  assert.equal(update.mock.callCount(), 0);
  assert.equal(await deliver(), 200);
  assert.equal(transition()["payment.financialStatus"], "confirmed");
});

test("manual reconciliation verifies the same persisted intent after a missed event", async () => {
  const { reconcilePayment } = await import(
    "../src/app/services/paymentConfirmation.js"
  );
  assert.equal(await reconcilePayment(intent.id), "confirmed");
  assert.equal(transition().status, "Pedido Realizado");
  assert.equal(transition()["payment.lastEventId"], undefined);
});

test("uncertain database acknowledgement can be retried after the write committed", async () => {
  update.mock.mockImplementationOnce(async () => {
    order.payment.financialStatus = "confirmed";
    throw new Error("acknowledgement lost");
  });
  assert.equal(await deliver(), 503);
  assert.equal(await deliver(), 200);
  assert.equal(update.mock.callCount(), 1);
});

test("a failed durable handoff must request redelivery", async () => {
  PaymentEvent.create.mock.mockImplementation(async () => {
    throw new Error("offline");
  });
  read.mock.mockImplementation(() => ({ lean: async () => null }));
  assert.equal(await deliver(), 503);
  assert.equal(PaymentEvent.create.mock.callCount(), 1);
});
