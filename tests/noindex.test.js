import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import worker from '../src/index.js';

const ORIGIN = 'https://sveltia-cms-auth.example.workers.dev';
const SITE = 'https://www.example.com';
const CSRF = '0123456789abcdef0123456789abcdef';
const env = { GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 'secret' };

/**
 * Replace the request to GitHub with a fixed result.
 * @param {() => Response} reply - Function that returns the response, or throws.
 */
const mockGitHub = (reply) => {
  mock.method(globalThis, 'fetch', reply);
};

/**
 * Send a token refresh request to the worker.
 * @param {object} body - Request body.
 * @param {{ [key: string]: string }} [variables] - Environment variables.
 * @param {Record<string, string>} [headers] - Request headers.
 * @returns {Promise<Response>} Response.
 */
const refresh = (body, variables = env, headers = { Origin: SITE }) =>
  worker.fetch(
    new Request(`${ORIGIN}/auth`, { method: 'POST', headers, body: JSON.stringify(body) }),
    variables,
  );

/**
 * Check the status and the header that keeps the response out of search engines.
 * @param {Response} response - Response.
 * @param {number} status - Expected status.
 */
const check = (response, status) => {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, nofollow');
};

const grant = { grant_type: 'refresh_token', refresh_token: 'old' };

afterEach(() => {
  mock.restoreAll();
});

test('302: the redirect to GitHub keeps its location and cookie', async () => {
  const response = await worker.fetch(new Request(`${ORIGIN}/auth?provider=github`), env);
  const location = new URL(response.headers.get('Location') ?? '');
  const state = location.searchParams.get('state');

  check(response, 302);
  assert.equal(location.origin + location.pathname, 'https://github.com/login/oauth/authorize');
  assert.deepEqual(response.headers.getSetCookie(), [
    `csrf-token=github_${state}; HttpOnly; Path=/; Max-Age=600; SameSite=Lax; Secure`,
  ]);
});

test('200: the popup page keeps its token, cookie and cache rule', async () => {
  mockGitHub(() => Response.json({ access_token: 'new-token' }));

  const response = await worker.fetch(
    new Request(`${ORIGIN}/callback?code=abc&state=${CSRF}`, {
      headers: { Cookie: `csrf-token=github_${CSRF}` },
    }),
    env,
  );

  check(response, 200);
  assert.equal(response.headers.get('Content-Type'), 'text/html;charset=UTF-8');
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(response.headers.getSetCookie(), [
    'csrf-token=deleted; HttpOnly; Max-Age=0; Path=/; SameSite=Lax; Secure',
  ]);
  assert.match(await response.text(), /new-token/);
});

test('200: the popup page that reports an error', async () => {
  const response = await worker.fetch(new Request(`${ORIGIN}/callback`), env);

  check(response, 200);
  assert.match(await response.text(), /AUTH_CODE_REQUEST_FAILED/);
});

test('200: the refreshed token keeps its CORS headers and body', async () => {
  mockGitHub(() => Response.json({ access_token: 'new-token' }));

  const response = await refresh(grant);

  check(response, 200);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), SITE);
  assert.equal(response.headers.get('Access-Control-Allow-Credentials'), 'true');
  assert.deepEqual(await response.json(), { access_token: 'new-token' });
});

test('204: the CORS preflight response keeps its headers and has no body', async () => {
  const response = await worker.fetch(
    new Request(`${ORIGIN}/auth`, { method: 'OPTIONS', headers: { Origin: SITE } }),
    env,
  );

  check(response, 204);
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), SITE);
  assert.equal(response.headers.get('Access-Control-Allow-Methods'), 'POST');
  assert.equal(response.body, null);
});

test('400, 403, 500 and 502: the token endpoint errors', async () => {
  mockGitHub(() => {
    throw new Error('offline');
  });

  check(await refresh({}), 400);
  check(await refresh(grant, env, {}), 403);
  check(await refresh(grant, {}), 500);
  check(await refresh(grant), 502);
});

test('404: an unknown address', async () => {
  const response = await worker.fetch(new Request(`${ORIGIN}/unknown`), env);

  check(response, 404);
  assert.equal(await response.text(), '');
});
