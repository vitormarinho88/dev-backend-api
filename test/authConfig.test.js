import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const authConfigUrl = pathToFileURL(resolve("src/config/auth.js")).href;
const appUrl = pathToFileURL(resolve("src/app.js")).href;
const sessionsControllerUrl = pathToFileURL(
  resolve("src/app/controllers/sessionsController.js"),
).href;
const userModelUrl = pathToFileURL(resolve("src/app/models/user.js")).href;

function runIsolatedNode(code, { secret, extraEnv = {} } = {}) {
  const testEnv = {
    ...process.env,
    DOTENV_CONFIG_PATH: resolve(
      tmpdir(),
      `dev-gamers-no-env-${process.pid}.env`,
    ),
  };
  delete testEnv.JWT_SECRET;
  testEnv.CSRF_SECRET = randomBytes(32).toString("base64url");
  delete testEnv.AUTH_MODE;
  testEnv.NODE_ENV = "test";

  if (secret !== undefined) {
    testEnv.JWT_SECRET = secret;
  }
  for (const [key, value] of Object.entries(extraEnv)) {
    if (value === undefined) delete testEnv[key];
    else testEnv[key] = value;
  }

  return spawnSync(process.execPath, ["--input-type=module", "--eval", code], {
    cwd: process.cwd(),
    env: testEnv,
    encoding: "utf8",
  });
}

function parseOutput(result) {
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("app initialization fails when JWT_SECRET is missing", () => {
  const result = runIsolatedNode(`await import(${JSON.stringify(appUrl)});`);

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /JWT_SECRET/);
  assert.doesNotMatch(result.stdout + result.stderr, /Application is running/);
});

test("short JWT secrets are rejected without being printed", () => {
  const shortSecret = randomBytes(8).toString("hex");
  const result = runIsolatedNode(
    `await import(${JSON.stringify(authConfigUrl)});`,
    {
      secret: shortSecret,
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /JWT_SECRET/);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(shortSecret));
});

test("JWT_SECRET signs and verifies tokens and stays stable across restarts", () => {
  const secret = randomBytes(32).toString("base64url");
  const code = `
    import { createHash } from 'node:crypto';
    import jwt from 'jsonwebtoken';
    import authConfig from ${JSON.stringify(authConfigUrl)};

    const token = jwt.sign({ sub: 'test-user' }, authConfig.secret, {
      expiresIn: authConfig.expiresIn,
    });
    const verified = jwt.verify(token, authConfig.secret);
    process.stdout.write(JSON.stringify({
      configured: authConfig.secret === process.env.JWT_SECRET,
      verified: verified.sub === 'test-user',
      fingerprint: createHash('sha256').update(authConfig.secret).digest('hex'),
    }));
  `;

  const first = runIsolatedNode(code, { secret });
  const second = runIsolatedNode(code, { secret });
  const firstOutput = parseOutput(first);
  const secondOutput = parseOutput(second);

  assert.equal(firstOutput.configured, true);
  assert.equal(firstOutput.verified, true);
  assert.equal(secondOutput.configured, true);
  assert.equal(secondOutput.verified, true);
  assert.equal(firstOutput.fingerprint, secondOutput.fingerprint);
  assert.doesNotMatch(first.stdout + second.stdout, new RegExp(secret));
});

test("tokens signed with a prior key fail verification after rotation", () => {
  const priorSecret = randomBytes(32).toString("base64url");
  const rotatedSecret = randomBytes(32).toString("base64url");
  const code = `
    import jwt from 'jsonwebtoken';
    import authConfig from ${JSON.stringify(authConfigUrl)};

    const priorToken = jwt.sign({ sub: 'legacy-user' }, process.env.PRIOR_TEST_SECRET);
    let rejected = false;
    try {
      jwt.verify(priorToken, authConfig.secret);
    } catch {
      rejected = true;
    }
    process.stdout.write(JSON.stringify({ rejected }));
  `;
  const result = runIsolatedNode(code, {
    secret: rotatedSecret,
    extraEnv: { PRIOR_TEST_SECRET: priorSecret },
  });

  assert.equal(parseOutput(result).rejected, true);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(rotatedSecret));
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(priorSecret));
});

test("without AUTH_MODE the session cookie matches the seven-day JWT lifetime", () => {
  const secret = randomBytes(32).toString("base64url");
  const result = runIsolatedNode(
    `
    import authConfig from ${JSON.stringify(authConfigUrl)};
    process.stdout.write(JSON.stringify({
      hasMode: Object.hasOwn(authConfig, "mode"),
      hasCsrfKey: authConfig.csrf.key.length === 32,
      expiresInSeconds: authConfig.expiresInSeconds,
      cookie: authConfig.cookie,
    }));
  `,
    {
      secret,
      extraEnv: { NODE_ENV: "development" },
    },
  );
  const output = parseOutput(result);

  assert.equal(output.hasMode, false);
  assert.equal(output.hasCsrfKey, true);
  assert.equal(output.expiresInSeconds, 7 * 24 * 60 * 60);
  assert.deepEqual(output.cookie, {
    name: "devgamers_session",
    options: {
      httpOnly: true,
      secure: false,
      sameSite: "lax",
      path: "/",
      maxAge: 7 * 24 * 60 * 60 * 1000,
    },
  });
});

test("cookie authentication requires an explicit non-production environment", () => {
  const secret = randomBytes(32).toString("base64url");
  const result = runIsolatedNode(
    `await import(${JSON.stringify(authConfigUrl)});`,
    {
      secret,
      extraEnv: { AUTH_MODE: "cookie", NODE_ENV: "production" },
    },
  );

  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /restricted to explicit development or test environments/,
  );
});

