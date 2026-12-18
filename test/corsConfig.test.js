import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

const corsConfigUrl = pathToFileURL(resolve('src/config/cors.js')).href;

function importCorsConfig(extraEnv = {}) {
  const testEnv = {
    ...process.env,
    DOTENV_CONFIG_PATH: resolve(tmpdir(), `dev-gamers-no-env-${process.pid}.env`),
    NODE_ENV: 'production',
    CORS_ALLOWED_ORIGINS: '',
    ...extraEnv,
  };
  delete testEnv.JWT_SECRET;

  return spawnSync(process.execPath, ['--input-type=module', '--eval', `
    await import(${JSON.stringify(corsConfigUrl)});
    process.stdout.write('loaded');
  `], {
    cwd: process.cwd(),
    env: testEnv,
    encoding: 'utf8',
  });
}

test('production CORS requires configured origins', () => {
  const result = importCorsConfig();

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /CORS_ALLOWED_ORIGINS must be configured/);
});

test('production CORS accepts configured exact HTTPS origins', () => {
  const result = importCorsConfig({
    CORS_ALLOWED_ORIGINS: 'https://store.example,https://admin.example',
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'loaded');
});

test('production CORS rejects wildcards, HTTP origins, and paths', () => {
  for (const origin of [
    '*',
    'http://store.example',
    'https://store.example/path',
  ]) {
    const result = importCorsConfig({ CORS_ALLOWED_ORIGINS: origin });
    assert.notEqual(result.status, 0, `expected ${origin} to fail`);
    assert.match(result.stderr, /CORS_ALLOWED_ORIGINS/);
  }
});
