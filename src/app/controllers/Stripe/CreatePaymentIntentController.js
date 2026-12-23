import { randomUUID } from "node:crypto";
import { stripe } from "../../../config/stripe.js";
import Order from "../../schemas/order.js";
import { requirePaymentIndexes } from "../../services/paymentIndexes.js";
import {
  matchesIntent,
  validSnapshot,
} from "../../services/paymentVerification.js";

function unavailable(response, status = 503) {
  return response.status(status).json({ error: "Payment service unavailable" });
}

async function store(request, response) {
  response.set("Cache-Control", "no-store");
  if (!stripe) return unavailable(response);
  const checkoutId = randomUUID();
  const { products, amountCents } = request.checkout;
  const snapshot = {
    version: 1,
    createdAt: new Date(),
    amountCents,
    currency: "brl",
    products: products.map(({ price, ...line }) => ({
      ...line,
      unitPriceCents: price,
    })),
  };
  const order = {
    user: { id: request.userId, name: request.userName },
    checkoutId,
    snapshot,
    payment: {
      provider: "stripe",
      livemode: false,
      financialStatus: "initiated",
    },
  };

  try {
    await requirePaymentIndexes();
    if (!validSnapshot(order)) return unavailable(response);
    await Order.create(order);
  } catch {
    return unavailable(response);
  }

  const unbound = {
    checkoutId,
    "payment.financialStatus": "initiated",
    "payment.paymentIntentId": { $exists: false },
  };
  try {
    const intent = await stripe.paymentIntents.create(
      {
        amount: snapshot.amountCents,
        currency: snapshot.currency,
        automatic_payment_methods: { enabled: true },
        metadata: { userId: order.user.id, checkoutId },
      },
      { idempotencyKey: `checkout-${checkoutId}` },
    );
    if (
      !matchesIntent(order, intent) ||
      !intent.client_secret?.startsWith(`${intent.id}_secret_`) ||
      intent.status !== "requires_payment_method" ||
      intent.amount_received !== 0
    ) {
      throw new Error("Unexpected PaymentIntent");
    }
    const result = await Order.updateOne(unbound, {
      $set: {
        "payment.paymentIntentId": intent.id,
        "payment.financialStatus": "awaiting_payment",
      },
    });
    if (result.modifiedCount !== 1)
      throw new Error("Unable to bind PaymentIntent");

    return response.json({
      checkoutId,
      amountCents,
      currency: snapshot.currency,
      financialStatus: "awaiting_payment",
      clientSecret: intent.client_secret,
      dpmCheckerLink: `https://dashboard.stripe.com/settings/payment_methods/review?transaction_id=${intent.id}`,
    });
  } catch {
    // An ambiguous write may have succeeded. Never overwrite an existing binding.
    try {
      await Order.updateOne(unbound, {
        $set: { "payment.financialStatus": "association_uncertain" },
      });
    } catch {
      // The original initiated record is also a recovery candidate.
      console.error("Checkout association unresolved", checkoutId);
    }
    return unavailable(response, 502);
  }
}

export default { store };
