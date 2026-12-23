import { stripe, webhookSecret } from "../../../config/stripe.js";
import { reconcilePayment } from "../../services/paymentConfirmation.js";
import { deferEvent } from "../../services/paymentEvents.js";

const supportedEvents = new Set([
  "payment_intent.succeeded",
  "payment_intent.processing",
  "payment_intent.payment_failed",
  "payment_intent.canceled",
]);

export async function stripeWebhook(request, response) {
  if (!stripe) return response.sendStatus(503);
  const signature = request.headers["stripe-signature"];
  if (!signature || !Buffer.isBuffer(request.body))
    return response.sendStatus(400);
  let event;
  try {
    event = stripe.webhooks.constructEvent(
      request.body,
      signature,
      webhookSecret,
    );
    // The SDK checks age. Also bound clock skew for future-dated signatures.
    const timestamps = signature
      .split(",")
      .filter((part) => part.startsWith("t="));
    if (
      timestamps.length !== 1 ||
      !/^t=\d+$/.test(timestamps[0]) ||
      Number(timestamps[0].slice(2)) >
        Math.floor(Date.now() / 1000) + stripe.webhooks.DEFAULT_TOLERANCE
    ) {
      return response.sendStatus(400);
    }
  } catch {
    return response.sendStatus(400);
  }
  if (
    event?.object !== "event" ||
    event.livemode !== false ||
    typeof event.id !== "string" ||
    !/^evt_[A-Za-z0-9]+$/.test(event.id)
  ) {
    return response.sendStatus(400);
  }
  if (!supportedEvents.has(event.type)) return response.sendStatus(200);
  const intent = event.data?.object;
  if (
    intent?.object !== "payment_intent" ||
    typeof intent.id !== "string" ||
    !/^pi_[A-Za-z0-9]+$/.test(intent.id)
  ) {
    return response.sendStatus(400);
  }
  try {
    await reconcilePayment(intent.id, event);
    return response.sendStatus(200);
  } catch {
    try {
      await deferEvent(event);
    } catch {
      console.error("Unable to persist Stripe event", event.id);
    }
    // Request provider redelivery too. CLI forwarding alone is not a durable queue.
    return response.sendStatus(503);
  }
}
