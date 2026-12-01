// VEYVO 0.7: the accounts server (server/) and the client (src/core/account.js), end to end over HTTP on this computer.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { webcrypto, randomBytes } = require('node:crypto');

// the server runs on Linux; these two tests depend on its sockets and signals
const LINUX_ONLY = { skip: process.platform === 'win32' && 'the accounts server runs on Linux' };

const A = require('../src/core/account.js');
// node:sqlite needs Node 22.13+; CI and the server have it
const { openStore, keepRevisions } = require('../server/store.js');
const { copyStore, KEEP_DAYS } = require('../server/copy.js');
const { createApp, normalizeEmail, network, LIMITS, RATES } = require('../server/app.js');

const PASS = 'modrá tramvaj 42', EMAIL = 'runner@example.com';

async function setup(t, opts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyvo-acc-'));
  const store = openStore(dir, { init: true }), clock = { now: Date.parse('2026-12-01T08:00:00Z') }, seen = [], logs = [];
  const { server, rate } = createApp(Object.assign({ store, secret: Buffer.alloc(32, 7), now: () => clock.now, freeBytes: () => 100e9, log: l => logs.push(l) }, opts));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  t.after(() => { server.closeAllConnections(); server.close(); try { store.close(); } catch { /* closed */ } fs.rmSync(dir, { recursive: true, force: true }); });
  const ip = { value: '203.0.113.1' };
  const http = async r => {
    seen.push(r);
    const res = await fetch(r.url, { method: r.method, headers: Object.assign({ 'CF-Connecting-IP': ip.value }, r.headers), body: r.body });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, ok: res.ok, text, json, headers: Object.fromEntries(res.headers) };
  };
  const client = o => A.create(Object.assign({ http, crypto: webcrypto, server: base, device: 'Pixel' }, o));
  return { dir, store, rate, clock, seen, logs, base, ip, http, c: client(), client };
}
const code = want => e => { assert.equal(e.code, want, e.stack); return true; };
const reg = (x, o) => x.c.register(Object.assign({ email: EMAIL, password: PASS, adult: true, healthConsent: true }, o));

test('account: register, back up, sign in on a new phone and get the data back', async t => {
  const x = await setup(t);
  const r = await reg(x, { email: '  Runner@Example.com ' });
  assert.match(r.recoveryCode, /^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.equal(r.session.email, EMAIL);
  const data = JSON.stringify({ app: 'VEYVO', note: 'kolena bolí 🏃', runs: Array(500).fill({ km: 5 }) });
  assert.deepEqual(await x.c.upload(r.session, data, { baseRevision: 0, appVersion: '0.7.0' }), { revision: 1 });

  const other = x.client({ device: 'iPhone' });
  const l = await other.login({ email: EMAIL, password: PASS });
  assert.equal(l.revision, 1);
  assert.equal(l.session.key, r.session.key);
  const back = await other.download(l.session);
  assert.deepEqual([back.text, back.revision, back.device, back.appVersion], [data, 1, 'Pixel', '0.7.0']);
  const a = await other.account(l.session);
  assert.deepEqual([a.email, a.devices.length, a.devices.find(d => d.current).device, a.backups.length], [EMAIL, 2, 'iPhone', 1]);
  // the stored session survives the secret store
  assert.deepEqual(A.sessionFromText(A.sessionToText(l.session)), l.session);
  for (const junk of ['', '{}', 'null', '{"v":1}', JSON.stringify({ v: 1, email: EMAIL, token: 'x', key: l.session.key })]) assert.equal(A.sessionFromText(junk), null);
});

test('account: nothing that opens a backup reaches the server, its disk or its log', async t => {
  const x = await setup(t);
  const r = await reg(x);
  const secretText = 'TAJNY-BEH-12345';
  await x.c.upload(r.session, JSON.stringify({ secretText, pad: 'x'.repeat(10) }), { baseRevision: 0, appVersion: '0.7.0' });
  await x.c.login({ email: EMAIL, password: PASS });
  await x.c.download(r.session);
  x.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const key = Buffer.from(r.session.key, 'base64'), bytes = Buffer.from(A.bytesFromCode(r.recoveryCode));
  const sent = x.seen.map(s => JSON.stringify(s)).join('\n');
  const files = [];
  (function walk(d) { for (const f of fs.readdirSync(d, { withFileTypes: true })) f.isDirectory() ? walk(path.join(d, f.name)) : files.push(fs.readFileSync(path.join(d, f.name))); })(x.dir);
  const disk = Buffer.concat(files);
  for (const s of [PASS, secretText, r.recoveryCode, r.recoveryCode.replace(/-/g, ''), r.session.key, key.toString('hex'), bytes.toString('hex'), bytes.toString('base64')]) {
    assert.equal(sent.includes(s), false, 'sent ' + s);
    assert.equal(disk.includes(Buffer.from(s)), false, 'stored ' + s);
  }
  assert.equal(disk.includes(key), false);
  // the token is stored only as a hash; the login key only as scrypt
  assert.equal(disk.includes(Buffer.from(r.session.token)), false);
  for (const m of sent.matchAll(/\\"auth\\":\\"([^\\]+)\\"/g)) assert.equal(disk.includes(Buffer.from(m[1])) || disk.includes(Buffer.from(m[1], 'base64')), false);
  assert.equal(/runner|example|203\.0|[A-Za-z0-9_-]{43}/.test(x.logs.join('\n')), false, x.logs.join());
});

test('account: wrong password, unknown email and their prelogin look the same', async t => {
  const x = await setup(t);
  await reg(x);
  await assert.rejects(x.c.login({ email: EMAIL, password: PASS + '!' }), code('wrong_login'));
  await assert.rejects(x.c.login({ email: 'nobody@example.com', password: PASS }), code('wrong_login'));
  const pre = async email => (await x.http({ url: x.base + '/v1/prelogin', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }) })).json;
  const a = await pre(EMAIL), b = await pre('nobody@example.com');
  assert.deepEqual(Object.keys(a.kdf).sort(), Object.keys(b.kdf).sort());
  assert.equal(Buffer.from(a.kdf.salt, 'base64').length, Buffer.from(b.kdf.salt, 'base64').length);
  assert.equal(a.kdf.iterations, b.kdf.iterations);
  assert.deepEqual(await pre('nobody@example.com'), b, 'stable');
});

