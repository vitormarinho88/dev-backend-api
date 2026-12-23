import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { limitCheckout } from "../src/app/middlewares/checkout.js";
import { resumable } from "../src/app/services/paymentVerification.js";

const checkoutId = randomUUID(),
  userId = randomUUID();
const order = {
  checkoutId,
  user: { id: userId, name: "Test" },
  payment: {
    provider: "stripe",
    livemode: false,
    paymentIntentId: "pi_x",
    financialStatus: "awaiting_payment",
  },
  snapshot: {
    createdAt: new Date(),
    version: 1,
    amountCents: 500,
    currency: "brl",
    products: [
      {
        id: 1,
        quantity: 1,
        unitPriceCents: 500,
        subtotalCents: 500,
        name: "Test",
        category: "Test",
        url: "/x",
      },
    ],
  },
};
const pi = {
  id: "pi_x",
  object: "payment_intent",
  metadata: { checkoutId, userId },
  client_secret: "pi_x_secret_example",
  livemode: false,
  status: "requires_payment_method",
  amount: 500,
  amount_received: 0,
  currency: "brl",
};
for (const status of [
  "processing",
  "requires_capture",
  "canceled",
  "succeeded",
  "unknown",
])
  test(`no secret for ${status}`, () =>
    assert.equal(resumable(order, { ...pi, status }), false));
test("secret requires a bound, matching, unpaid and resumable intent", () => {
  for (const status of [
    "requires_payment_method",
    "requires_confirmation",
    "requires_action",
  ])
    assert.ok(resumable(order, { ...pi, status }));
  for (const change of [
    { id: "pi_other" },
    { amount: 501 },
    { amount_received: 1 },
    { currency: "usd" },
    { metadata: { checkoutId, userId: randomUUID() } },
    { livemode: true },
    { client_secret: "pi_other_secret_test" },
  ])
    assert.ok(!resumable(order, { ...pi, ...change }));
  assert.ok(
    !resumable(
      { ...order, payment: { ...order.payment, financialStatus: "confirmed" } },
      pi,
    ),
  );
});
test("recovery throttling separates owners and signals Retry-After", () => {
  const handler = limitCheckout("test", 1);
  const response = {
    set(key, value) {
      assert.equal(key, "Retry-After");
      assert.ok(Number(value) > 0);
      return this;
    },
    status(n) {
      assert.equal(n, 429);
      return this;
    },
    json(body) {
      return body.code;
    },
  };
  const request = (id) => handler({ userId: id }, response, () => true);
  assert.ok(request(userId));
  assert.equal(request(userId), "RATE_LIMITED");
  assert.equal(request(randomUUID()), true);
});
