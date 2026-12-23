import { InvalidCartError, parseCart } from "../services/cartPricing.js";
import { attemptPattern } from "../services/checkoutFingerprint.js";
import { findCurrentAccess } from "./admin.js";

// Bounded per-instance admission control. Financial exclusivity lives in MongoDB.
const windows = new Map();
export function limitCheckout(kind, max) {
  return (request, response, next) => {
    const now = Date.now();
    const key = `${kind}:${request.userId}`;
    let entry = windows.get(key);
    if (!entry || entry.until <= now) {
      if (windows.size >= 10000) {
        for (const [id, item] of windows)
          if (item.until <= now) windows.delete(id);
        if (windows.size >= 10000)
          return response
            .set("Retry-After", "60")
            .status(429)
            .json({ code: "RATE_LIMITED" });
      }
      entry = { count: 0, until: now + 60_000 };
      windows.set(key, entry);
    }
    if (++entry.count > max)
      return response
        .set("Retry-After", String(Math.ceil((entry.until - now) / 1000)))
        .status(429)
        .json({ code: "RATE_LIMITED" });
    return next();
  };
}

export default async function checkout(request, response, next) {
  try {
    const attemptId = request.headers["idempotency-key"];
    if (!attemptPattern.test(attemptId))
      return response.status(400).json({ code: "INVALID_IDEMPOTENCY_KEY" });
    const quantities = parseCart(request.body?.products);
    if (!(await findCurrentAccess(request.userId))) {
      return response.status(401).json({ error: "Unauthorized" });
    }
    request.checkout = { quantities, attemptId };
  } catch (error) {
    if (error instanceof InvalidCartError) {
      return response.status(400).json({ error: "Invalid cart" });
    }
    return response.status(500).json({ error: "Internal server error" });
  }
  return next();
}