test('account: registration rules', async t => {
  const x = await setup(t);
  await assert.rejects(reg(x, { adult: false }), code('consent_missing'));
  await assert.rejects(reg(x, { healthConsent: false }), code('consent_missing'));
  await assert.rejects(reg(x, { email: 'nope' }), code('email_invalid'));
  for (const [p, why] of [['short', 'short'], ['aaaaaaaaaaaa', 'simple'], ['1234567890', 'simple'], ['runner@example.com', 'email'], ['x1y2'.repeat(60), 'long']]) {
    await assert.rejects(reg(x, { password: p }), e => e.code === 'password_weak' && e.problem === why, p);
  }
  await reg(x);
  await assert.rejects(reg(x, { email: EMAIL.toUpperCase() }), code('email_taken'));
  const closed = await setup(t, { registration: () => false });
  await assert.rejects(reg(closed), code('registration_closed'));
  const full = await setup(t, { freeBytes: () => 1e9 });
  await assert.rejects(reg(full), code('server_full'));
  for (const e of ['a@b.cz', 'jan.novák+běh@example.com']) assert.equal(normalizeEmail(e), A.normalizeEmail(e), e);
  for (const e of ['', 'a@b', 'a b@c.cz', '<a@b.cz>', 'a@@b.cz', 'a@b.cz\n', null, 5]) assert.equal(normalizeEmail(e), A.normalizeEmail(e), String(e));
  assert.equal(normalizeEmail('<a@b.cz>'), null);
});

test('account: a forgotten password is replaced with the recovery code; the old code, password and sessions stop working', async t => {
  const x = await setup(t);
  const r = await reg(x);
  await x.c.upload(r.session, '{"a":1}', { baseRevision: 0, appVersion: '0.7.0' });
  const typed = r.recoveryCode.toLowerCase().replace(/-/g, ' ').replace(/0/g, 'o').replace(/1/g, 'l');
  const n = await x.c.recover({ email: EMAIL, code: typed, password: 'zelený vlak 77' });
  assert.equal((await x.c.download(n.session)).text, '{"a":1}');
  assert.notEqual(n.recoveryCode, r.recoveryCode);
  await assert.rejects(x.c.account(r.session), code('signed_out'));
  await assert.rejects(x.c.login({ email: EMAIL, password: PASS }), code('wrong_login'));
  await assert.rejects(x.c.recover({ email: EMAIL, code: r.recoveryCode, password: 'další heslo 99' }), code('wrong_recovery'));
  await assert.rejects(x.c.recover({ email: EMAIL, code: 'ABCD', password: 'další heslo 99' }), code('code_invalid'));
  await assert.rejects(x.c.recover({ email: 'nobody@example.com', code: n.recoveryCode, password: 'další heslo 99' }), code('wrong_recovery'));
  assert.equal((await x.c.login({ email: EMAIL, password: 'zelený vlak 77' })).session.key, r.session.key);
  // a ticket works once and for 15 minutes
  const orig = x.seen.filter(s => s.url.endsWith('/v1/recover/finish')).pop();
  const again = await x.http(orig);
  assert.deepEqual([again.status, again.json.error], [401, 'ticket_expired']);
});

test('account: an expired recovery ticket does not change the password', async t => {
  const x = await setup(t);
  const r = await reg(x);
  const slow = x.client({ http: async q => { if (q.url.endsWith('/finish')) x.clock.now += 16 * 60e3; return x.http(q); } });
  await assert.rejects(slow.recover({ email: EMAIL, code: r.recoveryCode, password: 'zelený vlak 77' }), code('ticket_expired'));
  assert.ok((await x.c.login({ email: EMAIL, password: PASS })).session);
  assert.ok((await x.c.account(r.session)).email);
});

test('account: change of password and code need the password; other devices are signed out', async t => {
  const x = await setup(t);
  const r = await reg(x), l = await x.client({ device: 'PC' }).login({ email: EMAIL, password: PASS });
  await assert.rejects(x.c.changePassword(r.session, { current: 'špatné heslo', password: 'zelený vlak 77' }), code('wrong_password'));
  await x.c.changePassword(r.session, { current: PASS, password: 'zelený vlak 77' });
  await assert.rejects(x.c.account(l.session), code('signed_out'));
  assert.equal((await x.c.account(r.session)).devices.length, 1);
  const c2 = await x.c.newRecoveryCode(r.session, { password: 'zelený vlak 77' });
  await assert.rejects(x.c.recover({ email: EMAIL, code: r.recoveryCode, password: 'další heslo 99' }), code('wrong_recovery'));
  assert.equal((await x.c.recover({ email: EMAIL, code: c2, password: 'další heslo 99' })).session.key, r.session.key);
});

