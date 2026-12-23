import { createHash, randomUUID } from "node:crypto";
import { stripe } from "../../config/stripe.js";
import Order from "../schemas/order.js";
import { InvalidCartError, parseCart, priceCart } from "./cartPricing.js";
import { attemptPattern, fingerprint } from "./checkoutFingerprint.js";
import { validSnapshot } from "./paymentVerification.js";

export function ownerFilter(userId) {
  return {
    "user.id": userId,
    $expr: { $eq: [{ $type: "$user.id" }, "string"] },
  };
}

export function attemptFilter(userId, id) {
  return { ...ownerFilter(userId), "attempt.id": id };
}

// Refuse automatic replay after credential or Stripe API version changes.
function context() {
  return createHash("sha256")
    .update(
      JSON.stringify([
        process.env.STRIPE_SECRET_KEY,
        stripe.getApiField("version"),
      ]),
    )
    .digest("hex");
}
export function validAttempt(order) {
  const a = order.attempt;
  return (
    validSnapshot(order) &&
    order.payment.provider === "stripe" &&
    order.payment.livemode === false &&
    attemptPattern.test(a?.id) &&
    a.fingerprintVersion === 1 &&
    a.stripeParamsVersion === 1 &&
    a.stripeIdempotencyKey === `checkout-${order.checkoutId}` &&
    a.stripeContext === context() &&
    a.fingerprint === fingerprint(parseCart(order.snapshot.products))
  );
}

export async function reserve(request) {
  const { quantities, attemptId } = request.checkout;
  const hash = fingerprint(quantities);
  const lookup = () =>
    Order.findOne(attemptFilter(request.userId, attemptId)).lean();
  const replay = (order) => ({
    order,
    replayed: true,
    conflict: order.attempt.fingerprint !== hash,
  });
  const existing = await lookup();
  if (existing) return replay(existing);
  let quote;
  try {
    quote = await priceCart(quantities);
  } catch (error) {
    const winner = await lookup();
    if (winner) return replay(winner);
    if (!(error instanceof InvalidCartError))
      throw Object.assign(new Error("Catalog unavailable"), {
        name: "CatalogError",
      });
    throw error;
  }
  const checkoutId = randomUUID();
  const data = {
    user: { id: request.userId, name: request.userName },
    checkoutId,
    attempt: {
      id: attemptId,
      fingerprint: hash,
      fingerprintVersion: 1,
      stripeParamsVersion: 1,
      stripeIdempotencyKey: `checkout-${checkoutId}`,
      stripeContext: context(),
    },
    snapshot: {
      version: 1,
      createdAt: new Date(),
      amountCents: quote.amountCents,
      currency: "brl",
      products: quote.products.map(({ price, ...line }) => ({
        ...line,
        unitPriceCents: price,
      })),
    },
    payment: {
      provider: "stripe",
      livemode: false,
      financialStatus: "reserved",
      revision: 0,
    },
    recovery: {
      nextRetryAt: new Date(),
      dispatchCount: 0,
      retryCount: 0,
      leaseGeneration: 0,
    },
  };
  if (!validAttempt(data)) throw new Error("Invalid snapshot");
  try {
    const saved = await Order.create(data);
    return { order: saved.toObject(), replayed: false };
  } catch (error) {
    if (
      error.code !== 11000 ||
      error.keyPattern?.["user.id"] !== 1 ||
      error.keyPattern?.["attempt.id"] !== 1
    )
      throw error;
    const winner = await lookup();
    if (!winner) throw error;
    return replay(winner);
  }
}
