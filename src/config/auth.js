import "dotenv/config";

const secret = process.env.JWT_SECRET;
const minimumSecretBytes = 32;
const jwtLifetimeDays = 7;
const jwtLifetimeSeconds = jwtLifetimeDays * 24 * 60 * 60;
const explicitlyNonProduction = ["development", "test"].includes(
  process.env.NODE_ENV,
);

// Accept the previous cookie setting during migration, never select a transport.
if (process.env.AUTH_MODE !== undefined && process.env.AUTH_MODE !== "cookie") {
  throw new Error(
    'AUTH_MODE is obsolete. Remove it or set it to "cookie". Bearer authentication is no longer supported.',
  );
}

if (!explicitlyNonProduction) {
  throw new Error(
    "Cookie authentication is restricted to explicit development or test environments.",
  );
}

if (
  typeof secret !== "string" ||
  secret.trim().length === 0 ||
  Buffer.byteLength(secret, "utf8") < minimumSecretBytes
) {
  throw new Error(
    "JWT_SECRET must be configured with at least 32 bytes of cryptographically secure random data.",
  );
}

function loadCsrfKey(value) {
  const key = Buffer.from(value ?? "", "base64url");
  if (
    key.length !== 32 ||
    key.toString("base64url") !== value ||
    new Set(key).size < 16 ||
    value === secret ||
    key.equals(Buffer.from(secret))
  ) {
    throw new Error(
      "CSRF_SECRET must be an independent random 32-byte key encoded as unpadded base64url.",
    );
  }
  return key;
}

export default {
  secret,
  expiresIn: `${jwtLifetimeDays}d`,
  expiresInSeconds: jwtLifetimeSeconds,
  csrf: {
    key: loadCsrfKey(process.env.CSRF_SECRET),
    cookieName: "devgamers_csrf",
  },
  cookie: {
    name: "devgamers_session",
    options: {
      httpOnly: true,
      secure: !explicitlyNonProduction,
      sameSite: "lax",
      path: "/",
      maxAge: jwtLifetimeSeconds * 1000,
    },
  },
};
