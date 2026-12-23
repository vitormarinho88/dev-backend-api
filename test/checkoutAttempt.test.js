import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { parseCart } from "../src/app/services/cartPricing.js";
import {
  attemptPattern,
  fingerprint,
} from "../src/app/services/checkoutFingerprint.js";

test("canonical SHA-256 ignores untrusted fields and sorts product ids numerically", () => {
  const cart = [
    { id: 20, quantity: 1 },
    { id: 7, quantity: 3 },
  ];
  const hash = fingerprint(parseCart(cart));
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(
    hash,
    fingerprint(
      parseCart([...cart].reverse().map((item) => ({ ...item, price: 1 }))),
    ),
  );
  for (const change of [{ quantity: 4 }, { id: 8 }])
    assert.notEqual(
      hash,
      fingerprint(parseCart([cart[0], { ...cart[1], ...change }])),
    );
});
test("only canonical random attempt references are valid", () => {
  const id = randomUUID();
  assert.ok(attemptPattern.test(id));
  for (const invalid of [
    undefined,
    "",
    "missing",
    "x".repeat(256),
    `${id},${id}`,
    "00000000-0000-0000-0000-000000000000",
    `${id.slice(0, 14)}1${id.slice(15)}`,
    `ABCDEF12${id.slice(8)}`,
  ])
    assert.ok(!attemptPattern.test(invalid));
});
