import { stripe } from "../../../config/stripe.js";
import Order from "../../schemas/order.js";
import { InvalidCartError } from "../../services/cartPricing.js";
import { attemptFilter, reserve } from "../../services/checkoutAttempt.js";
import { requirePaymentIndexes } from "../../services/paymentIndexes.js";
import { recoverOrder, unboundStates } from "../../services/paymentRecovery.js";
import { checkoutData } from "../checkoutController.js";

async function store(request, response) {
  const unavailable = () =>
    response.status(503).json({ error: "Payment service unavailable" });
  if (!stripe) return unavailable();
  try {
    await requirePaymentIndexes();
    const { order, replayed, conflict } = await reserve(request);
    if (conflict)
      return response.status(409).json({
        code: "IDEMPOTENCY_CONFLICT",
        error: "Attempt already exists with different products",
      });
    let secret;
    if (unboundStates.includes(order.payment.financialStatus))
      secret = await recoverOrder(order);
    const current = await Order.findOne(
      attemptFilter(request.userId, request.checkout.attemptId),
    ).lean();
    if (!current || current.checkoutId !== order.checkoutId)
      return unavailable();
    const data = { ...checkoutData(current), replayed };
    if (
      [...unboundStates, "associated", "initiated"].includes(
        data.financialStatus,
      )
    ) {
      const code =
        data.financialStatus === "association_uncertain"
          ? "PAYMENT_RESULT_UNKNOWN"
          : "CHECKOUT_IN_PROGRESS";
      return response
        .set("Retry-After", "3")
        .status(202)
        .json({ ...data, code });
    }
    if (
      ["inconsistent", "reconciliation_required"].includes(data.financialStatus)
    )
      return response.status(409).json({ ...data, code: "REVIEW_REQUIRED" });
    if (
      !replayed &&
      secret &&
      data.financialStatus === "awaiting_payment" &&
      current.payment.paymentIntentId === order.payment.paymentIntentId &&
      current.payment.revision === order.payment.revision
    )
      data.clientSecret = secret;
    return response.json(data);
  } catch (error) {
    if (error instanceof InvalidCartError)
      return response.status(400).json({ error: "Invalid cart" });
    if (error.name === "CatalogError")
      return response.status(500).json({ error: "Internal server error" });
    return unavailable();
  }
}
export default { store };
