// Load-test users. User i's passkey key pair and credential ID are derived
// from i, so the seed script and every load-generator worker rebuild the
// same authenticators without sharing a key file. Local test keys only.
// Synced passkeys (counter always 0), the common case for real users; it
// also lets two ceremonies for the same user overlap without a counter race.
const crypto = require('crypto');
const { SoftAuthenticator } = require('../../test/helpers/soft-authenticator');

const RP_ID = 'metaplay.test';
const ORIGIN = 'https://metaplay.test';
const sha256 = (s) => crypto.createHash('sha256').update(s).digest();

function scaleUser(i) {
  const auth = new SoftAuthenticator({ rpId: RP_ID, origin: ORIGIN, synced: true });
  const d = sha256(`metaplay-scale-key-${i}`);
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(d);
  const point = ecdh.getPublicKey(); // 0x04 | x | y
  const pub = { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') };
  auth.privateKey = crypto.createPrivateKey({ key: { ...pub, d: d.toString('base64url') }, format: 'jwk' });
  auth.publicKey = crypto.createPublicKey({ key: pub, format: 'jwk' });
  auth.credentialId = sha256(`metaplay-scale-cred-${i}`).subarray(0, 16);
  return auth;
}

module.exports = { scaleUser, RP_ID, ORIGIN };
