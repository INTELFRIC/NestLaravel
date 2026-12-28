#!/usr/bin/env node
// Black-box check of the running platform services. PHP, Go and Rust versions must all pass it.
//
//   AUTH_URL=… MEDIA_URL=… NOTIFICATIONS_URL=… SERVICE_KEY=… MAILPIT_URL=… node scripts/platform-contract.mjs
//
// The services need TRUSTED_PROXIES=0.0.0.0/0 so that each scenario can use its own client address.
import assert from 'node:assert/strict';
import { createHmac, createPublicKey, createVerify } from 'node:crypto';

const { AUTH_URL, MEDIA_URL, NOTIFICATIONS_URL, SERVICE_KEY, MAILPIT_URL } = process.env;
const run = Date.now().toString(36);
const password = 'correct horse battery';
let ip = 0;
let failures = 0;
let checks = 0;

async function call(base, method, path, { body, token, key, form, from } = {}) {
  const headers = { Accept: 'application/json', 'X-Forwarded-For': from ?? `10.9.${ip >> 8}.${ip & 255}` };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (key) headers['X-Api-Key'] = key;
  if (body) headers['Content-Type'] = 'application/json';
  const url = path.startsWith('http') ? path : `${base}/api${path}`;
  const response = await fetch(url, { method, headers, body: form ?? (body && JSON.stringify(body)) });
  const bytes = Buffer.from(await response.arrayBuffer());
  let json;
  try { json = JSON.parse(bytes.toString()); } catch { json = undefined; }
  return { status: response.status, headers: response.headers, json, bytes, data: json?.data };
}
const auth = (m, p, o) => call(AUTH_URL, m, p, o);
const media = (m, p, o) => call(MEDIA_URL, m, p, o);
const notify = (m, p, o) => call(NOTIFICATIONS_URL, m, p, o);

async function scenario(name, fn) {
  ip += 1;
  checks += 1;
  try {
    await fn();
    console.log(`  ok    ${name}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL  ${name}\n        ${String(error.message).split('\n').slice(0, 6).join('\n        ')}`);
  }
}
const is = (response, status) => assert.equal(response.status, status, `HTTP ${response.status}, expected ${status}: ${response.bytes.toString().slice(0, 300)}`);

async function register(tag, name = 'Ada') {
  const email = `${tag}-${run}@example.com`;
  const response = await auth('POST', '/auth/register', { body: { name, email, password } });
  is(response, 201);
  return { email, ...response.data };
}

