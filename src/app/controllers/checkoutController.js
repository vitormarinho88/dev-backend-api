import { validate as isUuid } from "uuid";
import { stripe } from "../../config/stripe.js";
import { findCurrentAccess } from "../middlewares/admin.js";
import Order from "../schemas/order.js";
import {
  attemptFilter,
  ownerFilter,
  validAttempt,
} from "../services/checkoutAttempt.js";
import { attemptPattern } from "../services/checkoutFingerprint.js";
import { requirePaymentIndexes } from "../services/paymentIndexes.js";
import { resumable, validSnapshot } from "../services/paymentVerification.js";

export function checkoutData(order, lines = false) {
  if (!validSnapshot(order)) throw new Error("Invalid snapshot");
  const { financialStatus } = order.payment;
  const { amountCents, currency, products } = order.snapshot;
  return {
    checkoutId: order.checkoutId,
    attemptId: order.attempt?.id ?? null,
    financialStatus,
    amountCents,
    currency,
    orderId: financialStatus === "confirmed" ? order._id : null,
    ...(lines
      ? {
          products: products.map(
            ({ id, quantity, unitPriceCents, subtotalCents }) => ({
              id,
              quantity,
              unitPriceCents,
              subtotalCents,
            }),
          ),
        }
      : {}),
  };
}

function owned(handler) {
  return async (request, response) => {
    try {
      if (!(await findCurrentAccess(request.userId)))
        return response.status(401).json({ error: "Unauthorized" });
      return await handler(request, response);
    } catch {
      return response.status(503).json({ error: "Checkout unavailable" });
    }
  };
}
function missing(response) {
  return response.status(404).json({ error: "Checkout not found" });
}

export const showCheckout = owned(async (request, response) => {
  const { checkoutId } = request.params;
  if (!isUuid(checkoutId)) return missing(response);
  const order = await Order.findOne({
    ...ownerFilter(request.userId),
    checkoutId,
  }).lean();
  return order ? response.json(checkoutData(order, true)) : missing(response);
});

export const byAttempt = owned(async (request, response) => {
  const id = request.headers["idempotency-key"];
  if (!attemptPattern.test(id))
    return response.status(400).json({ code: "INVALID_IDEMPOTENCY_KEY" });
  const order = await Order.findOne(attemptFilter(request.userId, id)).lean();
  return order ? response.json(checkoutData(order, true)) : missing(response);
});

export const listCheckouts = owned(async (request, response) => {
  const { scope = "pending", limit = "20", cursor } = request.query;
  const invalid = () => response.status(400).json({ code: "INVALID_PAGE" });
  if (
    !["pending", "recent"].includes(scope) ||
    typeof limit !== "string" ||
    !/^([1-9]|1[0-9]|20)$/.test(limit)
  )
    return invalid();
  const filter = {
    ...ownerFilter(request.userId),
    checkoutId: { $type: "string" },
  };
  if (scope === "pending")
    filter["payment.financialStatus"] = { $nin: ["confirmed", "canceled"] };
  if (cursor !== undefined) {
    if (typeof cursor !== "string" || !/^\d{13}_[a-f0-9]{24}$/.test(cursor))
      return invalid();
    const [ms, id] = cursor.split("_");
    const createdAt = new Date(Number(ms));
    filter.$or = [
      { createdAt: { $lt: createdAt } },
      { createdAt, _id: { $lt: id } },
    ];
  }
  const orders = await Order.find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .limit(Number(limit) + 1)
    .lean();
  const last = orders[Number(limit) - 1];
  return response.json({
    items: orders
      .slice(0, Number(limit))
      .map((o) => ({ ...checkoutData(o), createdAt: o.createdAt })),
    nextCursor:
      orders.length > Number(limit)
        ? `${String(+last.createdAt)}_${last._id}`
        : null,
  });
});

export const clientSecret = owned(async (request, response) => {
  const { checkoutId } = request.params;
  if (!isUuid(checkoutId)) return missing(response);
  const filter = { ...ownerFilter(request.userId), checkoutId };
  const order = await Order.findOne(filter).lean();
  if (!order) return missing(response);
  const blocked = () =>
    response.status(409).json({ code: "PAYMENT_NOT_RESUMABLE", checkoutId });
  const { payment } = order;
  if (
    !["awaiting_payment", "attempt_failed"].includes(payment.financialStatus) ||
    !/^pi_[A-Za-z0-9]+$/.test(payment.paymentIntentId)
  )
    return blocked();
  if (!stripe)
    return response.status(503).json({ code: "PAYMENT_UNAVAILABLE" });
  await requirePaymentIndexes();
  if (order.attempt && !validAttempt(order)) return blocked();
  const intent = await stripe.paymentIntents.retrieve(payment.paymentIntentId);
  if (!resumable(order, intent)) return blocked();
  const current = await Order.findOne({
    ...filter,
    "payment.revision": payment.revision,
    "payment.paymentIntentId": payment.paymentIntentId,
    "payment.financialStatus": payment.financialStatus,
  }).lean();
  if (!current || !resumable(current, intent)) return blocked();
  return response.json({
    checkoutId,
    financialStatus: payment.financialStatus,
    clientSecret: intent.client_secret,
  });
});
