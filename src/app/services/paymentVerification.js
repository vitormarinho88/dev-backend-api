import { validate as isUuid } from "uuid";
import { parseCart } from "./cartPricing.js";

export function validSnapshot(order) {
  const snapshot = order.snapshot;
  if (
    !isUuid(order.checkoutId) ||
    !isUuid(order.user?.id) ||
    !order.user.name ||
    snapshot?.version !== 1 ||
    snapshot.currency !== "brl" ||
    !Number.isSafeInteger(snapshot.amountCents) ||
    snapshot.amountCents < 50 ||
    snapshot.amountCents > 99_999_999 ||
    !(snapshot.createdAt instanceof Date)
  )
    return false;
  try {
    parseCart(snapshot.products);
  } catch {
    return false;
  }
  let total = 0;
  for (const item of snapshot.products) {
    if (
      !item.name ||
      !item.url ||
      !item.category ||
      !Number.isSafeInteger(item.unitPriceCents) ||
      item.unitPriceCents <= 0 ||
      !Number.isSafeInteger(item.subtotalCents) ||
      item.quantity * item.unitPriceCents !== item.subtotalCents
    )
      return false;
    total += item.subtotalCents;
  }
  return total === snapshot.amountCents;
}

export function matchesIntent(order, intent) {
  return (
    intent?.object === "payment_intent" &&
    typeof intent.id === "string" &&
    /^pi_[A-Za-z0-9]+$/.test(intent.id) &&
    intent.livemode === false &&
    order.payment.livemode === false &&
    order.payment.provider === "stripe" &&
    intent.metadata?.userId === order.user.id &&
    intent.metadata?.checkoutId === order.checkoutId &&
    intent.currency === order.snapshot.currency &&
    intent.amount === order.snapshot.amountCents
  );
}

export function fullyPaid(order, intent) {
  return (
    intent.status === "succeeded" &&
    intent.amount_received === order.snapshot.amountCents
  );
}

export function resumable(order, intent) {
  return (
    ["awaiting_payment", "attempt_failed"].includes(
      order.payment.financialStatus,
    ) &&
    order.payment.paymentIntentId === intent?.id &&
    validSnapshot(order) &&
    matchesIntent(order, intent) &&
    [
      "requires_payment_method",
      "requires_confirmation",
      "requires_action",
    ].includes(intent.status) &&
    intent.amount_received === 0 &&
    typeof intent.client_secret === "string" &&
    intent.client_secret.startsWith(`${intent.id}_secret_`) &&
    intent.client_secret.length > intent.id.length + 8
  );
}
