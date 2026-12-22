import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import jwt from "jsonwebtoken";
import { v4 as uuidv4 } from "uuid";

const jwtSecret = randomBytes(32).toString("base64url");
process.env.JWT_SECRET = jwtSecret;
process.env.CSRF_SECRET = randomBytes(32).toString("base64url");
process.env.AUTH_MODE = "cookie";
process.env.NODE_ENV = "test";

const { default: authMiddleware } = await import(
  "../src/app/middlewares/auth.js"
);
const validUserId = uuidv4();

function makeToken(overrides = {}, options = {}) {
  return jwt.sign(
    {
      id: validUserId,
      jti: uuidv4(),
      name: "Test User",
      admin: false,
      ...overrides,
    },
    jwtSecret,
    {
      algorithm: "HS256",
      expiresIn: "7d",
      ...options,
    },
  );
}

function authenticate(cookieToken, authorization) {
  const headers = {};
  if (authorization !== undefined) {
    headers.authorization = authorization;
  }

  const request = {
    headers,
    cookies:
      cookieToken === undefined ? {} : { devgamers_session: cookieToken },
  };
  const response = {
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
  let nextCalls = 0;

  authMiddleware(request, response, () => {
    nextCalls += 1;
  });
  return { request, response, nextCalls };
}

function assertRejected(cookieToken, authorization) {
  const { response, nextCalls } = authenticate(cookieToken, authorization);
  assert.equal(response.statusCode, 401);
  assert.equal(nextCalls, 0);
}

test("valid session cookie authenticates with verified HS256 claims", () => {
  const { request, response, nextCalls } = authenticate(makeToken());

  assert.equal(response.statusCode, undefined);
  assert.equal(nextCalls, 1);
  assert.equal(request.userId, validUserId);
  assert.equal(request.userName, "Test User");
  assert.equal(request.userIsAdmin, false);
});

test("missing, empty, malformed, and tampered cookies are rejected", () => {
  assertRejected(undefined);
  assertRejected("");
  assertRejected("not.a.jwt");

  const parts = makeToken().split(".");
  parts[1] = Buffer.from(
    JSON.stringify({
      id: validUserId,
      jti: uuidv4(),
      name: "Tampered",
      admin: false,
    }),
  ).toString("base64url");
  assertRejected(parts.join("."));
});

test("expired cookies and algorithms other than HS256 are rejected", () => {
  const now = Math.floor(Date.now() / 1000);
  const expired = jwt.sign(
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
  const wrongAlgorithm = makeToken({}, { algorithm: "HS512" });

  assertRejected(expired);
  assertRejected(wrongAlgorithm);
});

test("invalid identity claims remain rejected", () => {
  assertRejected(makeToken({ id: "not-a-uuid" }));
  assertRejected(makeToken({ name: 42 }));
  assertRejected(makeToken({ admin: "true" }));
});

test("cookie authentication does not fall back to Bearer and rejects conflicting credentials", () => {
  const bearerToken = makeToken({ id: uuidv4() });

  assertRejected(undefined, `Bearer ${bearerToken}`);
  assertRejected(makeToken(), `Bearer ${bearerToken}`);
  assertRejected("invalid-cookie", `Bearer ${bearerToken}`);
});

test("a signed cookie requires the UUID v4 jti issued for cookie sessions", () => {
  for (const jti of [
    undefined,
    null,
    "",
    123,
    "invalid",
    "00000000-0000-0000-0000-000000000000",
    "018f2274-941a-7c42-afa8-30f09ff54ab6",
  ]) {
    assertRejected(makeToken({ jti }));
  }
});
