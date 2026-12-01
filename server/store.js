// VEYVO accounts: SQLite (accounts, sessions, backup index) + one encrypted file per backup version.
// Layout: <dir>/veyvo.sqlite3, <dir>/users/.store-id and <dir>/users/<account id>/<revision>.bin
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const VERSION = 3;
const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE accounts (
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, privacy_version TEXT NOT NULL, health_consent TEXT NOT NULL DEFAULT '',
  kdf_salt TEXT NOT NULL, kdf_iterations INTEGER NOT NULL,
  auth_salt TEXT NOT NULL, auth_hash TEXT NOT NULL, wrapped_password TEXT NOT NULL,
  recovery_hash TEXT NOT NULL, wrapped_recovery TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  device TEXT NOT NULL, created_at INTEGER NOT NULL, used_at INTEGER NOT NULL
) STRICT;
CREATE INDEX sessions_account ON sessions(account_id);
CREATE TABLE backups (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, device TEXT NOT NULL, app_version TEXT NOT NULL,
  PRIMARY KEY (account_id, revision)
) STRICT;`;
const ID = /^[0-9a-f]{32}$/;

/** Which revisions stay: the newest `last`, and the newest of each of the last `days` days on which a backup was made. */
function keepRevisions(list, opts) {
  const { last = 3, days = 14 } = opts || {};
  const sorted = list.slice().sort((a, b) => b.revision - a.revision), keep = new Set(), seen = new Set();
  sorted.forEach((b, i) => {
    const day = new Date(b.created_at).toISOString().slice(0, 10);
    if (i < last || (!seen.has(day) && seen.size < days)) keep.add(b.revision);
    seen.add(day);
  });
  return keep;
}

function fsyncDir(dir) {
  if (process.platform === 'win32') return;           // (Windows cannot open a folder for that)
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
/** The whole file is on the disk under its final name, or an error. */
function writeDurable(file, data) {
  const tmp = file + '.tmp', fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, data);
    if (fs.fstatSync(fd).size !== data.length) throw new Error('short write');
    fs.fsyncSync(fd);
  } catch (e) { fs.closeSync(fd); fs.rmSync(tmp, { force: true }); throw e; }
  fs.closeSync(fd);
  fs.renameSync(tmp, file);
  fsyncDir(path.dirname(file));
}
const sha256 = data => createHash('sha256').update(data).digest('hex');

/** openStore(dir, { init }): a new store is made only with init; a database and a users folder that do not belong together are refused. */
function openStore(dir, opts) {
  const file = path.join(dir, 'veyvo.sqlite3'), users = path.join(dir, 'users'), marker = path.join(users, '.store-id');
  const isNew = !fs.existsSync(file);
  if (isNew && !(opts && opts.init)) throw new Error('no database in this folder (run: node main.js init)');
  if (isNew && fs.existsSync(users) && fs.readdirSync(users).length) throw new Error('backups without their database');
  fs.mkdirSync(users, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file, { timeout: 5000 });
  fs.chmodSync(file, 0o600);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;');
  const q = new Map();
  const sql = text => { if (!q.has(text)) q.set(text, db.prepare(text)); return q.get(text); };
  const tx = fn => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
  if (isNew) {
    const id = randomBytes(16).toString('hex');
    tx(() => { db.exec(SCHEMA); db.prepare('INSERT INTO meta VALUES (?, ?)').run('store-id', id); db.exec('PRAGMA user_version = ' + VERSION); });
    writeDurable(marker, Buffer.from(id));
    fsyncDir(dir);
  }
  let version = db.prepare('PRAGMA user_version').get().user_version;
  if (version === 2) { tx(() => { db.exec("ALTER TABLE accounts ADD COLUMN health_consent TEXT NOT NULL DEFAULT ''; PRAGMA user_version = 3"); }); version = 3; }
  if (version !== VERSION) { db.close(); throw new Error('database version ' + version + ', expected ' + VERSION); }
  const storeId = sql("SELECT value FROM meta WHERE key = 'store-id'").get().value;
  let marked = null;
  try { marked = fs.readFileSync(marker, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (marked !== storeId) { db.close(); throw new Error('the users folder belongs to another database'); }

  const userDir = id => { if (!ID.test(id)) throw new Error('bad account id'); return path.join(users, id); };
  const blobPath = (id, rev) => path.join(userDir(id), rev + '.bin');
  const checkpoint = () => db.exec('PRAGMA wal_checkpoint(TRUNCATE)');

  const s = {
    db, dir, storeId, tx, close: () => { checkpoint(); db.close(); },
    count: () => sql('SELECT COUNT(*) AS n FROM accounts').get().n,
    totalBytes: () => sql('SELECT COALESCE(SUM(bytes), 0) AS n FROM backups').get().n,
    byEmail: email => sql('SELECT * FROM accounts WHERE email = ?').get(email) || null,
    byId: id => sql('SELECT * FROM accounts WHERE id = ?').get(id) || null,
    create(a) {
      const id = randomBytes(16).toString('hex');
      sql(`INSERT INTO accounts (id, email, created_at, privacy_version, health_consent, kdf_salt, kdf_iterations, auth_salt, auth_hash, wrapped_password, recovery_hash, wrapped_recovery)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, a.email, a.now, a.privacyVersion, a.healthConsent, a.kdfSalt, a.kdfIterations, a.authSalt, a.authHash, a.wrappedPassword, a.recoveryHash, a.wrappedRecovery);
      return id;
    },
    setPassword(id, p) {
      sql('UPDATE accounts SET kdf_salt = ?, kdf_iterations = ?, auth_salt = ?, auth_hash = ?, wrapped_password = ? WHERE id = ?')
        .run(p.kdfSalt, p.kdfIterations, p.authSalt, p.authHash, p.wrappedPassword, id);
    },
    setRecovery(id, r) { sql('UPDATE accounts SET recovery_hash = ?, wrapped_recovery = ? WHERE id = ?').run(r.recoveryHash, r.wrappedRecovery, id); },
    addSession(id, tokenHash, device, now) {
      sql('INSERT INTO sessions (token_hash, account_id, device, created_at, used_at) VALUES (?, ?, ?, ?, ?)').run(tokenHash, id, device, now, now);
      // at most 20 devices: the longest unused ones are signed out
      sql('DELETE FROM sessions WHERE account_id = ? AND token_hash NOT IN (SELECT token_hash FROM sessions WHERE account_id = ? ORDER BY used_at DESC, rowid DESC LIMIT 20)').run(id, id);
    },
    session: hash => sql('SELECT * FROM sessions WHERE token_hash = ?').get(hash) || null,
    touch(hash, now) { sql('UPDATE sessions SET used_at = ? WHERE token_hash = ?').run(now, hash); },
    endSession(hash) { sql('DELETE FROM sessions WHERE token_hash = ?').run(hash); },
    endSessions(id, except) { sql('DELETE FROM sessions WHERE account_id = ? AND token_hash <> ?').run(id, except || ''); },
    endOld(before) { sql('DELETE FROM sessions WHERE used_at < ?').run(before); },
    /** Accounts without any backup that nobody used since `before` (also emails somebody only tried out). */
    dropUnused(before) {
      const list = sql('SELECT id FROM accounts a WHERE revision = 0 AND created_at < ? AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.account_id = a.id AND s.used_at >= ?)').all(before, before);
      for (const r of list) sql('DELETE FROM accounts WHERE id = ?').run(r.id);
      if (list.length) checkpoint();
      return list.length;
    },
    sessions: id => sql('SELECT token_hash, device, created_at, used_at FROM sessions WHERE account_id = ? ORDER BY used_at DESC').all(id),
    backups: id => sql('SELECT revision, created_at, bytes, sha256, device, app_version FROM backups WHERE account_id = ? ORDER BY revision DESC').all(id),
    /** Writes the next revision, or { conflict } when somebody else wrote since baseRev. */
    putBackup(id, baseRev, blob, meta) {
      const a = s.byId(id);
      if (!a) return { gone: true };
      if (a.revision !== baseRev) return { conflict: true, revision: a.revision };
      const rev = baseRev + 1, file = blobPath(id, rev);
      if (!fs.existsSync(userDir(id))) { fs.mkdirSync(userDir(id), { recursive: true, mode: 0o700 }); fsyncDir(users); }
      writeDurable(file, blob);
      try {
        tx(() => {
          sql('INSERT INTO backups (account_id, revision, created_at, bytes, sha256, device, app_version) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, rev, meta.now, blob.length, sha256(blob), meta.device, meta.appVersion);
          sql('UPDATE accounts SET revision = ? WHERE id = ?').run(rev, id);
        });
      } catch (e) { fs.rmSync(file, { force: true }); throw e; }
      const list = s.backups(id), keep = keepRevisions(list);
      for (const b of list) if (!keep.has(b.revision)) { sql('DELETE FROM backups WHERE account_id = ? AND revision = ?').run(id, b.revision); fs.rmSync(blobPath(id, b.revision), { force: true }); }
      return { revision: rev };
    },
    /** null: there is no such revision; { missing }: it is listed but its file is lost or damaged. */
    getBackup(id, rev) {
      const row = sql('SELECT * FROM backups WHERE account_id = ? AND revision = ?').get(id, rev);
      if (!row) return null;
      let blob = null;
      try { blob = fs.readFileSync(blobPath(id, rev)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      return !blob || sha256(blob) !== row.sha256 ? Object.assign({}, row, { missing: true }) : Object.assign({}, row, { blob });
    },
    remove(id) {
      const d = userDir(id);
      sql('DELETE FROM accounts WHERE id = ?').run(id);
      fs.rmSync(d, { recursive: true, force: true });
      checkpoint();                    // the email does not stay in the write-ahead log
    },
    /**
     * Files no row knows about: an upload or a deletion that power loss interrupted. They are moved aside (<dir>/swept)
     * and deleted a week later: after a wrong restore they may be the only copy of somebody's newest backup.
     */
    sweep(now) {
      const t = now || Date.now(), bin = path.join(dir, 'swept');
      let n = 0;
      const aside = (from, name) => { fs.mkdirSync(bin, { recursive: true, mode: 0o700 }); fs.renameSync(from, path.join(bin, t + '-' + n + '-' + name)); n += 1; };
      for (const f of fs.existsSync(bin) ? fs.readdirSync(bin) : []) if (t - Number(f.split('-')[0]) > 8 * 86400e3) fs.rmSync(path.join(bin, f), { recursive: true, force: true });
      for (const id of fs.readdirSync(users)) {
        if (!ID.test(id)) continue;
        const listed = new Set(s.backups(id).map(b => b.revision + '.bin'));
        if (!s.byId(id)) { aside(path.join(users, id), id); continue; }
        for (const f of fs.readdirSync(path.join(users, id))) if (/^\d+\.bin(\.tmp)?$/.test(f) && !listed.has(f)) aside(path.join(users, id, f), id + '-' + f);
      }
      return n;
    }
  };
  return s;
}

module.exports = { openStore, keepRevisions, writeDurable, fsyncDir, sha256, ID };
