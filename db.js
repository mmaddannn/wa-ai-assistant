const initSqlJs = require('sql.js');
const fs = require('fs');
const path = require('path');

// One DB instance per username, lazily created
const DB_INSTANCES = new Map();

function createDbApi(dbPath) {
  let db = null;

  function assertReady() {
    if (!db) throw new Error('DB not initialised — call await db.init() first');
  }

  function persist() {
    const data = db.export();
    fs.writeFileSync(dbPath, Buffer.from(data));
  }

  function query(sql, params = []) {
    assertReady();
    const stmt = db.prepare(sql);
    stmt.bind(params);
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    stmt.free();
    return rows;
  }

  function run(sql, params = []) {
    assertReady();
    db.run(sql, params);
    persist();
  }

  function lastInsertId() {
    const result = db.exec('SELECT last_insert_rowid()');
    return result[0].values[0][0];
  }

  async function init() {
    if (db) return;

    const SQL = await initSqlJs({
      locateFile: file => path.join(__dirname, 'node_modules', 'sql.js', 'dist', file),
    });

    db = fs.existsSync(dbPath)
      ? new SQL.Database(fs.readFileSync(dbPath))
      : new SQL.Database();

    db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        jid        TEXT    NOT NULL,
        sender     TEXT    NOT NULL,
        body       TEXT    NOT NULL,
        timestamp  INTEGER NOT NULL,
        created_at INTEGER DEFAULT (strftime('%s','now'))
      );

      CREATE TABLE IF NOT EXISTS drafts (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id  INTEGER NOT NULL REFERENCES messages(id),
        jid         TEXT    NOT NULL,
        draft       TEXT    NOT NULL,
        status      TEXT    NOT NULL DEFAULT 'pending',
        final_reply TEXT,
        created_at  INTEGER DEFAULT (strftime('%s','now')),
        updated_at  INTEGER DEFAULT (strftime('%s','now'))
      );

      CREATE TABLE IF NOT EXISTS style_profile (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        incoming   TEXT    NOT NULL,
        reply      TEXT    NOT NULL,
        created_at INTEGER DEFAULT (strftime('%s','now'))
      );

      CREATE TABLE IF NOT EXISTS pending_replies (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        sender_name  TEXT    NOT NULL,
        chat_name    TEXT    NOT NULL,
        phone_number TEXT    NOT NULL DEFAULT '',
        incoming     TEXT    NOT NULL,
        context      TEXT    NOT NULL DEFAULT '[]',
        draft        TEXT    NOT NULL DEFAULT '',
        status       TEXT    NOT NULL DEFAULT 'pending',
        created_at   INTEGER DEFAULT (strftime('%s','now')),
        updated_at   INTEGER DEFAULT (strftime('%s','now'))
      );
    `);

    try {
      db.exec('ALTER TABLE pending_replies ADD COLUMN phone_number TEXT NOT NULL DEFAULT ""');
    } catch {}
    persist();
  }

  return {
    init,

    logMessage(jid, sender, body, timestamp) {
      run('INSERT INTO messages (jid, sender, body, timestamp) VALUES (?, ?, ?, ?)',
          [jid, sender, body, timestamp]);
      return lastInsertId();
    },

    logDraft(message_id, jid, draft) {
      run('INSERT INTO drafts (message_id, jid, draft) VALUES (?, ?, ?)',
          [message_id, jid, draft]);
      return lastInsertId();
    },

    listPending() {
      return query(`
        SELECT d.id, d.jid, d.draft, d.created_at,
               m.body AS incoming, m.sender, m.timestamp
        FROM   drafts d
        JOIN   messages m ON m.id = d.message_id
        WHERE  d.status = 'pending'
        ORDER  BY d.created_at ASC
      `);
    },

    getDraft(id) {
      const rows = query('SELECT * FROM drafts WHERE id = ?', [id]);
      return rows[0] || null;
    },

    getIncomingForDraft(draftId) {
      const rows = query(
        `SELECT m.body FROM drafts d
         JOIN   messages m ON m.id = d.message_id
         WHERE  d.id = ?`,
        [draftId]
      );
      return rows[0] ? rows[0].body : null;
    },

    approveDraft(id, final_reply) {
      run(`UPDATE drafts
           SET status = 'approved', final_reply = ?,
               updated_at = strftime('%s','now')
           WHERE id = ?`,
          [final_reply, id]);
    },

    rejectDraft(id) {
      run(`UPDATE drafts
           SET status = 'rejected', final_reply = NULL,
               updated_at = strftime('%s','now')
           WHERE id = ?`,
          [id]);
    },

    learnFromReply(incoming, reply) {
      run('INSERT INTO style_profile (incoming, reply) VALUES (?, ?)', [incoming, reply]);
    },

    getStyleSamples() {
      return query(
        'SELECT incoming, reply FROM style_profile ORDER BY created_at DESC LIMIT 40'
      );
    },

    // ── Auto-reply queue ──────────────────────────────────────────────────────

    savePendingReply(senderName, chatName, phoneNumber, incoming, context, draft) {
      run(`INSERT INTO pending_replies
             (sender_name, chat_name, phone_number, incoming, context, draft)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [senderName, chatName, phoneNumber || '', incoming, context, draft]);
      return lastInsertId();
    },

    listPendingReplies() {
      return query(
        `SELECT * FROM pending_replies WHERE status = 'pending' ORDER BY created_at ASC`
      );
    },

    getPendingReply(id) {
      const rows = query('SELECT * FROM pending_replies WHERE id = ?', [id]);
      return rows[0] || null;
    },

    updatePendingReplyDraft(id, draft) {
      run(`UPDATE pending_replies
           SET draft = ?, updated_at = strftime('%s','now')
           WHERE id = ?`,
          [draft, id]);
    },

    approvePendingReply(id) {
      run(`UPDATE pending_replies
           SET status = 'approved', updated_at = strftime('%s','now')
           WHERE id = ?`,
          [id]);
    },

    rejectPendingReply(id) {
      run(`UPDATE pending_replies
           SET status = 'rejected', updated_at = strftime('%s','now')
           WHERE id = ?`,
          [id]);
    },

    markReplySent(id) {
      run(`UPDATE pending_replies
           SET status = 'sent', updated_at = strftime('%s','now')
           WHERE id = ?`,
          [id]);
    },
  };
}

function getDb(username) {
  if (!DB_INSTANCES.has(username)) {
    const dbPath = path.join(__dirname, `assistant_${username}.db`);
    DB_INSTANCES.set(username, createDbApi(dbPath));
  }
  return DB_INSTANCES.get(username);
}

module.exports = { getDb };
