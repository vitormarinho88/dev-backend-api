import { AsyncLocalStorage } from "node:async_hooks";
import Stripe from "stripe";
import { stripe } from "../../config/stripe.js";
import { findCurrentAccess } from "../middlewares/admin.js";
import Order, { pendingStates } from "../schemas/order.js";
import { validAttempt } from "./checkoutAttempt.js";
import { reconcilePayment } from "./paymentConfirmation.js";
import { requirePaymentIndexes } from "./paymentIndexes.js";
import {
  backoff,
  claim,
  expected,
  fence,
  markDispatch,
  maxDispatches,
  maxFailures,
  release,
  retryWindowMs,
  safeToSend,
} from "./paymentLease.js";
import {
  matchesIntent,
  resumable,
  validSnapshot,
} from "./paymentVerification.js";

// stripe-node retries a closed socket once even with maxNetworkRetries=0.
// Give each persisted dispatch exactly one transport send. A subsequent
// attempt must reacquire the lease and consume another durable dispatch.
const dispatch = new AsyncLocalStorage();
const transport = stripe?.getApiField("httpClient");
export const creationClient = stripe
  ? new Stripe(process.env.STRIPE_SECRET_KEY, {
      timeout: 5000,
      maxNetworkRetries: 0,
      httpClient: {
        getClientName: () => transport.getClientName(),
        async makeRequest(...args) {
          const context = dispatch.getStore();
          if (!context || context.sent)
            throw new Error("Dispatch already spent");
          context.sent = true;
          const { order } = context;
          const [, , path, method, headers] = args;
          if (
            path !== "/v1/payment_intents" ||
            method !== "POST" ||
            headers["Idempotency-Key"] !== order.attempt.stripeIdempotencyKey ||
            !(await Order.exists({
              ...expected(order),
              ...fence(order),
              "recovery.firstDispatchAt": order.recovery.firstDispatchAt,
              "recovery.dispatchCount": order.recovery.dispatchCount,
            })) ||
            !safeToSend(order)
          )
            throw new Error("Dispatch no longer permitted");
          return transport.makeRequest(...args);
        },
      },
    })
  : null;

export const unboundStates = ["reserved", "creating", "association_uncertain"];
export const recoverableStates = [
  ...unboundStates,
  ...pendingStates,
  "initiated",
];

export function createParams(order) {
  return {
    amount: order.snapshot.amountCents,
    currency: order.snapshot.currency,
    automatic_payment_methods: { enabled: true },
    metadata: { userId: order.user.id, checkoutId: order.checkoutId },
  };
}

async function review(order, issue) {
  await release(order, {
    "payment.financialStatus": "reconciliation_required",
    "recovery.issue": issue,
    "recovery.nextRetryAt": null,
  });
  console.error("Checkout requires review", order.checkoutId, issue);
}

// Metadata narrows the investigation. Only a Stripe creation event with
// the original request key can establish a missing binding without replay.
export async function creationEvidence(order) {
  const from = Math.floor(+order.recovery.firstDispatchAt / 1000) - 300;
  const events = await stripe.events.list({
    type: "payment_intent.created",
    created: { gte: from, lte: from + 24 * 3600 },
    limit: 100,
  });
  const candidates = events.data.filter(
    (e) =>
      e.request?.idempotency_key === order.attempt.stripeIdempotencyKey ||
      e.data?.object?.metadata?.checkoutId === order.checkoutId,
  );
  if (events.has_more || candidates.length > 1)
    return { issue: "ambiguous_events" };
  if (!candidates.length) return {};
  const [event] = candidates;
  const original = event.data.object;
  if (
    event.type !== "payment_intent.created" ||
    event.livemode !== false ||
    event.request?.idempotency_key !== order.attempt.stripeIdempotencyKey ||
    !matchesIntent(order, original)
  )
    return { issue: "creation_mismatch" };
  const intent = await stripe.paymentIntents.retrieve(original.id);
  if (intent.id !== original.id || !matchesIntent(order, intent))
    return { issue: "intent_mismatch" };
  return { intent };
}

async function bind(order, intent, initial) {
  if (!matchesIntent(order, intent)) return review(order, "intent_mismatch");
  if (
    initial &&
    (intent.status !== "requires_payment_method" ||
      intent.amount_received !== 0 ||
      !intent.client_secret?.startsWith(`${intent.id}_secret_`))
  )
    return review(order, "unexpected_creation");
  await release(order, {
    "payment.paymentIntentId": intent.id,
    "payment.financialStatus": initial ? "awaiting_payment" : "associated",
    "recovery.nextRetryAt": new Date(Date.now() + (initial ? 900_000 : 0)),
    "recovery.issue": null,
    "recovery.retryCount": 0,
  });
  if (initial && resumable(order, intent)) return intent.client_secret;
  // A replay may return a stale creation response. Never use it as current state.
  await reconcilePayment(intent.id);
}

