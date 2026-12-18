import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import jwt from 'jsonwebtoken';
import Order from '../src/app/schemas/Order.js';
import Product from '../src/app/models/product.js';

process.env.NODE_ENV = 'test';
process.env.AUTH_MODE = 'bearer';
process.env.JWT_SECRET = randomBytes(32).toString('base64url');
process.env.CORS_ALLOWED_ORIGINS = '';
process.env.STRIPE_SECRET_KEY = randomBytes(32).toString('hex');

const { default: app } = await import('../src/app.js');
let server;
let baseUrl;

before(async () => {
  server = app.listen(0);
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('allowed development origin receives credentialed CORS preflight headers', async () => {
  const response = await fetch(`${baseUrl}/sessions`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'http://localhost:5173',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type, authorization, x-csrf-token',
    },
  });

  assert.equal(response.status, 204);
  assert.equal(response.headers.get('access-control-allow-origin'), 'http://localhost:5173');
  assert.equal(response.headers.get('access-control-allow-credentials'), 'true');
  assert.match(response.headers.get('access-control-allow-methods'), /POST/);
  assert.match(response.headers.get('access-control-allow-headers'), /Content-Type/i);
  assert.match(response.headers.get('access-control-allow-headers'), /Authorization/i);
  assert.match(response.headers.get('access-control-allow-headers'), /X-CSRF-Token/i);
});

test('unlisted origins are rejected and receive no CORS authorization headers', async () => {
  const response = await fetch(`${baseUrl}/sessions`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'http://localhost:5173.evil.invalid',
      'Access-Control-Request-Method': 'POST',
    },
  });

  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: 'Origin not allowed' });
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  assert.equal(response.headers.get('access-control-allow-credentials'), null);
  assert.equal(response.headers.get('access-control-allow-headers'), null);
});

test('Bearer clients can still create orders without cookies, Origin or CSRF headers', async (t) => {
  const user = { id: randomUUID(), name: 'Test', admin: false };
  const jwtToken = jwt.sign(user, process.env.JWT_SECRET, { expiresIn: '7d' });
  t.mock.method(Product, 'findAll', async () => []);
  t.mock.method(Order, 'create', async (order) => order);
  const response = await fetch(`${baseUrl}/order`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${jwtToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ products: [] }),
  });
  assert.equal(response.status, 201);
  assert.equal((await response.json()).user.id, user.id);
  assert.equal(response.headers.get('set-cookie'), null);
});