test('account: sign out, sign out elsewhere, unused sessions end', async t => {
  const x = await setup(t);
  const r = await reg(x), l = await x.c.login({ email: EMAIL, password: PASS }), m = await x.c.login({ email: EMAIL, password: PASS });
  await x.c.logout(l.session);
  await assert.rejects(x.c.account(l.session), code('signed_out'));
  await x.c.logoutOthers(r.session);
  await assert.rejects(x.c.account(m.session), code('signed_out'));
  x.clock.now += 364 * 86400e3;
  assert.ok(await x.c.account(r.session));
  x.clock.now += 366 * 86400e3;
  await assert.rejects(x.c.account(r.session), code('signed_out'));
  for (const token of ['', 'x', 'A'.repeat(43)]) await assert.rejects(x.c.account({ token }), code('signed_out'));
});

test('account: two devices: the older one is told about a conflict and overwrites nothing', async t => {
  const x = await setup(t);
  const r = await reg(x), l = await x.client({ device: 'PC' }).login({ email: EMAIL, password: PASS });
  await x.c.upload(r.session, '"one"', { baseRevision: 0 });
  await assert.rejects(x.c.upload(l.session, '"two"', { baseRevision: 0 }), e => e.code === 'conflict' && e.revision === 1);
  assert.equal((await x.c.download(l.session)).text, '"one"');
  await x.c.upload(l.session, '"merged"', { baseRevision: 1 });
  assert.equal((await x.c.download(r.session)).text, '"merged"');
  assert.equal((await x.c.download(r.session, 1)).text, '"one"', 'older versions stay');
  await assert.rejects(x.c.download(r.session, 9), code('no_backup'));
});

test('account: one account never reads or changes another one', async t => {
  const x = await setup(t);
  const a = await reg(x), b = await reg(x, { email: 'b@example.com' });
  await x.c.upload(a.session, '"a"', { baseRevision: 0 });
  await assert.rejects(x.c.download(b.session), code('no_backup'));
  await assert.rejects(x.c.remove(b.session, { password: 'cizí heslo 123' }), code('wrong_password'));
  // ciphertext of one account does not open with another key
  const mixed = { token: a.session.token, key: b.session.key, email: EMAIL };
  await assert.rejects(x.c.download(mixed), code('damaged'));
});

test('account: deleting removes the row, the sessions and the files, also from the second copy', async t => {
  const x = await setup(t);
  const a = await reg(x), b = await reg(x, { email: 'b@example.com' });
  await x.c.upload(a.session, '"a"', { baseRevision: 0 });
  await x.c.upload(b.session, '"b"', { baseRevision: 0 });
  const copy = path.join(x.dir, 'copy'), DAY = 86400e3, T0 = x.clock.now, dirs = () => fs.readdirSync(path.join(copy, 'users')).filter(f => !f.startsWith('.')).length;
  const snaps = () => fs.readdirSync(copy).filter(f => f.endsWith('.sqlite3'));
  assert.deepEqual(copyStore(x.dir, copy, { now: T0, freeBytes: () => 100e9 }), { accounts: 2, files: 2, removed: 0, failed: 0 });
  await assert.rejects(x.c.remove(a.session, { password: 'špatné heslo' }), code('wrong_password'));
  await x.c.remove(a.session, { password: PASS });
  await assert.rejects(x.c.account(a.session), code('signed_out'));
  await assert.rejects(x.c.login({ email: EMAIL, password: PASS }), code('wrong_login'));
  assert.equal(fs.readdirSync(path.join(x.dir, 'users')).filter(f => !f.startsWith('.')).length, 1);
  // the email is in no file of the server any more, not even in the write-ahead log
  for (const f of fs.readdirSync(x.dir).filter(f => f.startsWith('veyvo.sqlite3'))) assert.equal(fs.readFileSync(path.join(x.dir, f)).includes(Buffer.from(EMAIL)), false, f);
  // the second copy keeps it for KEEP_DAYS
  copyStore(x.dir, copy, { now: T0 + DAY, freeBytes: () => 100e9 });
  assert.equal(dirs(), 2);
  copyStore(x.dir, copy, { now: T0 + (KEEP_DAYS + 1) * DAY, freeBytes: () => 100e9 });
  assert.equal(dirs(), 1);
  for (const f of snaps()) assert.equal(fs.readFileSync(path.join(copy, f)).includes(Buffer.from(EMAIL)), false, f);
  // the newest snapshot and the files restore to a working store
  const back = path.join(x.dir, 'restored');
  fs.mkdirSync(back);
  fs.cpSync(path.join(copy, 'users'), path.join(back, 'users'), { recursive: true });
  fs.copyFileSync(path.join(copy, snaps().sort().pop()), path.join(back, 'veyvo.sqlite3'));
  const c = openStore(back);
  try {
    const row = c.byEmail('b@example.com');
    assert.equal(c.byEmail(EMAIL), null);
    assert.ok(c.getBackup(row.id, 1).blob.length > 30, 'the copy restores');
  } finally { c.close(); }
  assert.ok((await reg(x)).session, 'the email is free again');
});