async function recoverUnbound(order) {
  if (!validAttempt(order) || !(await findCurrentAccess(order.user.id)))
    return review(order, "invalid_attempt");
  const initial = order.payment.financialStatus === "reserved";
  const r = order.recovery;
  if (!initial) {
    if (!(r.firstDispatchAt instanceof Date))
      return review(order, "unknown_dispatch_time");
    const evidence = await creationEvidence(order);
    if (evidence.issue) return review(order, evidence.issue);
    if (evidence.intent) return bind(order, evidence.intent, false);
    const age = Date.now() - r.firstDispatchAt;
    if (
      age < 0 ||
      age + 12_000 >= retryWindowMs ||
      r.dispatchCount >= maxDispatches ||
      r.issue === "provider_error"
    )
      return review(order, "unresolved_creation");
  }
  const params = createParams(order);
  const options = { idempotencyKey: order.attempt.stripeIdempotencyKey };
  if (!(await markDispatch(order))) return review(order, "dispatch_blocked");
  // No intervening asynchronous operation between the final check and SDK call.
  if (!safeToSend(order)) return review(order, "dispatch_expired");
  const intent = await dispatch.run({ order, sent: false }, () =>
    creationClient.paymentIntents.create(params, options),
  );
  return bind(order, intent, initial);
}

// Explicit operator action only. Even a verified late creation event never
// licenses a new create call. Ambiguous or mismatched evidence stays in review.
export async function recoverReviewed(order) {
  if (
    !stripe ||
    order.payment.financialStatus !== "reconciliation_required" ||
    order.payment.paymentIntentId ||
    !["unresolved_creation", "recovery_exhausted"].includes(
      order.recovery?.issue,
    ) ||
    !(order.recovery.firstDispatchAt instanceof Date) ||
    !validAttempt(order)
  )
    return;
  await requirePaymentIndexes();
  if (!(await claim(order))) return;
  try {
    const proof = await creationEvidence(order);
    if (proof.intent && (await findCurrentAccess(order.user.id))) {
      await bind(order, proof.intent, false);
      return;
    }
  } finally {
    if (order.recovery.leaseToken) await release(order, {});
  }
}

export async function recoverOrder(order) {
  if (!stripe || !recoverableStates.includes(order.payment.financialStatus))
    return;
  await requirePaymentIndexes();
  if (!(await claim(order))) return;
  try {
    if (!validSnapshot(order)) return await review(order, "invalid_snapshot");
    if (order.payment.paymentIntentId) {
      if (!pendingStates.includes(order.payment.financialStatus))
        return await review(order, "invalid_binding");
      await reconcilePayment(order.payment.paymentIntentId, undefined, order);
      return;
    }
    if (!unboundStates.includes(order.payment.financialStatus))
      return await review(order, "missing_binding");
    return await recoverUnbound(order);
  } catch (error) {
    // Once a binding committed its lease was released. The next scan will retrieve it.
    if (!order.recovery.leaseToken) throw error;
    const r = order.recovery;
    const failures = (r.retryCount ?? 0) + 1;
    if (
      error.code === 11000 ||
      error.type === "StripeIdempotencyError" ||
      failures >= maxFailures
    )
      return review(order, "recovery_exhausted");
    const uncertain = order.payment.financialStatus === "creating";
    const providerError =
      uncertain &&
      (error.statusCode >= 500 ||
        error.headers?.["stripe-should-retry"] === "false" ||
        (error.statusCode >= 400 && ![409, 429].includes(error.statusCode)));
    const wait = Number(error.headers?.["retry-after"]);
    await release(order, {
      "payment.financialStatus": uncertain
        ? "association_uncertain"
        : order.payment.financialStatus,
      "recovery.issue":
        providerError || r.issue === "provider_error"
          ? "provider_error"
          : "retry_pending",
      "recovery.nextRetryAt": backoff(
        failures - 1,
        Number.isFinite(wait) ? wait * 1000 : 0,
      ),
      "recovery.retryCount": failures,
    });
  }
}

export async function dueOrders(limit) {
  return Order.find({
    "payment.financialStatus": { $in: recoverableStates },
    $or: [
      { "recovery.nextRetryAt": { $lte: new Date() } },
      { recovery: { $exists: false } },
    ],
    "recovery.leaseUntil": { $not: { $gt: new Date() } },
  })
    .sort({ "recovery.nextRetryAt": 1 })
    .limit(limit)
    .lean();
}
