# Passkeys: decisions log

Predictions are written and committed before each measurement and are not
edited afterwards. The actual result and the reason for any difference are
added underneath. All measurements are on a local machine against a local
Postgres with a software authenticator, not real users.

## 1. Concurrent verify race (2026-12-11)

**Question.** If two `/auth/passkey/login/verify` requests carrying the same
valid assertion arrive at the same time on the same session, can both succeed?

**Why I suspect it.** The challenge lives in the session. express-session
loads the session at the start of each request and saves it at the end, so
`delete req.session.passkeyAuth` in one request is not visible to another
request that loaded the session first. Both would see the challenge, both
would pass verification, and one assertion would create two signed-in
sessions.

**Prediction (written before running).** The race is real. With a synced
passkey (signature counter always 0, so the counter check can't help), I
expect both requests to return 200 in at least 15 of 20 trials. With a
device-bound passkey I also expect double successes, because both requests
read the stored counter before either writes the new one.

**Test.** `test/passkeys.attacks.check.js`, case "concurrent verify": 20
trials, each firing two verifies with `Promise.all` over separate
connections, then counting session rows for that user.
