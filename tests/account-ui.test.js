// VEYVO 0.7 account, the app's side (src/ui/account.js): the sync engine without a DOM (a fake server, fake time and
// the real VeyvoStore), its texts and the server address. The screens: tests/ui-account.cjs. Crypto and the real
// server: tests/account.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomBytes } = require('node:crypto');

const SRC = path.join(__dirname, '..', 'src');
globalThis.VeyvoFormat = require('../src/core/format.js');
globalThis.VeyvoI18n = require('../src/core/i18n.js');
globalThis.VeyvoRuns = require('../src/core/runs-model.js');
globalThis.VeyvoStore = require('../src/core/store.js');
globalThis.VeyvoWorkouts = require('../src/core/workouts.js');
globalThis.VeyvoFitness = require('../src/core/fitness.js');
globalThis.VeyvoPlanner = require('../src/core/planner.js');
globalThis.VeyvoTraining = require('../src/training-context.js');
globalThis.VeyvoPlatform = require('../src/platform.js');
globalThis.VeyvoAccount = require('../src/core/account.js');
for (const file of ['dom.js', 'icons.js', 'motion.js', 'charts.js', 'app.js', 'settings.js', 'account.js', 'onboarding.js']) require(path.join(SRC, 'ui', file));
const A = globalThis.VeyvoAccount, Store = globalThis.VeyvoStore, I18n = globalThis.VeyvoI18n, UI = globalThis.VeyvoUI;
const U = UI.account;

const EMAIL = 'runner@example.com';
const key = n => Buffer.alloc(32, n).toString('base64');
const token = n => String.fromCharCode(65 + n).repeat(43);
const sha = text => createHash('sha256').update(text).digest('hex');
const err = (code, extra) => Object.assign(new Error(code), { code }, extra);
const run = (id, date, km) => ({ id: 'm-' + id, source: 'manual', date, startTime: null, type: 'run', distance: km, movingSeconds: km * 300, effort: 5, note: '' });
function stateWith(...runs) { const s = Store.DEFAULT_STATE(); s.runHistory = runs; s.profile.onboarded = true; return s; }
const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); await new Promise(r => setImmediate(r)); for (let i = 0; i < 40; i++) await Promise.resolve(); };

/** A server that keeps texts: the same answers as VeyvoAccount's client gives, without crypto. */
function fakeServer() {
  const s = { revision: 0, blobs: new Map(), calls: [], fail: null, gone: false, email: EMAIL, sessions: new Set() };
  const step = async (name, session) => {
    s.calls.push(name);
    if (s.gate) await s.gate;
    if (s.fail) { const f = typeof s.fail === 'function' ? s.fail(name) : s.fail; if (f) throw f; }
    if (session && !s.sessions.has(session.token)) throw err('signed_out');
  };
  let n = 0;
  const sign = () => { const t = token(n++); s.sessions.add(t); return { email: EMAIL, token: t, key: key(7) }; };
  s.rows = new Map();
  let clock = 1700000000000;
  s.put = (text, o) => { s.revision += 1; s.blobs.set(s.revision, text); s.rows.set(s.revision, Object.assign({ id: null, parents: [], gone: [], at: clock += 1000 }, o)); return s.revision; };
  s.client = {
    supported: true,
    register: async () => { await step('register'); return { session: sign(), recoveryCode: 'ABCD-' + 'EFGH-'.repeat(6) + 'WXYZ', revision: 0 }; },
    login: async () => { await step('login'); return { session: sign(), revision: s.revision }; },
    recover: async () => { await step('recover'); return { session: sign(), recoveryCode: 'X', revision: s.revision }; },
    account: async session => { await step('account', session); return { email: EMAIL, revision: s.revision, backups: [...s.blobs].map(([revision, text]) => ({ revision, createdAt: s.rows.get(revision).at, bytes: text.length })), devices: [] }; },
    upload: async (session, text, o) => {
      await step('upload', session);
      if (o.baseRevision !== s.revision) throw s.revision < o.baseRevision ? err('rolled_back') : err('conflict', { revision: s.revision });
      const revision = s.put(text, { id: o.id, parents: o.parents, gone: o.gone });
      if (s.lose) { s.lose = false; throw err('offline'); }
      return { revision };
    },
    download: async (session, revision, o) => {
      await step('download', session);
      const r = revision === undefined ? s.revision : revision;
      if (revision === undefined && o && o.minRevision > s.revision) throw err('rolled_back');
      if (!s.blobs.has(r)) throw err(r ? 'backup_missing' : 'no_backup');
      return { text: s.blobs.get(r), revision: r, createdAt: 1700000000000, device: 'iPhone', appVersion: '0.7.0', id: s.rows.get(r).id, parents: s.rows.get(r).parents, gone: s.rows.get(r).gone };
    },
    logout: async session => { await step('logout'); s.sessions.delete(session.token); },
    logoutOthers: async session => step('logoutOthers', session),
    changePassword: async session => step('password', session),
    newRecoveryCode: async session => { await step('code', session); return 'NEW'; },
    remove: async session => { await step('remove', session); s.sessions.clear(); s.gone = true; }
  };
  return s;
}

/** A phone: its own storage, secrets, state and clock around one engine. */
function phone(server, state) {
  const p = { state: state || stateWith(), nutrition: null, storage: new Map(), secrets: new Map(), time: Date.parse('2026-12-01T08:00:00Z'), timers: [], events: [], merges: 0, bases: [], mergeError: null, secretFails: false, removeFails: false };
  const deps = {
    client: server.client,
    secrets: {
      get: async n => p.secrets.get(n) || null,
      set: async (n, v) => { if (p.secretFails) throw err('encryption_unavailable'); p.secrets.set(n, v); },
      remove: async n => { if (p.removeFails) throw err('write_failed'); p.secrets.delete(n); }
    },
    storage: { get: k => (p.storage.has(k) ? p.storage.get(k) : null), set: (k, v) => p.storage.set(k, v) },
    state: () => p.state, version: async () => '0.7.0',
    exportText: v => Store.exportBackup(p.state, p.nutrition, { appVersion: v, exportedAt: new Date(p.time), legacy: p.extra ? JSON.stringify({ chatHistory: [p.extra] }) : undefined }),
    parse: text => Store.parseBackup(text),
    merge: async (parsed, base, gone, o) => {
      if (p.onMerge) { p.onMerge(o); if (o.stale()) return { ok: false, error: 'stale' }; }
      if (p.mergeError) return { ok: false, error: p.mergeError };
      p.bases.push(base);
      const r = U.safeMerge({ state: p.state, nutrition: p.nutrition }, parsed, base, { today: '2026-12-01', gone });
      if (JSON.stringify(r.state) === JSON.stringify(Store.migrate(p.state))) return { ok: true };
      p.merges += 1;
      p.before = p.state;
      p.state = r.state;
      p.engine.touch('account-merge');
      return { ok: true, changed: true };
    },
    mergeDigest: text => { const x = Store.parseBackup(text); return Store.mergeDigest(x.state, x.nutrition); },
    newId: () => randomBytes(8).toString('hex'), deletedPain: Store.deletedPain, isDigest: Store.isMergeDigest,
    digest: async text => sha(text), now: () => p.time, random: () => 1,
    later: (fn, ms) => { const x = { fn, at: p.time + ms }; p.timers.push(x); return x; },
    cancel: x => { p.timers = p.timers.filter(y => y !== x); },
    event: type => p.events.push(type)
  };
  if (state && state.look) { delete state.look; p.open = true; deps.mayLook = () => p.open; }
  p.boot = async () => { p.timers = []; p.engine = U.createEngine(deps); await p.engine.start(); await settle(); };
  p.change = fn => { p.state = fn(JSON.parse(JSON.stringify(p.state))); p.engine.touch('edit'); };
  /** The Undo of a restore or a merge, as the toast does it: the engine hears of it first. */
  p.undoTo = state => { p.engine.undone(); p.state = state; p.engine.touch('undo'); };
  p.add = r => p.change(s => { s.runHistory.push(r); return s; });
  /** lets the time pass and runs the timers that are due */
  p.pass = async ms => {
    const end = p.time + ms;
    for (;;) {
      const next = p.timers.slice().sort((a, b) => a.at - b.at)[0];
      if (!next || next.at > end) break;
      p.time = Math.max(p.time, next.at);
      p.timers = p.timers.filter(x => x !== next);
      next.fn();
      await settle();
    }
    p.time = end;
    await settle();
  };
  p.meta = () => JSON.parse(p.storage.get(U.META_KEY));
  p.uploads = () => server.calls.filter(c => c === 'upload').length;
  p.runs = () => p.state.runHistory.map(r => r.id);
  return p;
}
const runsOf = text => Store.parseBackup(text).state.runHistory.map(r => r.id);
const register = p => p.engine.register({ email: EMAIL, password: 'modrá tramvaj 42', adult: true, healthConsent: true });
const login = p => p.engine.login({ email: EMAIL, password: 'modrá tramvaj 42' });

