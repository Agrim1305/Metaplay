<p align="center">
  <img src="public/images/logo.svg" alt="MetaPlay logo" width="64">
</p>

<h1 align="center">MetaPlay</h1>

<p align="center">
  Track every game you play: wishlist it, play it, rate it, and see what your friends think.<br>
  <a href="https://metaplay-g2q7.onrender.com/"><strong>Live app</strong></a>
</p>

MetaPlay is a full-stack game library tracker built on the RAWG catalogue of over 500,000 games. It started as a university web and database project; since then I have redesigned it, migrated its infrastructure twice, and hardened its security.

> **Try it:** open the live link, register (or sign in with Google), and add a game. It runs on free hosting with external uptime checks every 5 minutes, which keep it awake; if it has been idle, the first load takes about 20 to 25 seconds.

## Features

- **Home.** What is new in games: the month's most added game, new and popular, out this week (or just out, in a week without releases), coming soon and the past year's best by RAWG's player ratings, plus the games you're playing and what your friends are up to. A new account picks games it has finished from a short list.
- **Your games.** Mark any game as Want, Playing or Finished, with Undo. Say you beat a game and Home asks for your score there and then.
- **Game pages.** Artwork, screenshots, critics', players' and friends' scores, how long it usually takes, and your own score and review.
- **10-point reviews.** Score and review anything you have played, then edit or delete it later.
- **Profile.** A dashboard of your games: every list, how you score, which genres you play, your longest finished games drawn by how long they usually take, your reviews, and what is coming out from your list.
- **Friends.** Who liked what (your friends' scores side by side), what they are playing, friend requests, and groups.
- **Discover.** Search with live results, genre and platform filters, and the best rated, new or short games.
- **Accounts.** Username and password (bcrypt), or Google sign-in. Admins get a user management dashboard.

## Tech stack

| Layer    | Technology                                                                    |
| -------- | ----------------------------------------------------------------------------- |
| Backend  | Node.js, Express                                                              |
| Database | PostgreSQL on Neon (`pg` connection pool)                                     |
| Auth     | Passport: local strategy with bcrypt, plus Google OAuth 2.0; Express sessions |
| Frontend | Server-served HTML, vanilla JavaScript, custom CSS design tokens              |
| Data     | RAWG Video Games Database API, proxied and cached server-side                 |
| Hosting  | Render (web service), Neon (database)                                         |

## Engineering notes

**Securing page access.** Protected pages (home, profile, social, admin and others) sat behind Express route guards, but `express.static` ran first. Because it decodes and case-folds URLs before matching files, requests like `/pages/%64ashboard.html` or `/pages/DASHBOARD.html` skipped the guards and served the page to signed-out visitors. Moving the guards earlier was not enough on its own, so I added a check in front of the static server that normalizes each path the same way it does (decode, resolve `.` and `..`, lowercase). Protected paths are then always handed to the guarded routes. I verified the fix with curl tests covering signed-out, signed-in and non-admin sessions, including encoded and re-cased URLs.

**Two infrastructure migrations.** MetaPlay moved from Railway to Render with Aiven MySQL when the free trial ended, then from MySQL to Neon PostgreSQL when Aiven's free tier started powering the database off. The second move meant converting the schema and every query to PostgreSQL. The reasoning and lessons from both are in [docs/migration-postmortem.md](docs/migration-postmortem.md).

**Passkeys, attacked and measured.** Passkey sign-in has a threat model and an adversarial test suite: a software FIDO2 authenticator drives the real server through replay, phishing-origin, cloned-counter, cross-user and race attacks. A benchmark reports false accepts, false rejects and latency, and a browser end-to-end test uses Chrome's virtual authenticator. The race test found a real bug: two simultaneous verify requests could turn one assertion into two sessions. Challenges are now consumed atomically in Postgres. Design and trade-offs: [docs/passkeys/README.md](docs/passkeys/README.md); predictions vs measurements: [docs/passkeys/decisions-log.md](docs/passkeys/decisions-log.md); numbers: [docs/passkeys/results.md](docs/passkeys/results.md).

**Staying inside RAWG's rate limits.** All RAWG calls go through a server-side proxy with a one-hour cache, request timeouts, and a batch endpoint, so a page full of games makes one request instead of dozens.

## Run it locally

Requires Node.js 18+ and a PostgreSQL database (a free [Neon](https://neon.tech) project works).

1. Install dependencies:
   ```bash
   npm install
   ```
2. Create a `.env` file in the project root:

   ```bash
   RAWG_API_KEY=your_rawg_api_key

   PGHOST=your_postgres_host
   PGUSER=your_postgres_user
   PGPASSWORD=your_postgres_password
   PGDATABASE=your_database_name
   PGPORT=5432

   GOOGLE_CLIENT_ID=your_google_client_id
   GOOGLE_CLIENT_SECRET=your_google_client_secret
   GOOGLE_CALLBACK_URL=http://localhost:3000/auth/google/callback

   SESSION_SECRET=a_long_random_string
   ```

3. Create the tables:
   ```bash
   psql "host=$PGHOST user=$PGUSER dbname=$PGDATABASE sslmode=require" -f Schema.sql
   ```
4. Start the server:
   ```bash
   npm start
   ```
   The app runs on http://localhost:3000 (set `PORT` to change it).

   In production (Render) the start command is `node bin/www`, not `npm start`. npm didn't pass Render's SIGTERM on to the app, so the graceful shutdown in `bin/www` never ran; starting node directly fixed it, confirmed in Render's logs. The tests start the server the same way.

Google sign-in needs real OAuth credentials and a matching redirect URI in the Google Cloud Console. Without them, everything else still works.

### Making an admin

No admin account ships with the schema. Register normally, then promote yourself:

```sql
UPDATE MPUser SET Role = 'admin' WHERE Username = 'your_username';
```

## Running the tests

Tests and the benchmark use a **local throwaway Postgres, never production**:

- Every script refuses to run if `PGHOST` contains `neon.tech` or `NODE_ENV=production`.
- `db.js` refuses to start against Neon without SSL.
- Tests don't read `.env`: they run with `NODE_ENV=test`, which stops the app loading it, and set every variable themselves.

Needs Node.js 20+, PostgreSQL 16 and `openssl` (the database TLS test makes its certificates with it).

1. Start Postgres. With Homebrew, `services run` starts it now without adding a login item:
   ```bash
   brew install postgresql@16
   ```
   ```bash
   brew services run postgresql@16
   ```
   Stop it later with:
   ```bash
   brew services stop postgresql@16
   ```
   Defaults: `localhost:5432`, your OS user, database `metaplay_test`, `PGSSLMODE=disable`. Override them with the usual `PG*` variables; the test database name must end in `_test`.
2. Run the test suite. Each server test recreates `metaplay_test` from `Schema.sql` and starts the app with `node bin/www`:
   ```bash
   npm test
   ```
   To create the test database on its own:
   ```bash
   npm run db:test:create
   ```
3. Run the benchmark (3 runs, 200 sign-ins and 400 attacks each; writes `docs/passkeys/results.*`):
   ```bash
   npm run bench
   ```
4. Run the browser end-to-end test. Playwright lives in `test/e2e/package.json`, not in the app's dependencies:
   ```bash
   npm --prefix test/e2e install
   ```
   ```bash
   npx --prefix test/e2e playwright install chromium
   ```
   ```bash
   npm run test:e2e
   ```
   To use an installed Google Chrome instead of downloading Chromium:
   ```bash
   PW_CHANNEL=chrome npm run test:e2e
   ```

CI (`.github/workflows/test.yml`) runs `npm test` and the e2e test as separate jobs, each against a Postgres 16 service container.

## Project structure

```
app.js            Express app: sessions, page guards, routing
auth.js           Passport strategies (local and Google)
db.js             PostgreSQL connection pool
routes/           API routes: games, RAWG proxy, reviews, shelves, social, admin
public/pages/     HTML pages
public/js/        Page scripts and shared UI components
public/stylesheets/  Design tokens and styles
Schema.sql        Database schema
docs/             Migration postmortem and design notes
docs/passkeys/    Passkey design doc, decisions log, benchmark results, screenshots
scripts/          Test database setup and the passkey benchmark
test/             Test suites; test/helpers/ has the software authenticator
test/e2e/         Playwright browser test (own package.json)
```

## Credits

Game data and artwork from the [RAWG Video Games Database API](https://rawg.io/apidocs).

Built by [Agrim Sharma](https://www.linkedin.com/in/agrim-sharma-821788302) · [GitHub](https://github.com/Agrim1305)
