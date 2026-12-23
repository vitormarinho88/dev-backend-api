import assert from "node:assert/strict";
import { test } from "node:test";
import {
  backoff,
  leaseMs,
  retryWindowMs,
  safeToSend,
} from "../src/app/services/paymentLease.js";

test("dispatch budget accounts for SDK disconnect retry at both boundaries", () => {
  const now = Date.now();
  const order = {
    payment: { financialStatus: "creating" },
    recovery: {
      leaseToken: "one",
      leaseUntil: new Date(now + leaseMs),
      firstDispatchAt: new Date(now),
      dispatchCount: 1,
    },
  };
  assert.ok(safeToSend(order, now));
  for (const change of [
    { leaseToken: null },
    { leaseUntil: new Date(now + 12000) },
    { dispatchCount: 4 },
    { firstDispatchAt: new Date(now + 1000) },
    { firstDispatchAt: new Date(now - retryWindowMs + 10000) },
  ]) {
    assert.ok(
      !safeToSend(
        { ...order, recovery: { ...order.recovery, ...change } },
        now,
      ),
    );
  }
  order.payment.paymentIntentId = "pi_known";
  assert.ok(!safeToSend(order, now));
});
test("failed jobs back off with jitter, respect Retry-After and cap local delays", () => {
  const now = Date.now();
  const first = backoff(0) - now;
  assert.ok(first >= 30000 && first < 38000);
  assert.ok(backoff(1) - now >= 60000);
  assert.ok(backoff(12) - now <= 3600100);
  assert.ok(backoff(0, 90000) - now >= 90000);
});