test("cookie mode rejects missing, malformed, repetitive or reused CSRF keys without logging them", () => {
  const secret = randomBytes(32).toString("base64url");
  for (const value of [
    undefined,
    "",
    randomBytes(12).toString("hex"),
    "A".repeat(43),
    secret,
    `${secret}=`,
  ]) {
    const extraEnv = { NODE_ENV: "test", CSRF_SECRET: value };
    const result = runIsolatedNode(
      `await import(${JSON.stringify(authConfigUrl)});`,
      { secret, extraEnv },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /CSRF_SECRET/);
    if (value) assert.ok(!(result.stderr + result.stdout).includes(value));
  }
});

test("a valid CSRF key is stable across restarts and does not enable cookies in production", () => {
  const options = {
    secret: randomBytes(32).toString("base64url"),
    extraEnv: {
      AUTH_MODE: "cookie",
      NODE_ENV: "development",
      CSRF_SECRET: randomBytes(32).toString("base64url"),
    },
  };
  const code = `
    import authConfig from ${JSON.stringify(authConfigUrl)};
    process.stdout.write(JSON.stringify(authConfig.csrf.key.toString('base64url') === process.env.CSRF_SECRET));
  `;
  assert.equal(parseOutput(runIsolatedNode(code, options)), true);
  assert.equal(parseOutput(runIsolatedNode(code, options)), true);
  options.extraEnv.NODE_ENV = "production";
  const result = runIsolatedNode(code, options);
  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /restricted to explicit development or test environments/,
  );
});

test("production cannot be enabled by a cookie security override or missing AUTH_MODE", () => {
  const result = runIsolatedNode(
    `await import(${JSON.stringify(authConfigUrl)});`,
    {
      secret: randomBytes(32).toString("base64url"),
      extraEnv: { NODE_ENV: "production", SESSION_COOKIE_SECURE: "false" },
    },
  );
  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /restricted to explicit development or test environments/,
  );
});

test("obsolete Bearer and unknown AUTH_MODE settings fail before startup", () => {
  for (const AUTH_MODE of ["bearer", "Bearer", "other", ""]) {
    const result = runIsolatedNode(`await import(${JSON.stringify(appUrl)});`, {
      secret: randomBytes(32).toString("base64url"),
      extraEnv: { AUTH_MODE },
    });
    assert.notEqual(result.status, 0);
    assert.match(
      result.stderr,
      /AUTH_MODE.*Bearer authentication is no longer supported/,
    );
  }
});

test("missing and unknown environments fail closed without AUTH_MODE", () => {
  for (const NODE_ENV of [undefined, "", "staging"]) {
    const result = runIsolatedNode(
      `await import(${JSON.stringify(authConfigUrl)});`,
      {
        secret: randomBytes(32).toString("base64url"),
        extraEnv: { NODE_ENV },
      },
    );
    assert.notEqual(result.status, 0);
    assert.match(
      result.stderr,
      /restricted to explicit development or test environments/,
    );
  }
});

test("the application loads in development and test with or without AUTH_MODE=cookie", () => {
  for (const NODE_ENV of ["development", "test"]) {
    for (const AUTH_MODE of [undefined, "cookie"]) {
      const result = runIsolatedNode(
        `await import(${JSON.stringify(appUrl)});`,
        {
          secret: randomBytes(32).toString("base64url"),
          extraEnv: {
            NODE_ENV,
            AUTH_MODE,
            STRIPE_SECRET_KEY: "sk_test_fixture",
          },
        },
      );
      assert.equal(result.status, 0, result.stderr);
    }
  }
});

test("login signs only the session cookie and never logs either secret", () => {
  const secret = randomBytes(32).toString("base64url");
  const code = `
    import bcrypt from 'bcrypt';
    import jwt from 'jsonwebtoken';
    import { Sequelize } from 'sequelize';
    import User from ${JSON.stringify(userModelUrl)};
    import sessionsController from ${JSON.stringify(sessionsControllerUrl)};
    import authConfig from ${JSON.stringify(authConfigUrl)};

    User.init(new Sequelize({ dialect: 'postgres', logging: false }));
    const passwordHash = await bcrypt.hash('test-password', 10);
    User.findOne = async () => ({
      id: 'test-user-id',
      name: 'Test User',
      email: 'test@example.com',
      admin: false,
      password_hash: passwordHash,
    });

    const response = {
      statusCode: undefined,
      body: undefined,
      headers: {},
      cookie(name, value) { if (name === authConfig.cookie.name) this.session = value; return this; },
      set(headers) { Object.assign(this.headers, headers); return this; },
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
    const capturedLogs = [];
    const originalLog = console.log;
    console.log = (...args) => capturedLogs.push(args.join(' '));
    await sessionsController.store({
      body: { email: 'test@example.com', password: 'test-password' },
    }, response);
    console.log = originalLog;

    const verified = jwt.verify(response.session, authConfig.secret, { algorithms: ["HS256"] });
    const serializedResponse = JSON.stringify(response.body);
    process.stdout.write(JSON.stringify({
      statusCode: response.statusCode,
      tokenVerified: verified.id === 'test-user-id',
      cacheControl: response.headers['Cache-Control'],
      secretInResponse: [authConfig.secret, process.env.CSRF_SECRET, response.session].some(value => serializedResponse.includes(value)),
      secretInLogs: [authConfig.secret, process.env.CSRF_SECRET, response.session].some(value => capturedLogs.join(" ").includes(value)),
    }));
  `;
  const result = runIsolatedNode(code, { secret });
  const output = parseOutput(result);

  assert.equal(output.statusCode, 201);
  assert.equal(output.tokenVerified, true);
  assert.equal(output.cacheControl, "no-store");
  assert.equal(output.secretInResponse, false);
  assert.equal(output.secretInLogs, false);
  assert.doesNotMatch(result.stdout + result.stderr, new RegExp(secret));
});