test('the account server has one address: VeyvoAccount.SERVER is the host of the platform allowlist', () => {
  const P = globalThis.VeyvoPlatform.util;
  assert.equal(A.SERVER, 'https://' + P.ACCOUNT_HOST);
  for (const channel of P.CHANNELS) assert.ok(P.isAllowedHttpUrl(A.SERVER + '/v1/health', P.httpHostsFor(channel)), channel);
  // nowhere else in the app
  const files = [];
  (function walk(d) { for (const f of fs.readdirSync(d, { withFileTypes: true })) f.isDirectory() ? walk(path.join(d, f.name)) : files.push(path.join(d, f.name)); })(SRC);
  const named = files.filter(f => /\.(js|html|css)$/.test(f) && /api\.veyvo\.app/.test(fs.readFileSync(f, 'utf8'))).map(f => path.relative(SRC, f).split(path.sep).join('/')).sort();
  assert.deepEqual(named, ['core/account.js', 'platform.js']);
});

test('a new account backs up at once, then ten seconds after the last change, and only when something changed', async () => {
  const s = fakeServer(), p = phone(s, stateWith(run(1, '2026-11-24', 5)));
  await p.boot();
  assert.deepEqual([p.engine.status().state, p.engine.status().signedIn], ['off', false]);
  const r = await register(p);
  assert.match(r.recoveryCode, /WXYZ$/);
  await settle();
  assert.deepEqual([s.revision, p.uploads(), p.engine.status().state, p.engine.status().email], [1, 1, 'saved', EMAIL]);
  p.add(run(2, '2026-11-26', 6));
  assert.equal(p.engine.status().state, 'waiting');
  await p.pass(9e3);
  assert.equal(p.uploads(), 1, 'not yet');
  await p.pass(2e3);
  assert.deepEqual([p.uploads(), s.revision, p.engine.status().state], [2, 2, 'saved']);
  assert.deepEqual(runsOf(s.blobs.get(2)), ['m-1', 'm-2']);
  // bookkeeping of the connections and the clock are not a change
  p.change(x => { x.strava.lastSync = '2026-12-01T09:00:00Z'; x.ui.lastSeenVersion = '0.7.0'; return x; });
  await p.pass(10 * 60e3);
  assert.equal(p.uploads(), 2);
  assert.equal(p.engine.status().state, 'saved');
  // many changes in a row: at most a minute later
  for (let i = 0; i < 8; i++) { p.add(run(10 + i, '2026-11-' + (10 + i), 3)); await p.pass(8e3); }
  assert.equal(p.uploads(), 3);
  // leaving the app sends what is waiting; nutrition has no state event and is found here too
  p.nutrition = JSON.stringify({ note: 'banán' });
  p.engine.hide();
  await settle();
  assert.equal(p.uploads(), 4);
});

test('one upload at a time; a change during it is sent later', async () => {
  const s = fakeServer(), p = phone(s, stateWith(run(1, '2026-11-24', 5)));
  await p.boot();
  await register(p); await settle();
  let open;
  s.gate = new Promise(r => { open = r; });
  p.add(run(2, '2026-11-25', 5));
  const a = p.engine.sync({ manual: true }), b = p.engine.sync({ manual: true });
  assert.equal(a, b);
  await settle();
  assert.equal(p.engine.status().state, 'saving');
  p.add(run(3, '2026-11-26', 5));
  s.gate = null; open();
  await a; await settle();
  assert.deepEqual(runsOf(s.blobs.get(2)), ['m-1', 'm-2']);
  assert.equal(p.engine.status().state, 'waiting');
  await p.pass(61e3);
  assert.deepEqual(runsOf(s.blobs.get(3)), ['m-1', 'm-2', 'm-3']);
  assert.equal(p.uploads(), 3);
});

test('the server sleeps: the backup waits, is retried more and more rarely and on return, and then goes out', async () => {
  const s = fakeServer(), p = phone(s, stateWith(run(1, '2026-11-24', 5)));
  await p.boot();
  await register(p); await settle();
  s.fail = err('offline');
  p.add(run(2, '2026-11-25', 5));
  await p.pass(10e3);
  assert.deepEqual([p.engine.status().state, p.engine.status().error, p.engine.status().dirty], ['offline', 'offline', true]);
  const at = [];
  for (let i = 0; i < 8; i++) { const next = p.engine.status().nextTry; at.push((next - p.time) / 60e3); await p.pass(next - p.time); }
  assert.deepEqual(at, [1, 2, 4, 8, 16, 30, 30, 30]);
  // the account is asked before anything big is sent
  const asked = () => s.calls.filter(c => c === 'account').length;
  const tries = asked();
  p.add(run(3, '2026-11-26', 5)); p.engine.hide(); p.engine.resume();
  await settle();
  assert.equal(asked(), tries, 'a change or a glance does not hammer a sleeping server');
  await p.pass(20e3); p.engine.resume(); await settle();
  assert.equal(asked(), tries + 1, 'coming back asks again');
  // restarted in the night: still waiting; in the morning it goes out
  await p.boot();
  assert.deepEqual([p.engine.status().signedIn, p.engine.status().dirty], [true, true]);
  s.fail = null;
  await p.pass(5e3);
  assert.deepEqual([p.engine.status().state, runsOf(s.blobs.get(2))], ['saved', ['m-1', 'm-2', 'm-3']]);
});

test('busy and too many requests wait as long as the server asks', async () => {
  for (const code of ['busy', 'too_many']) {
    const s = fakeServer(), p = phone(s, stateWith(run(1, '2026-11-24', 5)));
    await p.boot();
    s.fail = n => (n === 'upload' ? err(code, { retryAfter: 600 }) : null);
    await register(p); await settle();
    assert.equal(p.engine.status().nextTry - p.time, 750e3, code + ': as long as asked, plus up to a quarter at random');
    assert.equal(p.engine.status().state, code === 'busy' ? 'waiting' : 'error');
    await p.pass(30e3); p.engine.resume(); await settle();
    assert.equal(p.uploads(), 1);
    s.fail = null;
    await p.pass(750e3);
    assert.equal(p.engine.status().state, 'saved');
  }
});

test('signing in on a device never uploads before the runner decided about the backup on the server', async () => {
  const s = fakeServer(), old = phone(s, stateWith(run(1, '2026-11-24', 5), run(2, '2026-11-25', 6)));
  await old.boot(); await register(old); await settle();
  const p = phone(s, stateWith(run(9, '2026-11-30', 3)));
  await p.boot(); await login(p); await settle();
  assert.deepEqual([p.engine.status().state, p.engine.status().hold], ['hold', 'new']);
  p.add(run(10, '2026-12-01', 4));
  p.engine.hide(); p.engine.resume();
  assert.deepEqual(await p.engine.sync({ manual: true }), { ok: false, code: 'undecided' });
  await p.pass(3600e3);
  await p.boot(); await p.pass(3600e3);
  assert.deepEqual([p.uploads(), s.revision, p.engine.status().state], [1, 1, 'hold'], 'also not after a restart');

  // the decision: merged
  const b = await p.engine.download();
  p.state = Store.applyBackup(p.state, Store.parseBackup(b.text), { mode: 'merge' }).state;
  await p.engine.decide('merge', b.revision, b.createdAt); await settle();
  assert.deepEqual([s.revision, runsOf(s.blobs.get(2)).sort(), p.engine.status().state], [2, ['m-1', 'm-10', 'm-2', 'm-9'], 'saved']);

  // restored on an empty device: exactly the backup, nothing to send
  const q = phone(s);
  await q.boot(); await login(q); await settle();
  const c = await q.engine.download();
  q.state = Store.applyBackup(q.state, Store.parseBackup(c.text), { mode: 'replace' }).state;
  await q.engine.decide('restored', c.revision, c.createdAt); await settle();
  q.engine.touch(); await q.pass(3600e3);
  assert.deepEqual([s.revision, q.engine.status().state], [2, 'saved']);

  // kept: this device's data as a new version
  const k = phone(s, stateWith(run(50, '2026-12-01', 4)));
  await k.boot(); await login(k); await settle();
  await k.engine.decide('keep', s.revision); await settle();
  assert.deepEqual([s.revision, runsOf(s.blobs.get(3)), runsOf(s.blobs.get(2)).length], [3, ['m-50'], 4]);
});

test('an empty device never becomes a backup; a wiped one never overwrites it', async () => {
  const s = fakeServer(), p = phone(s);
  await p.boot(); await register(p); await settle();
  assert.deepEqual([p.uploads(), p.engine.status().state], [0, 'empty'], 'nothing to back up yet');
  p.add(run(1, '2026-11-24', 5));
  await p.pass(61e3);
  assert.equal(s.revision, 1);
  const full = p.state;
  // Smazat všechna data
  p.change(() => stateWith());
  assert.deepEqual([p.engine.status().state, p.engine.status().hold], ['hold', 'empty']);
  p.engine.hide(); await p.pass(3600e3);
  p.add(run(2, '2026-12-01', 3)); await settle();
  assert.equal(p.events.filter(e => e === 'hold').length, 1, 'the runner is asked');
  await p.pass(3600e3); await p.boot(); await p.pass(3600e3);
  assert.deepEqual([p.uploads(), s.revision, p.engine.status().hold], [1, 1, 'empty'], 'a new run after the wipe changes nothing on the server');
  // Undo of the wipe: the same data as the last backup needs no question
  p.state = full; p.engine.touch(); await settle();
  assert.deepEqual([p.engine.status().state, p.engine.status().hold], ['saved', null]);
  p.add(run(3, '2026-12-01', 3)); await p.pass(61e3);
  assert.equal(s.revision, 2);
  // data lost while the app was closed (cleared or damaged storage of the journal)
  p.state = stateWith();
  await p.boot(); await p.pass(3600e3);
  assert.deepEqual([s.revision, p.engine.status().hold], [2, 'empty']);
});

