const pool = require('../db');

// Runs work(client) in a transaction and returns its result. When something
// fails, the caller gets that error, not one from ROLLBACK; if ROLLBACK fails
// too, the connection is broken and is closed instead of going back to the pool.
async function inTransaction(work) {
  const client = await pool.connect();
  let broken;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch((rollbackErr) => { broken = rollbackErr; });
    throw err;
  } finally {
    client.release(broken);
  }
}

module.exports = { inTransaction };
