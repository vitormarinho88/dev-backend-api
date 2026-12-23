import mongoose from "mongoose";
import { validate as isUuid } from "uuid";
import Order from "../src/app/schemas/order.js";
import { reconcilePayment } from "../src/app/services/paymentConfirmation.js";
import { stripe } from "../src/config/stripe.js";
import database from "../src/database/index.js";

try {
  const checkoutId = process.argv[2];
  await database.mongooseConnection;
  if (!stripe || !isUuid(checkoutId))
    throw new Error("Invalid configuration or checkout");
  const order = await Order.findOne({ checkoutId }).lean();
  if (!order?.payment.paymentIntentId) throw new Error("Unbound checkout");
  console.log(await reconcilePayment(order.payment.paymentIntentId));
} catch {
  console.error(
    "Unable to reconcile. Check configuration, association and services.",
  );
  process.exitCode = 1;
} finally {
  await Promise.all([mongoose.disconnect(), database.connection.close()]);
}
