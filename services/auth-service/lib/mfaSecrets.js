// Protects the MFA data stored in the users table. Owner: Omar (Auth service, enhancement 5a).
//
// 1. The authenticator secret is stored ENCRYPTED with AES-256-GCM, never in plain text.
//    The 256-bit key is derived (HKDF-SHA256) from the signing secret that is already kept in
//    AWS Secrets Manager, with its own label, so no new secret and no new IAM permission are needed.
//    The user id is bound in as "additional authenticated data": a ciphertext copied onto another
//    user's record fails to decrypt.
//
//    Key rotation: the signing secret is rotated every 30 days (infra/security/setup-rotation.sh),
//    and Secrets Manager only labels the newest two versions (AWSCURRENT, AWSPREVIOUS). So each
//    stored value records WHICH version of the secret encrypted it:
//      v2.<key id>.<iv>.<tag>.<data>     key id = the Secrets Manager VersionId
//                                         (local development: a fingerprint of JWT_SECRET)
//    An older version can still be read by its VersionId after it loses its labels, so a user who
//    has not logged in for months can still use their authenticator app. After a successful code
//    the value is re-encrypted with the current version (needsReEncrypt).
//    Values written before this change (v1.<iv>.<tag>.<data>) are tried with the current and the
//    previous secret, and re-encrypted the same way.
//    If no key fits (for example the version was deleted), decryptSecret throws an error with
//    code MFA_SECRET_UNREADABLE and the user signs in with a recovery code instead.
// 2. Recovery codes are random (10 characters, about 49 bits each) and only their SHA-256 hashes
//    are stored. A fast hash is enough here because the codes are random, not chosen by people.
//    Each code works once.
const crypto = require('crypto');
const { secrets } = require('pb-common');

const VERSION = 'v2';
const LEGACY_VERSION = 'v1';
const CURRENT_CACHE_MS = 10 * 60 * 1000;
const RECOVERY_COUNT = 10;
const RECOVERY_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no 0/o, 1/l/i: easy to type

// ---------- which signing secret, and which version of it ----------
let smClient = null;
let current = null;          // { kid, master, at }
const byKid = new Map();     // kid -> master. A Secrets Manager version never changes, so this is safe to keep.

function client() {
  if (!smClient) {
    const { SecretsManagerClient } = require('@aws-sdk/client-secrets-manager');
    smClient = new SecretsManagerClient({});
  }
  return smClient;
}

async function readVersion(input) {
  const { GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager');
  const r = await client().send(new GetSecretValueCommand({ SecretId: process.env.JWT_SECRET_ID, ...input }));
  return { kid: r.VersionId, master: r.SecretString };
}

const fingerprint = (master) => `local-${crypto.createHash('sha256').update(`pb-mfa-kid:${master}`).digest('hex').slice(0, 16)}`;

async function currentKey() {
  if (current && Date.now() - current.at < CURRENT_CACHE_MS) return current;
  let found;
  if (process.env.JWT_SECRET_ID) {
    found = await readVersion({ VersionStage: 'AWSCURRENT' });
  } else {
    const master = await secrets.getJwtSecret();
    found = { kid: fingerprint(master), master };
  }
  if (!found.kid || !found.master) throw new Error('Signing secret has no version id.');
  byKid.set(found.kid, found.master);
  current = { ...found, at: Date.now() };
  return current;
}

async function masterFor(kid) {
  if (byKid.has(kid)) return byKid.get(kid);
  let master = null;
  if (process.env.JWT_SECRET_ID) {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(kid)) return null;
    try {
      master = (await readVersion({ VersionId: kid })).master;
    } catch (error) {
      if (error.name !== 'ResourceNotFoundException' && error.name !== 'InvalidRequestException') throw error;
    }
  } else {
    const keys = await secrets.getJwtSecrets();
    master = [keys.current, keys.previous].find((m) => m && fingerprint(m) === kid) || null;
  }
  if (master) byKid.set(kid, master);
  return master;
}

const deriveKey = (master) => Buffer.from(crypto.hkdfSync('sha256', master, 'pb-auth-mfa', 'totp-secret-encryption-v1', 32));

function open(master, userId, iv, tag, data) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(master), Buffer.from(iv, 'base64url'));
  decipher.setAAD(Buffer.from(`user:${userId}`));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
}

function unreadable() {
  const e = new Error('The stored MFA secret cannot be decrypted with any known key.');
  e.code = 'MFA_SECRET_UNREADABLE';
  return e;
}

// ---------- public API ----------
async function encryptSecret(plain, userId) {
  const { kid, master } = await currentKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(master), iv);
  cipher.setAAD(Buffer.from(`user:${userId}`));
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [VERSION, kid, iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), data.toString('base64url')].join('.');
}

async function decryptSecret(stored, userId) {
  const parts = String(stored || '').split('.');
  if (parts[0] === VERSION && parts.length === 5 && parts.every(Boolean)) {
    const [, kid, iv, tag, data] = parts;
    const master = await masterFor(kid);
    if (!master) throw unreadable();
    try { return open(master, userId, iv, tag, data); } catch { throw unreadable(); }
  }
  if (parts[0] === LEGACY_VERSION && parts.length === 4 && parts.every(Boolean)) {
    const [, iv, tag, data] = parts;
    const keys = await secrets.getJwtSecrets();
    for (const master of [keys.current, keys.previous].filter(Boolean)) {
      try { return open(master, userId, iv, tag, data); } catch { /* try the next key */ }
    }
    throw unreadable();
  }
  throw new Error('Unknown MFA secret format.');
}

// True when the value was encrypted with an older key (or the old format) and should be rewritten.
async function needsReEncrypt(stored) {
  const parts = String(stored || '').split('.');
  if (parts[0] !== VERSION) return true;
  return parts[1] !== (await currentKey()).kid;
}

// For tests: use a fake Secrets Manager client and forget cached keys.
function _reset(fakeClient = null) {
  smClient = fakeClient;
  current = null;
  byKid.clear();
}

const normaliseRecovery = (code) => String(code || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const hashRecovery = (code) => crypto.createHash('sha256').update(`pb-recovery:${normaliseRecovery(code)}`).digest('hex');

function newRecoveryCodes(count = RECOVERY_COUNT) {
  const codes = [];
  for (let n = 0; n < count; n += 1) {
    let c = '';
    for (const b of crypto.randomBytes(10)) c += RECOVERY_ALPHABET[b % RECOVERY_ALPHABET.length];
    codes.push(`${c.slice(0, 5)}-${c.slice(5)}`);
  }
  return { codes, hashes: codes.map(hashRecovery) };
}

// Returns the list of hashes left after using `code`, or null if the code is not valid.
function useRecoveryCode(hashes, code) {
  const list = Array.isArray(hashes) ? hashes : [];
  const given = Buffer.from(hashRecovery(code));
  const index = list.findIndex((h) => typeof h === 'string' && h.length === given.length && crypto.timingSafeEqual(Buffer.from(h), given));
  if (index < 0 || normaliseRecovery(code).length !== 10) return null;
  return list.filter((_, i) => i !== index);
}

module.exports = { encryptSecret, decryptSecret, needsReEncrypt, newRecoveryCodes, useRecoveryCode, RECOVERY_COUNT, _reset };
