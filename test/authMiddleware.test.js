import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import jwt from "jsonwebtoken";
import { v4 as uuidv4 } from "uuid";

const jwtSecret = randomBytes(32).toString("base64url");
process.env.JWT_SECRET = jwtSecret;
process.env.AUTH_MODE = "cookie";
process.env.CSRF_SECRET = randomBytes(32).toString("base64url");
process.env.NODE_ENV = "test";

const { default: authMiddleware } = await import(
  "../src/app/middlewares/auth.js"
);
const validUserId = uuidv4();

function makeToken(overrides = {}, options = {}) {
  const payload = {
    id: validUserId,
    jti: uuidv4(),
    name: "Test User",
    admin: false,
    ...overrides,
  };

  return jwt.sign(payload, jwtSecret, {
    algorithm: "HS256",
    expiresIn: "7d",
    ...options,
  });
}

function makeResponse() {
  return {
    statusCode: undefined,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

function authenticate(authorization, cookieToken) {
  const cookies =
    cookieToken === undefined ? {} : { devgamers_session: cookieToken };
  const request = {
    headers: authorization === undefined ? {} : { authorization },
    cookies,
  };
  const response = makeResponse();
  let nextCalls = 0;

  authMiddleware(request, response, () => {
    nextCalls += 1;
  });

  return { request, response, nextCalls };
}

function assertRejected(
  cookie,
  expectedError = "Token is invalid",
  authorization,
) {
  const { response, nextCalls } = authenticate(authorization, cookie);

  assert.equal(response.statusCode, 401);
  assert.deepEqual(response.body, { error: expectedError });
  assert.equal(nextCalls, 0);
}

test("missing session cookie is rejected with the established 401 response", () => {
  assertRejected(undefined, "Token not provided");
});

test("valid HS256 JWT authenticates only by cookie and exposes verified claims", () => {
  const token = makeToken();
  const { request, response, nextCalls } = authenticate(undefined, token);
  assertRejected(undefined, "Token is invalid", `Bearer ${token}`);

  assert.equal(response.statusCode, undefined);
  assert.equal(nextCalls, 1);
  assert.equal(request.userId, validUserId);
  assert.equal(request.userName, "Test User");
  assert.equal(request.userIsAdmin, false);
});

test("a conflicting Bearer identity rejects the entire request", () => {
  const bearerToken = makeToken();
  const otherIdentityCookie = makeToken({ id: uuidv4() });
  const { request, response, nextCalls } = authenticate(
    `Bearer ${bearerToken}`,
    otherIdentityCookie,
  );
  assert.equal(request.userId, undefined);

  assert.equal(response.statusCode, 401);
  assert.equal(nextCalls, 0);
});

test("token payload tampering is rejected", () => {
  const parts = makeToken().split(".");
  const payload = JSON.parse(
    Buffer.from(parts[1], "base64url").toString("utf8"),
  );
  payload.name = "Tampered User";
  parts[1] = Buffer.from(JSON.stringify(payload)).toString("base64url");

  assertRejected(parts.join("."));
});

test("expired tokens are rejected", () => {
  const now = Math.floor(Date.now() / 1000);
  const token = jwt.sign(
    {
      id: validUserId,
      jti: uuidv4(),
      name: "Test User",
      admin: false,
      iat: now - 120,
      exp: now - 60,
    },
    jwtSecret,
    { algorithm: "HS256" },
  );

  assertRejected(token);
});

test("malformed tokens and malformed bearer headers are rejected", () => {
  assertRejected("not.a.valid.jwt");
  for (const header of [
    "Bearer not.a.valid.jwt",
    `Basic ${makeToken()}`,
    `Bearer ${makeToken()} extra`,
    "",
  ]) {
    assertRejected(undefined, "Token is invalid", header);
    assertRejected(makeToken(), "Token is invalid", header);
  }
});

test("algorithms other than HS256 are rejected", () => {
  const token = jwt.sign(
    { id: validUserId, jti: uuidv4(), name: "Test User", admin: false },
    jwtSecret,
    { algorithm: "HS512", expiresIn: "7d" },
  );

  assertRejected(token);
});

test("tokens signed with the prior secret are rejected after rotation", () => {
  const priorSecret = randomBytes(32).toString("base64url");
  const token = jwt.sign(
    { id: validUserId, jti: uuidv4(), name: "Test User", admin: false },
    priorSecret,
    { algorithm: "HS256", expiresIn: "7d" },
  );

  assertRejected(token);
});

test("missing or invalid user identifiers are rejected before next()", () => {
  assertRejected(makeToken({ id: undefined }));
  assertRejected(makeToken({ id: "not-a-uuid" }));
});

test("tokens without expiration or with a future iat are rejected", () => {
  const noExpiration = jwt.sign(
    { id: validUserId, jti: uuidv4(), name: "Test User", admin: false },
    jwtSecret,
    { algorithm: "HS256" },
  );
  const futureIat = Math.floor(Date.now() / 1000) + 60;
  const futureIssuedToken = jwt.sign(
    {
      id: validUserId,
      jti: uuidv4(),
      name: "Test User",
      admin: false,
      iat: futureIat,
      exp: futureIat + 3600,
    },
    jwtSecret,
    { algorithm: "HS256" },
  );

  assertRejected(noExpiration);
  assertRejected(futureIssuedToken);
});

test("authentication failures do not run the protected controller callback", () => {
  let protectedControllerCalls = 0;
  const request = { headers: { authorization: "Bearer invalid" } };
  const response = makeResponse();

  authMiddleware(request, response, () => {
    protectedControllerCalls += 1;
  });

  assert.equal(response.statusCode, 401);
  assert.equal(protectedControllerCalls, 0);
});
