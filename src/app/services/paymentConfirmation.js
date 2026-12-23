import { stripe } from "../../config/stripe.js";
import { findCurrentAccess } from "../middlewares/admin.js";
import Order, { pendingStates } from "../schemas/order.js";
import { requirePaymentIndexes } from "./paymentIndexes.js";
import {
  fullyPaid,
  matchesIntent,
  validSnapshot,
} from "./paymentVerification.js";

function nextState(order, intent, event) {
  const { payment } = order;
  const incoming = event?.data.object;
  if (
    !validSnapshot(order) ||
    intent.id !== payment.paymentIntentId ||
    !matchesIntent(order, intent) ||
    (incoming && !matchesIntent(order, incoming))
  ) {
    return "inconsistent";
  }
  if (intent.status === "succeeded") {
    // A delayed failure/processing event cannot authorize fulfillment.
    if (event && event.type !== "payment_intent.succeeded") return null;
    return fullyPaid(order, intent) && (!incoming || fullyPaid(order, incoming))
      ? "confirmed"
      : "inconsistent";
  }
  if (event?.type === "payment_intent.succeeded") return "inconsistent";
  if (intent.status === "canceled") return "canceled";
  if (intent.status === "processing") return "processing";
  if (intent.status === "requires_payment_method" && intent.last_payment_error)
    return "attempt_failed";
  if (
    [
      "requires_payment_method",
      "requires_confirmation",
      "requires_action",
      "requires_capture",
    ].includes(intent.status)
  ) {
    return "awaiting_payment";
  }
  return "inconsistent";
}

// Called only by the signed webhook and the explicit local reconciliation command.
export async function reconcilePayment(paymentIntentId, event) {
  if (!stripe || !/^pi_[A-Za-z0-9]+$/.test(paymentIntentId))
    throw new Error("Invalid payment");
  await requirePaymentIndexes();
  const order = await Order.findOne({
    "payment.paymentIntentId": paymentIntentId,
  }).lean();
  if (!order) {
    // Fail the delivery until the link is durable or an operator resolves it.
    console.error(
      "Unbound payment requires review",
      paymentIntentId,
      event?.id,
    );
    throw new Error("Missing association");
  }
  const { payment } = order;
  if (payment.paymentIntentId !== paymentIntentId)
    throw new Error("Invalid association");
  if (
    ["confirmed", "canceled", "inconsistent"].includes(payment.financialStatus)
  ) {
    return payment.financialStatus;
  }
  if (!pendingStates.includes(payment.financialStatus))
    throw new Error("Association not ready");
  if (event && payment.lastEventId === event.id) return payment.financialStatus;
  let intent;
  try {
    intent = await stripe.paymentIntents.retrieve(payment.paymentIntentId);
  } catch (error) {
    // Only a definitive Stripe resource error may be quarantined without a retry.
    if (error.statusCode !== 404 || error.code !== "resource_missing")
      throw error;
  }
  let state = intent ? nextState(order, intent, event) : "inconsistent";
  if (!state || state === payment.financialStatus)
    return payment.financialStatus;
  const changes = {};
  if (event) changes["payment.lastEventId"] = event.id;
  if (state === "confirmed") {
    if (await findCurrentAccess(order.user.id)) {
      changes.status = "Pedido Realizado";
      changes["payment.confirmedAt"] = new Date();
      changes["payment.amountReceivedCents"] = intent.amount_received;
    } else {
      state = "inconsistent";
      changes["payment.issue"] = "missing_owner";
    }
  }
  if (state === "inconsistent") {
    changes["payment.issue"] ??= intent ? "payment_mismatch" : "missing_intent";
    console.error("Payment requires review", order.checkoutId, event?.id);
  }
  changes["payment.financialStatus"] = state;
  const result = await Order.updateOne(
    {
      _id: order._id,
      checkoutId: order.checkoutId,
      "user.id": order.user.id,
      "payment.paymentIntentId": paymentIntentId,
      "payment.financialStatus": payment.financialStatus,
      "payment.revision": payment.revision,
    },
    { $set: changes, $inc: { "payment.revision": 1 } },
  );
  if (result.modifiedCount === 1) return state;

  // A concurrent transition won. A different nonterminal result needs a fresh read from Stripe.
  const current = await Order.findById(order._id).lean();
  if (
    current?.payment.paymentIntentId === paymentIntentId &&
    (current.payment.financialStatus === state ||
      current.payment.financialStatus === "confirmed")
  ) {
    return current.payment.financialStatus;
  }
  throw new Error("Concurrent transition");
}