function totp(secret, step) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of secret) bits += alphabet.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hash = createHmac('sha1', key).update(counter).digest();
  const offset = hash[19] & 15;
  return String((hash.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

async function mailTo(address, pattern) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const list = await (await fetch(`${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:${address}`)}`)).json();
    for (const item of list.messages ?? []) {
      const message = await (await fetch(`${MAILPIT_URL}/api/v1/message/${item.ID}`)).json();
      const match = `${message.Subject}\n${message.Text}`.match(pattern);
      if (match) return match;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`no mail to ${address} matching ${pattern}`);
}

console.log('auth');
await scenario('register, login, me; emails are case-insensitive', async () => {
  const email = `Case-${run}@Example.com`;
  is(await auth('POST', '/auth/register', { body: { name: 'Ada', email, password } }), 201);
  const login = await auth('POST', '/auth/login', { body: { email: email.toLowerCase(), password } });
  is(login, 200);
  assert.equal(login.data.token_type, 'Bearer');
  assert.equal(login.data.expires_in, 900);
  const me = await auth('GET', '/auth/me', { token: login.data.access_token });
  is(me, 200);
  assert.deepEqual(Object.keys(me.data).sort(), ['email', 'email_verified', 'id', 'name', 'roles', 'two_factor']);
  assert.equal(me.data.email, email.toLowerCase());
  assert.deepEqual(me.data.roles, []);
});
await scenario('validation errors are 422 with errors by field', async () => {
  const bad = await auth('POST', '/auth/register', { body: { email: 'nope', password: 'short' } });
  is(bad, 422);
  assert.deepEqual(Object.keys(bad.json.errors).sort(), ['email', 'name', 'password']);
  assert.equal(typeof bad.json.message, 'string');
  const { email } = await register('dupe');
  const again = await auth('POST', '/auth/register', { body: { name: 'B', email, password } });
  is(again, 422);
  assert.ok(again.json.errors.email);
});
await scenario('the access token verifies against the published key; forgeries are refused', async () => {
  const { access_token: token, user } = await register('jwks');
  const jwks = await auth('GET', '/.well-known/jwks.json');
  is(jwks, 200);
  assert.equal(jwks.json.keys[0].alg, 'RS256');
  const [header, payload, signature] = token.split('.');
  const key = createPublicKey({ key: jwks.json.keys[0], format: 'jwk' });
  assert.ok(createVerify('RSA-SHA256').update(`${header}.${payload}`).verify(key, Buffer.from(signature, 'base64url')));
  const claims = JSON.parse(Buffer.from(payload, 'base64url'));
  assert.equal(claims.sub, user.id);
  assert.equal(claims.iss, 'nestlaravel-auth');
  assert.equal(claims.aud, 'nestlaravel');
  assert.ok(claims.sid);
  const forged = Buffer.from(JSON.stringify({ ...claims, roles: ['admin'] })).toString('base64url');
  is(await auth('GET', '/auth/me', { token: `${header}.${forged}.${signature}` }), 401);
  is(await auth('GET', '/auth/me', {}), 401);
});
await scenario('wrong passwords are throttled, also for the right one', async () => {
  const { email } = await register('throttle');
  for (let i = 0; i < 5; i += 1) is(await auth('POST', '/auth/login', { body: { email, password: 'wrong' } }), 401);
  is(await auth('POST', '/auth/login', { body: { email, password } }), 429);
});
await scenario('refresh rotates; reusing a token ends the session', async () => {
  const first = await register('refresh');
  const second = await auth('POST', '/auth/refresh', { body: { refresh_token: first.refresh_token } });
  is(second, 200);
  is(await auth('POST', '/auth/refresh', { body: { refresh_token: first.refresh_token } }), 401);
  is(await auth('POST', '/auth/refresh', { body: { refresh_token: second.data.refresh_token } }), 401);
  is(await auth('GET', '/auth/me', { token: second.data.access_token }), 401);
});
await scenario('sessions are listed and can be signed out; logout works', async () => {
  const first = await register('sessions');
  const second = (await auth('POST', '/auth/login', { body: { email: first.email, password } })).data;
  const list = await auth('GET', '/auth/sessions', { token: second.access_token });
  is(list, 200);
  assert.equal(list.data.length, 2);
  const other = list.data.find((s) => !s.current);
  assert.deepEqual(Object.keys(other).sort(), ['current', 'id', 'ip', 'last_active', 'user_agent']);
  is(await auth('DELETE', `/auth/sessions/${other.id}`, { token: second.access_token }), 204);
  is(await auth('GET', '/auth/me', { token: first.access_token }), 401);
  const stranger = await register('stranger');
  is(await auth('DELETE', `/auth/sessions/${other.id}`, { token: stranger.access_token }), 404);
  is(await auth('POST', '/auth/logout', { token: second.access_token }), 204);
  is(await auth('GET', '/auth/me', { token: second.access_token }), 401);
});
await scenario('email verification link from the mail works once', async () => {
  const { email, access_token: token } = await register('verify');
  const [, link] = await mailTo(email, /verify-email\?token=([A-Za-z0-9]+)/);
  is(await auth('POST', '/auth/verify-email', { body: { token: link } }), 200);
  is(await auth('POST', '/auth/verify-email', { body: { token: link } }), 422);
  assert.equal((await auth('GET', '/auth/me', { token })).data.email_verified, true);
});
await scenario('password reset: same answer for unknown accounts, one use, signs out', async () => {
  const user = await register('reset');
  const known = await auth('POST', '/auth/forgot-password', { body: { email: user.email } });
  const unknown = await auth('POST', '/auth/forgot-password', { body: { email: `nobody-${run}@example.com` } });
  is(known, 200);
  assert.deepEqual(known.json, unknown.json);
  const [, token] = await mailTo(user.email, /reset-password\?token=([A-Za-z0-9]+)/);
  const body = { token, password: 'another long password' };
  is(await auth('POST', '/auth/reset-password', { body }), 200);
  is(await auth('POST', '/auth/reset-password', { body }), 422);
  is(await auth('POST', '/auth/refresh', { body: { refresh_token: user.refresh_token } }), 401);
  is(await auth('POST', '/auth/login', { body: { email: user.email, password: 'another long password' } }), 200);
});
await scenario('change password needs the current one', async () => {
  const user = await register('change');
  const wrong = { current_password: 'nope', password: 'another long password' };
  is(await auth('POST', '/auth/change-password', { token: user.access_token, body: wrong }), 422);
  is(await auth('POST', '/auth/change-password', { token: user.access_token, body: { ...wrong, current_password: password } }), 200);
  is(await auth('GET', '/auth/me', { token: user.access_token }), 200);
});
await scenario('profile changes; a new email needs the password; account deletion', async () => {
  const user = await register('profile');
  const other = await register('taken');
  const token = user.access_token;
  const renamed = await auth('PUT', '/auth/me', { token, body: { name: 'Grace', email: user.user.email } });
  is(renamed, 200);
  assert.equal(renamed.data.name, 'Grace');
  const moved = `moved-${user.user.email}`;
  is(await auth('PUT', '/auth/me', { token, body: { name: 'Grace', email: other.user.email, password } }), 422);
  is(await auth('PUT', '/auth/me', { token, body: { name: 'Grace', email: moved, password: 'not-the-password' } }), 422);
  const changed = await auth('PUT', '/auth/me', { token, body: { name: 'Grace', email: moved, password } });
  is(changed, 200);
  assert.equal(changed.data.email, moved);
  assert.equal(changed.data.email_verified, false);
  is(await auth('DELETE', '/auth/me', { token, body: { password: 'not-the-password' } }), 422);
  is(await auth('DELETE', '/auth/me', { token, body: { password } }), 204);
  is(await auth('GET', '/auth/me', { token }), 401);
  is(await auth('POST', '/auth/login', { body: { email: moved, password } }), 401);
});

await scenario('two-factor: codes are not replayable, recovery codes work once', async () => {
  const user = await register('totp');
  const token = user.access_token;
  is(await auth('POST', '/auth/2fa/setup', { token, body: { password: 'wrong' } }), 422);
  const setup = await auth('POST', '/auth/2fa/setup', { token, body: { password } });
  is(setup, 200);
  assert.match(setup.data.otpauth_url, /^otpauth:\/\/totp\//);
  const step = Math.floor(Date.now() / 30000);
  const confirm = await auth('POST', '/auth/2fa/confirm', { token, body: { otp: totp(setup.data.secret, step) } });
  is(confirm, 200);
  assert.equal(confirm.data.recovery_codes.length, 8);
  const login = { email: user.email, password };
  const needs = await auth('POST', '/auth/login', { body: login });
  is(needs, 401);
  assert.equal(needs.json.two_factor_required, true);
  is(await auth('POST', '/auth/login', { body: { ...login, otp: totp(setup.data.secret, step) } }), 401);
  is(await auth('POST', '/auth/login', { body: { ...login, otp: totp(setup.data.secret, step + 1) } }), 200);
  const recovery = { ...login, recovery_code: confirm.data.recovery_codes[0] };
  is(await auth('POST', '/auth/login', { body: recovery }), 200);
  is(await auth('POST', '/auth/login', { body: recovery }), 401);
  is(await auth('POST', '/auth/2fa/disable', { token, body: { password } }), 204);
  is(await auth('POST', '/auth/login', { body: login }), 200);
});

console.log('media');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const upload = (who, fields = {}, content = png, name = 'dot.png') => {
  const form = new FormData();
  form.set('file', new Blob([content]), name);
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return media('POST', '/media', { ...who, form });
};
const owner = await register('media-owner');
const intruder = await register('media-intruder');

await scenario('upload, list, download, thumbnail, delete', async () => {
  const token = owner.access_token;
  const up = await upload({ token });
  is(up, 201);
  assert.equal(up.data.mime, 'image/png');
  assert.equal(up.data.owner_id, owner.user.id);
  assert.equal(up.data.visibility, 'private');
  assert.equal(up.data.public_url, null);
  assert.equal(up.data.has_thumbnail, true);
  const list = await media('GET', '/media', { token });
  is(list, 200);
  assert.equal(list.json.meta.total, 1);
  const file = await media('GET', `/media/${up.data.id}/download`, { token });
  is(file, 200);
  assert.ok(file.bytes.equals(png));
  assert.match(file.headers.get('x-content-type-options'), /^nosniff/);
  const thumb = await media('GET', `/media/${up.data.id}/thumbnail`, { token });
  is(thumb, 200);
  assert.equal(thumb.headers.get('content-type'), 'image/jpeg');
  is(await media('DELETE', `/media/${up.data.id}`, { token }), 204);
  is(await media('GET', `/media/${up.data.id}`, { token }), 404);
});
await scenario('other users cannot see a private file', async () => {
  const id = (await upload({ token: owner.access_token })).data.id;
  is(await media('GET', `/media/${id}`, { token: intruder.access_token }), 404);
  is(await media('DELETE', `/media/${id}`, { token: intruder.access_token }), 404);
  is(await media('GET', `/public/${id}`, {}), 404);
  is(await media('GET', `/media/${id}`, {}), 401);
  is(await media('GET', `/media/${id}`, { key: SERVICE_KEY }), 200);
  is(await media('GET', '/media/not-a-uuid', { token: owner.access_token }), 404);
});
await scenario('the type is decided by content', async () => {
  is(await upload({ token: owner.access_token }, {}, Buffer.from('<html><script>alert(1)</script></html>'), 'cat.png'), 422);
});
await scenario('public files and signed links need no token', async () => {
  const open = await upload({ token: owner.access_token }, { visibility: 'public' });
  is(await media('GET', open.data.public_url, {}), 200);
  const id = (await upload({ token: owner.access_token })).data.id;
  const signed = await media('POST', `/media/${id}/signed-url`, { token: owner.access_token });
  is(signed, 200);
  assert.ok(signed.data.url.startsWith(`${MEDIA_URL}/api/signed/`), signed.data.url);
  is(await media('GET', signed.data.url, {}), 200);
  is(await media('GET', `${signed.data.url}x`, {}), 403);
});
await scenario('only the backend uploads on behalf of a user', async () => {
  const refused = await upload({ token: owner.access_token }, { owner_id: 'someone' });
  is(refused, 422);
  assert.ok(refused.json.errors.owner_id);
  const ok = await upload({ key: SERVICE_KEY }, { owner_id: 'someone' });
  is(ok, 201);
  assert.equal(ok.data.owner_id, 'someone');
  is(await upload({ key: 'x'.repeat(40) }, { owner_id: 'someone' }), 401);
});

console.log('notifications');
const reader = await register('reader');
const stranger = await register('other-reader');
const send = (body) => notify('POST', '/notifications/send', { key: SERVICE_KEY, body });

await scenario('only the backend can send', async () => {
  is(await notify('POST', '/notifications/send', { token: reader.access_token, body: {} }), 401);
  is(await notify('POST', '/notifications/send', { body: {} }), 401);
  is(await send({}), 422);
});
await scenario('template by email and in-app; inbox belongs to its user', async () => {
  const email = `inbox-${run}@example.com`;
  const sent = await send({ channels: ['email', 'in_app'], user_id: reader.user.id, email, template: 'welcome', data: { name: 'Ada' } });
  is(sent, 202);
  await mailTo(email, /Welcome, Ada/);
  const inbox = await notify('GET', '/me/notifications', { token: reader.access_token });
  is(inbox, 200);
  assert.equal(inbox.data[0].subject, 'Welcome, Ada');
  assert.equal(inbox.json.meta.unread, 1);
  const id = inbox.data[0].id;
  is(await notify('POST', `/me/notifications/${id}/read`, { token: stranger.access_token }), 404);
  is(await notify('POST', `/me/notifications/${id}/read`, { token: reader.access_token }), 200);
  assert.equal((await notify('GET', '/me/notifications', { token: reader.access_token })).json.meta.unread, 0);
  is(await notify('POST', '/me/notifications/read-all', { token: reader.access_token }), 204);
  const emailId = sent.data.find((d) => d.channel === 'email').id;
  for (let i = 0; ; i += 1) {
    const status = (await notify('GET', `/notifications/${emailId}`, { key: SERVICE_KEY })).data.status;
    if (status === 'sent') break;
    assert.ok(i < 40, `email stayed ${status}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
});
await scenario('idempotency keys and preferences', async () => {
  const payload = { channels: ['in_app'], user_id: reader.user.id, subject: 'Hi', body: 'There', idempotency_key: `order-${run}` };
  const first = (await send(payload)).data[0].id;
  assert.equal((await send(payload)).data[0].id, first);
  const off = await notify('PUT', '/me/preferences', { token: reader.access_token, body: { in_app: false } });
  is(off, 200);
  assert.deepEqual(off.data, { email: true, sms: true, in_app: false });
  delete payload.idempotency_key;
  assert.equal((await send(payload)).data[0].status, 'skipped');
  assert.equal((await send({ ...payload, force: true })).data[0].status, 'sent');
});
await scenario('sms needs a phone number', async () => {
  is(await send({ channels: ['sms'], subject: 's', body: 'b' }), 422);
  is(await send({ channels: ['sms'], phone: '+255700000000', subject: 's', body: 'b' }), 202);
});

console.log(`\n${checks - failures}/${checks} scenarios passed`);
process.exit(failures ? 1 : 0);
