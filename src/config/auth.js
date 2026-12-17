import 'dotenv/config';

const secret = process.env.JWT_SECRET;
const minimumSecretBytes = 32;

if (
   typeof secret !== 'string' ||
   secret.trim().length === 0 ||
   Buffer.byteLength(secret, 'utf8') < minimumSecretBytes
) {
   throw new Error(
      'JWT_SECRET must be configured with at least 32 bytes of cryptographically secure random data.',
   );
}

export default {
   secret,
   expiresIn: '7d',
};