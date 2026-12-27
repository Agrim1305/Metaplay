const express = require('express');
const pool = require('../db');
const router = express.Router();
const { ensureAuth, ensureAdmin, getLoggedInUserId } = require('../utils/auth');
const { logError } = require('../utils/log-error');
const { inTransaction } = require('../utils/transaction');
const { deleteUserSessions } = require('../utils/sessions');

// All /admin routes require authentication + admin role
router.use(ensureAuth, ensureAdmin);

// GET all users
router.get('/users', async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT
         User_ID  AS id,
         Username AS username,
         Email    AS email,
         Bio      AS bio,
         Role     AS role
       FROM MPUser`
    );
    return res.json(rows);
  } catch (err) {
    logError(req, err);
    return res.status(500).json({ error: 'Could not fetch users.' });
  }
});

// DELETE a user by ID
router.delete('/users/:id', async (req, res) => {
  const userId = req.params.id;
  try {
    const id = await inTransaction(async (client) => {
      const { rows } = await client.query('DELETE FROM MPUser WHERE User_ID = $1 RETURNING User_ID AS id', [userId]);
      if (!rows.length) return null;
      await deleteUserSessions(client, rows[0].id);
      return rows[0].id;
    });
    if (id === null) {
      return res.status(404).json({ error: 'User not found.' });
    }
    // An admin who deletes themselves: end this session too, or the end of
    // this request could save it again.
    if (id === getLoggedInUserId(req)) return req.session.destroy(() => res.json({ success: true }));
    return res.json({ success: true });
  } catch (err) {
    logError(req, err);
    return res.status(500).json({ error: 'Could not delete user.' });
  }
});

// UPDATE a user's details by ID
router.put('/users/:id', async (req, res) => {
  const userId = req.params.id;
  const {
 username, email, bio, role
} = req.body;

  if ([username, email, bio, role].some((v) => v !== null && v !== undefined && typeof v !== 'string')) {
    return res.status(400).json({ error: 'Fields must be strings.' });
  }

  const fields = [];
  const values = [];
  let idx = 1;

  if (username !== null && username !== undefined) {
    fields.push(`Username = $${idx++}`);
    values.push(username.trim());
  }
  if (email !== null && email !== undefined) {
    fields.push(`Email = $${idx++}`);
    values.push(email.trim());
  }
  if (bio !== null && bio !== undefined) {
    fields.push(`Bio = $${idx++}`);
    values.push(bio.trim());
  }
  if (role !== null && role !== undefined) {
    fields.push(`Role = $${idx++}`);
    values.push(role.trim());
  }

  if (fields.length === 0) {
    return res.status(400).json({ error: 'No fields to update.' });
  }

  try {
    values.push(userId);
    const sql = `
      UPDATE MPUser
      SET ${fields.join(', ')}
      WHERE User_ID = $${idx}
    `;
    const id = await inTransaction(async (client) => {
      const { rows } = await client.query(
        'SELECT User_ID AS id, Role AS role FROM MPUser WHERE User_ID = $1 FOR UPDATE',
        [userId]
      );
      if (!rows.length) return null;
      await client.query(sql, values);
      // The admin page sends the role with every edit, so compare it.
      if (role !== null && role !== undefined && role.trim() !== rows[0].role) {
        await deleteUserSessions(client, rows[0].id, req.sessionID);
      }
      return rows[0].id;
    });

    if (id === null) {
      return res.status(404).json({ error: 'User not found.' });
    }
    // Read again on the next request (app.js).
    if (id === getLoggedInUserId(req)) delete req.session.userData;
    return res.json({ success: true });
  } catch (err) {
    logError(req, err);
    return res.status(500).json({ error: 'Could not update user.' });
  }
});

module.exports = router;
