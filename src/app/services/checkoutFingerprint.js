import { createHash } from "node:crypto";

export const attemptPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function fingerprint(quantities) {
  const products = [...quantities]
    .sort(([a], [b]) => a - b)
    .map(([id, quantity]) => ({ id, quantity }));
  return createHash("sha256")
    .update(JSON.stringify({ version: 1, products }))
    .digest("hex");
}
