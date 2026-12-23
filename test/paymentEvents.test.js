import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import PaymentEvent from "../src/app/schemas/paymentEvent.js";

process.env.NODE_ENV = "test";
process.env.JWT_SECRET = randomBytes(32).toString("hex");
process.env.CSRF_SECRET = randomBytes(32).toString("base64url");
process.env.STRIPE_SECRET_KEY = `sk_test_${randomBytes(20).toString("hex")}`;
process.env.STRIPE_WEBHOOK_SECRET = `whsec_${randomBytes(20).toString("hex")}`;
const { deferEvent, processEvent } = await import(
  "../src/app/services/paymentEvents.js"
);
const { stripe } = await import("../src/config/stripe.js");
const event = {
  id: "evt_test",
  type: "payment_intent.succeeded",
  data: { object: { id: "pi_test", client_secret: "sensitive" } },
};
test("deferred events persist only references, and reject conflicting reuses of the event id", async (t) => {
  const create = t.mock.method(PaymentEvent, "create", async (data) => data);
  await deferEvent(event);
  assert.deepEqual(create.mock.calls[0].arguments[0], {
    _id: event.id,
    type: event.type,
    intentId: "pi_test",
  });
  create.mock.mockImplementation(async () => {
    throw Object.assign(new Error("Duplicate"), { code: 11000 });
  });
  const exists = t.mock.method(PaymentEvent, "exists", async () => true);
  await deferEvent(event);
  exists.mock.mockImplementation(async () => false);
  await assert.rejects(deferEvent(event));
});
test("unavailable event lookup stops after eight failed deliveries", async (t) => {
  const update = t.mock.method(PaymentEvent, "updateOne", async () => ({
    modifiedCount: 1,
  }));
  t.mock.method(console, "error", () => {});
  t.mock.method(stripe.events, "retrieve", async () => {
    throw new Error("timeout");
  });
  await processEvent({ _id: event.id, attempts: 7 });
  assert.equal(update.mock.calls[1].arguments[1].$set.status, "review");
});