test('account: limits: guessing is stopped, but nobody is locked out of their own account', async t => {
  const x = await setup(t);
  const r = await reg(x);
  x.ip.value = '198.51.100.7';
  for (let i = 0; i < 10; i++) await assert.rejects(x.c.login({ email: EMAIL, password: 'špatné heslo ' + i }), code('wrong_login'));
  await assert.rejects(x.c.login({ email: EMAIL, password: PASS }), e => e.code === 'too_many' && e.retryAfter > 0, 'this network has to wait');
  x.ip.value = '203.0.113.1';
  x.ip.value = '2001:db8:7:1::1';
  for (let i = 0; i < 12; i++) assert.ok((await x.c.login({ email: EMAIL, password: PASS })).session, 'the runner elsewhere does not, however often');
  // one /48 cannot use up the attempts of all others at this email
  let told = 0;
  for (let i = 0; i < 260 && told < 5; i++) {
    x.ip.value = '2001:db8:66:' + (i % 50) + '::1'; x.clock.now += 60e3;
    const res = await x.http({ url: x.base + '/v1/login', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: EMAIL, auth: Buffer.alloc(32, i + 1).toString('base64') }) });
    if (res.status === 429) told += 1;
  }
  assert.equal(told, 5, 'stopped after 200');
  x.ip.value = '203.0.113.1';
  assert.ok((await x.c.login({ email: EMAIL, password: PASS })).session);
  // junk recoveries from one network do not close the recovery for the runner
  x.ip.value = '198.51.100.8';
  for (let i = 0; i < 10; i++) await assert.rejects(x.c.recover({ email: EMAIL, code: A.codeFromBytes(randomBytes(20)), password: 'zelený vlak 77' }), code('wrong_recovery'));
  await assert.rejects(x.c.recover({ email: EMAIL, code: r.recoveryCode, password: 'zelený vlak 77' }), code('too_many'));
  x.ip.value = '203.0.113.1';
  assert.ok((await x.c.recover({ email: EMAIL, code: r.recoveryCode, password: 'zelený vlak 77' })).session);
  // invalid registrations use up nothing
  const send = body => x.http({ url: x.base + '/v1/register', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  for (let i = 0; i < 250; i++) { x.ip.value = '198.18.' + (i >> 4) + '.1'; assert.equal((await send({ email: 'x' + i + '@example.com', adult: true, privacyVersion: A.PRIVACY_VERSION })).status, 400); }
  const regs = RATES.register[0];
  for (let i = 0; i < regs; i++) { x.ip.value = '2001:db8:1:2::' + i; await reg(x, { email: 'm' + i + '@example.com' }); }
  x.ip.value = '2001:db8:1:2:aaaa::1';
  await assert.rejects(reg(x, { email: 'mx@example.com' }), code('too_many'), 'one /64 is one household');
  for (let i = 0; i < 3 * regs; i++) { x.ip.value = '2001:db8:1:' + (100 + i) + '::1'; await reg(x, { email: 'n' + i + '@example.com' }); }
  x.ip.value = '2001:db8:1:999::1';
  await assert.rejects(reg(x, { email: 'n99@example.com' }), code('too_many'), 'one /48 gets four times as much');
  assert.deepEqual([network('::ffff:1.2.3.4'), network('2001:DB8::1'), network('2001:db8:0:0:5::1'), network('1.2.3.4')], ['1.2.3.4', '2001:db8:0:0', '2001:db8:0:0', '1.2.3.4']);
});

test('account: the password confirmation is limited per signed-in device', async t => {
  const x = await setup(t);
  const r = await reg(x), l = await x.client({ device: 'PC' }).login({ email: EMAIL, password: PASS });
  for (let i = 0; i < 10; i++) await assert.rejects(x.c.remove(r.session, { password: 'špatné heslo ' + i }), code('wrong_password'));
  await assert.rejects(x.c.remove(r.session, { password: PASS }), code('too_many'));
  await x.c.changePassword(l.session, { current: PASS, password: 'zelený vlak 77' });
  await assert.rejects(x.c.account(r.session), code('signed_out'));
});

test('account: the memory of the limits has a ceiling', async t => {
  const x = await setup(t, { limiterKeys: 500 });
  for (let i = 0; i < 900; i++) { x.ip.value = '10.' + (i >> 8) + '.' + (i & 255) + '.1'; await x.http({ url: x.base + '/v1/health', method: 'GET' }); }
  assert.ok(x.rate.size() <= 500 && x.rate.size() > 400, String(x.rate.size()));
  x.clock.now += 120e3;
  await x.http({ url: x.base + '/v1/health', method: 'GET' });
  assert.ok(x.rate.size() <= 3, 'expired entries go: ' + x.rate.size());
});

test('account: parallel requests: a change of password beats everything that was in flight', async t => {
  const x = await setup(t);
  const r = await reg(x), thief = await x.client({ device: 'thief' }).login({ email: EMAIL, password: PASS });
  const late = [x.c.login({ email: EMAIL, password: PASS }), x.c.login({ email: EMAIL, password: PASS })].map(p => p.then(v => v, e => e));
  const mine = x.c.changePassword(r.session, { current: PASS, password: 'zelený vlak 77' }).then(() => 'mine', e => e.code);
  const his = x.client().changePassword(thief.session, { current: PASS, password: 'ukradené heslo 1' }).then(() => 'his', e => e.code);
  const won = (await Promise.all([mine, his])).filter(v => v === 'mine' || v === 'his');
  assert.equal(won.length, 1, 'exactly one change wins');
  for (const v of await Promise.all(late)) if (v.session) await assert.rejects(x.c.account(v.session), code('signed_out'), 'no session of the old password survives');
  const win = won[0] === 'mine' ? { s: r.session, p: 'zelený vlak 77' } : { s: thief.session, p: 'ukradené heslo 1' };
  assert.equal((await x.c.account(win.s)).devices.length, 1);
  assert.ok((await x.c.login({ email: EMAIL, password: win.p })).session);
});

