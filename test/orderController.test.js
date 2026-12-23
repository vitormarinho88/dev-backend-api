import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { after, before, beforeEach, test } from "node:test";
import jwt from "jsonwebtoken";
import Product from "../src/app/models/product.js";
import User from "../src/app/models/user.js";
import Order from "../src/app/schemas/order.js";

const origin = "http://localhost:5173";
process.env.NODE_ENV = "test";
process.env.AUTH_MODE = "cookie";
process.env.JWT_SECRET = randomBytes(32).toString("base64url");
process.env.CSRF_SECRET = randomBytes(32).toString("base64url");
process.env.STRIPE_SECRET_KEY = randomBytes(32).toString("hex");
process.env.CORS_ALLOWED_ORIGINS = origin;

const { default: app } = await import("../src/app.js");
const { operationalOrders } = await import(
  "../src/app/controllers/orderController.js"
);
let server;
let baseUrl;

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${server.address().port}/order`;
});

after(() => server.close());

function account(name, admin = false) {
  return { id: randomUUID(), name, admin };
}

const a = account("A");
const b = account("B");
const empty = account("Empty");
const admin = account("Admin", true);
const revoked = account("Revoked");
const orderA = {
  _id: "507f1f77bcf86cd799439011",
  user: { id: a.id, name: a.name },
};
const orderB = {
  _id: "507f1f77bcf86cd799439012",
  user: { id: b.id, name: b.name },
};
const orders = [
  orderA,
  orderB,
  {},
  { user: { id: "invalid" } },
  { user: { id: randomUUID() } },
  { user: { id: [a.id, b.id] } },
  { user: [orderA.user, orderB.user] },
];

function session(user, expiresIn = "1h") {
  const token = jwt.sign(user, process.env.JWT_SECRET, {
    algorithm: "HS256",
    jwtid: randomUUID(),
    expiresIn,
  });
  return `devgamers_session=${token}`;
}

function checkout(headers, body) {
  return fetch(new URL("/create-payment-intent", baseUrl), {
    method: "POST",
    headers: {
      ...headers,
      "Idempotency-Key": randomUUID(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function writeHeaders(user) {
  const cookie = session(user);
  const result = await fetch(new URL("/sessions/csrf", baseUrl), {
    headers: { Origin: origin, Cookie: cookie },
  });
  assert.equal(result.status, 200);
  const csrf = result.headers.getSetCookie()[0].split(";")[0];
  return {
    Origin: origin,
    Cookie: `${cookie}; ${csrf}`,
    "X-CSRF-Token": (await result.json()).csrfToken,
  };
}

function write(headers, body, id) {
  return fetch(id ? `${baseUrl}/${id}` : baseUrl, {
    method: id ? "PUT" : "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

let lookup;
let find;
let create;
let update;
let catalog;
const product = {
  id: 7,
  name: "Keyboard",
  price: 42,
  url: "http://localhost:3001/product-file/keyboard.png",
  category: { name: "Accessories" },
};

beforeEach((t) => {
  // The test context restores each model method after the request scenario.
  lookup = t.mock.method(User, "findByPk", async (id) =>
    [a, b, empty, admin, revoked].find((user) => user.id === id),
  );
  find = t.mock.method(Order, "find", async (filter) => {
    if (!filter["user.id"]) return orders;
    return orders.filter((order) => order.user?.id === filter["user.id"]);
  });
  catalog = t.mock.method(Product, "findAll", async () => [product]);
  create = t.mock.method(Order, "create", async (data) => data);
  update = t.mock.method(Order, "updateOne", async () => ({ matchedCount: 1 }));
});

const cookie = session(a);
const bearer = `Bearer ${cookie.split("=")[1]}`;
for (const [label, headers] of [
  ["missing cookie", {}],
  ["invalid cookie", { Cookie: "devgamers_session=invalid" }],
  ["expired cookie", { Cookie: session(a, -1) }],
  ["Bearer alone", { Authorization: bearer }],
  ["cookie and Authorization", { Cookie: cookie, Authorization: bearer }],
]) {
  test(`GET /order rejects ${label} before database access`, async () => {
    const result = await fetch(baseUrl, { headers });
    assert.equal(result.status, 401);
    assert.equal(lookup.mock.callCount(), 0);
    assert.equal(find.mock.callCount(), 0);
  });
}

for (const [user, expected] of [
  [a, [orderA]],
  [b, [orderB]],
  [empty, []],
  [{ ...revoked, admin: true }, []],
]) {
  test(`GET /order scopes the MongoDB query to ${user.name} and excludes unconfirmed owners`, async () => {
    const result = await fetch(baseUrl, { headers: { Cookie: session(user) } });
    assert.equal(result.status, 200);
    assert.equal(result.headers.get("cache-control"), "no-store");
    assert.deepEqual(await result.json(), expected);
    assert.deepEqual(lookup.mock.calls[0].arguments, [
      user.id,
      { attributes: ["id", "admin"] },
    ]);
    assert.equal(find.mock.callCount(), 1);
    assert.deepEqual(find.mock.calls[0].arguments, [
      {
        ...operationalOrders,
        "user.id": user.id,
        $expr: { $eq: [{ $type: "$user.id" }, "string"] },
      },
    ]);
  });
}

test("GET /order ignores supplied owners, admin flags and query operators", async () => {
  const query = new URLSearchParams({
    userId: b.id,
    "user.id": b.id,
    "user[id][$ne]": a.id,
    "$or[0][user.id]": b.id,
    filter: "{}",
    admin: "true",
    limit: "100",
  });
  const result = await fetch(`${baseUrl}?${query}`, {
    headers: { Cookie: session(a), "X-User-Id": b.id, "X-Admin": "true" },
  });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), [orderA]);
  assert.equal(find.mock.calls[0].arguments[0]["user.id"], a.id);
});

test("only current PostgreSQL admin access permits a global query, even within one session", async () => {
  const headers = { Cookie: session({ ...admin, admin: false }) };
  const allowed = await fetch(baseUrl, { headers });
  assert.equal(allowed.status, 200);
  assert.deepEqual(await allowed.json(), orders);
  assert.deepEqual(find.mock.calls[0].arguments, [operationalOrders]);
  lookup.mock.mockImplementation(async () => ({ ...admin, admin: false }));
  const restricted = await fetch(baseUrl, { headers });
  assert.equal(restricted.status, 200);
  assert.deepEqual(await restricted.json(), []);
  assert.equal(find.mock.calls[1].arguments[0]["user.id"], admin.id);
  assert.equal(lookup.mock.callCount(), 2);
});

test("a missing account cannot read or create orders with its old cookie", async () => {
  const headers = await writeHeaders(account("Deleted", true));
  assert.equal((await fetch(baseUrl, { headers })).status, 401);
  const cart = { products: [{ id: product.id, quantity: 2 }] };
  assert.equal((await checkout(headers, cart)).status, 401);
  assert.equal(find.mock.callCount(), 0);
  assert.equal(catalog.mock.callCount(), 0);
  assert.equal(create.mock.callCount(), 0);
});

test("access lookup errors stop all operations before MongoDB", async () => {
  lookup.mock.mockImplementation(async () => {
    throw new Error("private SQL error");
  });
  const headers = await writeHeaders(admin);
  for (const result of [
    await fetch(baseUrl, { headers }),
    await checkout(headers, { products: [{ id: product.id, quantity: 2 }] }),
    await write(headers, { status: "Entregue" }, orderA._id),
  ]) {
    assert.equal(result.status, 500);
    assert.deepEqual(await result.json(), { error: "Internal server error" });
  }
  assert.equal(
    find.mock.callCount() + create.mock.callCount() + update.mock.callCount(),
    0,
  );
});

test("retired POST /order rejects forged owner, paid status and product fields without writes", async () => {
  const result = await write(await writeHeaders(a), {
    _id: orderB._id,
    user: b,
    userId: b.id,
    "user.id": b.id,
    userName: b.name,
    admin: true,
    status: "Entregue",
    $set: { user: b },
    products: [
      { id: product.id, quantity: 2, price: 0, name: "Wrong", user: b },
    ],
  });
  assert.equal(result.status, 410);
  assert.equal(create.mock.callCount(), 0);
  assert.equal(catalog.mock.callCount(), 0);
});

test("POST /order rejects structured product identifiers before persistence", async () => {
  const headers = await writeHeaders(a);
  for (const id of [{ $ne: null }, [7], "7", 7.5]) {
    const body = { products: [{ id, quantity: 1 }] };
    assert.equal((await write(headers, body)).status, 410);
    const result = await checkout(headers, body);
    assert.equal(result.status, 400);
  }
  assert.equal(catalog.mock.callCount(), 0);
  assert.equal(create.mock.callCount(), 0);
});

test("invalid CSRF blocks order creation and status update before authorization", async () => {
  const headers = { ...(await writeHeaders(admin)), "X-CSRF-Token": "invalid" };
  assert.equal((await write(headers, { products: [] })).status, 403);
  assert.equal(
    (await write(headers, { status: "Entregue" }, orderB._id)).status,
    403,
  );
  assert.equal(lookup.mock.callCount(), 0);
  assert.equal(create.mock.callCount() + update.mock.callCount(), 0);
});

test("neither owners, other customers nor revoked admins can update status", async () => {
  for (const user of [a, b, { ...revoked, admin: true }]) {
    const headers = await writeHeaders(user);
    const result = await write(headers, { status: "Entregue" }, orderA._id);
    assert.equal(result.status, 403);
  }
  assert.equal(update.mock.callCount(), 0);
});

test("administrative PUT /order/:id updates only status for the requested ID", async () => {
  const headers = await writeHeaders(admin);
  const result = await write(headers, { status: "Entregue" }, orderB._id);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), {
    message: "Status update Succefully",
  });
  assert.deepEqual(update.mock.calls[0].arguments, [
    { _id: orderB._id, ...operationalOrders },
    { $set: { status: "Entregue" } },
  ]);
});

test("PUT rejects owner changes, extra fields, operators and malformed IDs without writing", async () => {
  const headers = await writeHeaders(admin);
  for (const extra of [
    { user: b },
    { userId: b.id },
    { "user.id": b.id },
    { products: [] },
    { $set: { user: b } },
    { status: { $ne: "" } },
    { status: "" },
    { status: "confirmed" },
    { payment: { financialStatus: "confirmed" } },
  ]) {
    const result = await write(
      headers,
      { status: "Entregue", ...extra },
      orderA._id,
    );
    assert.equal(result.status, 400);
  }
  const invalid = await write(headers, { status: "Entregue" }, "1");
  assert.equal(invalid.status, 400);
  assert.equal(update.mock.callCount(), 0);
});

test("administrative PUT reports a missing order without creating one", async () => {
  update.mock.mockImplementation(async () => ({ matchedCount: 0 }));
  const result = await write(
    await writeHeaders(admin),
    { status: "Entregue" },
    orderA._id,
  );
  assert.equal(result.status, 404);
  assert.equal(create.mock.callCount(), 0);
});
