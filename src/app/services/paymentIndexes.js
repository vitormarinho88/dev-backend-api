import { isDeepStrictEqual } from "node:util";
import Order from "../schemas/order.js";

const indexes = ["checkoutId", "payment.paymentIntentId"].map((path) => ({
  key: { [path]: 1 },
  name: path === "checkoutId" ? "unique_checkout" : "unique_payment_intent",
  unique: true,
  partialFilterExpression: { [path]: { $type: "string" } },
}));

export async function requirePaymentIndexes() {
  const current = await Order.collection.indexes();
  for (const spec of indexes) {
    if (
      !current.some(
        (index) =>
          index.unique === true &&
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
  await Order.collection.createIndexes(indexes);
  await requirePaymentIndexes();
}
