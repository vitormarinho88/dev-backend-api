import { randomUUID } from "node:crypto";
import Order from "../schemas/order.js";

export const leaseMs = 30_000;
export const retryWindowMs = 23 * 60 * 60 * 1000;
export const maxFailures = 8;
export const maxDispatches = 3;

export function backoff(count, retryAfter = 0) {
  const delay = 30_000 * 2 ** Math.min(count, 8);
  return new Date(
    Date.now() +
      Math.max(
        retryAfter,
        Math.min(3600000, delay + Math.floor((Math.random() * delay) / 4)),
      ),
  );
}

export function expected(order) {
  return {
    _id: order._id,
    checkoutId: order.checkoutId,
    "user.id": order.user.id,
    "payment.financialStatus": order.payment.financialStatus,
    "payment.paymentIntentId": order.payment.paymentIntentId ?? {
      $exists: false,
    },
    "payment.revision": order.payment.revision,
  };
}

export function fence(order) {
  return {
    "recovery.leaseToken": order.recovery.leaseToken,
    "recovery.leaseGeneration": order.recovery.leaseGeneration,
    $expr: { $gt: ["$recovery.leaseUntil", "$$NOW"] },
  };
}

// Only advance the local copy after a durable compare-and-swap.
async function write(order, guard, changes) {
  const result = await Order.updateOne(
    { ...expected(order), ...guard },
    { $set: changes, $inc: { "payment.revision": 1 } },
  );
  if (result.modifiedCount !== 1) return false;
  for (const [path, value] of Object.entries(changes)) {
    const [section, key] = path.split(".");
    order[section][key] = value;
  }
  order.payment.revision++;
  return true;
}

export async function claim(order) {
  const now = new Date();
  const generation = order.recovery?.leaseGeneration ?? 0;
  const guard = {
    $expr: {
      $and: [
        { $lte: [{ $ifNull: ["$recovery.leaseUntil", new Date(0)] }, "$$NOW"] },
        {
          $lte: [{ $ifNull: ["$recovery.nextRetryAt", new Date(0)] }, "$$NOW"],
        },
        { $lte: [{ $abs: { $subtract: ["$$NOW", now] } }, 5000] },
      ],
    },
  };
  order.recovery ??= {};
  return write(order, guard, {
    "recovery.leaseToken": randomUUID(),
    "recovery.leaseGeneration": generation + 1,
    "recovery.leaseUntil": new Date(+now + leaseMs),
  });
}

export function safeToSend(order, now = Date.now()) {
  const r = order.recovery;
  const age = now - r.firstDispatchAt;
  return (
    order.payment.financialStatus === "creating" &&
    !order.payment.paymentIntentId &&
    !!r.leaseToken &&
    r.leaseUntil - now > 12_000 &&
    age >= 0 &&
    age + 12_000 < retryWindowMs &&
    r.dispatchCount >= 1 &&
    r.dispatchCount <= maxDispatches
  );
}

export async function markDispatch(order) {
  const { recovery: r } = order;
  const initial = order.payment.financialStatus === "reserved";
  const guard = fence(order);
  if (initial) {
    guard["recovery.firstDispatchAt"] = { $exists: false };
    if (r.dispatchCount !== 0) return false;
  } else {
    if (
      !["creating", "association_uncertain"].includes(
        order.payment.financialStatus,
      ) ||
      !(r.firstDispatchAt instanceof Date) ||
      !(r.dispatchCount >= 1 && r.dispatchCount < maxDispatches)
    )
      return false;
    guard["recovery.firstDispatchAt"] = r.firstDispatchAt;
    guard.$expr = {
      $and: [
        guard.$expr,
        { $gte: ["$$NOW", "$recovery.firstDispatchAt"] },
        {
          $lt: [
            { $subtract: ["$$NOW", "$recovery.firstDispatchAt"] },
            retryWindowMs - 12_000,
          ],
        },
      ],
    };
  }
  guard["recovery.dispatchCount"] = r.dispatchCount;
  return write(order, guard, {
    "payment.financialStatus": "creating",
    ...(initial ? { "recovery.firstDispatchAt": new Date() } : {}),
    "recovery.dispatchCount": r.dispatchCount + 1,
  });
}

export async function release(order, changes) {
  const saved = await write(order, fence(order), {
    ...changes,
    "recovery.leaseToken": null,
    "recovery.leaseUntil": null,
  });
  if (!saved) throw new Error("Lost payment lease");
}
