import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { after, before, beforeEach, test } from "node:test";
import jwt from "jsonwebtoken";
import Product from "../src/app/models/product.js";
import User from "../src/app/models/user.js";
import Order from "../src/app/schemas/order.js";
import {
  InvalidCartError,
  parseCart,
  priceCart,
} from "../src/app/services/cartPricing.js";
import { paymentIndexes } from "../src/app/services/paymentIndexes.js";

const origin = "http://localhost:5173";
process.env.NODE_ENV = "test";
process.env.AUTH_MODE = "cookie";
process.env.JWT_SECRET = randomBytes(32).toString("base64url");
process.env.CSRF_SECRET = randomBytes(32).toString("base64url");
process.env.STRIPE_SECRET_KEY = `sk_test_${randomBytes(32).toString("hex")}`;
process.env.STRIPE_WEBHOOK_SECRET = `whsec_${randomBytes(32).toString("hex")}`;
process.env.CORS_ALLOWED_ORIGINS = origin;

const { default: app } = await import("../src/app.js");
const {
  creationClient: { paymentIntents },
} = await import("../src/app/services/paymentRecovery.js");
const user = { id: randomUUID(), name: "Buyer", admin: false };
const intentPath = "/create-payment-intent";
const products = [
  {
    id: 7,
    name: "Mouse",
    price: 1299,
    url: "/mouse.png",
    category: { name: "Accessories" },
  },
  {
    id: 9,
    name: "Cable",
    price: 402,
    url: "/cable.png",
    category: { name: "Accessories" },
    offer: true,
  },
];
const cart = {
  products: [
    { id: 7, quantity: 2 },
    { id: 9, quantity: 1 },
  ],
};
const intent = {
  id: "pi_fixture",
  client_secret: "pi_fixture_secret_example",
  object: "payment_intent",
  status: "requires_payment_method",
  livemode: false,
  amount_received: 0,
};
let server;
let base;
let headers;
let lookup;
let catalog;
let create;
let persist;

function token(expiresIn) {
  return jwt.sign(user, process.env.JWT_SECRET, {
    algorithm: "HS256",
    jwtid: randomUUID(),
    expiresIn,
  });
}

const valid = token("1h");
const session = `devgamers_session=${valid}`;
const authorization = `Bearer ${valid}`;

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
});
beforeEach(async () => {
  user.id = randomUUID();
  const session = `devgamers_session=${token("1h")}`;
  const csrf = await fetch(`${base}/sessions/csrf`, {
    headers: { Origin: origin, Cookie: session },
  });
  assert.equal(csrf.status, 200);
  headers = {
    Origin: origin,
    Cookie: `${session}; ${csrf.headers.getSetCookie()[0].split(";")[0]}`,
    "X-CSRF-Token": (await csrf.json()).csrfToken,
  };
});

after(() => server.close());

beforeEach((t) => {
  lookup = t.mock.method(User, "findByPk", async (id) =>
    id === user.id ? user : null,
  );
  catalog = t.mock.method(Product, "findAll", async ({ where }) =>
    products.filter((product) => where.id.includes(product.id)).reverse(),
  );
  create = t.mock.method(paymentIntents, "create", async (params) => ({
    ...params,
    ...intent,
  }));
  t.mock.method(Order.collection, "indexes", async () => paymentIndexes);
  let saved;
  t.mock.method(Order, "findOne", (filter) => ({
    lean: async () =>
      saved && filter["attempt.id"] === saved.attempt.id
        ? structuredClone(saved)
        : null,
  }));
  t.mock.method(Order, "updateOne", async (_filter, update) => {
    for (const [path, value] of Object.entries(update.$set)) {
      const [section, key] = path.split(".");
      saved[section][key] = value;
    }
    saved.payment.revision++;
    return { modifiedCount: 1 };
  });
  persist = t.mock.method(Order, "create", async (order) => {
    saved = structuredClone(order);
    return { toObject: () => structuredClone(order) };
  });
});

