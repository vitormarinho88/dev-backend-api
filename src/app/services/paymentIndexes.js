import { isDeepStrictEqual } from "node:util";
import Order from "../schemas/order.js";
import PaymentEvent from "../schemas/paymentEvent.js";

export const paymentIndexes = ["checkoutId", "payment.paymentIntentId"].map(
  (path) => ({
    key: { [path]: 1 },
    name: path === "checkoutId" ? "unique_checkout" : "unique_payment_intent",
    unique: true,
    partialFilterExpression: { [path]: { $type: "string" } },
  }),
);

paymentIndexes.push({
  name: "unique_owner_checkout_attempt",
  key: { "user.id": 1, "attempt.id": 1 },
  unique: true,
  partialFilterExpression: { "attempt.id": { $type: "string" } },
});
export async function requirePaymentIndexes() {
  const current = await Order.collection.indexes();
  for (const spec of paymentIndexes) {
    if (
      !current.some(
        (index) =>
          index.unique === true &&
          !index.collation &&
          isDeepStrictEqual(Object.keys(index.key), Object.keys(spec.key)) &&
          isDeepStrictEqual(index.key, spec.key) &&
          isDeepStrictEqual(
            index.partialFilterExpression,
            spec.partialFilterExpression,
          ),
      )
    )
      throw new Error("Missing payment index");
  }
}

// Explicit administrative operation only. MongoDB rejects duplicate keys.
export async function createPaymentIndexes() {
  await Order.collection.createIndexes([
    ...paymentIndexes,
    {
      name: "payment_recovery_due",
      key: { "payment.financialStatus": 1, "recovery.nextRetryAt": 1 },
    },
    {
      name: "owner_checkout_history",
      key: { "user.id": 1, createdAt: -1, _id: -1 },
    },
  ]);
  await PaymentEvent.collection.createIndex(
    { status: 1, nextRetryAt: 1 },
    { name: "pending_payment_events" },
  );
  await requirePaymentIndexes();
}
