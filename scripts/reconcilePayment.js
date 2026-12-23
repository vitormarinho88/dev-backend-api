import mongoose from "mongoose";
import { validate as isUuid } from "uuid";
import Order from "../src/app/schemas/order.js";
import PaymentEvent from "../src/app/schemas/paymentEvent.js";
import {
  recoverableStates,
  recoverOrder,
  recoverReviewed,
} from "../src/app/services/paymentRecovery.js";
import { stripe } from "../src/config/stripe.js";
import database from "../src/database/index.js";

try {
  const checkoutId = process.argv[2];
  await database.mongooseConnection;
  if (checkoutId === "--inspect") {
    console.log(
      await Order.aggregate([
        { $match: { checkoutId: { $type: "string" } } },
        {
          $group: {
            _id: "$payment.financialStatus",
            count: { $sum: 1 },
            unbound: {
              $sum: {
                $cond: [{ $ifNull: ["$payment.paymentIntentId", false] }, 0, 1],
              },
            },
          },
        },
      ]),
    );
    console.log(
      await Order.find(
        {
          checkoutId: { $type: "string" },
          "payment.financialStatus": { $nin: ["confirmed", "canceled"] },
        },
        {
          _id: 0,
          checkoutId: 1,
          "payment.financialStatus": 1,
          "payment.issue": 1,
          "recovery.issue": 1,
          "recovery.nextRetryAt": 1,
        },
      )
        .sort({ createdAt: 1 })
        .limit(25)
        .lean(),
    );
    console.log(
      await PaymentEvent.aggregate([
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),
    );
  } else {
    if (!stripe || !isUuid(checkoutId)) throw new Error("Invalid checkout");
    const order = await Order.findOne({ checkoutId }).lean();
    if (!order?.payment) throw new Error("Missing checkout");
    if (
      order.payment.financialStatus === "reconciliation_required" &&
      !order.payment.paymentIntentId
    )
      await recoverReviewed(order);
    else if (
      recoverableStates.includes(order.payment.financialStatus) ||
      (order.payment.paymentIntentId &&
        order.payment.financialStatus === "reconciliation_required")
    ) {
      // An explicit operator check may refresh a known intent ahead of scheduled polling.
      if (order.payment.paymentIntentId) {
        const { reconcilePayment } = await import(
          "../src/app/services/paymentConfirmation.js"
        );
        await reconcilePayment(order.payment.paymentIntentId);
      } else await recoverOrder(order);
    }
    const current = await Order.findOne({ checkoutId }).lean();
    console.log(current.payment.financialStatus);
  }
} catch {
  console.error(
    "Unable to reconcile. Check configuration, association and services.",
  );
  process.exitCode = 1;
} finally {
  await Promise.all([mongoose.disconnect(), database.connection.close()]);
}
