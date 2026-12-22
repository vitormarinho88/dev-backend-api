import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import authConfig from '../config/auth.js';

const { csrf, cookie } = authConfig;
const tokenPattern = /^[a-f0-9]{64}\.[a-f0-9]{64}$/;

function sign(nonce, session) {
  // Bind to the exact cookie, even for cleanup of expired sessions. Only auth.js
  // can authenticate a user. A missing session has a separate anonymous context.
  return createHmac('sha256', csrf.key)
    .update(JSON.stringify(['csrf-v1', session ?? null, nonce]))
    .digest('hex');
}

export function issueCsrfCookie(response, session) {
  const nonce = randomBytes(32).toString('hex');
  const token = `${nonce}.${sign(nonce, session)}`;
  response.cookie(csrf.cookieName, token, cookie.options);
  return token;
}

export function validCsrfCookie(request) {
  const token = request.cookies[csrf.cookieName];
  if (typeof token !== 'string' || !tokenPattern.test(token)) return null;

  const [nonce, signature] = token.split('.');
  const expected = sign(nonce, request.cookies[cookie.name]);
  return timingSafeEqual(Buffer.from(signature), Buffer.from(expected)) ? token : null;
}

export function hasValidCsrfToken(request) {
  const header = request.headers['x-csrf-token'];
  if (typeof header !== 'string' || !tokenPattern.test(header)) return false;

  const token = validCsrfCookie(request);
  return token !== null && timingSafeEqual(Buffer.from(header), Buffer.from(token));
}
