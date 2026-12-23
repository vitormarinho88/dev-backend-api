import { randomUUID } from "node:crypto";
import { stripe } from "../../config/stripe.js";
import PaymentEvent from "../schemas/paymentEvent.js";
import { reconcilePayment } from "./paymentConfirmation.js";
import { backoff, leaseMs, maxFailures } from "./paymentLease.js";

// Keep only references. The worker reads the authoritative snapshot event from Stripe.
export async function deferEvent(event) {
  const fields = {
    _id: event.id,
    type: event.type,
    intentId: event.data.object.id,
  };
  try {
    await PaymentEvent.create(fields);
  } catch (error) {
    if (error.code !== 11000 || !(await PaymentEvent.exists(fields)))
      throw error;
  }
}

export async function processEvent(row) {
  if (row.attempts >= maxFailures) {
    await PaymentEvent.updateOne(
      {
        _id: row._id,
        status: "pending",
        attempts: row.attempts,
        $expr: { $lte: [{ $ifNull: ["$leaseUntil", new Date(0)] }, "$$NOW"] },
      },
      { $set: { status: "review", leaseToken: null, leaseUntil: null } },
    );
    return;
  }
  const leaseToken = randomUUID();
  const claim = await PaymentEvent.updateOne(
    {
      _id: row._id,
      status: "pending",
      attempts: row.attempts,
      $expr: {
        $and: [
          { $lte: ["$nextRetryAt", "$$NOW"] },
          { $lte: [{ $abs: { $subtract: ["$$NOW", new Date()] } }, 5000] },
          { $lte: [{ $ifNull: ["$leaseUntil", new Date(0)] }, "$$NOW"] },
        ],
      },
    },
    {
      $set: { leaseToken, leaseUntil: new Date(Date.now() + leaseMs) },
      $inc: { attempts: 1 },
    },
  );
  if (!claim.modifiedCount) return;
  let status = "done";
  try {
    const event = await stripe.events.retrieve(row._id);
    if (
      event.id !== row._id ||
      event.object !== "event" ||
      event.livemode !== false ||
      event.type !== row.type ||
      event.data?.object?.id !== row.intentId
    )
      throw new Error("Event mismatch");
    await reconcilePayment(row.intentId, event);
  } catch {
    status = row.attempts + 1 >= maxFailures ? "review" : "pending";
  }
  const result = await PaymentEvent.updateOne(
    {
      _id: row._id,
      leaseToken,
      status: "pending",
      attempts: row.attempts + 1,
      $expr: { $gt: ["$leaseUntil", "$$NOW"] },
    },
    {
      $set: {
        status,
        leaseToken: null,
        leaseUntil: null,
        nextRetryAt: backoff(row.attempts),
      },
    },
  );
  if (!result.modifiedCount) throw new Error("Event lease lost");
  if (status === "review")
    console.error("Stripe event requires review", row._id);
}

export function dueEvents(limit) {
  return PaymentEvent.find({
    status: "pending",
    nextRetryAt: { $lte: new Date() },
    leaseUntil: { $not: { $gt: new Date() } },
  })
    .sort({ nextRetryAt: 1 })
    .limit(limit)
    .lean();
}
