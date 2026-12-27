const passport = require("passport");
const { Strategy: GoogleStrategy } = require("passport-google-oauth20");
const pool = require("./db");
const { inTransaction } = require("./utils/transaction");
const { deleteUserSessions } = require("./utils/sessions");
const { ensureTable: ensurePasskeyTable } = require("./routes/passkeys");

const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_CALLBACK_URL } =
  process.env;

const USER_COLUMNS = `User_ID AS "User_ID", Username AS "Username",
  Email AS "Email", Bio AS "Bio", Role AS "Role"`;

// The account that has this email, now tied to this Google account; null if
// there is none, false if it belongs to a different Google account.
// Google has proved who owns the email. Whoever signed up with it here has
// not, so every way in from before goes: password, passkeys and sessions.
async function linkByEmail(googleId, email) {
  await ensurePasskeyTable();
  let removed;
  const user = await inTransaction(async (client) => {
    // Locked, so of two sign-ins at once the second sees the first one's link.
    const { rows } = await client.query(
      `SELECT ${USER_COLUMNS}, Google_ID AS "googleId", Password <> '' AS "hadPassword"
       FROM MPUser WHERE Email = $1 FOR UPDATE`,
      [email],
    );
    if (!rows.length) return null;
    const { googleId: linkedTo, hadPassword, ...account } = rows[0];
    if (linkedTo) return linkedTo === googleId && account;

    const id = account.User_ID;
    await client.query(
      "UPDATE MPUser SET Google_ID = $1, Password = '' WHERE User_ID = $2",
      [googleId, id],
    );
    const passkeys = await client.query(
      "DELETE FROM Passkeys WHERE User_ID = $1",
      [id],
    );
    removed = {
      password_removed: hadPassword,
      passkeys_removed: passkeys.rowCount,
      sessions_removed: await deleteUserSessions(client, id),
    };
    return account;
  });
  if (removed) {
    console.log(
      JSON.stringify({
        log: "auth_audit",
        ts: new Date().toISOString(),
        event: "google_account_linked",
        user_id: user.User_ID,
        ...removed,
      }),
    );
  }
  return user;
}

// Configure Passport's Google OAuth
passport.use(
  new GoogleStrategy(
    {
      clientID: GOOGLE_CLIENT_ID,
      clientSecret: GOOGLE_CLIENT_SECRET,
      callbackURL: GOOGLE_CALLBACK_URL,
      // A random value kept in the session and checked on the way back, so a
      // callback only works in the browser that started the sign-in.
      state: true,
    },
    async (accessToken, refreshToken, profile, done) => {
      try {
        // Extract the email from Google profile
        const email =
          profile.emails &&
          profile.emails[0] &&
          profile.emails[0].value &&
          profile.emails[0].value.toLowerCase();

        // `verified` is Google's email_verified. An address Google has not
        // checked proves nothing about who is signing in.
        if (!profile.id || !email || profile.emails[0].verified !== true) {
          return done(null, false);
        }

        const { rows: linkedRows } = await pool.query(
          `SELECT ${USER_COLUMNS} FROM MPUser WHERE Google_ID = $1`,
          [profile.id],
        );
        if (linkedRows.length) return done(null, linkedRows[0]);

        // Build a base username from displayName or local-part of email
        const rawDisplayName = profile.displayName || email.split("@")[0];
        const displayNameBase = rawDisplayName.trim().replace(/\s+/g, "_");
        let finalUsername = displayNameBase;

        let userRow = await linkByEmail(profile.id, email);
        if (userRow === null) {
          let attempt = 0;
          const maxAttempts = 10;

          for (; attempt < maxAttempts; attempt++) {
            try {
              const insertSql = `
                INSERT INTO MPUser (Username, Email, Password, Bio, Role, Google_ID)
                VALUES ($1, $2, '', 'Google User', 'user', $3)
                RETURNING ${USER_COLUMNS}
              `;
              const { rows: insertRows } = await pool.query(insertSql, [
                finalUsername,
                email,
                profile.id,
              ]);

              if (!insertRows.length) {
                return done(
                  new Error("Failed to fetch/create user after Google login"),
                  null,
                );
              }

              [userRow] = insertRows;
              break;
            } catch (err) {
              // Postgres unique_violation (SQLSTATE 23505)
              // On username collision, append suffix and retry
              if (
                err.code === "23505" &&
                err.constraint &&
                err.constraint.toLowerCase().includes("username")
              ) {
                finalUsername = `${displayNameBase}_${attempt + 1}`;
                continue;
              }
              // Some Postgres builds don't populate .constraint reliably; also match on detail
              if (
                err.code === "23505" &&
                err.detail &&
                err.detail.toLowerCase().includes("username")
              ) {
                finalUsername = `${displayNameBase}_${attempt + 1}`;
                continue;
              }
              throw err;
            }
          }
        }
        return done(null, userRow);
      } catch (err) {
        return done(err, null);
      }
    },
  ),
);

passport.serializeUser((user, done) => {
  done(null, user.User_ID);
});

passport.deserializeUser(async (userId, done) => {
  try {
    const { rows } = await pool.query(
      `SELECT ${USER_COLUMNS} FROM MPUser WHERE User_ID = $1`,
      [userId],
    );
    if (!rows.length) {
      return done(null, false);
    }
    const user = rows[0];
    return done(null, user);
  } catch (err) {
    return done(err, null);
  }
});

module.exports = passport;
