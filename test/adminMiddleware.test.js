import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { v4 as uuidv4 } from 'uuid';
import User from '../src/app/models/user.js';
import adminMiddleware from '../src/app/middlewares/admin.js';

const originalFindByPkDescriptor = Object.getOwnPropertyDescriptor(User, 'findByPk');
let databaseUser;
let lookupError;
let lookupCalls;
let lookedUpId;
let lookupOptions;

beforeEach(() => {
  databaseUser = undefined;
  lookupError = undefined;
  lookupCalls = 0;
  lookedUpId = undefined;
  lookupOptions = undefined;

  User.findByPk = async (id, options) => {
    lookupCalls += 1;
    lookedUpId = id;
    lookupOptions = options;
    if (lookupError) {
      throw lookupError;
    }
    return databaseUser;
  };
});

afterEach(() => {
  if (originalFindByPkDescriptor) {
    Object.defineProperty(User, 'findByPk', originalFindByPkDescriptor);
  } else {
    delete User.findByPk;
  }
});

function makeResponse() {
  return {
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
}

async function authorize(overrides = {}) {
  const request = {
    userId: uuidv4(),
    userIsAdmin: false,
    ...overrides,
  };
  const response = makeResponse();
  let nextCalls = 0;

  await adminMiddleware(request, response, () => {
    nextCalls += 1;
  });

  return { request, response, nextCalls };
}

test('authenticated non-admin is denied even when the JWT claim says admin', async () => {
  databaseUser = { admin: false };
  const { request, response, nextCalls } = await authorize({ userIsAdmin: true });

  assert.equal(lookupCalls, 1);
  assert.equal(lookedUpId, request.userId);
  assert.deepEqual(lookupOptions.attributes, ['id', 'admin']);
  assert.equal(response.statusCode, 403);
  assert.deepEqual(response.body, { error: 'Forbidden' });
  assert.equal(nextCalls, 0);
});

test('database admin is allowed even when an older JWT claim says non-admin', async () => {
  databaseUser = { admin: true };
  const { request, response, nextCalls } = await authorize({ userIsAdmin: false });

  assert.equal(lookupCalls, 1);
  assert.equal(lookedUpId, request.userId);
  assert.equal(response.statusCode, undefined);
  assert.equal(nextCalls, 1);
});

test('missing database user is denied', async () => {
  databaseUser = null;
  const { response, nextCalls } = await authorize();

  assert.equal(response.statusCode, 403);
  assert.deepEqual(response.body, { error: 'Forbidden' });
  assert.equal(nextCalls, 0);
});

test('revoked admin privilege takes effect for an already-issued admin token', async () => {
  databaseUser = { admin: false };
  const { response, nextCalls } = await authorize({ userIsAdmin: true });

  assert.equal(response.statusCode, 403);
  assert.equal(nextCalls, 0);
});

test('request without authenticated user identity is denied without a database lookup', async () => {
  const { response, nextCalls } = await authorize({ userId: undefined });

  assert.equal(lookupCalls, 0);
  assert.equal(response.statusCode, 403);
  assert.deepEqual(response.body, { error: 'Forbidden' });
  assert.equal(nextCalls, 0);
});

test('database errors return a generic response without exposing internal details', async () => {
  lookupError = new Error('sensitive SQL connection details');
  const { response, nextCalls } = await authorize();

  assert.equal(response.statusCode, 500);
  assert.deepEqual(response.body, { error: 'Internal server error' });
  assert.equal(JSON.stringify(response.body).includes('sensitive'), false);
  assert.equal(nextCalls, 0);
});