test('a session without its bookkeeping (cleared storage) asks the server before anything else', async () => {
  const s = fakeServer(), p = phone(s, stateWith(run(1, '2026-11-24', 5)));
  await p.boot(); await register(p); await settle();
  p.storage.clear();
  p.state = stateWith(run(5, '2026-12-01', 3));
  await p.boot();
  assert.deepEqual([p.engine.status().state, p.engine.status().revision, p.uploads()], ['hold', 1, 1]);
  assert.ok(p.events.includes('hold'));
  // another account's bookkeeping does not count either
  p.storage.set(U.META_KEY, JSON.stringify({ v: 1, tag: 'a'.repeat(16), revision: 9, hold: null, at: null, hash: 'b'.repeat(64), dirty: true, error: null }));
  await p.boot();
  assert.deepEqual([p.engine.status().hold, p.engine.status().revision], ['new', 1]);
  for (const junk of ['', 'null', '[]', '{"v":2}', '{']) assert.equal(U.readMeta(junk), null, junk);
  assert.deepEqual(U.readMeta('{"v":1,"revision":-3,"hold":"x","at":"nope","hash":"zz","dirty":1,"error":"<b>"}'), { v: 1, tag: null, revision: 0, seen: 0, id: null, mark: null, pending: [], before: [], undone: false, hold: null, at: null, hash: null, dirty: false, force: false, out: false, error: null });
});

test('two devices: the other one\'s backup is merged before the upload, nothing is lost', async () => {
  const s = fakeServer(), a = phone(s, stateWith(run(1, '2026-11-24', 5))), b = phone(s);
  await a.boot(); await register(a); await settle();
  await b.boot(); await login(b); await settle();
  const got = await b.engine.download();
  b.state = Store.applyBackup(b.state, Store.parseBackup(got.text), { mode: 'replace' }).state;
  await b.engine.decide('restored', got.revision, got.createdAt);
  a.add(run(2, '2026-11-25', 5)); await a.pass(61e3);
  b.add(run(3, '2026-11-26', 5)); await b.pass(61e3);
  assert.deepEqual([b.merges, b.runs().sort(), s.revision], [1, ['m-1', 'm-2', 'm-3'], 3]);
  assert.deepEqual(runsOf(s.blobs.get(3)).sort(), ['m-1', 'm-2', 'm-3']);
  assert.equal(b.engine.status().state, 'saved');
  await b.pass(3600e3);
  assert.equal(s.revision, 3, 'no ping-pong');
  // somebody writes every time: three merges, then it waits
  const real = s.client.upload;
  s.client.upload = async (session, text, o) => { const top = s.rows.get(s.revision); s.put(s.blobs.get(s.revision), { id: randomBytes(8).toString('hex'), parents: [top.id, ...top.parents] }); return real(session, text, o); };
  b.add(run(4, '2026-11-27', 5)); const before = b.bases.length; await b.pass(61e3);
  assert.deepEqual([b.bases.length - before, b.engine.status().error], [3, 'conflict']);
  s.client.upload = real;
  await b.pass(120e3);
  assert.equal(b.engine.status().state, 'saved');
});

test('a backup this app cannot use stops everything and overwrites nothing', async () => {
  const cases = [
    ['newer', s => { s.blobs.set(s.revision, JSON.stringify({ app: 'VEYVO', kind: 'backup', schemaVersion: 99, state: {} })); }],
    ['newer', s => { const d = s.client.download; s.client.download = async (...x) => { await d(...x); throw err('newer'); }; }],
    ['damaged', s => { s.blobs.set(s.revision, '{"app":"VEYVO"'); }],
    ['damaged', s => { const d = s.client.download; s.client.download = async (...x) => { await d(...x); throw err('damaged'); }; }],
    ['backup_missing', s => { s.blobs.delete(s.revision); }],
    ['rolled_back', s => { s.revision = 0; s.blobs.clear(); }]
  ];
  for (const [code, spoil] of cases) {
    const s = fakeServer(), p = phone(s, stateWith(run(1, '2026-11-24', 5)));
    await p.boot(); await register(p); await settle();
    s.put(s.blobs.get(1));
    spoil(s);
    const revision = s.revision;
    p.add(run(2, '2026-11-25', 5)); await p.pass(61e3);
    assert.deepEqual([p.engine.status().state, p.engine.status().error, p.merges], ['error', code, 0], code);
    const calls = s.calls.length;
    p.add(run(3, '2026-11-26', 5)); p.engine.hide(); p.engine.resume(); await p.pass(24 * 3600e3);
    assert.equal(s.calls.length, calls, code + ': no more tries on its own');
    assert.equal(s.revision, revision, code);
    assert.deepEqual(p.runs(), ['m-1', 'm-2', 'm-3'], code + ': the data here stays');
    assert.ok(I18n.has('account.error.' + code));
    // only the runner goes on
    await p.engine.decide('keep', s.revision, undefined, { reset: code === 'rolled_back' }); await settle();
    assert.deepEqual([p.engine.status().state, runsOf(s.blobs.get(s.revision))], ['saved', ['m-1', 'm-2', 'm-3']], code);
  }
  for (const [error, code] of [['safety_failed', 'safety_failed'], ['x', 'merge_failed']]) {
    const s = fakeServer(), p = phone(s, stateWith(run(1, '2026-11-24', 5)));
    await p.boot(); await register(p); await settle();
    s.put(s.blobs.get(1), { id: 'ab'.repeat(8), parents: [s.rows.get(1).id] }); p.mergeError = error;
    p.add(run(2, '2026-11-25', 5)); await p.pass(61e3);
    assert.deepEqual([p.engine.status().error, s.revision], [code, 2]);
  }
});

test('a server that forgot a backup is noticed: at "Zálohovat teď", at sign-in and for the newest version', async () => {
  const s = fakeServer(), p = phone(s, stateWith(run(1, '2026-11-24', 5)));
  await p.boot(); await register(p); await settle();
  p.add(run(2, '2026-11-25', 5)); await p.pass(61e3);
  s.revision = 1; s.blobs.delete(2);
  assert.deepEqual(await p.engine.sync({ manual: true }), { ok: false, code: 'rolled_back', retryAfter: undefined });
  await p.engine.signOut(); await settle();
  assert.equal(p.meta().seen, 2, 'what was seen survives a sign-out (it is not a secret)');
  await login(p); await settle();
  await assert.rejects(p.engine.download(), e => e.code === 'rolled_back');
  assert.equal((await p.engine.download(1)).revision, 1, 'the runner may choose an older version');
  s.revision = 0; s.blobs.clear();
  await p.engine.signOut(); await login(p); await settle();
  assert.deepEqual([p.engine.status().state, s.revision], ['hold', 0], 'an account that lost everything is not a new account');
});

test('signed out by the server: the token goes, the data stays; the same account signs in without a question', async () => {
  const s = fakeServer(), p = phone(s, stateWith(run(1, '2026-11-24', 5)));
  await p.boot(); await register(p); await settle();
  s.sessions.clear();
  p.add(run(2, '2026-11-25', 5)); await p.pass(61e3);
  assert.deepEqual([p.engine.status().state, p.secrets.size, p.runs().length], ['signedOut', 0, 2]);
  assert.ok(p.events.includes('signed_out'));
  await p.boot();
  assert.equal(p.engine.status().state, 'signedOut', 'also after a restart');
  await login(p); await settle();
  assert.deepEqual([p.engine.status().state, s.revision, runsOf(s.blobs.get(2))], ['saved', 2, ['m-1', 'm-2']]);
  // an account call finds it out too
  s.sessions.clear();
  await assert.rejects(p.engine.account(), e => e.code === 'signed_out');
  assert.equal(p.engine.status().signedIn, false);
});

test('sign out and delete the account leave the device alone', async () => {
  const s = fakeServer(), p = phone(s, stateWith(run(1, '2026-11-24', 5)));
  await p.boot(); await register(p); await settle();
  s.fail = err('offline');
  await p.engine.signOut();
  assert.deepEqual([p.engine.status().state, p.secrets.size, p.runs().length], ['off', 0, 1], 'works while the server sleeps');
  p.add(run(2, '2026-11-25', 5)); await p.pass(3600e3);
  s.fail = null;
  await login(p); await settle();
  assert.equal(p.engine.status().hold, 'new', 'signing in again asks');
  s.fail = err('wrong_password');
  await assert.rejects(p.engine.remove({ password: 'x' }), e => e.code === 'wrong_password');
  assert.equal(p.engine.status().signedIn, true);
  s.fail = null;
  await p.engine.remove({ password: 'ok' });
  assert.deepEqual([p.engine.status().state, p.secrets.size, p.runs().length, s.gone, p.meta().tag], ['off', 0, 2, true, null]);
});

