import 'dotenv/config';

const secret = process.env.JWT_SECRET;
const minimumSecretBytes = 32;
const jwtLifetimeDays = 7;
const jwtLifetimeSeconds = jwtLifetimeDays * 24 * 60 * 60;
const authMode = process.env.AUTH_MODE ?? 'bearer';
const explicitlyNonProduction = ['development', 'test'].includes(process.env.NODE_ENV);

if (!['bearer', 'cookie'].includes(authMode)) {
   throw new Error('AUTH_MODE must be either "bearer" or "cookie".');
}

if (authMode === 'cookie' && !explicitlyNonProduction) {
   throw new Error(
      'Cookie authentication is restricted to explicit development or test environments.',
   );
}

if (
   typeof secret !== 'string' ||
   secret.trim().length === 0 ||
   Buffer.byteLength(secret, 'utf8') < minimumSecretBytes
) {
   throw new Error(
      'JWT_SECRET must be configured with at least 32 bytes of cryptographically secure random data.',
   );
}

function loadCsrfKey(value) {
   const key = Buffer.from(value ?? '', 'base64url');
   if (
      key.length !== 32 ||
      key.toString('base64url') !== value ||
      new Set(key).size < 16 ||
      value === secret ||
      key.equals(Buffer.from(secret))
   ) {
      throw new Error('CSRF_SECRET must be an independent random 32-byte key encoded as unpadded base64url.');
   }
   return key;
}

export default {
   secret,
   expiresIn: `${jwtLifetimeDays}d`,
   expiresInSeconds: jwtLifetimeSeconds,
   mode: authMode,
   csrf: {
      key: authMode === 'cookie' ? loadCsrfKey(process.env.CSRF_SECRET) : undefined,
      cookieName: 'devgamers_csrf',
   },
   cookie: {
      name: 'devgamers_session',
      options: {
         httpOnly: true,
         secure: !explicitlyNonProduction,
         sameSite: 'lax',
         path: '/',
         maxAge: jwtLifetimeSeconds * 1000,
      },
   },
};