function post(body = cart, path = intentPath, auth = headers) {
  return fetch(base + path, {
    method: "POST",
    headers: {
      "Idempotency-Key": randomUUID(),
      ...auth,
      "Content-Type": "application/json",
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function assertNoWrites() {
  assert.equal(create.mock.callCount(), 0);
  assert.equal(persist.mock.callCount(), 0);
}

for (const [label, auth, status] of [
  ["missing session", {}, 401],
  ["invalid session", { Cookie: "devgamers_session=invalid" }, 401],
  ["expired session", { Cookie: `devgamers_session=${token(-1)}` }, 401],
  ["Bearer alone", { Authorization: authorization }, 401],
  [
    "cookie with Authorization",
    { Cookie: session, Authorization: authorization },
    401,
  ],
  ["missing CSRF", { Cookie: session }, 403],
]) {
  test(`payment rejects ${label} before checkout`, async () => {
    const response = await post(cart, intentPath, { Origin: origin, ...auth });
    assert.equal(response.status, status);
    assert.equal(lookup.mock.callCount() + catalog.mock.callCount(), 0);
    assertNoWrites();
  });
}

test("a bad CSRF header with both valid cookies cannot reach Stripe", async () => {
  const response = await post(cart, intentPath, {
    ...headers,
    "X-CSRF-Token": "bad",
  });
  assert.equal(response.status, 403);
  assert.equal(lookup.mock.callCount(), 0);
  assertNoWrites();
});

test("a deleted account cannot buy with a previously issued cookie", async () => {
  lookup.mock.mockImplementation(async () => null);
  assert.equal((await post()).status, 401);
  assert.equal(catalog.mock.callCount(), 0);
  assertNoWrites();
});

const item = (id, quantity) => ({ products: [{ id, quantity }] });
const invalidBodies = [
  ["missing cart", {}],
  ["non-array", { products: { id: 7, quantity: 1 } }],
  ["empty cart", { products: [] }],
  ["invalid lines", { products: [null] }, { products: [[7, 1]] }],
  ["missing fields", item(undefined, 1), item(7, undefined)],
  [
    "invalid IDs",
    ...[0, -1, 7.5, "7", null, false, 2147483648, [7], { $gt: 1 }].map((id) =>
      item(id, 1),
    ),
  ],
  [
    "invalid quantities",
    ...[
      0,
      -1,
      0.25,
      "1",
      null,
      true,
      [1],
      { $ne: 1 },
      100000000,
      Number.MAX_SAFE_INTEGER + 1,
    ].map((q) => item(7, q)),
  ],
  [
    "non-finite or malformed JSON",
    '{"products":[{"id":7,"quantity":1e500}]}',
    '{"products":[{"id":7,"quantity":NaN}]}',
    '{"products":[{"id":7,"quantity":Infinity}]}',
  ],
  [
    "duplicate IDs",
    {
      products: [
        { id: 7, quantity: 1 },
        { id: 7, quantity: 2 },
      ],
    },
  ],
  [
    "split quantity over limit",
    {
      products: [
        { id: 7, quantity: 99999999 },
        { id: 7, quantity: 1 },
      ],
    },
    {
      products: [
        { id: 7, quantity: 99999999 },
        { id: 9, quantity: 1 },
      ],
    },
  ],
  [
    "partially invalid cart",
    { products: [...cart.products, { id: 11, quantity: 0 }] },
  ],
  [
    "too many lines",
    {
      products: Array.from({ length: 1001 }, (_, i) => ({
        id: i + 1,
        quantity: 1,
      })),
    },
  ],
];

function isValidJson(value) {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

for (const [label, ...bodies] of invalidBodies) {
  test(`payment and order reject ${label} before any database access`, async () => {
    for (const body of bodies) {
      for (const path of [intentPath, "/order"]) {
        const response = await post(body, path);
        if (
          path === "/order" &&
          (typeof body !== "string" || isValidJson(body))
        ) {
          assert.equal(response.status, 410);
          continue;
        }
        assert.equal(response.status, 400);
        assert.deepEqual(await response.json(), { error: "Invalid cart" });
      }
    }
    assert.equal(lookup.mock.callCount() + catalog.mock.callCount(), 0);
    assertNoWrites();
  });
}

test("parser accepts the technical line limit and refuses non-finite numbers without coercion", () => {
  const lines = Array.from({ length: 1000 }, (_, i) => ({
    id: i + 1,
    quantity: 1,
  }));
  assert.equal(parseCart(lines).size, 1000);
  for (const n of [NaN, Infinity, -Infinity]) {
    assert.throws(() => parseCart([{ id: 7, quantity: n }]), InvalidCartError);
    assert.throws(() => parseCart([{ id: n, quantity: 1 }]), InvalidCartError);
  }
});

test("cart pricing retains cents and pairs quantities with IDs, independent of SQL row order", async () => {
  const result = await priceCart(parseCart(cart.products));
  assert.equal(result.amountCents, 3000);
  assert.deepEqual(
    result.products.map(({ id, quantity, price }) => ({ id, quantity, price })),
    [
      { id: 7, quantity: 2, price: 1299 },
      { id: 9, quantity: 1, price: 402 },
    ],
  );
  assert.equal(catalog.mock.callCount(), 1);
  assert.deepEqual(catalog.mock.calls[0].arguments[0].where, { id: [7, 9] });
});

for (const [label, price] of [
  ["absent", undefined],
  ["reduced", 1],
  ["inflated", 99999999],
  ["structured", { $gt: 0 }],
]) {
  test(`Stripe receives only the official BRL amount and session metadata with ${label} client prices`, async () => {
    const other = randomUUID();
    const response = await post({
      products: cart.products.map((line) => ({
        ...line,
        price,
        discount: 99,
        subtotal: 1,
      })),
      userId: other,
      user: { id: other },
      admin: true,
      amount: 1,
      total: 1,
      discount: 100,
      coupon: "FREE",
      shipping: 0,
      tax: 1,
      currency: "usd",
      metadata: { userId: other },
      confirm: true,
      payment_method: "pm_invalid",
      automatic_payment_methods: { enabled: false },
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const data = await response.json();
    const { checkoutId } = persist.mock.calls[0].arguments[0];
    assert.deepEqual(data, {
      checkoutId,
      amountCents: 3000,
      currency: "brl",
      financialStatus: "awaiting_payment",
      clientSecret: intent.client_secret,
      attemptId: persist.mock.calls[0].arguments[0].attempt.id,
      orderId: null,
      replayed: false,
    });
    assert.equal(create.mock.callCount(), 1);
    assert.deepEqual(create.mock.calls[0].arguments, [
      {
        amount: 3000,
        currency: "brl",
        automatic_payment_methods: { enabled: true },
        metadata: { userId: user.id, checkoutId },
      },
      { idempotencyKey: `checkout-${checkoutId}` },
    ]);
    assert.equal(catalog.mock.callCount(), 1);
    assert.equal(persist.mock.callCount(), 1);
  });
}

for (const [label, rows, status] of [
  ["missing products", [], 400],
  ["partial results", [products[0]], 400],
  ["unexpected IDs", [products[0], { ...products[1], id: 11 }], 500],
  ["repeated rows", [products[0], products[0]], 500],
  [
    "missing order category",
    [products[0], { ...products[1], category: null }],
    500,
  ],
]) {
  test(`both operations fail closed for ${label}`, async () => {
    catalog.mock.mockImplementation(async () => rows);
    for (const path of [intentPath, "/order"]) {
      assert.equal(
        (await post(cart, path)).status,
        path === intentPath ? status : 410,
      );
    }
    assertNoWrites();
  });
}

test("catalog errors cannot fall back to client prices or expose database details", async () => {
  catalog.mock.mockImplementation(async () => {
    throw new Error("private database failure");
  });
  for (const path of [intentPath, "/order"]) {
    const response = await post(
      { products: [{ id: 7, quantity: 1, price: 300 }] },
      path,
    );
    if (path === "/order") {
      assert.equal(response.status, 410);
      continue;
    }
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "Internal server error" });
  }
  assertNoWrites();
});

test("inconsistent catalog prices stop both writes without rounding", async () => {
  for (const price of [
    0,
    -1,
    12.99,
    "1299",
    null,
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    catalog.mock.mockImplementation(async () => [
      products[0],
      { ...products[1], price },
    ]);
    for (const path of [intentPath, "/order"]) {
      assert.equal(
        (await post(cart, path)).status,
        path === intentPath ? 500 : 410,
      );
    }
  }
  assertNoWrites();
});

test("inclusive BRL limits are passed to Stripe unchanged", async () => {
  catalog.mock.mockImplementation(async () => [{ ...products[0], price: 1 }]);
  for (const quantity of [50, 99999999]) {
    assert.equal((await post(item(7, quantity))).status, 200);
    assert.equal(create.mock.calls.at(-1).arguments[0].amount, quantity);
  }
});

test("below-minimum, subtotal overflow, accumulated overflow and unsafe multiplication never reach Stripe or MongoDB", async () => {
  for (const [price, body] of [
    [49, item(7, 1)],
    [50000000, item(7, 2)],
    [2147483647, item(7, 99999999)],
    [49999999, cart],
  ]) {
    catalog.mock.mockImplementation(async () => [
      { ...products[0], price },
      ...(body.products.length === 2 ? [products[1]] : []),
    ]);
    for (const path of [intentPath, "/order"]) {
      assert.equal(
        (await post(body, path)).status,
        path === intentPath ? 400 : 410,
      );
    }
  }
  assertNoWrites();
});

test("Stripe failure reports uncertainty with no SDK details, logs or controller retry", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const error = t.mock.method(console, "error", () => {});
  create.mock.mockImplementation(async () => {
    throw new Error(process.env.STRIPE_SECRET_KEY);
  });
  const response = await post();
  assert.equal(response.status, 202);
  const data = await response.json();
  assert.equal(data.code, "PAYMENT_RESULT_UNKNOWN");
  assert.equal(
    JSON.stringify(data).includes(process.env.STRIPE_SECRET_KEY),
    false,
  );
  assert.equal(data.clientSecret, undefined);
  assert.equal(create.mock.callCount(), 1);
  assert.equal(log.mock.callCount() + error.mock.callCount(), 0);
  assert.equal(persist.mock.callCount(), 1);
  assert.equal(
    Order.updateOne.mock.calls.at(-1).arguments[1].$set[
      "payment.financialStatus"
    ],
    "association_uncertain",
  );
});

test("an incomplete Stripe response cannot report success", async () => {
  create.mock.mockImplementation(async () => ({ id: "pi_incomplete" }));
  const response = await post();
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "REVIEW_REQUIRED");
});

test("stable catalog gives the same order total and Stripe amount despite client overrides", async () => {
  const body = {
    products: cart.products.map((p) => ({ ...p, price: 1 })),
    userId: randomUUID(),
    amount: 1,
  };
  assert.equal((await post(body)).status, 200);
  const response = await post(body, "/order");
  assert.equal(response.status, 410);
  const order = persist.mock.calls[0].arguments[0];
  assert.equal(order.user.id, user.id);
  const sum = order.snapshot.products.reduce(
    (total, p) => total + p.unitPriceCents * p.quantity,
    0,
  );
  assert.equal(sum, 3000);
  assert.equal(sum, create.mock.calls[0].arguments[0].amount);
  assert.equal(create.mock.callCount(), 1);
  assert.equal(catalog.mock.callCount(), 1);
});

test("a catalog change after checkout cannot alter the snapshot or create a second order", async () => {
  const body = item(7, 2);
  assert.equal((await post(body)).status, 200);
  assert.equal(create.mock.calls[0].arguments[0].amount, 2598);
  catalog.mock.mockImplementation(async () => [
    { ...products[0], price: 1599 },
  ]);
  const response = await post(body, "/order");
  assert.equal(response.status, 410);
  const [line] = persist.mock.calls[0].arguments[0].snapshot.products;
  assert.equal(line.unitPriceCents * line.quantity, 2598);
  assert.equal(line.subtotalCents, 2598);
  assert.equal(catalog.mock.callCount(), 1);
  assert.equal(create.mock.callCount(), 1);
});

test("missing indexes and snapshot write failures stop checkout before Stripe", async () => {
  Order.collection.indexes.mock.mockImplementationOnce(async () => []);
  assert.equal((await post()).status, 503);
  assertNoWrites();
  persist.mock.mockImplementation(async () => {
    throw new Error("db");
  });
  assert.equal((await post()).status, 503);
  assert.equal(create.mock.callCount(), 0);
});

test("binding failure or substituted intent prevents client secret delivery", async () => {
  Order.updateOne.mock.mockImplementationOnce(
    async () => ({ modifiedCount: 0 }),
    2,
  );
  const failed = await post();
  assert.equal(failed.status, 202);
  assert.equal((await failed.json()).clientSecret, undefined);
  create.mock.mockImplementation(async (params) => ({
    ...params,
    ...intent,
    metadata: { ...params.metadata, userId: randomUUID() },
  }));
  const response = await post();
  assert.equal(response.status, 409);
  assert.equal((await response.json()).clientSecret, undefined);
});
