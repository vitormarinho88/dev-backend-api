import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Sequelize } from 'sequelize';
import User from '../src/app/models/user.js';
import userController from '../src/app/controllers/userController.js';

User.init(new Sequelize({ dialect: 'postgres', logging: false }));

const originalFindOneDescriptor = Object.getOwnPropertyDescriptor(User, 'findOne');
const originalCreateDescriptor = Object.getOwnPropertyDescriptor(User, 'create');
let createdAttributes;

beforeEach(() => {
  createdAttributes = undefined;
  User.findOne = async () => null;
  User.create = async (attributes) => {
    createdAttributes = attributes;
    return {
      ...attributes,
      admin: User.getAttributes().admin.defaultValue,
    };
  };
});

afterEach(() => {
  if (originalFindOneDescriptor) {
    Object.defineProperty(User, 'findOne', originalFindOneDescriptor);
  } else {
    delete User.findOne;
  }

  if (originalCreateDescriptor) {
    Object.defineProperty(User, 'create', originalCreateDescriptor);
  } else {
    delete User.create;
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

async function register(extraProperties = {}) {
  const response = makeResponse();
  await userController.store(
    {
      body: {
        name: 'Test User',
        email: 'test@example.com',
        password: 'secret123',
        ...extraProperties,
      },
    },
    response,
  );
  return response;
}

test('normal signup creates a user and returns the default permissions', async () => {
  const response = await register();

  assert.equal(response.statusCode, 201);
  assert.equal(response.body.name, 'Test User');
  assert.equal(response.body.email, 'test@example.com');
  assert.equal(response.body.admin, false);
  assert.equal(createdAttributes.admin, undefined);
  assert.equal(createdAttributes.isAdmin, undefined);
  assert.equal(createdAttributes.role, undefined);
  assert.equal(createdAttributes.permissions, undefined);
});

test('signup with admin true does not create an administrator', async () => {
  const response = await register({ admin: true });

  assert.equal(response.statusCode, 201);
  assert.equal(response.body.admin, false);
  assert.equal(createdAttributes.admin, undefined);
});

test('signup with admin false keeps the default user permissions', async () => {
  const response = await register({ admin: false });

  assert.equal(response.statusCode, 201);
  assert.equal(response.body.admin, false);
  assert.equal(createdAttributes.admin, undefined);
});

test('additional administrative properties are not forwarded to the model', async () => {
  const response = await register({
    isAdmin: true,
    role: 'admin',
    permissions: ['manage-users'],
    adminLevel: 99,
  });

  assert.equal(response.statusCode, 201);
  assert.equal(response.body.admin, false);
  assert.equal(createdAttributes.admin, undefined);
  assert.equal(createdAttributes.isAdmin, undefined);
  assert.equal(createdAttributes.role, undefined);
  assert.equal(createdAttributes.permissions, undefined);
  assert.equal(createdAttributes.adminLevel, undefined);
});
