import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, afterEach, before, beforeEach, test } from "node:test";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import { v4 as uuidv4 } from "uuid";
import Product from "../src/app/models/product.js";
import User from "../src/app/models/user.js";
import Order from "../src/app/schemas/Order.js";

process.env.NODE_ENV = "test";
process.env.AUTH_MODE = "cookie";
process.env.JWT_SECRET = randomBytes(32).toString("base64url");
process.env.CSRF_SECRET = randomBytes(32).toString("base64url");
process.env.STRIPE_SECRET_KEY = randomBytes(32).toString("hex");
const origin = "http://localhost:5173";
process.env.CORS_ALLOWED_ORIGINS = `${origin},https://store.example`;

const { default: app } = await import("../src/app.js");
const password = "correct-password";
const passwordHash = await bcrypt.hash(password, 10);
const originalFindOneDescriptor = Object.getOwnPropertyDescriptor(
  User,
  "findOne",
);
const originalFindByPkDescriptor = Object.getOwnPropertyDescriptor(
  User,
  "findByPk",
);

let databaseUser;
let lookupCalls;
let identityLookupOptions;
let server;
let baseUrl;

before(async () => {
  server = app.listen(0);
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(() => {
  databaseUser = {
    id: uuidv4(),
    name: "Test User",
    email: "test@example.com",
    admin: false,
    password_hash: passwordHash,
  };
  lookupCalls = 0;
  identityLookupOptions = undefined;

  User.findOne = async () => databaseUser;
  User.findByPk = async (id, options) => {
    lookupCalls += 1;
    identityLookupOptions = options;
    return id === databaseUser?.id ? databaseUser : null;
  };
});

afterEach(() => {
  if (originalFindOneDescriptor) {
    Object.defineProperty(User, "findOne", originalFindOneDescriptor);
  } else {
    delete User.findOne;
  }

  if (originalFindByPkDescriptor) {
    Object.defineProperty(User, "findByPk", originalFindByPkDescriptor);
  } else {
    delete User.findByPk;
  }
});

after(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

function cookiePair(response, name = "devgamers_session") {
  const setCookie = response.headers
    .getSetCookie()
    .find((entry) => entry.startsWith(`${name}=`));
  assert.ok(setCookie, `expected Set-Cookie for ${name}`);
  return setCookie.split(";", 1)[0];
}

async function csrfHeaders(session = "") {
  const response = await fetch(`${baseUrl}/sessions/csrf`, {
    headers: { Origin: origin, Cookie: session },
  });
  assert.equal(response.status, 200);
  const { csrfToken } = await response.json();
  return {
    Origin: origin,
    Cookie: [session, cookiePair(response, "devgamers_csrf")]
      .filter(Boolean)
      .join("; "),
    "X-CSRF-Token": csrfToken,
  };
}

async function login(body = { email: "test@example.com", password }, headers) {
  return fetch(`${baseUrl}/sessions`, {
    method: "POST",
    headers: {
      ...(headers ?? (await csrfHeaders())),
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function authenticatedHeaders() {
  const response = await login();
  assert.equal(response.status, 201);
  const Cookie = [
    cookiePair(response),
    cookiePair(response, "devgamers_csrf"),
  ].join("; ");
  const tokenResponse = await fetch(`${baseUrl}/sessions/csrf`, {
    headers: { Origin: origin, Cookie },
  });
  assert.equal(tokenResponse.status, 200);
  assert.equal(tokenResponse.headers.get("set-cookie"), null);
  const { csrfToken } = await tokenResponse.json();
  return { Origin: origin, Cookie, "X-CSRF-Token": csrfToken };
}

test("cookie-mode login sets secure attributes, seven-day expiry, public JSON, and no-store", async () => {
  const response = await login();
  const [setCookie] = response.headers.getSetCookie();
  const body = await response.json();

  assert.equal(response.status, 201);
  assert.deepEqual(body, {
    id: databaseUser.id,
    name: databaseUser.name,
    email: databaseUser.email,
    admin: false,
  });
  assert.equal(Object.hasOwn(body, "token"), false);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.match(setCookie, /^devgamers_session=/);
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  assert.match(setCookie, /Path=\//i);
  assert.match(setCookie, /Max-Age=604800/i);
  assert.doesNotMatch(setCookie, /;\s*Domain=/i);
  assert.doesNotMatch(setCookie, /;\s*Secure/i);

  const token = cookiePair(response).slice("devgamers_session=".length);
  const decoded = jwt.verify(token, process.env.JWT_SECRET, {
    algorithms: ["HS256"],
  });
  assert.equal(decoded.id, databaseUser.id);
  assert.equal(decoded.exp - decoded.iat, 7 * 24 * 60 * 60);
});

test("invalid credentials keep the generic response and do not issue a cookie", async () => {
  User.findOne = async () => null;
  const response = await login();
  const body = await response.json();

  assert.equal(response.status, 400);
  assert.deepEqual(body, { error: "E-mail ou senha inválidos." });
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("GET /sessions/me returns only current public database fields and disables caching", async () => {
  const loginResponse = await login();
  const cookie = cookiePair(loginResponse);
  databaseUser.admin = true;

  const response = await fetch(`${baseUrl}/sessions/me`, {
    headers: { Cookie: cookie },
  });
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(body, {
    id: databaseUser.id,
    name: databaseUser.name,
    email: databaseUser.email,
    admin: true,
  });
  assert.equal(Object.hasOwn(body, "password_hash"), false);
  assert.equal(Object.hasOwn(body, "token"), false);
  assert.deepEqual(identityLookupOptions.attributes, [
    "id",
    "name",
    "email",
    "admin",
  ]);
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("GET /sessions/me rejects missing, invalid, expired, and deleted-user sessions", async () => {
  const missing = await fetch(`${baseUrl}/sessions/me`);
  assert.equal(missing.status, 401);
  assert.equal(lookupCalls, 0);

  const invalid = await fetch(`${baseUrl}/sessions/me`, {
    headers: { Cookie: "devgamers_session=not-a-jwt" },
  });
  assert.equal(invalid.status, 401);
  assert.equal(lookupCalls, 0);

  const now = Math.floor(Date.now() / 1000);
  const expiredToken = jwt.sign(
    {
      id: databaseUser.id,
      name: databaseUser.name,
      admin: databaseUser.admin,
      jti: uuidv4(),
      iat: now - 120,
      exp: now - 60,
    },
    process.env.JWT_SECRET,
    { algorithm: "HS256" },
  );
  const expired = await fetch(`${baseUrl}/sessions/me`, {
    headers: { Cookie: `devgamers_session=${expiredToken}` },
  });
  assert.equal(expired.status, 401);
  assert.equal(lookupCalls, 0);

  const loginResponse = await login();
  const cookie = cookiePair(loginResponse);
  databaseUser = null;
  const deletedUser = await fetch(`${baseUrl}/sessions/me`, {
    headers: { Cookie: cookie },
  });
  assert.equal(deletedUser.status, 401);
});

test("GET /sessions/me rejects Bearer credentials in cookie mode without fallback", async () => {
  const token = jwt.sign(
    {
      id: databaseUser.id,
      name: databaseUser.name,
      admin: false,
      jti: uuidv4(),
    },
    process.env.JWT_SECRET,
    { algorithm: "HS256", expiresIn: "7d" },
  );
  const response = await fetch(`${baseUrl}/sessions/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });

  assert.equal(response.status, 401);
  assert.equal(lookupCalls, 0);
});

test("DELETE /sessions clears the cookie and is idempotent, even with an expired token", async () => {
  const now = Math.floor(Date.now() / 1000);
  const expiredToken = jwt.sign(
    {
      id: databaseUser.id,
      name: databaseUser.name,
      admin: false,
      jti: uuidv4(),
      iat: now - 120,
      exp: now - 60,
    },
    process.env.JWT_SECRET,
    { algorithm: "HS256" },
  );

  for (let call = 0; call < 2; call += 1) {
    const response = await fetch(`${baseUrl}/sessions`, {
      method: "DELETE",
      headers: await csrfHeaders(`devgamers_session=${expiredToken}`),
    });
    const [setCookie] = response.headers.getSetCookie();

    assert.equal(response.status, 204);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(await response.text(), "");
    assert.match(setCookie, /^devgamers_session=/);
    assert.match(setCookie, /Path=\//i);
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Lax/i);
    assert.match(setCookie, /Expires=Thu, 01 Jan 1970/i);
  }
});

function write(path, method, headers, body = {}) {
  return fetch(baseUrl + path, {
    method,
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function changeFirstCharacter(value) {
  return (value[0] === "0" ? "1" : "0") + value.slice(1);
}

test("GET /sessions/csrf issues independent no-store anonymous tokens in JSON and HttpOnly cookies", async () => {
  const response = await fetch(`${baseUrl}/sessions/csrf`, {
    headers: { Origin: origin },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("access-control-allow-origin"), origin);
  assert.equal(
    response.headers.get("access-control-allow-credentials"),
    "true",
  );
  const body = await response.json();
  assert.deepEqual(Object.keys(body), ["csrfToken"]);
  assert.match(body.csrfToken, /^[a-f0-9]{64}\.[a-f0-9]{64}$/);
  const [cookie] = response.headers.getSetCookie();
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Lax/i);
  assert.doesNotMatch(cookie, /Domain=/i);
  assert.ok(cookie.startsWith(`devgamers_csrf=${body.csrfToken};`));
  assert.ok((await csrfHeaders())["X-CSRF-Token"] !== body.csrfToken);
});

for (const [name, source] of [
  ["unlisted origin", { Origin: "https://other.example" }],
  ["similar domain", { Origin: "https://store.example.evil.invalid" }],
  [
    "null Origin despite a trusted Referer",
    { Origin: "null", Referer: origin },
  ],
  ["wrong port", { Origin: "http://localhost:5174" }],
  ["no origin evidence", { "X-Forwarded-Host": "localhost:5173" }],
  ["malformed Referer", { Referer: "not-a-url" }],
  ["untrusted Referer", { Referer: "https://store.example.evil.invalid/path" }],
  [
    "Referer with userinfo",
    { Referer: "https://other.example@store.example/path" },
  ],
]) {
  test(`rejects ${name} on issuance, login and logout even with a valid token`, async () => {
    const { Origin, ...credentials } = await csrfHeaders();
    const headers = { ...credentials, ...source };
    const issuance = await fetch(`${baseUrl}/sessions/csrf`, { headers });
    assert.equal(issuance.status, 403);
    assert.equal(issuance.headers.get("set-cookie"), null);
    assert.equal(issuance.headers.get("access-control-allow-origin"), null);
    assert.equal((await login(undefined, headers)).status, 403);
    const logout = await write("/sessions", "DELETE", headers);
    assert.equal(logout.status, 403);
    assert.equal(logout.headers.get("set-cookie"), null);
  });
}

test("trusted Referer with a path is a fallback only when Origin is absent", async () => {
  const Referer = "https://store.example/auth/login?next=account";
  const response = await fetch(`${baseUrl}/sessions/csrf`, {
    headers: { Referer },
  });
  assert.equal(response.status, 200);
  const headers = {
    Referer,
    Cookie: cookiePair(response, "devgamers_csrf"),
    "X-CSRF-Token": (await response.json()).csrfToken,
  };
  assert.equal(
    (await login(undefined, { ...headers, Origin: "https://other.example" }))
      .status,
    403,
  );
  assert.equal((await login(undefined, headers)).status, 201);
});

test("cookie mode allows X-CSRF-Token on trusted preflight without credentials", async () => {
  const headers = {
    "Access-Control-Request-Method": "PUT",
    "Access-Control-Request-Headers": "x-csrf-token,content-type",
  };
  for (const allowed of [true, false]) {
    const response = await fetch(`${baseUrl}/products/1`, {
      method: "OPTIONS",
      headers: {
        ...headers,
        Origin: allowed ? origin : "https://other.example",
      },
    });
    assert.equal(response.status, allowed ? 204 : 403);
    const allowedHeaders = response.headers.get("access-control-allow-headers");
    if (allowed) assert.match(allowedHeaders, /X-CSRF-Token/i);
    else assert.equal(allowedHeaders, null);
  }
});

test("missing, malformed, mismatched or forged CSRF values stop login before user lookup", async () => {
  let calls = 0;
  User.findOne = async () => {
    calls += 1;
    return databaseUser;
  };
  const headers = await csrfHeaders();
  const token = headers["X-CSRF-Token"];
  const [nonce, signature] = token.split(".");
  const forged = `${nonce}.${changeFirstCharacter(signature)}`;
  for (const credentials of [
    {},
    { Cookie: headers.Cookie },
    { "X-CSRF-Token": token },
    { Cookie: headers.Cookie, "X-CSRF-Token": "malformed" },
    { Cookie: headers.Cookie, "X-CSRF-Token": changeFirstCharacter(token) },
    {
      Cookie: headers.Cookie,
      "X-CSRF-Token": (await csrfHeaders())["X-CSRF-Token"],
    },
    { Cookie: `devgamers_csrf=${forged}`, "X-CSRF-Token": forged },
    { Cookie: headers.Cookie, Authorization: "Bearer ignored" },
  ]) {
    const response = await login(undefined, { Origin: origin, ...credentials });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), {
      error: "Requisição não autorizada.",
    });
    assert.equal(response.headers.get("set-cookie"), null);
  }
  assert.equal(calls, 0);
});

test("signup requires pre-login CSRF and does not create a user on rejection", async (t) => {
  User.findOne = async () => null;
  const create = t.mock.method(User, "create", async (user) => ({
    ...user,
    admin: false,
  }));
  const body = { name: "New User", email: "new@example.com", password };
  assert.equal(
    (await write("/users", "POST", { Origin: origin }, body)).status,
    403,
  );
  assert.equal(create.mock.callCount(), 0);
  assert.equal(
    (await write("/users", "POST", await csrfHeaders(), body)).status,
    201,
  );
  assert.equal(create.mock.callCount(), 1);
});

test("login replaces pre-login CSRF and binds it to a unique cookie JWT per login", async () => {
  const pre = await csrfHeaders();
  const first = await login(undefined, pre);
  const second = await login();
  const session = cookiePair(first);
  const secondSession = cookiePair(second);
  const firstJwt = jwt.verify(session.split("=")[1], process.env.JWT_SECRET);
  const secondJwt = jwt.verify(
    secondSession.split("=")[1],
    process.env.JWT_SECRET,
  );
  assert.ok(firstJwt.jti && firstJwt.jti !== secondJwt.jti);
  assert.ok(cookiePair(first, "devgamers_csrf") !== pre.Cookie);
  const headers = { ...pre, Cookie: `${session}; ${pre.Cookie}` };
  assert.equal((await write("/order", "POST", headers)).status, 403);
  assert.equal((await write("/sessions", "DELETE", headers)).status, 403);
});

test("reading CSRF in a second tab preserves the first token and allows an authenticated order", async (t) => {
  const headers = await authenticatedHeaders();
  const second = await fetch(`${baseUrl}/sessions/csrf`, {
    headers: { Origin: origin, Cookie: headers.Cookie },
  });
  assert.equal(second.headers.get("cache-control"), "no-store");
  assert.equal(second.headers.get("set-cookie"), null);
  const body = await second.json();
  assert.deepEqual(Object.keys(body), ["csrfToken"]);
  assert.ok(body.csrfToken === headers["X-CSRF-Token"]);
  t.mock.method(Product, "findAll", async () => [
    {
      id: 7,
      name: "Keyboard",
      price: 1000,
      url: "/keyboard.png",
      category: { name: "Accessories" },
    },
  ]);
  const create = t.mock.method(Order, "create", async (order) => order);
  const response = await write("/order", "POST", headers, {
    products: [{ id: 7, quantity: 1 }],
  });
  assert.equal(response.status, 201);
  assert.equal((await response.json()).user.id, databaseUser.id);
  assert.equal(create.mock.callCount(), 1);
});

test("an entire CSRF cookie/header pair cannot transfer between logins of the same user", async () => {
  const first = await authenticatedHeaders();
  const second = await authenticatedHeaders();
  const mixed = {
    ...first,
    Cookie: `${second.Cookie.split("; ")[0]}; ${first.Cookie.split("; ")[1]}`,
  };
  assert.equal((await write("/sessions", "DELETE", mixed)).status, 403);
  assert.equal((await write("/order", "POST", mixed)).status, 403);
});

test("authenticated writes stop before order lookup, persistence, admin checks, uploads or Stripe", async (t) => {
  const { Cookie, Origin } = await authenticatedHeaders();
  const lookup = t.mock.method(Product, "findAll", async () => []);
  const create = t.mock.method(Order, "create", async (order) => order);
  const update = t.mock.method(Order, "updateOne", async () => ({}));
  for (const [method, path] of [
    ["POST", "/order"],
    ["PUT", "/order/1"],
    ["POST", "/create-payment-intent"],
    ["POST", "/products"],
    ["PUT", "/products/1"],
    ["POST", "/categories"],
    ["PUT", "/categories/1"],
  ]) {
    const body =
      path === "/create-payment-intent" ? {} : { products: [], status: "test" };
    const response = await write(path, method, { Cookie, Origin }, body);
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), {
      error: "Requisição não autorizada.",
    });
  }
  assert.equal(lookup.mock.callCount(), 0);
  assert.equal(create.mock.callCount(), 0);
  assert.equal(update.mock.callCount(), 0);
  assert.equal(lookupCalls, 0);
});

test("PATCH with a tampered token cannot reach even a newly registered authenticated controller", async () => {
  const { default: routes } = await import("../src/routes.js");
  let calls = 0;
  routes.patch("/csrf-probe", (_request, response) => {
    calls += 1;
    response.sendStatus(204);
  });
  const headers = await authenticatedHeaders();
  const bad = {
    ...headers,
    "X-CSRF-Token": changeFirstCharacter(headers["X-CSRF-Token"]),
  };
  assert.equal((await write("/csrf-probe", "PATCH", bad)).status, 403);
  assert.equal(calls, 0);
  assert.equal((await write("/csrf-probe", "PATCH", headers)).status, 204);
  assert.equal(calls, 1);
});

test("authorization headers cannot select Bearer or bypass CSRF in cookie mode", async () => {
  const { Origin, Cookie } = await authenticatedHeaders();
  const Authorization = `Bearer ${Cookie.split(";")[0].split("=")[1]}`;
  assert.equal(
    (await write("/order", "POST", { Authorization, Origin })).status,
    401,
  );
  assert.equal(
    (await write("/order", "POST", { Authorization, Origin, Cookie })).status,
    401,
  );
  assert.equal(
    (await write("/sessions", "DELETE", { Authorization, Origin, Cookie }))
      .status,
    403,
  );
});

test("a valid authenticated token still needs a trusted origin on writes, but not on reads", async () => {
  const { Origin, ...headers } = await authenticatedHeaders();
  const denied = await write("/order", "POST", headers);
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), {
    error: "Requisição não autorizada.",
  });
  for (const method of ["GET", "HEAD"]) {
    const response = await fetch(`${baseUrl}/sessions/me`, {
      method,
      headers: { Cookie: headers.Cookie },
    });
    assert.equal(response.status, 200);
  }
});

test("valid CSRF does not override current admin permissions, including revocation", async (t) => {
  const update = t.mock.method(Order, "updateOne", async () => ({}));
  const path = "/order/507f1f77bcf86cd799439011";
  const body = { status: "test" };
  const regular = await authenticatedHeaders();
  assert.equal((await write(path, "PUT", regular, body)).status, 403);
  databaseUser.admin = true;
  const admin = await authenticatedHeaders();
  assert.equal((await write(path, "PUT", admin, body)).status, 200);
  databaseUser.admin = false;
  const denied = await write(path, "PUT", admin, body);
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), { error: "Forbidden" });
  assert.equal(lookupCalls, 3);
  assert.equal(update.mock.callCount(), 1);
});

test("logout requires origin and CSRF, clears both cookies, and can be repeated anonymously", async () => {
  const headers = await authenticatedHeaders();
  const { Cookie, Origin } = headers;
  const denied = await write("/sessions", "DELETE", { Cookie, Origin });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get("set-cookie"), null);
  assert.equal(
    (await write("/sessions", "DELETE", { ...headers, Origin: "null" })).status,
    403,
  );
  for (const credentials of [headers, await csrfHeaders()]) {
    const response = await write("/sessions", "DELETE", credentials);
    assert.equal(response.status, 204);
    const cookies = response.headers.getSetCookie();
    assert.equal(cookies.length, 2);
    for (const name of ["devgamers_session", "devgamers_csrf"]) {
      const cleared = cookies.find((entry) => entry.startsWith(`${name}=;`));
      assert.match(cleared, /Expires=Thu, 01 Jan 1970/);
      assert.match(cleared, /HttpOnly/);
      assert.match(cleared, /Path=\//);
      assert.match(cleared, /SameSite=Lax/);
    }
  }
});

test("expired session cleanup still requires matching CSRF and never grants authenticated access", async () => {
  const token = jwt.sign(
    {
      id: databaseUser.id,
      name: databaseUser.name,
      admin: false,
      jti: uuidv4(),
      iat: Math.floor(Date.now() / 1000) - 3600,
    },
    process.env.JWT_SECRET,
    { expiresIn: 60 },
  );
  const Cookie = `devgamers_session=${token}`;
  const headers = await csrfHeaders(Cookie);
  assert.equal((await write("/order", "POST", headers)).status, 401);
  assert.equal(
    (await write("/sessions", "DELETE", { Origin: origin, Cookie })).status,
    403,
  );
  assert.equal(
    (await write("/sessions", "DELETE", { ...headers, Origin: "null" })).status,
    403,
  );
  assert.equal((await write("/sessions", "DELETE", headers)).status, 204);
});

test("legacy JWT without jti cannot authenticate as a cookie even with its own CSRF pair", async () => {
  const { id, name, admin } = databaseUser;
  const legacy = jwt.sign({ id, name, admin }, process.env.JWT_SECRET, {
    algorithm: "HS256",
    expiresIn: "7d",
  });
  const headers = await csrfHeaders(`devgamers_session=${legacy}`);
  const me = await fetch(`${baseUrl}/sessions/me`, { headers });
  assert.equal(me.status, 401);
  assert.equal((await write("/order/1", "PUT", headers)).status, 401);
  assert.equal(lookupCalls, 0);
  assert.equal((await write("/sessions", "DELETE", headers)).status, 204);
});

test("Authorization is forbidden on public session and signup routes even with valid CSRF", async (t) => {
  const find = t.mock.method(User, "findOne", async () => databaseUser);
  const headers = { ...(await csrfHeaders()), Authorization: "Bearer legacy" };
  const responses = [
    await fetch(`${baseUrl}/sessions/csrf`, { headers }),
    await login(undefined, headers),
    await write("/users", "POST", headers, {
      name: "Test",
      email: databaseUser.email,
      password,
    }),
    await write("/sessions", "DELETE", headers),
  ];
  for (const response of responses) {
    assert.equal(response.status, 403);
    assert.equal(response.headers.get("set-cookie"), null);
  }
  assert.equal(find.mock.callCount(), 0);
});

test("even a valid cookie and CSRF pair cannot be combined with another identity", async (t) => {
  const headers = await authenticatedHeaders();
  const other = jwt.sign(
    { id: uuidv4(), name: "Other", admin: true, jti: uuidv4() },
    process.env.JWT_SECRET,
    { algorithm: "HS256", expiresIn: "7d" },
  );
  const conflict = { ...headers, Authorization: `Bearer ${other}` };
  const update = t.mock.method(Order, "updateOne", async () => ({}));
  assert.equal(
    (await fetch(`${baseUrl}/sessions/me`, { headers: conflict })).status,
    401,
  );
  assert.equal(
    (await write("/order/1", "PUT", conflict, { status: "test" })).status,
    401,
  );
  assert.equal((await write("/sessions", "DELETE", conflict)).status, 403);
  assert.equal(update.mock.callCount(), 0);
  assert.equal(lookupCalls, 0);
  assert.equal(
    (await fetch(`${baseUrl}/sessions/me`, { headers })).status,
    200,
  );
});