test('signing out during an upload: the late answer changes nothing', async () => {
  const s = fakeServer(), p = phone(s, stateWith(run(1, '2026-11-24', 5)));
  await p.boot(); await register(p); await settle();
  let open;
  s.gate = new Promise(r => { open = r; });
  p.add(run(2, '2026-11-25', 5));
  const going = p.engine.sync({ manual: true });
  await settle();
  s.gate = null;
  await p.engine.signOut();
  open(); await going; await settle(); await p.pass(3600e3);
  assert.deepEqual([p.engine.status().state, p.meta().revision, p.meta().hash, p.timers.length], ['off', 0, null, 0]);
});

test('a device that cannot keep the sign-in still works until it is closed', async () => {
  const s = fakeServer(), p = phone(s, stateWith(run(1, '2026-11-24', 5)));
  p.secretFails = true;
  await p.boot(); await register(p); await settle();
  assert.deepEqual([p.engine.status().stored, p.engine.status().state, s.revision], [false, 'saved', 1]);
  await p.boot();
  assert.equal(p.engine.status().signedIn, false);
  // a stored text that is no session is ignored
  p.secrets.set(U.SECRET, '{"v":1,"email":"x"}');
  await p.boot();
  assert.equal(p.engine.status().signedIn, false);
});

test('no secret reaches the bookkeeping, the backup or the status', async () => {
  const s = fakeServer(), p = phone(s, stateWith(run(1, '2026-11-24', 5)));
  await p.boot(); await register(p); await settle();
  p.add(run(2, '2026-11-25', 5)); await p.pass(61e3);
  const seen = JSON.stringify([...p.storage]) + JSON.stringify(p.engine.status()) + JSON.stringify([...s.blobs]) + JSON.stringify(p.state);
  for (const secret of [key(7), token(0), 'modrá tramvaj 42', 'WXYZ']) assert.equal(seen.includes(secret), false);
  assert.deepEqual([...p.storage.keys()].sort(), [U.BASE_KEY, U.META_KEY]);
  assert.equal([...p.storage.values()].join().includes(EMAIL), false, 'not even the email');
  assert.deepEqual([...p.secrets.keys()], ['veyvo-account']);
});

test('without WebCrypto or the app\'s http the account is off and says so', async () => {
  const p = phone({ client: A.create({ http: async () => ({}), crypto: {} }) });
  await p.boot();
  assert.deepEqual([p.engine.supported, p.engine.status().state], [false, 'off']);
  p.engine.touch(); p.engine.hide(); p.engine.resume();
  assert.equal(p.timers.length, 0);
  assert.equal(UI.account.supported, false, 'this Node page has no native http');
  assert.ok(I18n.t('account.unsupported', null, 'cs').length > 20);
});

