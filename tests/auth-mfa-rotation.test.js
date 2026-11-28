// Two-step login keeps working when the JWT signing secret is rotated (every 30 days).
// Owner: Omar. Test IDs: AU-25 ... AU-29.
// Run: node --test tests/auth-mfa-rotation.test.js
// The authenticator secret is encrypted with a key derived from the signing secret, and each stored
// value records which version of the secret was used. No Docker needed: local mode uses JWT_SECRET and
// JWT_SECRET_PREVIOUS, and the Secrets Manager case uses a fake client.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const newSecret = () => crypto.randomBytes(32).toString('hex');
process.env.JWT_SECRET = newSecret();
delete process.env.JWT_SECRET_PREVIOUS;
delete process.env.USERS_TABLE;
delete process.env.JWT_SECRET_ID;

const totp = require('../services/auth-service/lib/totp');
const mfaSecrets = require('../services/auth-service/lib/mfaSecrets');
const { secrets } = require('../services/auth-service/node_modules/pb-common');
require('../services/auth-service/lib/breachedPasswords').setFetch(async () => ({ ok: true, text: async () => '' }));
const app = require('../services/auth-service/app');

// What the rotation Lambda does: a new current key, the old one kept as previous.
function rotateLocal() {
  process.env.JWT_SECRET_PREVIOUS = process.env.JWT_SECRET;
  process.env.JWT_SECRET = newSecret();
  secrets.clearSecretCache();
  mfaSecrets._reset();
}

// A fake Secrets Manager: every version stays readable by VersionId, as on AWS.
function fakeSecretsManager() {
  const versions = [];
  return {
    rotate() { versions.push({ id: crypto.randomUUID(), value: newSecret() }); },
    send: async (cmd) => {
      const { VersionId, VersionStage } = cmd.input;
      const v = VersionId ? versions.find((x) => x.id === VersionId) : versions[versions.length - 1];
      if (!v || (VersionStage && VersionStage !== 'AWSCURRENT')) {
        const e = new Error('not found'); e.name = 'ResourceNotFoundException'; throw e;
      }
      return { VersionId: v.id, SecretString: v.value };
    }
  };
}

let base;
let server;
test.before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}/api/auth`;
});
test.after(() => server.close());

async function call(method, path, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

test('AU-25 after a rotation, an older value still decrypts and is marked for re-encryption', async () => {
  const secret = totp.generateSecret();
  const stored = await mfaSecrets.encryptSecret(secret, 'user-a');
  assert.equal(await mfaSecrets.needsReEncrypt(stored), false);
  rotateLocal();
  assert.equal(await mfaSecrets.decryptSecret(stored, 'user-a'), secret);
  assert.equal(await mfaSecrets.needsReEncrypt(stored), true);
  const fresh = await mfaSecrets.encryptSecret(secret, 'user-a');
  assert.notEqual(fresh.split('.')[1], stored.split('.')[1], 'new value uses the new key id');
  assert.equal(await mfaSecrets.needsReEncrypt(fresh), false);
});

test('AU-26 values in the old v1 format (no key id) are still read after one rotation', async () => {
  const master = process.env.JWT_SECRET;
  const key = Buffer.from(crypto.hkdfSync('sha256', master, 'pb-auth-mfa', 'totp-secret-encryption-v1', 32));
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from('user:user-b'));
  const data = Buffer.concat([c.update('JBSWY3DPEHPK3PXP', 'utf8'), c.final()]);
  const v1 = ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), data.toString('base64url')].join('.');
  rotateLocal();
  assert.equal(await mfaSecrets.decryptSecret(v1, 'user-b'), 'JBSWY3DPEHPK3PXP');
  assert.equal(await mfaSecrets.needsReEncrypt(v1), true);
});

test('AU-27 with Secrets Manager, a value from three rotations ago is still read by its VersionId', async () => {
  const sm = fakeSecretsManager();
  sm.rotate();
  process.env.JWT_SECRET_ID = 'pb/jwt-secret';
  try {
    mfaSecrets._reset(sm);
    const stored = await mfaSecrets.encryptSecret('JBSWY3DPEHPK3PXP', 'user-c');
    sm.rotate(); sm.rotate(); sm.rotate();
    mfaSecrets._reset(sm); // a new Lambda copy: nothing cached
    assert.equal(await mfaSecrets.decryptSecret(stored, 'user-c'), 'JBSWY3DPEHPK3PXP');
    assert.equal(await mfaSecrets.needsReEncrypt(stored), true);
    await assert.rejects(() => mfaSecrets.decryptSecret(stored, 'user-d'), { code: 'MFA_SECRET_UNREADABLE' }, 'still bound to its user');
  } finally {
    delete process.env.JWT_SECRET_ID;
    mfaSecrets._reset();
  }
});

test('AU-28 a value whose key no longer exists gives MFA_SECRET_UNREADABLE, not a crash', async () => {
  const stored = await mfaSecrets.encryptSecret('JBSWY3DPEHPK3PXP', 'user-e');
  rotateLocal();
  rotateLocal(); // the key that encrypted it is now neither current nor previous
  await assert.rejects(() => mfaSecrets.decryptSecret(stored, 'user-e'), { code: 'MFA_SECRET_UNREADABLE' });
  await assert.rejects(() => mfaSecrets.decryptSecret('v9.x.y.z', 'user-e'), /Unknown MFA secret format/);
});

test('AU-29 login with a code works across two rotations, because the first login re-encrypts the secret', async () => {
  // Stay inside one 30-second step, so the three codes below (-30 s, now, +30 s) are all accepted.
  const intoStep = Date.now() % 30000;
  if (intoStep > 20000) await new Promise((r) => setTimeout(r, 30500 - intoStep));
  const email = `rot-${Date.now()}@example.com`;
  const password = 'Correct-horse-42';
  assert.equal((await call('POST', '/register', { name: 'Rotation Test', email, password })).status, 201);
  const token = (await call('POST', '/login', { email, password })).body.token;
  const setup = await call('POST', '/mfa/setup', {}, token);
  const secret = setup.body.secret;
  assert.equal((await call('POST', '/mfa/enable', { code: totp.codeAt(secret, Date.now() - 30000) }, token)).status, 200);

  rotateLocal();
  const t1 = (await call('POST', '/login', { email, password })).body.mfaToken;
  const first = await call('POST', '/mfa/verify', { mfaToken: t1, code: totp.codeAt(secret) });
  assert.equal(first.status, 200, 'login works after one rotation');

  rotateLocal(); // the key used at setup is gone now
  const t2 = (await call('POST', '/login', { email, password })).body.mfaToken;
  const second = await call('POST', '/mfa/verify', { mfaToken: t2, code: totp.codeAt(secret, Date.now() + 30000) });
  assert.equal(second.status, 200, 'still works: the first login re-encrypted the secret with the new key');
  assert.ok(second.body.token);
});
