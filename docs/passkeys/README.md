# Passkeys in MetaPlay: design, threat model and results

Status labels: **[Implemented]** means it is in the code and covered by a
test. **[Not implemented]** means it is a known gap.

## Problem

Passwords fail in four common ways:

- **Phishing.** A convincing copy of the login page collects the password.
- **Reuse.** People use the same password on many sites, so one breach
  elsewhere unlocks MetaPlay.
- **Credential stuffing.** Attackers replay those leaked username and
  password pairs at scale.
- **Account takeover.** Each of the above ends with someone else signed in
  as the user.

MetaPlay also stores a bcrypt hash for every password. A database leak lets
an attacker try to crack those hashes offline.

## Why passkeys, not TOTP or SMS codes

A second factor on top of the password helps, but the common ones each have a
weakness:

- **TOTP codes (authenticator apps).** A phishing page can ask for the code
  and use it within its 30-second window. The server also has to store the
  shared secret, so a database leak exposes it.
- **SMS codes.** These have the same relay problem as TOTP. SIM swaps can
  take over the phone number, and every message costs money, which a free
  hobby app can't justify.

A passkey is a key pair made on the user's device for this one site. The
server stores only the public key. To sign in, the device signs a fresh
random challenge. The browser includes the page's real origin in what gets
signed and refuses to use a passkey on any other domain. That makes passkeys:

- **phishing-resistant:** a look-alike site can't get a usable signature;
- **immune to reuse:** each site gets its own key;
- **safe in a database leak:** a public key can't be used to sign in.

## How it works

```mermaid
sequenceDiagram
    participant U as Browser + authenticator
    participant S as MetaPlay server
    participant D as Postgres
    Note over U,D: Register (user is signed in)
    U->>S: POST /auth/passkey/register/options
    S->>D: insert challenge (expires in 5 min)
    S-->>U: challenge, RP ID, user ID, credentials to exclude
    U->>U: create key pair, sign attestation (format "none")
    U->>S: POST /register/verify (public key, clientDataJSON)
    S->>D: DELETE challenge RETURNING (single use)
    S->>S: check challenge, origin, RP ID hash, user presence
    S->>D: store credential ID + public key + counter
    Note over U,D: Sign in (signed out, no username typed)
    U->>S: POST /auth/passkey/login/options
    S->>D: insert challenge
    S-->>U: challenge, RP ID
    U->>U: user picks passkey, device signs (authData ‖ SHA-256(clientDataJSON))
    U->>S: POST /login/verify (credential ID, signature, authData, clientDataJSON)
    S->>D: DELETE challenge RETURNING
    S->>D: look up public key by credential ID
    S->>S: verify signature, origin, RP ID hash, user presence, counter
    S->>D: update counter and last used
    S->>S: regenerate session (new session ID)
```

`@simplewebauthn/server` v13 does the WebAuthn checks
(`routes/passkeys.js`). The app's own job is to:

- issue and consume challenges,
- look up credentials,
- scope queries to the signed-in user,
- set up the session,
- log each event.

## Threat model

| Threat | Mitigation | Proven by |
|---|---|---|
| Replay a captured sign-in | Challenges are single use; the replay either has no challenge or fails the challenge check | attack test 1 |
| Use an old challenge | 5-minute expiry, checked against the database clock | 2, 2b |
| Reuse a challenge, including two requests at the same moment | Challenge consumed by one `DELETE ... RETURNING` in Postgres | 3, 3b (concurrent) |
| Phishing relay from a look-alike domain | The browser won't sign for another domain; the server also checks `clientDataJSON.origin` | 4 |
| Response made for another site | Server checks the SHA-256 of the RP ID inside authenticatorData | 5 |
| Tampered signature or clientDataJSON | Signature covers authenticatorData and the hash of clientDataJSON | 6 |
| Cloned hardware authenticator | A non-zero counter must go up on every use | 7 |
| User B managing user A's passkeys | List and delete queries filter on the session's user ID | 8 (and e2e step 6) |
| Registering without signing in, or for a different challenge | `requireUser`, challenge check | 9a, 9b |
| Hijacking another user's credential ID | Credential ID is the primary key; insert fails, generic error | 9c |
| Signature produced without a user present | User presence (UP) flag required | 9d, 10 |
| Session fixation | Session ID regenerated on sign-in; old ID is dead | session fixation test |
| Probing which credential IDs exist | Every verification failure returns the same 401 and message | unknown-credential test |
| Flooding sign-in to fill Neon with rows | Per-IP rate limit on both public routes | rate limit tests |
| Spoofing `X-Forwarded-For` to dodge the limit | Only addresses added by the 3 measured proxies are trusted (`TRUST_PROXY_HOPS=3`) | client-IP test; verified in production (see below) |
| Secrets leaking into logs | Audit log holds hashes and codes, never secrets; the request log prints `/auth/passkey/[redacted]` instead of a credential ID | audit log test, request-log test, e2e step 9 |
| Someone intercepting the database connection and posing as Neon | TLS certificate must chain to Node's CA store and match `PGHOST` | `test/db-tls.check.js` |
| Database leak | Only public keys are stored | none: follows from the schema |
| Tests wiping production | Guards refuse Neon hosts and `NODE_ENV=production`; `db.js` refuses to run Neon without SSL | `test/guards.check.js` |

