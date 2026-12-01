// The second copy of the accounts on another disk (a separate process, veyvo-accounts-copy.timer):
// dated database snapshots and the encrypted files. Deleted data leaves the copy after KEEP_DAYS.
//   node copy.js      VEYVO_DATA -> VEYVO_COPY
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { writeDurable, fsyncDir, sha256, ID } = require('./store.js');

const KEEP_DAYS = 8;
const FREE_BYTES = 2 * 1024 ** 3;

/** copyStore(from, to, { now, freeBytes, force }) -> { accounts, files, removed }. Throws instead of making a copy worse. */
function copyStore(from, to, opts) {
  const o = opts || {}, now = o.now || Date.now();
  const src = path.join(from, 'veyvo.sqlite3');
  if (!fs.existsSync(src)) throw new Error('no database to copy');
  fs.mkdirSync(path.join(to, 'users'), { recursive: true, mode: 0o700 });
  const free = o.freeBytes ? o.freeBytes() : (() => { const f = fs.statfsSync(to); return f.bavail * f.bsize; })();
  if (free < FREE_BYTES) throw new Error('not enough space for the copy');
  const tmp = path.join(to, 'new.sqlite3');
  for (const x of ['', '-wal', '-shm', '-journal']) fs.rmSync(tmp + x, { force: true });
  const db = new DatabaseSync(src, { timeout: 5000 });
  try { db.prepare('VACUUM INTO ?').run(tmp); } finally { db.close(); }
  fs.chmodSync(tmp, 0o600);
  const snap = new DatabaseSync(tmp, { readOnly: true });
  let rows, storeId, accounts;
  try {
    if (snap.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new Error('the copied database is damaged');
    storeId = snap.prepare("SELECT value FROM meta WHERE key = 'store-id'").get().value;
    accounts = snap.prepare('SELECT COUNT(*) AS n FROM accounts').get().n;
    rows = snap.prepare('SELECT account_id AS id, revision, sha256 FROM backups').all();
  } catch (e) { fs.rmSync(tmp, { force: true }); throw e; } finally { snap.close(); }
  const infoFile = path.join(to, 'copy.json');
  let info = null;
  try { info = JSON.parse(fs.readFileSync(infoFile, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') { fs.rmSync(tmp, { force: true }); throw new Error('copy.json is damaged'); } }
  const refuse = why => { fs.rmSync(tmp, { force: true }); throw new Error(why); };
  if (!info && fs.readdirSync(to).some(f => /^veyvo-.*\.sqlite3$/.test(f))) refuse('a copy without copy.json');
  if (info && info.storeId !== storeId) refuse('the copy belongs to another database');
  // an emptied or rolled back database never replaces a fuller copy by itself
  if (info && !o.force && info.accounts > 0 && (accounts === 0 || (info.accounts >= 10 && accounts < info.accounts / 2))) refuse('far fewer accounts than in the copy (' + accounts + ' instead of ' + info.accounts + ')');

  let files = 0, failed = 0;
  for (const r of rows) {
    if (!ID.test(r.id)) continue;
    const a = path.join(from, 'users', r.id, r.revision + '.bin'), dir = path.join(to, 'users', r.id), b = path.join(dir, r.revision + '.bin');
    let have = null;
    try { have = fs.readFileSync(b); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (have && sha256(have) === r.sha256) continue;
    let data = null;
    try { data = fs.readFileSync(a); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (!data) { failed += have ? 0 : 1; continue; }                   // pruned meanwhile, or lost
    if (sha256(data) !== r.sha256) { failed += 1; continue; }          // a damaged file never replaces anything
    if (!fs.existsSync(dir)) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fsyncDir(path.join(to, 'users')); }
    writeDurable(b, data);
    files += 1;
  }
  writeDurable(path.join(to, 'users', '.store-id'), Buffer.from(storeId));
  const fd = fs.openSync(tmp, 'r+');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  const name = 'veyvo-' + new Date(now).toISOString().replace(/[:.]/g, '-') + '.sqlite3';
  fs.renameSync(tmp, path.join(to, name));
  fsyncDir(to);

  // what is gone from the primary leaves the copy after KEEP_DAYS
  const listed = new Set(rows.map(r => r.id + '/' + r.revision + '.bin')), gone = {}, before = (info && info.gone) || {};
  let removed = 0;
  for (const id of fs.readdirSync(path.join(to, 'users'))) {
    if (!ID.test(id)) continue;
    const dir = path.join(to, 'users', id);
    for (const f of fs.readdirSync(dir)) {
      const key = id + '/' + f;
      if (listed.has(key)) continue;
      const since = Number(before[key]) || now;
      if (f.endsWith('.tmp') || now - since >= KEEP_DAYS * 86400e3) { fs.rmSync(path.join(dir, f), { force: true }); removed += 1; } else gone[key] = since;
    }
    if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
  }
  const snaps = fs.readdirSync(to).filter(f => /^veyvo-\d.*\.sqlite3$/.test(f)).sort();
  snaps.slice(0, -1).forEach((f, i) => {
    const t = Date.parse(f.slice(6, -8).replace(/T(\d\d)-(\d\d)-(\d\d)-(\d+)Z/, 'T$1:$2:$3.$4Z'));
    // one a day (the newest of it), none older than KEEP_DAYS
    const next = snaps[i + 1];
    if (!(now - t < KEEP_DAYS * 86400e3) || (next && next.slice(0, 16) === f.slice(0, 16))) fs.rmSync(path.join(to, f), { force: true });
  });
  writeDurable(infoFile, Buffer.from(JSON.stringify({ storeId, accounts, at: now, gone })));
  return { accounts, files, removed, failed };
}

module.exports = { copyStore, KEEP_DAYS };

if (require.main === module) {
  process.umask(0o077);
  if (!process.env.VEYVO_DATA || !process.env.VEYVO_COPY) { console.error('VEYVO_DATA and VEYVO_COPY are required'); process.exit(2); }
  try {
    const r = copyStore(process.env.VEYVO_DATA, process.env.VEYVO_COPY, { force: process.argv.includes('--force') });
    console.log('copy done: ' + r.files + ' new files, ' + r.removed + ' removed' + (r.failed ? ', ' + r.failed + ' MISSING OR DAMAGED' : ''));
    if (r.failed) process.exitCode = 1;
  } catch (e) { console.error('copy failed: ' + e.message); process.exitCode = 1; }
}