test('account: a recovery ticket dies with the password or the code it was made for; deletion in flight is no error', async t => {
  const x = await setup(t);
  const r = await reg(x);
  let body = null;
  const held = x.client({ http: async q => { if (q.url.endsWith('/finish')) { body = q; return { status: 0, ok: false }; } return x.http(q); } });
  await assert.rejects(held.recover({ email: EMAIL, code: r.recoveryCode, password: 'útočník heslo 1' }), code('offline'));
  await x.c.newRecoveryCode(r.session, { password: PASS });
  assert.equal((await x.http(body)).json.error, 'ticket_expired');
  const results = await Promise.all([x.c.remove(r.session, { password: PASS }), x.c.login({ email: EMAIL, password: PASS }).catch(e => e.code), x.c.upload(r.session, '"x"', { baseRevision: 0 }).catch(e => e.code)]);
  assert.ok(results.every(v => v === undefined || typeof v === 'string' || v.session || v.revision), JSON.stringify(results));
  assert.equal(x.logs.some(l => l.startsWith('error')), false, x.logs.join());
});

test('account: transfers are few, slow bodies end, other runners are served', async t => {
  const net = require('node:net');
  const x = await setup(t, { deadlines: { smallBodyMs: 700, bigBodyMs: 1500, responseMs: 5000 } });
  const r = await reg(x), port = Number(new URL(x.base).port);
  const open = (lines, ip) => new Promise(res => {
    const s = net.connect(port, '127.0.0.1', () => { s.write(lines.concat(['CF-Connecting-IP: ' + ip, '', '{"a']).join('\r\n')); res(s); });
    s.on('error', () => {}); s.text = ''; s.on('data', d => { s.text += d; });
  });
  const slow = [];
  for (let i = 0; i < 60; i++) slow.push(await open(['POST /v1/login HTTP/1.1', 'Host: x', 'Content-Type: application/json', 'Content-Length: 100'], '192.0.2.' + (i % 3)));
  assert.equal((await x.http({ url: x.base + '/v1/health', method: 'GET' })).status, 200);
  const up = await open(['POST /v1/backup HTTP/1.1', 'Host: x', 'Authorization: Bearer ' + r.session.token, 'Content-Type: application/json', 'Content-Length: 4000000'], '192.0.2.9');
  await new Promise(res => setTimeout(res, 200));
  await assert.rejects(x.c.upload(r.session, '"x"', { baseRevision: 0 }), e => e.code === 'busy' && e.retryAfter > 0, 'one transfer per account');
  await new Promise(res => setTimeout(res, 2500));
  assert.ok(slow.filter(s => /429|408/.test(s.text)).length >= 55 && slow.every(s => s.destroyed || s.readyState !== 'open' || s.text), 'the slow ones got an answer');
  assert.match(up.text, /408/);
  assert.deepEqual(await x.c.upload(r.session, '"x"', { baseRevision: 0 }), { revision: 1 });
  for (const s of slow.concat([up])) s.destroy();
  // the download limit counts too
  for (let i = 0; i < RATES.backup[0] - 2; i++) await x.c.download(r.session);
  await assert.rejects(x.c.download(r.session), code('too_many'));
});

test('account: a few slow accounts do not stop the backups of others', async t => {
  const net = require('node:net');
  const x = await setup(t, { deadlines: { stallMs: 600 } });
  const slow = [];
  for (let i = 0; i < 6; i++) slow.push(await reg(x, { email: 's' + i + '@example.com' }).catch(() => null) || (x.ip.value = '203.0.114.' + i, await reg(x, { email: 's' + i + '@example.com' })));
  x.ip.value = '203.0.113.77';
  const me = await reg(x, { email: 'me@example.com' }), port = Number(new URL(x.base).port), socks = [];
  for (const s of slow) socks.push(await new Promise(res => {
    const k = net.connect(port, '127.0.0.1', () => { k.write(['POST /v1/backup HTTP/1.1', 'Host: x', 'Authorization: Bearer ' + s.session.token, 'Content-Type: application/json', 'Content-Length: 4000000', 'CF-Connecting-IP: 192.0.2.50', '', '{'].join('\r\n')); res(k); });
    k.on('error', () => {}); k.resume();
  }));
  await new Promise(r => setTimeout(r, 150));
  for (let i = 1; i <= 5; i++) assert.equal((await x.c.upload(me.session, '"' + i + '"', { baseRevision: i - 1 })).revision, i);
  await new Promise(r => setTimeout(r, 1500));
  x.ip.value = '192.0.2.50';
  assert.equal((await x.c.upload(me.session, '"6"', { baseRevision: 5 })).revision, 6, 'the stalled ones were ended');
  for (const k of socks) k.destroy();
});