All "attack test" entries are in `test/passkeys.attacks.check.js`. It runs
`node bin/www` against a real local Postgres. A software authenticator
(`test/helpers/soft-authenticator.js`) stands in for the device. Each test
asserts the HTTP status and the reason code from the audit log.

## Decisions and trade-offs

**RP ID is the site's hostname [Implemented].** The RP ID is the hostname
from `GOOGLE_CALLBACK_URL`. On the live site that should be
`metaplay-g2q7.onrender.com` (I haven't checked Render's environment
variables), and every passkey is bound to that exact name.
A move to a custom domain (say `metaplay.gg`) would break every existing
passkey, because the browser won't use a credential whose RP ID isn't the
page's domain or a parent of it. The options would be:

- ask users to re-register,
- serve `/.well-known/webauthn` "related origins" (not supported by every
  browser),
- set the RP ID to the custom domain before most users have passkeys.

**userVerification is "preferred", not "required" [Implemented, deliberate].**
The browser asks for Face ID, a fingerprint or a PIN when the device has one.
The server accepts a signature with presence only (`requireUserVerification:
false`), so a security key without a PIN works. For a game catalogue that is
reasonable. For payments I would require UV, which makes a passkey two
factors (the device plus a biometric or PIN) and check the UV flag on the
server.

**Counter handling for synced passkeys [Implemented].** Synced passkeys
(iCloud Keychain, Google Password Manager) live on several devices at once,
so a counter can't stay in step and they always report 0. The server accepts
0 when the stored counter is also 0 (proven: a synced passkey signed in 3
times in a row in the attack suite). The trade-off: clone detection only
works for device-bound authenticators that count. A copied synced passkey is
indistinguishable from the real one; that risk is handed to the platform's
account security.

**Challenges in their own table, not only in the session [Implemented].**
The first version kept the challenge in the session and deleted it on use.
That has a race. Two requests on the same session both load it before either
saves, so both see the challenge. The race test showed one assertion creating
two signed-in sessions in 20 of 20 trials for both kinds of passkey
(decisions log, entry 1). Challenges are now rows consumed with
`DELETE ... RETURNING`, so Postgres guarantees at most one winner; the session
keeps the challenge value to bind it to the browser. The costs:

- one extra insert per options call and one delete per verify;
- expired rows are cleared on the next insert, with no timer, because a timer
  would keep Neon awake.

**In-memory rate-limit store [Implemented].** 20 requests per 5 minutes per IP
on each public sign-in route. The reasoning is in the decisions log,
entry 3. One Render instance means one counter, which is correct. With two or
more instances each would count separately, so an attacker would get N times
the limit; that would need a shared store (Redis, or a Postgres table).
Restarting or deploying the instance resets the counters.

**Client IP behind Render's proxies [Verified 11 Dec 2026].** The rate
limiter and the audit log key on `req.ip`. Express takes it from
`X-Forwarded-For`, skipping a configured number of proxy hops counted from the
right, where the connection to the app itself is hop 1. That number is the
`TRUST_PROXY_HOPS` setting (default 1, validated at startup); production sets
it to **3**.

What happened. The app shipped with `trust proxy 1`. In production the audit
log showed Render proxy addresses, not the user: `10.24.162.131` at 10:05 and
`10.27.69.11` at 10:24 for the same user. So the rate-limit key was a proxy,
shared by everyone who came through it, and it changed between requests.

