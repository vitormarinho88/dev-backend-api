import "./auth.js";
import Stripe from "stripe";

export function validPaymentConfig(key, secret) {
  return (
    /^sk_test_[A-Za-z0-9]{16,}$/.test(key) &&
    /^whsec_[A-Za-z0-9]{24,}$/.test(secret) &&
    secret !== process.env.JWT_SECRET &&
    secret !== process.env.CSRF_SECRET
  );
}

const { STRIPE_SECRET_KEY: key, STRIPE_WEBHOOK_SECRET: secret } = process.env;
export const webhookSecret = secret;
export const stripe = validPaymentConfig(key, secret)
  ? new Stripe(key, { maxNetworkRetries: 0, timeout: 5000 })
  : null;
