import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, test } from "node:test";
import bcrypt from "bcrypt";
import jwt from "jsonwebtoken";
import { v4 as uuidv4 } from "uuid";
import User from "../src/app/models/user.js";

const jwtSecret = randomBytes(32).toString("base64url");
process.env.JWT_SECRET = jwtSecret;
process.env.AUTH_MODE = "cookie";
process.env.CSRF_SECRET = randomBytes(32).toString("base64url");
process.env.NODE_ENV = "test";

const [{ default: sessionsController }, { default: authConfig }] =
  await Promise.all([
    import("../src/app/controllers/sessionsController.js"),
    import("../src/config/auth.js"),
  ]);

const password = "correct-password";
const passwordHash = await bcrypt.hash(password, 10);
const originalFindOneDescriptor = Object.getOwnPropertyDescriptor(
  User,
  "findOne",
);
let databaseUser;
let lookupCalls;
let lastLookup;

beforeEach(() => {
  databaseUser = null;
  lookupCalls = 0;
  lastLookup = undefined;
  User.findOne = async (query) => {
    lookupCalls += 1;
    lastLookup = query;
    return databaseUser;
  };
});

afterEach(() => {
  if (originalFindOneDescriptor) {
    Object.defineProperty(User, "findOne", originalFindOneDescriptor);
  } else {
    delete User.findOne;
  }
});

function makeResponse() {
  return {
    statusCode: undefined,
    body: undefined,
    jsonCalls: 0,
    cookies: new Map(),
    headers: {},
    set(headers) {
      Object.assign(this.headers, headers);
      return this;
    },
    cookie(name, value, options) {
      this.cookies.set(name, { value, options });
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.jsonCalls += 1;
      if (this.jsonCalls > 1) {
        throw new Error("Attempted to send a second response");
      }
      this.body = body;
      return this;
    },
  };
}

async function attemptLogin(body) {
  const response = makeResponse();
  await sessionsController.store({ body }, response);
  return response;
}

function knownUser() {
  return {
    id: uuidv4(),
    name: "Test User",
    email: "test@example.com",
    admin: false,
    password_hash: passwordHash,
  };
}

const invalidCredentialsBody = { error: "E-mail ou senha inválidos." };

test("unknown email returns the generic login error and stops execution", async () => {
  const response = await attemptLogin({
    email: "missing@example.com",
    password,
  });

  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.body, invalidCredentialsBody);
  assert.equal(response.cookies.size, 0);
  assert.equal(response.jsonCalls, 1);
  assert.equal(lookupCalls, 1);
  assert.deepEqual(lastLookup, {
    where: { email: "missing@example.com" },
    attributes: ["id", "name", "email", "admin", "password_hash"],
  });
  assert.equal(response.headers["Cache-Control"], "no-store");
});

test("incorrect password returns exactly the same status and body as unknown email", async () => {
  databaseUser = knownUser();
  const response = await attemptLogin({
    email: databaseUser.email,
    password: "incorrect-password",
  });

  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.body, invalidCredentialsBody);
  assert.equal(response.cookies.size, 0);
  assert.equal(response.jsonCalls, 1);
});

test("invalid request data returns the generic error without querying users", async () => {
  const response = await attemptLogin({
    email: "not-an-email",
    password: "short",
  });

  assert.equal(response.statusCode, 400);
  assert.deepEqual(response.body, invalidCredentialsBody);
  assert.equal(response.cookies.size, 0);
  assert.equal(response.jsonCalls, 1);
  assert.equal(lookupCalls, 0);
});

test("valid credentials return public fields and a valid session JWT in an HttpOnly cookie", async () => {
  databaseUser = knownUser();
  const response = await attemptLogin({
    email: databaseUser.email,
    password,
  });

  assert.equal(response.statusCode, 201);
  assert.equal(response.jsonCalls, 1);
  assert.equal(response.cookies.size, 2);
  const cookie = response.cookies.get("devgamers_session");
  assert.ok(cookie.options.httpOnly);
  assert.ok(response.cookies.get("devgamers_csrf").options.httpOnly);
  assert.equal(response.headers["Cache-Control"], "no-store");
  assert.deepEqual(Object.keys(response.body), [
    "id",
    "name",
    "email",
    "admin",
  ]);
  assert.equal(response.body.id, databaseUser.id);
  assert.equal(response.body.name, databaseUser.name);
  assert.equal(response.body.email, databaseUser.email);
  assert.equal(response.body.admin, databaseUser.admin);

  const decoded = jwt.verify(cookie.value, authConfig.secret, {
    algorithms: ["HS256"],
  });
  assert.equal(decoded.id, databaseUser.id);
  assert.equal(decoded.name, databaseUser.name);
  assert.equal(decoded.admin, databaseUser.admin);
  assert.ok(decoded.jti);
  assert.equal(decoded.exp - decoded.iat, 604800);
});