How the hop count was measured, not guessed. A temporary admin-only route
(`/debug/client-ip`, behind a `DEBUG_CLIENT_IP` flag, removed in the commit
that added this section) showed how a request reached the app. Measured on
11 Dec 2026 (ACDT) from a home network with no VPN, public IP `210.5.32.x`
according to api.ipify.org:

| | Hops | `X-Forwarded-For` (left = farthest) | `req.ip` |
|---|---|---|---|
| Before, 10:26 | 1 | `210.5.32.x`, `104.22.66.73`, `10.27.69.11` | `10.27.69.11` |
| After, 10:29 | 3 | `210.5.32.x`, `104.22.66.4`, `10.24.162.131` | `210.5.32.x` |

- The app's own connection came from `::1`: the nearest proxy runs on the
  same machine. That is hop 1; `10.x` (Render's network) is hop 2, `104.22.x`
  (Cloudflare) is hop 3, and the client is the next entry.
- The two requests went through different Cloudflare and Render nodes, and the
  client was still 3 hops back, so the count held across nodes.
- After setting 3, a passkey `signin_success` audit line at 10:29:39 recorded
  ip `210.5.32.x`.
- `DEBUG_CLIENT_IP` was then removed from Render; `/debug/client-ip` returned
  404 at 10:31.
- `True-Client-IP` and `CF-Connecting-IP` were present and equal to the
  public IP; `X-Real-IP` was absent.
- **Not yet done:** repeating the measurement from a second network (a phone
  hotspot).

`test/client-ip.check.js` replays this chain locally: with 3 hops the client
IP is recorded, and a left-most value the client sends itself is ignored; with
1 hop the proxy is recorded and one client's traffic rate-limits another; with
4 hops the client's own made-up value is used.

**Why count hops instead of trusting `True-Client-IP`.** Cloudflare's header
held the right address, and reading it would have been one line. I chose the
hop count because:

- A client can send `True-Client-IP` itself. The header is only trustworthy if
  every path to the app replaces it, and nothing in the app can check that. I
  didn't test whether a client-sent value survives Cloudflare and Render, so
  trusting it would be another guess.
- In `X-Forwarded-For`, each proxy appends to the right, so anything the
  client sends ends up to the left of the entries our proxies add, and the hop
  count skips past them. This is Express's built-in mechanism, and the test
  above shows a spoofed entry being ignored.
- When the hop count is wrong by being too low, it fails towards a proxy
  address: users share a rate-limit key, which shows up in the audit log as
  `10.x` addresses. If `True-Client-IP` stops being replaced, the IP becomes
  whatever the attacker wants, with nothing in the logs to show it.

The hop count is not risk-free. It is correct only while Render's chain stays
at 3 proxies. If Render removed one, the client could choose its own IP again
(the 4-hop case in the test). So after infrastructure changes, or if audit
lines start showing `10.x` or `104.22.x` addresses, compare an audit line with
your public IP again.

**Audit log to stdout, not a database table [Implemented].** Each event
(register, sign-in, delete) writes one JSON line with:

- `ts`, `event`, `result` and `reason`,
- `user_id`,
- `credential`, the first 16 hex characters of a SHA-256 of the credential ID,
- `ip`,
- `duration_ms` (the whole handler) and `verify_ms` (the signature check
  alone).

It never contains challenges, signatures, public keys, session IDs or cookies;
the audit log test searches the server's whole output for every one of those
values. A table would add a database write to every sign-in on Neon's free
plan (100 compute-hours a month). An append-only stream that Render already
keeps and searches is enough at this scale. The cost is short retention and
logs that aren't tamper-evident; see below.

**Error responses [Implemented].**

- **Hidden from the client.** Every sign-in verification failure (unknown
  credential, bad signature, wrong origin, wrong RP ID, counter, no user
  presence) returns the same `401 {"error":"Passkey sign-in failed."}`. Every
  registration failure, including a duplicate credential ID, returns `400
  Passkey not accepted.` Deleting someone else's passkey and deleting one that
  doesn't exist both return 404. The library's error messages, which contain
  the challenge, are never sent or logged.
- **Still visible.**
  - A 400 "expired, try again" when the session has no usable challenge. That
    is about the browser's session, not about any credential.
  - 429 when rate-limited.
  - Timing: an unknown credential skips the signature check, so it fails a
    little faster. I haven't measured that difference.
  - Outside passkeys, the signup form says whether a username or email is
    taken; a signup form can't avoid that without an email-verification flow.

## Results

From [results.md](results.md) (commit 5830708, three runs). **Local machine,
synthetic authenticator, sequential requests, not real users.**

- **False accepts:** 0 of 400 attack attempts in each run, 40 per attack
  type.
- **False rejects:** 0 of 200 legitimate sign-ins in each run.
- **Server-side verify handler:** p50 1.155 / 1.051 / 1.079 ms, p99 2.029 /
  2.31 / 1.773 ms. The signature check alone has a p50 of about 0.16 ms.
- **Client round trip for the verify request:** p50 1.909 / 1.673 / 1.731 ms.
- **Rate limiter:** request 21 from one IP was the first 429, with
  `Retry-After: 300`, while another IP still got 200.

Caveats:

- These say nothing about production latency, which will be dominated by
  round trips to Neon and its wake-up after 5 idle minutes.
- A 0% false-accept rate only covers the attacks I wrote. The benchmark did
  detect the concurrency bug when run against the old code, but only some of
  the time; the deterministic proof is the attack test.

## Fixed

Both were known weaknesses; the reasoning, predictions and measurements are
in the decisions log, entry 7.

- **Database TLS without certificate checks [Fixed].** `db.js` connected to
  Neon with `rejectUnauthorized: false`: encrypted, but any certificate was
  accepted, so someone able to intercept the connection could pose as the
  database and receive the password and every query. It now uses
  `ssl: true`: the certificate must chain to Node's default CA store and
  match `PGHOST`. Neon's certificate is publicly trusted, so no CA file is
  needed. `test/db-tls.check.js` runs the app against a local TLS server: an
  untrusted self-signed certificate and a trusted one for another host name
  are both refused before the app sends anything, and the same certificate,
  trusted, completes the handshake. On the old code the first two sent the
  startup packet. A one-off run against a real Postgres 16 with a
  self-signed certificate gave the same answers. `PGSSLMODE=disable` is
  still for local and CI databases only, behind the same guard.
- **Raw credential IDs in request logs [Fixed].** The `morgan` request log
  printed the URL of `DELETE /auth/passkey/:id`, which contains the raw
  credential ID (not a secret, but a stable per-user identifier). morgan's
  `:url` token now logs every path under `/auth/passkey/` except the
  `register/` and `login/` routes as `/auth/passkey/[redacted]`, in any case
  and with or without a trailing slash, because Express routes all of those.
  Redefining the token rather than one format keeps it out of any format.
  The attack suite searches the server's whole output for every credential
  ID it created, and the e2e test checks the one it deletes in the browser.

## Known limitations and what I'd do next at a payments company

- **Step-up verification [Not implemented].** Re-check a passkey with UV
  required right before sensitive actions (changing email, adding a payout
  method, deleting the last passkey), and record that in the session with a
  short expiry.
- **Account recovery [Not implemented].** Today the fallback is the password
  (or Google). Losing every device means password login. A passkey-only
  account needs a recovery path that isn't weaker than the passkey: verified
  email plus a waiting period, or recovery codes, with alerts to the user.
- **Passwords still work [Not implemented].** While password login remains,
  a phished password still signs in. The next step is to let users turn
  passwords off once they have two passkeys.
- **Attestation policy [Not implemented].** The app asks for `attestation:
  "none"`, so it can't tell a hardware key from software. Payments would
  allow-list authenticator models (AAGUIDs) via the FIDO Metadata Service for
  high-risk accounts.
- **Device and risk signals [Not implemented].** The app doesn't yet score
  new-device sign-ins, impossible travel or IP reputation; the audit log has
  the raw fields to start with.
- **Client IP from a second network [Not verified].** The 3-hop count was
  measured from one home network. Repeat the check from a phone hotspot.
- **Shared rate-limit store [Not implemented].** Needed before running more
  than one instance (see above).
- **Log retention and integrity [Not implemented].** Ship audit lines to a
  store with fixed retention and write-once storage, and alert on bursts of
  `counter_regression` or `origin_mismatch`.
- **Deleted passkeys stay on the device [Not implemented].** After removal,
  the browser still offers the passkey and the server refuses it (e2e step 8).
  The WebAuthn Signal API could tell the browser to hide it.
