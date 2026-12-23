import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = randomBytes(32).toString("hex");
process.env.CSRF_SECRET = randomBytes(32).toString("base64url");
process.env.STRIPE_SECRET_KEY = `sk_test_${randomBytes(20).toString("hex")}`;
process.env.STRIPE_WEBHOOK_SECRET = `whsec_${randomBytes(20).toString("hex")}`;
const { creationEvidence, createParams } = await import(
  "../src/app/services/paymentRecovery.js"
);
const { stripe } = await import("../src/config/stripe.js");
const order = {
  checkoutId: randomUUID(),
  user: { id: randomUUID() },
  snapshot: { amountCents: 500, currency: "brl" },
  payment: { provider: "stripe", livemode: false },
  attempt: { stripeIdempotencyKey: randomUUID() },
  recovery: { firstDispatchAt: new Date() },
};
const intent = {
  ...createParams(order),
  id: "pi_test",
  object: "payment_intent",
  livemode: false,
};
const event = {
  request: { idempotency_key: order.attempt.stripeIdempotencyKey },
  type: "payment_intent.created",
  livemode: false,
  data: { object: intent },
};
for (const [reason, data, more] of [
  ["metadata alone", [{ ...event, request: null }]],
  ["incomplete list", [event], true],
  ["multiple candidates", [event, event]],
  ["wrong mode", [{ ...event, livemode: true }]],
]) {
  test(`no automatic association for ${reason}`, async (t) => {
    t.mock.method(stripe.events, "list", async () => ({
      data,
      has_more: more,
    }));
    const read = t.mock.method(
      stripe.paymentIntents,
      "retrieve",
      async () => intent,
    );
    assert.ok((await creationEvidence(order)).issue);
    assert.equal(read.mock.callCount(), 0);
  });
}
test("a creation event still requires validation of the current PaymentIntent", async (t) => {
  t.mock.method(stripe.events, "list", async () => ({ data: [event] }));
  const read = t.mock.method(stripe.paymentIntents, "retrieve", async () => ({
    ...intent,
    amount: 1,
  }));
  assert.equal((await creationEvidence(order)).issue, "intent_mismatch");
  read.mock.mockImplementation(async () => intent);
  assert.deepEqual((await creationEvidence(order)).intent, intent);
});
