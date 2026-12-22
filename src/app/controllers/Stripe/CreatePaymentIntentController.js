import "dotenv/config";
import Stripe from "stripe";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, {
  maxNetworkRetries: 0,
});
export const paymentIntents = stripe.paymentIntents;

class CreatePaymentIntentController {
  async store(request, response) {
    response.set("Cache-Control", "no-store");
    try {
      const intent = await paymentIntents.create({
        amount: request.checkout.amountCents,
        currency: "brl",
        automatic_payment_methods: { enabled: true },
        metadata: { userId: request.userId },
      });

      if (!intent.id || !intent.client_secret) {
        return response
          .status(502)
          .json({ error: "Payment service unavailable" });
      }

      return response.json({
        clientSecret: intent.client_secret,
        dpmCheckerLink: `https://dashboard.stripe.com/settings/payment_methods/review?transaction_id=${intent.id}`,
      });
    } catch {
      return response
        .status(502)
        .json({ error: "Payment service unavailable" });
    }
  }
}

export default new CreatePaymentIntentController();