test('device names, empty data and what counts as a change', () => {
  assert.equal(U.deviceName('android', 'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/UQ1A; wv) AppleWebKit'), 'Pixel 8');
  assert.equal(U.deviceName('android', 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit'), 'Android');
  assert.equal(U.deviceName('android', ''), 'Android');
  assert.equal(U.deviceName('ios', 'x'), 'iPhone');
  assert.equal(U.deviceName('desktop', 'Windows NT 10.0'), 'Windows');
  assert.equal(U.isEmptyState(Store.DEFAULT_STATE()), true);
  for (const fill of [s => s.runHistory.push(run(1, '2026-11-24', 5)), s => s.recoveryLogs.push({ date: '2026-11-24' }), s => { s.training.plan = {}; }]) { const s = Store.DEFAULT_STATE(); fill(s); assert.equal(U.isEmptyState(s), false); }
  const text = (s, o) => Store.exportBackup(s, null, Object.assign({ appVersion: '0.7.0', exportedAt: new Date(0) }, o));
  const s = stateWith(run(1, '2026-11-24', 5)), t2 = JSON.parse(JSON.stringify(s));
  t2.health.lastImport = '2026-12-01T00:00:00Z'; t2.intervals.lastError = 'x';
  assert.equal(U.fingerprint(text(s)), U.fingerprint(text(t2, { appVersion: '0.8.0', exportedAt: new Date(5e12) })));
  t2.runHistory[0].note = 'bolí koleno';
  assert.notEqual(U.fingerprint(text(s)), U.fingerprint(text(t2)));
});

// ---------------------------------------------------------------- the review's data-loss paths (0.7.0, second round)

const firstBackup = async (...runs) => { const s = fakeServer(), p = phone(s, stateWith(...runs)); await p.boot(); await register(p); await settle(); return { s, p }; };
const restoreInto = async p => { const b = await p.engine.download(); p.state = Store.applyBackup(p.state, Store.parseBackup(b.text), { mode: 'replace' }).state; p.engine.touch('backup-replace'); await p.engine.decide('restored', b.revision, b.createdAt, { backup: b }); await settle(); };
const second = async s => { const q = phone(s); await q.boot(); await login(q); await settle(); await restoreInto(q); return q; };
const merged = p => p.merges;

test('M1: emptied while the server had signed it out: signing in asks and overwrites nothing', async () => {
  const { s, p } = await firstBackup(run(1, '2026-11-01', 5), run(2, '2026-11-02', 6));
  s.sessions.clear();
  p.add(run(3, '2026-11-20', 3)); await p.pass(61e3);
  assert.equal(p.engine.status().state, 'signedOut');
  p.change(() => stateWith());
  assert.equal(p.meta().hold, 'empty', 'noticed without a session');
  const trace = JSON.parse(p.storage.get(U.BASE_KEY));
  assert.deepEqual([trace.digest, trace.pending, trace.gone, trace.id], [null, [], [], s.rows.get(1).id], 'a wipe leaves no trace of the runs, only the ids of the backups');
  await p.boot();
  p.add(run(9, '2026-11-30', 1)); await settle();
  await login(p); await p.pass(3600e3);
  assert.deepEqual([p.engine.status().hold, s.revision, runsOf(s.blobs.get(1)).length], ['new', 1, 2]);
  // data lost while the app was closed and nobody signed in
  const x = await firstBackup(run(1, '2026-11-01', 5));
  x.s.sessions.clear(); x.p.add(run(2, '2026-11-20', 3)); await x.p.pass(61e3);
  x.p.state = stateWith(); await x.p.boot();
  assert.equal(x.p.meta().hold, 'empty');
});

test('M2: a phone whose storage came back from a system backup asks when the server is newer', async () => {
  const { s, p } = await firstBackup(run(1, '2026-11-01', 5), run(2, '2026-11-02', 6));
  const state = p.state, storage = new Map(p.storage);
  p.change(x => { x.runHistory = x.runHistory.slice(1); x.runHistory.push(run(3, '2026-11-29', 10)); return x; });
  await p.pass(61e3);
  const n = phone(s, state);
  n.storage = storage;
  await n.boot();
  assert.equal(n.engine.status().state, 'signedOut', 'the sign-in did not travel');
  await login(n); await n.pass(86400e3);
  assert.deepEqual([n.engine.status().hold, s.revision, n.uploads()], ['new', 2, 2]);
  // the server has nothing newer: it goes on without a question
  s.sessions.clear();
  const same = new Map(p.storage); p.secrets.clear();
  await p.boot(); await login(p); await settle();
  assert.deepEqual([p.engine.status().state, p.engine.status().hold], ['saved', null]);
  assert.ok(same.size);
});

test('M3: the Undo of a restore or a merge asks again, also after a restart, and uploads nothing', async () => {
  for (const how of ['restored', 'merge']) {
    const { s, p: old } = await firstBackup(run(1, '2026-10-01', 5), run(2, '2026-10-02', 6), run(3, '2026-10-03', 7));
    assert.ok(old);
    const p = phone(s, stateWith(run(9, '2026-11-28', 4)));
    await p.boot(); await login(p); await settle();
    const prev = p.state, b = await p.engine.download();
    p.state = Store.applyBackup(p.state, Store.parseBackup(b.text), { mode: how === 'merge' ? 'merge' : 'replace' }).state;
    p.engine.touch('backup-' + how);
    await p.engine.decide(how, b.revision, b.createdAt, { backup: b }); await settle();
    const after = s.revision;
    assert.equal(p.engine.status().state, 'saved');
    p.undoTo(prev); await settle();
    assert.deepEqual([p.engine.status().hold, p.engine.status().state], ['new', 'hold'], how);
    p.engine.hide(); await p.pass(3600e3); await p.boot(); await p.pass(3600e3);
    p.add(run(10, '2026-11-29', 4)); await p.pass(3600e3);
    assert.deepEqual([s.revision, p.engine.status().hold], [after, 'new'], how + ': nothing is uploaded before a new decision');
    // killed right after the Undo: the next start asks
    const q = phone(s, prev);
    await q.boot(); await login(q); await settle();
    const c = await q.engine.download();
    q.state = Store.applyBackup(q.state, Store.parseBackup(c.text), { mode: 'replace' }).state; q.engine.touch('backup-replace');
    await q.engine.decide('restored', c.revision, c.createdAt, { backup: c }); await settle();
    q.state = prev; q.engine.touch('undo');
    await q.boot(); await q.pass(3600e3);
    assert.deepEqual([s.revision, q.engine.status().hold], [after, 'new']);
    // an Undo that is quicker than the decision
    const z = phone(s, prev);
    await z.boot(); await login(z); await settle();
    const d = await z.engine.download();
    z.state = Store.applyBackup(z.state, Store.parseBackup(d.text), { mode: 'replace' }).state; z.engine.touch('backup-replace');
    const deciding = z.engine.decide('restored', d.revision, d.createdAt, { backup: d });
    z.undoTo(prev);
    await deciding; await z.pass(3600e3);
    assert.deepEqual([s.revision, z.engine.status().hold], [after, 'new']);
  }
  // keeping this device's data is a decision, not an Undo
  const { s } = await firstBackup(run(1, '2026-10-01', 5));
  const k = phone(s, stateWith(run(9, '2026-11-28', 4)));
  await k.boot(); await login(k); await settle();
  await k.engine.decide('keep', s.revision); await settle();
  assert.deepEqual([s.revision, k.engine.status().state], [2, 'saved']);
});

test('M3: the Undo of an automatic merge asks again; deleting the merged run by hand does not', async () => {
  const { s, p: a } = await firstBackup(run(1, '2026-11-01', 5)), b = await second(s);
  a.add(run(2, '2026-11-02', 6)); await a.pass(61e3);
  b.change(x => { x.profile.name = 'B'; return x; }); await b.pass(61e3);
  assert.deepEqual(b.runs(), ['m-1', 'm-2']);
  b.change(x => { x.runHistory = x.runHistory.filter(r => r.id !== 'm-2'); return x; });
  await b.pass(61e3);
  assert.deepEqual([b.engine.status().state, runsOf(s.blobs.get(s.revision))], ['saved', ['m-1']], 'a deletion is a deletion');
  a.change(x => { x.profile.name = 'A'; return x; }); await a.pass(61e3);
  assert.deepEqual(a.runs(), ['m-1']);
  a.add(run(4, '2026-11-04', 6)); await a.pass(61e3);
  b.add(run(5, '2026-11-05', 6)); await b.pass(61e3);
  const rev = s.revision;
  b.undoTo(b.before); await b.pass(3600e3);
  assert.deepEqual([b.engine.status().hold, s.revision], ['new', rev]);
});

test('R1: the Undo itself tells the engine: also with older data in the backup, changed nutrition and an edit during a merge', async () => {
  // an Undo whose data does not look like before (a note typed meanwhile, data of an old version that came along)
  for (const how of ['restored', 'merge']) {
    const { s } = await firstBackup(run(1, '2026-10-01', 5), run(2, '2026-10-02', 6));
    const p = phone(s, stateWith(run(9, '2026-11-28', 4)));
    await p.boot(); await login(p); await settle();
    const prev = p.state, b = await p.engine.download();
    p.state = Store.applyBackup(p.state, Store.parseBackup(b.text), { mode: how === 'merge' ? 'merge' : 'replace' }).state; p.engine.touch('backup-' + how);
    await p.engine.decide(how, b.revision, b.createdAt, { backup: b }); await settle();
    const rev = s.revision;
    p.nutrition = '{"note":"jiné"}';
    p.undoTo(prev); await p.pass(3600e3);
    assert.deepEqual([p.engine.status().hold, s.revision], ['new', rev]);
    await p.boot(); await p.pass(3600e3);
    assert.deepEqual([p.engine.status().hold, s.revision], ['new', rev]);
  }
  // while the upload after the merge is still on its way
  const { s, p: a } = await firstBackup(run(1, '2026-11-01', 5)), b = await second(s);
  a.add(run(2, '2026-11-02', 6)); await a.pass(61e3);
  b.add(run(3, '2026-11-03', 6));
  let open = null;
  const real = s.client.upload;
  s.client.upload = async (...x) => { await new Promise(r => { open = r; }); return real(...x); };
  b.engine.hide(); await settle();
  assert.deepEqual([b.runs(), b.engine.status().state], [['m-1', 'm-2', 'm-3'], 'saving']);
  b.undoTo(b.before); await settle();
  s.client.upload = real; open(); await b.pass(3600e3);
  assert.equal(b.engine.status().hold, 'new');
  assert.ok(runsOf(s.blobs.get(s.revision)).includes('m-2'));
  // nothing to ask about without a backup on the server
  const n = phone(fakeServer(), stateWith(run(1, '2026-11-01', 5)));
  await n.boot(); n.engine.undone();
  assert.equal(n.engine.status().hold, null);
  // signed out meanwhile: the next sign-in asks
  s.sessions.clear(); a.add(run(8, '2026-11-08', 6)); await a.pass(61e3);
  a.engine.undone();
  await login(a); await settle();
  assert.equal(a.engine.status().hold, 'new');
});

test('R2: hundreds of backups behind is still an ancestor; a wipe keeps the history together', async () => {
  const { s, p: a } = await firstBackup(run(1, '2026-11-01', 5), run(2, '2026-11-02', 6)), b = await second(s);
  for (let i = 0; i < 260; i++) { a.change(x => { x.profile.name = 'N' + i; return x; }); a.engine.hide(); await settle(); }
  a.change(x => { x.runHistory = x.runHistory.slice(1); return x; }); await a.pass(61e3);
  // a wipe and its Undo on the first device
  const keep = a.state;
  a.change(() => stateWith()); a.state = keep; a.engine.touch('undo'); await settle();
  assert.equal(a.engine.status().hold, null);
  a.add(run(3, '2026-11-03', 7)); await a.pass(61e3);
  b.add(run(4, '2026-11-04', 7)); await b.pass(61e3);
  assert.deepEqual([b.runs(), b.state.profile.name, b.bases.map(Boolean), b.engine.status().state], [['m-2', 'm-3', 'm-4'], 'N259', [true], 'saved']);
  // the digest of an older form of the data does not count: the content is read again
  const base = JSON.parse(b.storage.get(U.BASE_KEY));
  base.digest.n = 0; b.storage.set(U.BASE_KEY, JSON.stringify(base));
  a.change(x => { x.runHistory = x.runHistory.filter(r => r.id !== 'm-2'); return x; }); await a.pass(61e3);
  b.add(run(5, '2026-11-05', 7)); await b.pass(61e3);
  assert.deepEqual([b.runs().includes('m-2'), b.bases.at(-1).n], [false, Store.MERGE_NORM]);
  // a wipe while a decision is open, and before the first backup
  for (const revision of [0, 1]) {
    const x = await firstBackup(run(1, '2026-11-01', 5));
    if (revision === 0) { x.s.revision = 0; x.s.blobs.clear(); }
    x.p.engine.undone();
    x.p.change(() => stateWith()); await settle();
    const left = JSON.parse(x.p.storage.get(U.BASE_KEY));
    assert.deepEqual([left.digest, left.pending], [null, []]);
  }
});

test('the bookkeeping survives a kill between its two records', async () => {
  const { s, p } = await firstBackup(run(1, '2026-11-01', 5), run(2, '2026-11-02', 6)), q = await second(s);
  // killed after the meta record of an upload was saved, before the base record was
  const set = p.storage.set.bind(p.storage);
  p.add(run(3, '2026-11-03', 7));
  let frozen = null;
  p.storage.set = (k, v) => { if (k === U.META_KEY && JSON.parse(v).revision === 2 && !frozen) { set(k, v); frozen = new Map(p.storage); return p.storage; } return set(k, v); };
  await p.pass(61e3);
  const n = phone(s, p.state); n.storage = frozen; for (const [k, v] of p.secrets) n.secrets.set(k, v);
  await n.boot();
  await q.engine.sync({ manual: true }); q.change(x => { x.runHistory = x.runHistory.filter(r => r.id !== 'm-1'); return x; }); await q.pass(61e3);
  n.add(run(4, '2026-11-04', 7)); await n.pass(61e3);
  assert.deepEqual([n.runs(), n.bases.map(Boolean), n.engine.status().state], [['m-2', 'm-3', 'm-4'], [true], 'saved']);
});

test('a run deleted on one device and edited on another keeps the pain only the deleted version had', async () => {
  const { s, p: a } = await firstBackup(run(1, '2026-11-01', 5), run(2, '2026-11-02', 6)), b = await second(s), c = await second(s);
  b.change(x => { x.runHistory[0].pain = { area: 'knee', level: 7 }; x.runHistory[0].completion = 'stopped'; return x; }); await b.pass(61e3);
  await a.engine.sync({ manual: true });
  c.change(x => { x.runHistory[0].note = 'bez bolesti'; return x; });
  b.change(x => { x.runHistory = x.runHistory.slice(1); return x; }); await b.pass(61e3);
  await c.pass(61e3);
  const one = p => { const r = p.state.runHistory.find(x => x.id === 'm-1'); return r && [r.note, r.pain, r.completion]; };
  assert.deepEqual(one(c), ['bez bolesti', { area: 'knee', level: 7 }, 'stopped']);
  for (const p of [a, b]) { await p.engine.sync({ manual: true }); assert.deepEqual(one(p), one(c)); }
  assert.deepEqual(s.rows.get(s.revision).gone, [], 'it is here again');
});

test('M4: an upload whose answer was lost is recognized: no merge with itself, nothing deleted comes back', async () => {
  const { s, p } = await firstBackup(run(1, '2026-11-20', 5), run(2, '2026-11-22', 7));
  p.add(run(3, '2026-11-25', 9));
  s.lose = true;
  p.engine.hide(); await settle();
  assert.deepEqual([s.revision, p.meta().revision, p.engine.status().error], [2, 1, 'offline']);
  p.change(x => { x.runHistory = x.runHistory.filter(r => r.id !== 'm-2'); return x; });
  await p.pass(3600e3);
  assert.deepEqual([p.runs(), merged(p), runsOf(s.blobs.get(s.revision)), p.engine.status().state], [['m-1', 'm-3'], 0, ['m-1', 'm-3'], 'saved']);
  // E1c: exactly the run of the lost upload is deleted again: the old fingerprint must not mean "saved"
  const x = await firstBackup(run(1, '2026-11-20', 5));
  x.p.add(run(2, '2026-11-25', 9)); x.s.lose = true; x.p.engine.hide(); await settle();
  x.p.change(y => { y.runHistory = y.runHistory.filter(r => r.id !== 'm-2'); return y; });
  await x.p.pass(3600e3);
  assert.deepEqual([runsOf(x.s.blobs.get(x.s.revision)), x.p.engine.status().state], [['m-1'], 'saved']);
  // an upload that arrives late, after the next one was already tried
  const l = await firstBackup(run(1, '2026-11-20', 5));
  l.p.add(run(2, '2026-11-25', 9));
  let late = null;
  const real = l.s.client.upload;
  l.s.client.upload = async (session, text, o) => { late = late || { text, o }; throw err('offline'); };
  l.p.engine.hide(); await settle();
  l.p.change(z => { z.runHistory = z.runHistory.filter(r => r.id !== 'm-2'); z.profile.name = 'P'; return z; });
  await l.p.pass(61e3);
  l.s.client.upload = real;
  l.s.put(late.text, { id: late.o.id, parents: late.o.parents });
  await l.p.pass(3600e3);
  assert.deepEqual([l.p.runs(), runsOf(l.s.blobs.get(l.s.revision)), l.p.engine.status().state], [['m-1'], ['m-1'], 'saved']);
  // lost, restarted, and another device built on it
  const y = await firstBackup(run(1, '2026-11-20', 5)), q = await second(y.s);
  y.p.add(run(2, '2026-11-25', 9)); y.s.lose = true; y.p.engine.hide(); await settle();
  q.add(run(5, '2026-11-26', 4)); await q.pass(61e3);
  y.p.change(z => { z.runHistory = z.runHistory.filter(r => r.id !== 'm-2'); return z; });
  await y.p.boot(); await y.p.pass(3600e3);
  assert.deepEqual([y.p.runs(), runsOf(y.s.blobs.get(y.s.revision))], [['m-1', 'm-5'], ['m-1', 'm-5']]);
  assert.ok(y.p.bases.every(Boolean), 'three-way');
});

test('M5: a device that was away takes the changes of the others instead of overwriting them', async () => {
  const { s, p: a } = await firstBackup(run(1, '2026-11-01', 5), run(2, '2026-11-02', 6)), b = await second(s);
  a.change(x => { x.runHistory[0].distance = 6.1; x.runHistory[0].note = 'opraveno'; x.profile.name = 'Nové'; x.runHistory = x.runHistory.filter(r => r.id !== 'm-2'); return x; });
  await a.pass(61e3);
  const yes = Store.recordScreening(a.state, { answers: [true, false, false, false, false, false, false] }, { today: '2026-11-27' });
  a.state = yes.state; a.engine.touch('edit'); await a.pass(61e3);
  b.add(run(3, '2026-11-29', 3)); await b.pass(61e3);
  const now = Store.parseBackup(s.blobs.get(s.revision)).state;
  assert.deepEqual([now.runHistory.map(r => [r.id, r.distance, r.note]), now.profile.name, now.training.safety.screening.answers[0]], [[['m-1', 6.1, 'opraveno'], ['m-3', 3, '']], 'Nové', true]);
  assert.equal(U.fingerprint(s.blobs.get(s.revision)), U.fingerprint(Store.exportBackup(b.state, null, {})));
  // a manual backup of an unchanged device looks at what is new and sends nothing
  const rev = s.revision;
  assert.equal((await a.engine.sync({ manual: true })).merged, true);
  assert.deepEqual([a.runs(), s.revision, a.engine.status().state], [['m-1', 'm-3'], rev, 'saved']);
  assert.deepEqual(a.bases.map(Boolean), [true]);
  // the bookkeeping is gone but the server still keeps the common content
  b.storage.set(U.BASE_KEY, '');
  a.change(x => { x.runHistory = x.runHistory.filter(r => r.id !== 'm-1'); return x; }); await a.pass(61e3);
  b.add(run(4, '2026-11-30', 3)); await b.pass(61e3);
  assert.deepEqual([b.runs(), b.bases.at(-1) !== null], [['m-3', 'm-4'], true]);
  // and when it keeps it no more: nobody can say what was deleted where, so the runner is asked
  b.storage.set(U.BASE_KEY, ''); const known = b.meta().revision;
  a.change(x => { x.profile.name = 'X'; return x; }); await a.engine.sync({ manual: true }); await settle();
  s.blobs.delete(known);
  b.add(run(6, '2026-11-30', 8));
  const asked = [s.revision, b.bases.length]; await b.pass(61e3);
  assert.deepEqual([b.engine.status().hold, s.revision, b.bases.length], ['new', asked[0], asked[1]]);
  assert.ok(b.runs().includes('m-6') && b.runs().includes('m-4') && b.runs().includes('m-3'));
});

test('another device that lost most of its runs does not delete them here: the runner is asked', async () => {
  for (const [stats, runs, logs, want] of [[{ removed: 3 }, 5, 0, true], [{ removed: 2 }, 2, 0, false], [{ removed: 10 }, 20, 0, false], [{ removed: 0, logsRemoved: 10 }, 5, 19, true],
    [{ removed: 0, logsRemoved: 10 }, 5, 20, false], [{ removed: 0, logsRemoved: 9 }, 5, 9, false], [{ removed: 0, planLost: true }, 5, 0, true], [{ removed: 0, planLost: false }, 5, 0, false]]) {
    assert.equal(U.looksLikeLoss(stats, runs, logs), want, JSON.stringify(stats));
  }
  const { s, p: a } = await firstBackup(run(1, '2026-11-01', 5), run(2, '2026-11-02', 6)), b = await second(s);
  a.change(x => { x.runHistory = x.runHistory.slice(0, 1); return x; }); await a.pass(61e3);
  b.mergeError = 'ask';
  b.add(run(3, '2026-11-03', 7)); await b.pass(3600e3);
  assert.deepEqual([b.engine.status().hold, b.runs(), s.revision, b.events.includes('hold')], ['new', ['m-1', 'm-2', 'm-3'], 2, true]);
  await b.engine.decide('keep', s.revision); await settle();
  assert.deepEqual([b.engine.status().state, runsOf(s.blobs.get(3))], ['saved', ['m-1', 'm-2', 'm-3']]);
});

test('a restored server: a known revision number with other content is noticed, not overwritten', async () => {
  for (const choice of ['keep', 'restored']) {
    const { s, p: a } = await firstBackup(run(1, '2026-11-01', 5)), b = await second(s);
    a.add(run(2, '2026-11-02', 6)); await a.pass(61e3);
    await b.engine.sync({ manual: true });
    assert.deepEqual([a.meta().revision, b.meta().revision], [2, 2]);
    // the server goes back to revision 1; A is told, decides and writes a new revision 2
    s.revision = 1; s.blobs.delete(2); s.rows.delete(2);
    a.add(run(3, '2026-11-03', 7)); await a.pass(61e3);
    assert.equal(a.engine.status().error, 'rolled_back');
    if (choice === 'keep') await a.engine.decide('keep', 1);
    else {
      const old = await a.engine.download(1);
      a.state = Store.applyBackup(a.state, Store.parseBackup(old.text), { mode: 'replace' }).state; a.engine.touch('backup-replace');
      await a.engine.decide('restored', 1, old.createdAt, { backup: old, reset: true });
      a.add(run(5, '2026-11-05', 9)); await a.pass(61e3);
    }
    await settle();
    assert.equal(s.revision, 2);
    // B knows "revision 2", but not this one
    b.add(run(4, '2026-11-04', 8)); await b.pass(61e3);
    if (choice === 'keep') {
      // A went on from what B knows: a three-way merge
      assert.deepEqual([b.runs(), b.engine.status().state, !!b.bases.at(-1)], [['m-1', 'm-2', 'm-3', 'm-4'], 'saved', true]);
      continue;
    }
    // A went on from something older: nobody can tell what is new where, so the runner is asked
    assert.deepEqual([b.engine.status().hold, s.revision, b.runs()], ['new', 2, ['m-1', 'm-2', 'm-4']]);
    const got = await b.engine.download();
    b.state = Store.applyBackup(b.state, Store.parseBackup(got.text), { mode: 'merge' }).state; b.engine.touch('backup-merge');
    await b.engine.decide('merge', got.revision, got.createdAt, { backup: got }); await settle();
    assert.deepEqual(runsOf(s.blobs.get(s.revision)).sort(), ['m-1', 'm-2', 'm-4', 'm-5']);
    a.change(x => { x.profile.name = 'A'; return x; }); await a.pass(61e3); await b.engine.sync({ manual: true });
    assert.deepEqual([a.runs().sort(), b.runs().sort()], [['m-1', 'm-2', 'm-4', 'm-5'], ['m-1', 'm-2', 'm-4', 'm-5']], 'the histories are one again');
  }
});

test('M6: what was opened for one sign-in is told apart from another one', async () => {
  const { s, p } = await firstBackup(run(1, '2026-11-01', 5));
  const m = p.engine.mark();
  assert.equal(p.engine.mark(), m);
  await p.engine.signOut();
  assert.notEqual(p.engine.mark(), m);
  await login(p); await settle();
  assert.notEqual(p.engine.mark(), m);
  assert.ok(s);
});

test('M7: a sign-in that could not be deleted is not used any more, and deleted later', async () => {
  for (const end of ['signOut', 'remove', 'lost']) {
    const { s, p } = await firstBackup(run(1, '2026-11-01', 5));
    p.removeFails = true; p.secretFails = true;
    if (end === 'lost') { s.sessions.clear(); p.add(run(2, '2026-11-02', 5)); await p.pass(61e3); } else if (end === 'remove') await p.engine.remove({ password: 'x' }); else await p.engine.signOut();
    assert.ok(p.events.includes('not_removed'), end + ': the runner is told');
    assert.equal(p.secrets.size, 1);
    await p.boot();
    assert.equal(p.engine.status().signedIn, false, end);
    p.change(() => stateWith()); await p.boot();
    assert.equal(p.engine.status().signedIn, false, end + ', also after a wipe');
    const n = s.revision;
    p.removeFails = false; await p.boot();
    assert.deepEqual([p.secrets.size, p.engine.status().signedIn, s.revision, p.meta().out], [0, false, n, false], end);
  }
  // signed out while the server slept: the session ends there as soon as it can
  const { s, p } = await firstBackup(run(1, '2026-11-01', 5));
  p.removeFails = true; p.secretFails = true; s.fail = err('offline');
  await p.engine.signOut(); s.fail = null;
  assert.equal(s.sessions.size, 1);
  await p.boot(); await settle();
  assert.equal(s.sessions.size, 0);
  // overwriting works when deleting does not
  const x = await firstBackup(run(1, '2026-11-01', 5));
  x.p.removeFails = true;
  await x.p.engine.signOut();
  assert.deepEqual([x.p.events.includes('not_removed'), x.p.secrets.get('veyvo-account')], [false, '{}']);
});

test('E9, E17: a vanished sign-in and a lost file on the server are said, not hidden', async () => {
  const { s, p } = await firstBackup(run(1, '2026-11-01', 5));
  p.secrets.clear(); await p.boot();
  assert.equal(p.engine.status().state, 'signedOut');
  await login(p); await settle();
  assert.equal(p.engine.status().state, 'saved');
  s.blobs.delete(1); s.rows.delete(1);
  const r = await p.engine.sync({ manual: true });
  assert.deepEqual([r.ok, !!r.unchanged, s.revision, runsOf(s.blobs.get(2))], [true, false, 2, ['m-1']], 'uploaded again');
  // a clock that goes back does not stop the retries
  s.fail = err('offline'); p.add(run(2, '2026-11-02', 5)); p.engine.hide(); await settle();
  s.fail = null; p.time -= 400 * 86400e3; p.engine.resume(); await settle();
  assert.equal(p.engine.status().state, 'saved');
});

test('plans: a merge never makes an invalid plan out of two valid sides', () => {
  const F = require('./fixtures/plan-states.js');
  const names = ['halfRunner', 'beginner', 'fitnessGoal', 'marathonLowVolume'];
  const app = UI.app, real = app.today;
  app.today = () => '2026-12-01';
  try {
    let pairs = 0;
    for (const a of names) for (const b of names) {
      if (a === b) continue;
      const base = Store.migrate(F[a]);
      const ours = Store.archivePlan(base, { today: '2026-12-01' }).state, other = Store.migrate(F[b]);
      let theirs = Store.startPlan(base, other.training.plan, { today: '2026-12-01' }).state;
      theirs = Store.recordScreening(theirs, { answers: [false, false, false, true, false, false, false] }, { today: '2026-12-01' }).state;
      const left = Store.acceptFitness(base, { score: 45, source: 'race', runIds: [] }, { today: '2026-12-01' }).state;
      for (const [x, y] of [[left, theirs], [theirs, left], [ours, theirs], [theirs, ours], [other, base]]) {
        const parsed = Store.parseBackup(Store.exportBackup(y, null, {}));
        const r = U.safeMerge({ state: x, nutrition: null }, parsed, Store.mergeDigest(base, null), { today: '2026-12-01', valid: U.validState });
        assert.equal(r.ok, true);
        if (U.validState(x) && U.validState(parsed.state)) { assert.equal(U.validState(r.state), true, a + ' ' + b); pairs++; }
        assert.equal(r.state.training.safety.screening === null || r.state.training.safety.screening.version === 1, true);
      }
    }
    assert.ok(pairs > 20, 'pairs ' + pairs);
  } finally { app.today = real; }
  // the fallback: the plan and what belongs to it from one side, the health answers merged
  const base = Store.migrate(F.halfRunner), theirs = Store.recordScreening(Store.startPlan(base, F.fitnessGoal.training.plan, { today: '2026-12-01' }).state, { answers: [true, false, false, false, false, false, false] }, { today: '2026-12-01' }).state;
  const ours = Store.acceptFitness(base, { score: 45, source: 'race', runIds: [] }, { today: '2026-12-01' }).state;
  const parsed = Store.parseBackup(Store.exportBackup(theirs, null, {}));
  const picky = s => !(s.training.plan.id === theirs.training.plan.id && s.training.fitness.at(-1).score === 45);
  const whole = U.safeMerge({ state: ours }, parsed, Store.mergeDigest(base), { today: '2026-12-01', valid: picky }).state.training;
  assert.deepEqual([whole.plan.id, whole.fitness.length], [theirs.training.plan.id, theirs.training.fitness.length]);
  const named = Store.setProfile(ours, { name: 'Pepa' }, { today: '2026-12-01' }).state;
  const seen = [JSON.stringify(Store.migrate(named)), JSON.stringify(parsed.state)];
  const last = U.safeMerge({ state: named }, parsed, Store.mergeDigest(base), { today: '2026-12-01', valid: s => seen.includes(JSON.stringify(s)) }).state.training;
  assert.deepEqual([last.plan.id, last.safety.screening.answers[0]], [ours.training.plan.id, true], 'as the last resort this device\'s plan, with the new health answers');
});

test('texts: complete, every error code of the client has one, the sleeping server is calm', () => {
  assert.deepEqual(I18n.audit('account'), { missing: { cs: [], en: [] }, incompletePlurals: [], placeholderMismatch: [] });
  const client = fs.readFileSync(path.join(SRC, 'core', 'account.js'), 'utf8');
  const server = fs.readFileSync(path.join(__dirname, '..', 'server', 'app.js'), 'utf8');
  const codes = new Set([...client.matchAll(/fail\('([a-z_]+)'/g), ...server.matchAll(/HttpError\(\d+, '([a-z_]+)'/g)].map(m => m[1]));
  // programming errors and slow requests, shown as a plain server error
  for (const c of ['invalid', 'not_found', 'bad_data', 'timeout', 'https_only']) codes.delete(c);
  for (const c of codes) assert.ok(I18n.has('account.error.' + c), c);
  for (const p of ['short', 'long', 'email', 'simple']) assert.ok(I18n.has('account.strength.' + p));
  const cs = I18n.t('account.error.offline', null, 'cs'), en = I18n.t('account.error.offline', null, 'en');
  assert.match(cs, /spí/); assert.match(cs, /v bezpečí v tomto zařízení/); assert.match(cs, /22:30/);
  assert.match(en, /asleep/); assert.match(en, /safe on this device/);
  assert.match(I18n.t('account.text.offline', null, 'cs'), /odešlou se později sama/);
  for (const k of ['account.restore.leadWiped', 'settings.data.danger.account']) assert.match(I18n.t(k, null, 'cs'), /nepřepíše/);
  assert.match(I18n.t('account.code.warning', null, 'cs'), /přijde o zálohu/);
  for (const ns of ['account', 'settings']) for (const k of I18n.keys(ns)) for (const l of ['cs', 'en']) assert.doesNotMatch(I18n.t(k, {}, l), /nemá (žádný )?cloud|has no (account|cloud)/, k);
  assert.ok(UI.app.dialogs.has('account'));
  assert.deepEqual(Object.keys(U.MESSAGES.cs).sort(), Object.keys(U.MESSAGES.en).sort());
});

// ---------------------------------------------------------------- sync between devices (0.8)
const looking = (...runs) => Object.assign(stateWith(...runs), { look: true });

test('sync: what one device changes is on the other within about a minute, without a change there', async () => {
  const s = fakeServer(), a = phone(s, looking(run(1, '2026-11-24', 5)));
  await a.boot(); await register(a); await settle();
  const b = phone(s, looking(run(1, '2026-11-24', 5)));
  await b.boot(); await b.engine.login({ email: EMAIL, password: 'x' }); await settle();
  await b.engine.decide('restored', s.revision, undefined); await settle();
  const uploads = () => s.calls.filter(c => c === 'upload').length, was = uploads();
  a.add(run(2, '2026-11-25', 6));
  await a.pass(11e3);
  await b.pass(61e3);
  assert.deepEqual([b.runs(), uploads() - was, b.engine.status().state], [['m-1', 'm-2'], 1, 'saved'], 'taken over, not sent back');
  // a deletion and an edit travel too
  b.change(x => { x.runHistory = x.runHistory.filter(r => r.id !== 'm-1'); x.runHistory[0].note = 'kopce'; return x; });
  await b.pass(11e3);
  await a.pass(61e3);
  assert.deepEqual([a.runs(), a.state.runHistory[0].note], [['m-2'], 'kopce']);
  // quiet: nothing new asks only for the account and never says "saving"
  const calls = s.calls.length, up = uploads();
  for (let i = 0; i < 10; i++) { await a.pass(60e3); await b.pass(60e3); }
  assert.ok(s.calls.slice(calls).every(c => c === 'account') && s.calls.length - calls >= 18, s.calls.slice(calls).join());
  assert.equal(uploads(), up);
});

test('sync: no look in the background, while a dialog is open, while a decision waits or signed out; on return at once', async () => {
  const s = fakeServer(), a = phone(s, looking(run(1, '2026-11-24', 5)));
  await a.boot(); await a.pass(5 * 60e3);
  assert.equal(s.calls.length, 0, 'signed out: nothing is asked');
  await register(a); await settle();
  a.open = false;
  const n = s.calls.length;
  await a.pass(30 * 60e3);
  assert.equal(s.calls.length, n);
  a.open = true;
  a.engine.resume(); await settle();
  assert.deepEqual(s.calls.slice(n), ['account'], 'back in the app: it looks at once');
  a.engine.resume(); await settle();
  assert.equal(s.calls.length, n + 1, 'but not at every glance');
  const b = phone(s, looking(run(9, '2026-11-20', 5)));
  await b.boot(); await b.engine.login({ email: EMAIL, password: 'x' }); await settle();
  const m = s.calls.length;
  await b.pass(10 * 60e3);
  assert.deepEqual([b.engine.status().hold, s.calls.length], ['new', m]);
});

test('sync: a sleeping server is asked less and less, nothing is marked as wrong or waiting; a change during a look goes out', async () => {
  const s = fakeServer(), a = phone(s, looking(run(1, '2026-11-24', 5)));
  await a.boot(); await register(a); await settle();
  s.fail = err('offline');
  const n = s.calls.length;
  await a.pass(60 * 60e3);
  assert.ok(s.calls.length - n <= 10 && s.calls.length - n >= 5, String(s.calls.length - n));
  assert.deepEqual([a.engine.status().state, a.engine.status().dirty, a.engine.status().error], ['saved', false, null]);
  s.fail = null;
  // it reaches the server again by its own change: the looks are frequent again
  a.add(run(7, '2026-11-26', 4)); await a.pass(11e3);
  assert.equal(a.engine.status().state, 'saved');
  const back = s.calls.length;
  await a.pass(5 * 60e3);
  assert.ok(s.calls.length - back >= 4, String(s.calls.length - back));
  // a change while a look is on its way, and "sync now" during it
  let open;
  s.gate = new Promise(r => { open = r; });
  await a.pass(60e3);
  assert.equal(a.engine.status().state, 'saved', 'a look is not shown');
  a.add(run(2, '2026-11-25', 5));
  const now = a.engine.sync({ manual: true });
  s.gate = null; open();
  assert.equal((await now).ok, true);
  await settle();
  assert.deepEqual(runsOf(s.blobs.get(s.revision)).sort(), ['m-1', 'm-2', 'm-7']);
});

test('sync: two fresh devices of one account, two devices that write the same differently', async () => {
  const s = fakeServer(), a = phone(s, looking()), b = phone(s, looking());
  await a.boot(); await register(a); await settle();
  await b.boot(); await b.engine.login({ email: EMAIL, password: 'x' }); await settle();
  assert.deepEqual([b.engine.status().hold, b.engine.status().state], [null, 'empty']);
  // a profile from the guide is nothing to send, and it must not stop the looking
  b.change(x => { x.profile.name = 'B'; return x; });
  const seen = b.events.length;
  await b.pass(5 * 60e3);
  assert.ok(b.events.length - seen < 40, 'events ' + (b.events.length - seen));
  assert.equal(b.engine.status().nextTry, null, 'no loop');
  a.add(run(1, '2026-11-24', 5)); await a.pass(11e3);
  await b.pass(61e3);
  assert.deepEqual([b.engine.status().hold, b.engine.status().revision], ['new', 1], 'the first data came from the other one: asked');
  // the same content, another text (old extras): no endless answers
  const t = fakeServer(), d = phone(t, looking(run(1, '2026-11-24', 5))), e = phone(t, looking(run(1, '2026-11-24', 5)));
  await d.boot(); await register(d); await settle();
  await e.boot(); await e.engine.login({ email: EMAIL, password: 'x' }); await settle();
  await e.engine.decide('keep', t.revision); await settle();
  for (const [p, mark] of [[d, 'x'], [e, 'y']]) p.extra = mark;
  const up = () => t.calls.filter(x => x === 'upload').length;
  const start = up();
  for (let i = 0; i < 30; i++) { await d.pass(60e3); await e.pass(60e3); }
  // one for each device's own change, no answers: the content is the same
  const total = up() - start;
  assert.ok(total <= 4, 'uploads ' + total);
  for (let i = 0; i < 30; i++) { await d.pass(60e3); await e.pass(60e3); }
  assert.equal(up() - start, total, 'then it is quiet');
  // and a real change still travels
  d.add(run(5, '2026-11-28', 5)); await d.pass(11e3); await e.pass(61e3);
  assert.ok(e.runs().includes('m-5'));
});

test('sync: an answer that keeps a health "yes" is sent, however often the devices answered each other', async () => {
  const s = fakeServer(), a = phone(s, looking(run(1, '2026-11-24', 5))), b = phone(s, looking(run(1, '2026-11-24', 5)));
  await a.boot(); await register(a); await settle();
  await b.boot(); await b.engine.login({ email: EMAIL, password: 'x' }); await settle();
  await b.engine.decide('restored', s.revision, undefined); await settle();
  a.extra = 'x'; b.extra = 'y';
  for (let i = 0; i < 30; i++) { await a.pass(60e3); await b.pass(60e3); }
  const yes = { version: 1, answers: [true, false, false, false, false, false, false], at: '2026-11-30' };
  const no = { version: 1, answers: [false, false, false, false, false, false, false], at: '2026-11-29' };
  // both answer before either hears of the other
  a.open = b.open = false;
  b.change(x => { x.training.safety.screening = JSON.parse(JSON.stringify(yes)); return x; });
  const kept = JSON.stringify(Store.migrate(b.state).training.safety.screening);
  a.change(x => { x.training.safety.screening = JSON.parse(JSON.stringify(no)); return x; });
  await a.pass(11e3);
  await b.pass(11e3);
  a.open = b.open = true;
  for (let i = 0; i < 30; i++) { await a.pass(60e3); await b.pass(60e3); }
  const of = p => JSON.stringify(Store.migrate(p.state).training.safety.screening);
  assert.ok(kept !== 'null' && kept !== undefined, kept);
  assert.equal(of(b), of(a), 'the same answers on both');
  assert.ok(of(a).includes('true') && of(a).includes('2026-11-30'), of(a));
});

test('sync: nothing is applied after an Undo or a sign-out that came while it was on its way; under an open dialog it waits', async () => {
  const s = fakeServer(), a = phone(s, looking(run(1, '2026-11-24', 5)));
  await a.boot(); await register(a); await settle();
  let info = null;
  a.mergeError = 'later';
  const doc = JSON.parse(s.blobs.get(1));
  doc.state.runHistory.push(run(2, '2026-11-25', 5));
  const row = s.rows.get(1);
  s.put(JSON.stringify(doc), { id: 'ab'.repeat(8), parents: [row.id].concat(row.parents) });
  await a.pass(61e3);
  assert.deepEqual([a.engine.status().error, a.engine.status().state, a.runs()], [null, 'saved', ['m-1']], 'a look ends quietly');
  a.add(run(3, '2026-11-26', 5));
  await a.pass(11e3);
  assert.deepEqual([a.engine.status().error, a.engine.status().state], ['later', 'waiting'], 'an upload waits');
  a.mergeError = null;
  await a.pass(2 * 60e3);
  assert.deepEqual([a.runs().sort(), a.engine.status().state], [['m-1', 'm-2', 'm-3'], 'saved']);
  // the merge hears that it is too late
  a.onMerge = o => { info = o; a.engine.signOut(); };
  const d2 = JSON.parse(s.blobs.get(s.revision));
  d2.state.runHistory.push(run(9, '2026-11-27', 5));
  const r2 = s.rows.get(s.revision);
  s.put(JSON.stringify(d2), { id: 'cd'.repeat(8), parents: [r2.id].concat(r2.parents) });
  await a.pass(61e3);
  assert.ok(info && info.look === true && info.stale() === true);
  assert.equal(a.engine.status().signedIn, false);
});
