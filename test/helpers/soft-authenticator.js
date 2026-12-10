// A minimal software FIDO2 authenticator, for tests and the benchmark.
//
// It does what a phone or security key does during WebAuthn, using only
// Node's crypto module:
//   - registration: make a P-256 key pair, and return the public key in the
//     "attestationObject" the server expects (attestation format "none").
//   - sign-in: sign (authenticatorData || SHA-256(clientDataJSON)) with the
//     private key (ES256 = ECDSA over P-256 with SHA-256).
//
// It also plays the browser's part: building clientDataJSON with the
// challenge, the page origin and the ceremony type. In a real browser that
// origin is filled in by the browser and can't be set by a web page, which
// is why a phishing site can't produce a response for our origin. Here the
// test can set it to anything, so we can prove the server rejects it.
//
// Every field that matters for security can be overridden, so tests can make
// deliberately bad responses. It never verifies anything itself: the real
// @simplewebauthn/server library in the app does all the checking.

const crypto = require('crypto');

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (data) => crypto.createHash('sha256').update(data).digest();

// ── A tiny CBOR encoder ─────────────────────────────────────────────────────
// WebAuthn encodes the public key and the attestation object in CBOR (a
// binary JSON, RFC 8949). We only need five types: unsigned and negative
// integers, byte strings, text strings and maps. Maps are JS Maps so integer
// keys (used by COSE keys) stay integers and keep their order.
function cbor(value) {
  // Each item starts with a header: 3 bits of type, then the length/value.
  const head = (major, n) => {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    if (n < 65536) return Buffer.from([(major << 5) | 25, n >> 8, n & 0xff]);
    throw new Error('too long for this encoder');
  };
  if (Number.isInteger(value)) return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([head(3, bytes.length), bytes]);
  }
  if (value instanceof Map) {
    const parts = [head(5, value.size)];
    for (const [k, v] of value) parts.push(cbor(k), cbor(v));
    return Buffer.concat(parts);
  }
  throw new Error(`cbor: unsupported value ${value}`);
}

// ── authenticatorData ───────────────────────────────────────────────────────
// Layout: SHA-256(rpId) (32 bytes) | flags (1) | signature counter (4, big
// endian) | attested credential data (registration only).
const FLAG = { UP: 0x01, UV: 0x04, BE: 0x08, BS: 0x10, AT: 0x40 };

function authenticatorData({ rpId, flags, counter, attested }) {
  const counterBytes = Buffer.alloc(4);
  counterBytes.writeUInt32BE(counter);
  return Buffer.concat([sha256(rpId), Buffer.from([flags]), counterBytes, attested || Buffer.alloc(0)]);
}

class SoftAuthenticator {
  /**
   * @param {object} opts
   * @param {string} opts.rpId     the site the passkey is bound to, e.g. "metaplay.test"
   * @param {string} opts.origin   the page origin the "browser" reports, e.g. "https://metaplay.test"
   * @param {boolean} [opts.synced] behave like a synced passkey (iCloud, Google
   *   Password Manager): backed up, and the signature counter is always 0
   * @param {number} [opts.counter] starting signature counter for a device-bound key
   */
  constructor({ rpId, origin, synced = false, counter = 0 }) {
    this.rpId = rpId;
    this.origin = origin;
    this.synced = synced;
    this.counter = synced ? 0 : counter;
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.privateKey = privateKey;
    this.publicKey = publicKey;
    this.credentialId = crypto.randomBytes(16);
    this.userHandle = null; // set at registration, returned at sign-in
  }

  get id() { return b64url(this.credentialId); }

  // The public key as a COSE key (RFC 9053): what the server stores.
  coseKey() {
    const { x, y } = this.publicKey.export({ format: 'jwk' });
    return cbor(new Map([
      [1, 2], // kty: EC2
      [3, -7], // alg: ES256
      [-1, 1], // crv: P-256
      [-2, Buffer.from(x, 'base64url')],
      [-3, Buffer.from(y, 'base64url')]
    ]));
  }

  flags({ up = true, uv = true } = {}) {
    let f = 0;
    if (up) f |= FLAG.UP;
    if (uv) f |= FLAG.UV;
    if (this.synced) f |= FLAG.BE | FLAG.BS;
    return f;
  }

  clientData({ type, challenge, origin }) {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  /**
   * Answer navigator.credentials.create(): returns RegistrationResponseJSON.
   * `options` is what the server sent from /register/options.
   * Overrides: challenge, origin, rpId, type, up, uv, credentialId (Buffer).
   */
  register(options, o = {}) {
    if (o.credentialId) this.credentialId = o.credentialId;
    this.userHandle = options.user && options.user.id;
    const credId = this.credentialId;
    const credIdLen = Buffer.alloc(2);
    credIdLen.writeUInt16BE(credId.length);
    // attested credential data: AAGUID (16 zero bytes: "no model info") |
    // credential ID length | credential ID | COSE public key
    const attested = Buffer.concat([Buffer.alloc(16), credIdLen, credId, this.coseKey()]);
    const authData = authenticatorData({
      rpId: o.rpId || this.rpId,
      flags: this.flags(o) | FLAG.AT,
      counter: this.counter,
      attested
    });
    const attestationObject = cbor(new Map([
      ['fmt', 'none'],
      ['attStmt', new Map()],
      ['authData', authData]
    ]));
    const clientDataJSON = this.clientData({
      type: o.type || 'webauthn.create',
      challenge: o.challenge || options.challenge,
      origin: o.origin || this.origin
    });
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      response: {
        clientDataJSON: b64url(clientDataJSON),
        attestationObject: b64url(attestationObject),
        transports: ['internal']
      },
      clientExtensionResults: {},
      authenticatorAttachment: 'platform'
    };
  }

  /**
   * Answer navigator.credentials.get(): returns AuthenticationResponseJSON.
   * `options` is what the server sent from /login/options.
   * Overrides: challenge, origin, rpId, type, up, uv, counter (send this
   * counter instead of the next one), tamperSignature, tamperClientData.
   */
  signIn(options, o = {}) {
    // A device-bound authenticator increments its counter on every use;
    // a synced passkey always reports 0.
    let counter = 0;
    if (!this.synced) counter = o.counter !== undefined ? o.counter : ++this.counter;
    const authData = authenticatorData({ rpId: o.rpId || this.rpId, flags: this.flags(o), counter });
    let clientDataJSON = this.clientData({
      type: o.type || 'webauthn.get',
      challenge: o.challenge || options.challenge,
      origin: o.origin || this.origin
    });

    // ECDSA signature, DER-encoded (the format WebAuthn uses for ES256).
    let signature = crypto.sign('sha256', Buffer.concat([authData, sha256(clientDataJSON)]), this.privateKey);

    if (o.tamperSignature) {
      // Flip a bit in the last byte (part of the "s" value), so the DER
      // structure stays valid but the signature no longer matches.
      signature = Buffer.from(signature);
      signature[signature.length - 1] ^= 0x01;
    }
    if (o.tamperClientData) {
      // Change clientDataJSON after it was signed. Adding a field keeps the
      // challenge, origin and type checks passing, so only the signature
      // check can catch it.
      const parsed = JSON.parse(clientDataJSON);
      parsed.tampered = true;
      clientDataJSON = Buffer.from(JSON.stringify(parsed));
    }

    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      response: {
        clientDataJSON: b64url(clientDataJSON),
        authenticatorData: b64url(authData),
        signature: b64url(signature),
        userHandle: this.userHandle || undefined
      },
      clientExtensionResults: {},
      authenticatorAttachment: 'platform'
    };
  }
}

module.exports = { SoftAuthenticator, cbor };
