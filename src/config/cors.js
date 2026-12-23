import "dotenv/config";
import cors from "cors";

const developmentOrigins = ["http://localhost:5173"];
const isProduction = process.env.NODE_ENV === "production";

function parseAllowedOrigins(value) {
  const origins = value
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  return [
    ...new Set(
      origins.map((origin) => {
        let parsed;
        try {
          parsed = new URL(origin);
        } catch {
          throw new Error(
            "CORS_ALLOWED_ORIGINS must contain valid origin URLs.",
          );
        }

        if (
          !["http:", "https:"].includes(parsed.protocol) ||
          parsed.origin !== origin ||
          parsed.username ||
          parsed.password ||
          (isProduction && parsed.protocol !== "https:")
        ) {
          throw new Error(
            "CORS_ALLOWED_ORIGINS must contain exact, valid origins. Production origins must use HTTPS.",
          );
        }

        return origin;
      }),
    ),
  ];
}

const configuredOrigins = process.env.CORS_ALLOWED_ORIGINS?.trim();
const allowedOrigins = configuredOrigins
  ? parseAllowedOrigins(configuredOrigins)
  : isProduction
    ? []
    : developmentOrigins;

if (isProduction && allowedOrigins.length === 0) {
  throw new Error(
    "CORS_ALLOWED_ORIGINS must be configured with production HTTPS origins.",
  );
}

export function isAllowedOrigin(origin) {
  return allowedOrigins.includes(origin);
}

const corsHandler = cors({
  origin(origin, callback) {
    if (origin === undefined) {
      return callback(null, false);
    }

    if (isAllowedOrigin(origin)) {
      return callback(null, origin);
    }

    return callback(new Error("Origin not allowed"));
  },
  credentials: true,
  methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "X-CSRF-Token", "Idempotency-Key"],
  exposedHeaders: ["Retry-After"],
  optionsSuccessStatus: 204,
  preflightContinue: false,
});

export default function corsMiddleware(request, response, next) {
  corsHandler(request, response, (error) => {
    if (error) {
      return response.status(403).json({ error: "Origin not allowed" });
    }

    return next();
  });
}