test('account: one IPv6 /48 gets three transfers; a slow small upload is no stall; a download nobody reads ends', LINUX_ONLY, async t => {
  const net = require('node:net');
  const x = await setup(t, { deadlines: { stallMs: 400 } });
  const people = [];
  for (let i = 0; i < 5; i++) { x.ip.value = '203.0.115.' + i; people.push(await reg(x, { email: 'w' + i + '@example.com' })); }
  const port = Number(new URL(x.base).port);
  const raw = (s, ip, lines) => new Promise(res => { const k = net.connect(port, '127.0.0.1', () => { k.write(lines.concat(['Host: x', 'Authorization: Bearer ' + s.session.token, 'CF-Connecting-IP: ' + ip, '', '']).join('\r\n')); res(k); }); k.on('error', () => {}); k.text = ''; k.on('data', d => { k.text += d; }); });
  const post = (s, ip, n) => raw(s, ip, ['POST /v1/backup HTTP/1.1', 'Content-Type: application/json', 'Content-Length: ' + n]);
  const held = [];
  for (let i = 0; i < 3; i++) held.push(await post(people[i], '2001:db8:5:' + i + '::1', 200000));
  await new Promise(r => setTimeout(r, 100));
  x.ip.value = '2001:db8:5:77::1';
  await assert.rejects(x.c.upload(people[3].session, '"x"', { baseRevision: 0 }), code('busy'));
  x.ip.value = '203.0.113.9';
  assert.ok(await x.c.upload(people[3].session, '"x"', { baseRevision: 0 }), 'others are served');
  // 1.2 s without much data is fine for a small body
  await new Promise(r => setTimeout(r, 1200));
  assert.ok(held.every(k => !/408/.test(k.text)));
  for (const k of held) k.destroy();
  // an unread download
  x.store.putBackup(x.store.byEmail('w4@example.com').id, 0, randomBytes(3 * 1024 * 1024), { now: x.clock.now, device: 'x', appVersion: '' });
  const lazy = await new Promise(res => { const k = net.connect(port, '127.0.0.1', () => { k.write('GET /v1/backup HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ' + people[4].session.token + '\r\nCF-Connecting-IP: 192.0.2.60\r\n\r\n'); k.pause(); res(k); }); k.on('error', () => {}); });
  await new Promise(r => setTimeout(r, 200));
  await assert.rejects(x.c.download(people[4].session), code('busy'));
  await new Promise(r => setTimeout(r, 1500));
  await assert.rejects(x.c.download(people[4].session), code('damaged'), 'the slot is free again (the content here is random)');
  lazy.destroy();
});

test('account: a lost or damaged file is not an empty account; interrupted work is swept', async t => {
  const x = await setup(t);
  const r = await reg(x);
  await x.c.upload(r.session, '"one"', { baseRevision: 0 });
  await x.c.upload(r.session, '"two"', { baseRevision: 1 });
  const id = x.store.byEmail(EMAIL).id, f = n => path.join(x.dir, 'users', id, n + '.bin');
  fs.truncateSync(f(2), 10);
  await assert.rejects(x.c.download(r.session), e => e.code === 'backup_missing' && e.revision === 2);
  assert.equal((await x.c.download(r.session, 1)).text, '"one"');
  fs.writeFileSync(f(7), 'x'); fs.writeFileSync(f(8) + '.tmp', 'x');
  fs.mkdirSync(path.join(x.dir, 'users', 'ab'.repeat(16)));
  assert.equal(x.store.sweep(), 3);
  assert.equal(fs.readdirSync(path.join(x.dir, 'swept')).length, 3, 'moved aside');
  x.store.sweep(Date.now() + 9 * 86400e3);
  assert.equal(fs.readdirSync(path.join(x.dir, 'swept')).length, 0);
  assert.deepEqual(fs.readdirSync(path.join(x.dir, 'users', id)).sort(), ['1.bin', '2.bin']);
});

test('account: the store refuses to start on the wrong or an empty disk; the copy never replaces a fuller one', async t => {
  const x = await setup(t);
  const a = await reg(x);
  await x.c.upload(a.session, '"a"', { baseRevision: 0 });
  const dir = p => { const d = path.join(x.dir, p); fs.mkdirSync(d, { recursive: true }); return d; };
  const o = { freeBytes: () => 100e9 }, copy = path.join(x.dir, 'copy');
  assert.throws(() => openStore(dir('empty')), /no database/);
  copyStore(x.dir, copy, o);
  const other = dir('other'); openStore(other, { init: true }).close();
  assert.throws(() => copyStore(other, copy, o), /another database/);
  fs.writeFileSync(path.join(other, 'users', '.store-id'), 'ff'.repeat(16));
  assert.throws(() => openStore(other), /belongs to another/);
  x.store.db.exec('DELETE FROM accounts');
  assert.throws(() => copyStore(x.dir, copy, o), /far fewer accounts/);
  assert.equal(fs.readdirSync(path.join(copy, 'users')).filter(f => !f.startsWith('.')).length, 1);
  assert.throws(() => copyStore(x.dir, path.join(x.dir, 'c2'), { freeBytes: () => 1e6 }), /space/);
  // a half-written file of the copy is repaired
  const y = await setup(t), b = await reg(y), c2 = path.join(y.dir, 'copy');
  await y.c.upload(b.session, '"b"', { baseRevision: 0 });
  copyStore(y.dir, c2, o);
  const id = y.store.byEmail(EMAIL).id, file = path.join(c2, 'users', id, '1.bin');
  fs.writeFileSync(file, '');
  assert.equal(copyStore(y.dir, c2, o).files, 1);
  assert.ok(fs.statSync(file).size > 30);
  // a damaged primary file does not replace the good one in the copy
  fs.writeFileSync(path.join(y.dir, 'users', id, '1.bin'), 'damaged');
  fs.writeFileSync(file, '');
  assert.equal(copyStore(y.dir, c2, o).failed, 1);
});

