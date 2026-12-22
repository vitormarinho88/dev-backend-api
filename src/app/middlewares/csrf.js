import { isAllowedOrigin } from "../../config/cors.js";
import { hasValidCsrfToken } from "../csrfToken.js";

const safeMethods = new Set(["GET", "HEAD", "OPTIONS"]);

function isTrustedCookieRequest({ authorization, origin, referer }) {
  if (authorization !== undefined) return false;
  if (origin !== undefined) return isAllowedOrigin(origin);
  if (
    typeof referer !== "string" ||
    !/^https?:\/\/[^/]/i.test(referer) ||
    /[\s\\]/.test(referer)
  ) {
    return false;
  }

  try {
    const url = new URL(referer);
    return !url.username && !url.password && isAllowedOrigin(url.origin);
  } catch {
    return false;
  }
}

function forbidden(response) {
  return response.status(403).json({ error: "Requisição não autorizada." });
}

export function csrfOrigin(request, response, next) {
  return isTrustedCookieRequest(request.headers) ? next() : forbidden(response);
}

export default function csrfMiddleware(request, response, next) {
  if (safeMethods.has(request.method)) return next();

  if (!isTrustedCookieRequest(request.headers) || !hasValidCsrfToken(request)) {
    return forbidden(response);
  }
  return next();
}