test('account: accounts that were only tried out are dropped after 30 days, used ones stay', async t => {
  const x = await setup(t);
  const a = await reg(x), b = await reg(x, { email: 'b@example.com' });
  await x.c.upload(a.session, '"a"', { baseRevision: 0 });
  await reg(x, { email: 'c@example.com' });
  x.clock.now += 31 * 86400e3;
  await x.c.account(b.session);
  assert.equal(x.store.dropUnused(x.clock.now - 30 * 86400e3), 1);
  assert.equal(x.store.byEmail('c@example.com'), null);
  assert.ok(x.store.byEmail(EMAIL) && x.store.byEmail('b@example.com'));
});

test('account: an older backup, somebody else\'s or a forgotten revision is noticed', async t => {
  const x = await setup(t);
  const r = await reg(x);
  await x.c.upload(r.session, '"old"', { baseRevision: 0 });
  await x.c.upload(r.session, '"new"', { baseRevision: 1 });
  const id = x.store.byEmail(EMAIL).id, f = n => path.join(x.dir, 'users', id, n + '.bin');
  fs.copyFileSync(f(1), f(2));
  x.store.db.exec('UPDATE backups SET sha256 = (SELECT sha256 FROM backups b WHERE b.revision = 1) WHERE revision = 2');
  await assert.rejects(x.c.download(r.session), code('damaged'), 'the old one passed off as the new one');
  x.store.db.exec('UPDATE accounts SET revision = 1');
  await assert.rejects(x.c.download(r.session, undefined, { minRevision: 2 }), e => e.code === 'rolled_back' && e.revision === 1);
  await assert.rejects(x.c.upload(r.session, '"x"', { baseRevision: 2 }), code('rolled_back'));
  x.store.db.exec('UPDATE accounts SET revision = 0; DELETE FROM backups');
  await assert.rejects(x.c.download(r.session, undefined, { minRevision: 2 }), code('rolled_back'));
  // what the server says is checked before it reaches the app
  const answer = j => A.create({ crypto: webcrypto, http: async () => ({ status: 200, ok: true, json: j }) });
  await assert.rejects(answer({ revision: '<img>' }).account(r.session), code('server'));
  const acc = await answer({ revision: 1, email: 5, backups: [{ revision: 1, device: 'a\u0000b'.repeat(99), bytes: 'x' }], devices: 'x' }).account(r.session);
  assert.deepEqual([acc.email, acc.backups[0].device.length, acc.backups[0].bytes, acc.devices], ['', 60, 0, []]);
  await assert.rejects(answer({ revision: 1.5, blob: '' }).download(r.session), code('server'));
});

test('account: bad requests are refused and nothing breaks', async t => {
  const x = await setup(t);
  const r = await reg(x);
  const send = (path, body, headers) => x.http({ url: x.base + path, method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json', Authorization: 'Bearer ' + r.session.token }, headers), body: typeof body === 'string' ? body : JSON.stringify(body) });
  const status = async (...a) => (await send(...a)).status;
  assert.equal(await status('/v1/login', 'not json'), 400);
  assert.equal(await status('/v1/login', '[]'), 400);
  assert.equal(await status('/v1/login', { email: { a: 1 }, auth: 1 }), 400);
  assert.equal(await status('/v1/login', { email: EMAIL, auth: 'AAAA' }), 400);
  assert.equal(await status('/v1/login', '{}', { 'Content-Type': 'text/plain' }), 415);
  assert.equal(await status('/v1/login', { email: EMAIL, pad: 'x'.repeat(20000) }), 413);
  assert.equal(await status('/v1/backup', { baseRevision: 0, blob: Buffer.alloc(3 * 1024 * 1024 + 3).toString('base64') }), 400);
  assert.equal(await status('/v1/backup', { baseRevision: 0, blob: randomBytes(10).toString('base64') }), 400);
  assert.equal(await status('/v1/backup', { baseRevision: -1, blob: randomBytes(40).toString('base64') }), 400);
  assert.equal(await status('/v1/backup', { baseRevision: 0, blob: randomBytes(40).toString('base64') }, { Authorization: '' }), 401);
  assert.equal(await status('/v1/constructor', {}), 404);
  assert.equal(await status('/v1/recover/finish', { ticket: 'x' }), 401);
  const big = { email: 'z@example.com', adult: true, healthConsent: true, privacyVersion: A.PRIVACY_VERSION, kdf: { salt: randomBytes(16).toString('base64'), iterations: 1000 }, auth: randomBytes(32).toString('base64'), wrappedPassword: randomBytes(60).toString('base64'), recoveryAuth: randomBytes(32).toString('base64'), wrappedRecovery: randomBytes(60).toString('base64') };
  assert.equal(await status('/v1/register', big), 400, 'a weak derivation is refused');
  assert.equal((await x.http({ url: x.base + '/v1/health', method: 'GET', headers: { 'X-Forwarded-Proto': 'http' } })).status, 403, 'never without TLS');
  const h = await x.http({ url: x.base + '/v1/health', method: 'GET' });
  assert.deepEqual([h.status, h.json, h.headers['cache-control'], h.headers['access-control-allow-origin']], [200, { ok: true }, 'no-store', undefined]);
  assert.equal((await x.http({ url: x.base + '/v1/backup?revision=../../x', method: 'GET', headers: { Authorization: 'Bearer ' + r.session.token } })).status, 400);
  assert.equal(x.logs.some(l => l.startsWith('error')), false, x.logs.join());
});

test('account: the client does not trust a broken or dishonest server', async t => {
  const x = await setup(t);
  const r = await reg(x);
  await x.c.upload(r.session, '"ok"', { baseRevision: 0 });
  const answer = res => A.create({ crypto: webcrypto, http: async () => res });
  for (const s of [0, 502, 503, 504, 522, 530]) await assert.rejects(answer({ status: s, ok: false, json: null }).account(r.session), code('offline'), String(s));
  await assert.rejects(answer({ status: 200, ok: true, json: null, text: '<html>' }).account(r.session), code('offline'), 'a Wi-Fi sign-in page');
  await assert.rejects(answer({ status: 500, ok: false, json: { error: '<b>x' } }).account(r.session), code('server'));
  await assert.rejects(A.create({ crypto: webcrypto, http: async () => { throw new Error('net'); } }).account(r.session), code('offline'));
  // a weakened derivation is refused before anything derived from the password is sent
  const calls = [];
  const weak = A.create({ crypto: webcrypto, http: async q => { calls.push(q); return { status: 200, ok: true, json: { kdf: { salt: Buffer.alloc(16).toString('base64'), iterations: 1 } } }; } });
  await assert.rejects(weak.login({ email: EMAIL, password: PASS }), code('server'));
  assert.equal(calls.length, 1);
  // any changed byte of a backup is noticed
  const { encryptBackup, decryptBackup } = x.c._test;
  const blob = await encryptBackup(r.session, 1, '"ok"');
  assert.equal((await decryptBackup(r.session, 1, blob)).text, '"ok"');
  for (const s of [[r.session, 2], [Object.assign({}, r.session, { email: 'b@example.com' }), 1]]) await assert.rejects(decryptBackup(s[0], s[1], blob), code('damaged'));
  for (let i = 0; i < blob.length; i += 5) { const y = blob.slice(); y[i] ^= 1; await assert.rejects(decryptBackup(r.session, 1, y), e => ['damaged', 'newer'].includes(e.code), 'byte ' + i); }
  assert.equal(A.create({ http: async () => ({}), crypto: {} }).supported, false);
  await assert.rejects(A.create({ http: async () => ({}), crypto: {} }).login({ email: EMAIL, password: PASS }), code('unsupported'));
});

test('account: recovery code round trip and typing mistakes', () => {
  for (let i = 0; i < 200; i++) { const b = new Uint8Array(randomBytes(20)); assert.deepEqual(A.bytesFromCode(A.codeFromBytes(b)), b); }
  for (const s of ['', 'x', 'U'.repeat(32), '0'.repeat(31), null]) assert.equal(A.bytesFromCode(s), null);
});

test('account: kept versions: the newest three and one a day for 14 days', () => {
  const day = 86400e3, now = Date.parse('2026-12-20T12:00:00Z'), list = [];
  let revision = 0;
  for (let d = 30; d >= 0; d--) for (const h of [0, 1, 2]) list.push({ revision: ++revision, created_at: now - d * day + h * 60e3 });
  const keep = keepRevisions(list, { now });
  assert.equal(keep.size, 3 + 13);
  // backups made rarely stay: the days count on which there was one
  const rare = Array.from({ length: 30 }, (_, i) => ({ revision: i + 1, created_at: now - (30 - i) * 30 * day }));
  assert.deepEqual([...keepRevisions(rare)].sort((a, b) => a - b), Array.from({ length: 14 }, (_, i) => 17 + i));
  assert.ok(keep.has(revision) && keep.has(revision - 1) && keep.has(revision - 2));
  assert.equal(keep.has(1), false);
});

test('account: the server runs as a process and closes cleanly', LINUX_ONLY, async t => {
  const { spawn } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyvo-acc-')), port = 20000 + Math.floor(Math.random() * 20000);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = Object.assign({}, process.env, { VEYVO_DATA: dir, VEYVO_SECRET: 'ab'.repeat(32), VEYVO_PORT: String(port), VEYVO_COPY: path.join(dir, 'copy') });
  const run = (...args) => require('node:child_process').spawnSync(process.execPath, args.map((a, i) => (i ? a : path.join(__dirname, '..', 'server', a))), { env, encoding: 'utf8' });
  assert.equal(run('main.js').status, 3, 'never makes a store by itself');
  assert.equal(run('main.js', 'init').status, 0);
  const p = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'main.js')], { env });
  t.after(() => p.kill('SIGKILL'));
  let out = '';
  p.stdout.on('data', d => { out += d; });
  for (let i = 0; i < 100 && !out.includes('listening'); i++) await new Promise(r => setTimeout(r, 100));
  assert.match(out, /listening/);
  const c = run('copy.js');
  assert.equal(c.status, 0, c.stderr);
  assert.match(c.stdout, /copy done/);
  assert.equal((await fetch('http://127.0.0.1:' + port + '/v1/health')).status, 200);
  if (process.platform !== 'win32') {
    const done = new Promise(r => p.on('exit', r));
    p.kill('SIGTERM');
    assert.equal(await done, 0);
    assert.equal(fs.statSync(path.join(dir, 'veyvo.sqlite3')).mode & 0o077, 0);
  }
  assert.ok(LIMITS.bodyBytes > LIMITS.blobBytes * 4 / 3);
});
