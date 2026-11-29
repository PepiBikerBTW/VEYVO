// electron/updater.js (the Windows update controller) with a fake electron-updater, fake timers and an
// injected schedule. No Electron is needed: every dependency comes in through createUpdater(deps).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createUpdater, updateErrorKind, firstLine, fileLogger } = require('../electron/updater.js');

const ROOT = path.join(__dirname, '..');
const flush = () => new Promise(resolve => setImmediate(resolve));

function fakeClock(start = 1_800_000_000_000) {
  let now = start;
  let id = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout: (fn, ms) => { const t = ++id; timers.set(t, { fn, at: now + ms, ms }); return t; },
    clearTimeout: t => { timers.delete(t); },
    pending: () => [...timers.values()].map(t => t.at - now).sort((a, b) => a - b),
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
        await flush();
      }
      now = end;
      await flush();
    }
  };
}

function fakeAutoUpdater() {
  const u = new EventEmitter();
  Object.assign(u, { autoDownload: true, autoInstallOnAppQuit: true, allowPrerelease: true, disableWebInstaller: false, logger: null });
  u.checks = 0;
  u.downloads = 0;
  u.installs = [];
  u.nextCheck = null; // async (u) => result; default: update-not-available
  u.checkForUpdates = async () => {
    u.checks++;
    u.emit('checking-for-update');
    if (u.nextCheck) return u.nextCheck(u);
    u.emit('update-not-available', { version: '9.9.9' });
    return { isUpdateAvailable: false, downloadPromise: null };
  };
  u.downloadUpdate = async () => { u.downloads++; return []; };
  u.quitAndInstall = (...args) => { u.installs.push(args); };
  // like electron-updater 6.8.9 BaseUpdater.addQuitHandler: added once, and only while the flag is on
  u.quitHandlerAdded = false;
  u.addQuitHandler = () => { if (u.quitHandlerAdded || !u.autoInstallOnAppQuit) return; u.quitHandlerAdded = true; };
  // BaseUpdater.executeDownload's done(): emits update-downloaded, then adds the quit handler
  u.finishDownload = version => { u.emit('update-downloaded', { version }); u.addQuitHandler(); };
  return u;
}

function setup(options = {}) {
  const clock = fakeClock();
  const autoUpdater = fakeAutoUpdater();
  const sent = [];
  const delays = [];
  const order = [];
  let stored = options.stored === undefined ? null : options.stored;
  const writes = [];
  const app = { isPackaged: options.packaged !== false, getVersion: () => options.version || '0.5.0' };
  const deps = {
    autoUpdater, app,
    send: status => sent.push(status),
    flushStorage: () => order.push('flush'),
    readState: () => stored,
    writeState: async obj => { writes.push(obj); stored = JSON.parse(JSON.stringify(obj)); },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    portable: Boolean(options.portable),
    fail: (code, message) => Object.assign(new Error(`[${code}] ${message || code}`), { code }),
    nextDelay: o => { delays.push({ ...o }); return options.delay || 1000; },
    now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    random: () => 0.5,
    setImmediate: fn => { order.push('defer'); fn(); },
    timing: { firstCheckMs: 5000, resumeGapMs: 3600e3, resumeDelayMs: 30e3 }
  };
  autoUpdater.quitAndInstall = (...args) => { order.push('quitAndInstall'); autoUpdater.installs.push(args); };
  const updater = createUpdater(deps);
  return { updater, autoUpdater, clock, sent, delays, order, writes, app, deps, stored: () => stored, types: () => sent.map(s => s.type) };
}

/** checkForUpdates finds `version`; with autoDownload electron-updater starts the download itself. */
function findsUpdate(version, extra = {}) {
  return async u => {
    u.emit('update-available', { version });
    const downloadPromise = extra.downloadPromise || (u.autoDownload ? Promise.resolve([]) : null);
    return { isUpdateAvailable: true, updateInfo: { version }, downloadPromise };
  };
}

test('updater: configure sets the electron-updater flags; the first check runs 5 s after start', async () => {
  const s = setup();
  s.updater.configure();
  assert.equal(s.autoUpdater.disableWebInstaller, true);
  assert.equal(s.autoUpdater.allowPrerelease, false);
  assert.equal(s.autoUpdater.autoDownload, true);
  assert.equal(s.autoUpdater.autoInstallOnAppQuit, true);
  assert.equal(s.autoUpdater.logger, s.deps.log);
  s.updater.start();
  s.updater.start();
  await s.clock.advance(4999);
  assert.equal(s.autoUpdater.checks, 0);
  await s.clock.advance(1);
  assert.equal(s.autoUpdater.checks, 1, 'one check, a second start() is ignored');
  assert.deepEqual(s.sent, [{ type: 'checking' }, { type: 'current', version: '0.5.0' }], 'current carries app.getVersion(), not the feed version');
  assert.equal(s.delays.length, 1);
  assert.equal(s.delays[0].result, 'ok');
  assert.equal(s.delays[0].random, 0.5);
  // background checks after a result send no 'checking'
  await s.clock.advance(1000);
  assert.equal(s.autoUpdater.checks, 2);
  assert.deepEqual(s.types(), ['checking', 'current', 'current']);
});

test('updater: the delay function hears ok, error and not_published; failures count up and reset', async () => {
  const s = setup();
  s.updater.configure();
  s.updater.start();
  await s.clock.advance(5000);
  s.autoUpdater.nextCheck = async () => { throw new Error('net::ERR_INTERNET_DISCONNECTED'); };
  await s.clock.advance(1000);
  await s.clock.advance(1000);
  s.autoUpdater.nextCheck = async () => { const e = new Error('Cannot find latest.yml in the latest release artifacts'); e.code = 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND'; throw e; };
  await s.clock.advance(1000);
  s.autoUpdater.nextCheck = async () => { throw new Error('HttpError: 429 Too Many Requests'); };
  await s.clock.advance(1000);
  s.autoUpdater.nextCheck = null;
  await s.clock.advance(1000);
  // not_published and rate_limited have their own delays and do not count as failures
  assert.deepEqual(s.delays.map(d => [d.result, d.failures]), [['ok', 0], ['error', 1], ['error', 2], ['not_published', 2], ['rate_limited', 2], ['ok', 0]]);
  assert.equal(s.autoUpdater.checks, 6);
  // after many not_published answers a real network error still retries after the first backoff step
  const t = setup();
  t.updater.configure();
  t.autoUpdater.nextCheck = async () => { const e = new Error('no latest.yml'); e.code = 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND'; throw e; };
  for (let i = 0; i < 6; i++) await t.updater.check();
  t.autoUpdater.nextCheck = async () => { throw new Error('net::ERR_INTERNET_DISCONNECTED'); };
  await t.updater.check();
  assert.deepEqual(t.delays.slice(-1)[0].result, 'error');
  assert.equal(t.delays.slice(-1)[0].failures, 1);
});

test('updater: a download that keeps failing backs off although each check before it succeeds', async () => {
  const s = setup();
  s.updater.configure();
  const failingDownload = async u => {
    u.emit('update-available', { version: '0.5.1' });
    // electron-updater resolves checkForUpdates() before the auto download ends
    return { isUpdateAvailable: true, updateInfo: { version: '0.5.1' }, downloadPromise: Promise.resolve([]) };
  };
  s.autoUpdater.nextCheck = failingDownload;
  for (let i = 0; i < 3; i++) {
    await s.updater.check({ manual: false });
    s.autoUpdater.emit('error', new Error('sha512 checksum mismatch'));
    await flush();
  }
  const errors = s.delays.filter(d => d.result === 'error');
  assert.deepEqual(errors.map(d => d.failures), [1, 2, 3], 'the retry delay grows 15 -> 30 -> 60 min');
  assert.equal(s.sent.filter(x => x.type === 'error').length, 3);
  // a download that finishes resets the count
  await s.updater.check({ manual: false });
  s.autoUpdater.finishDownload('0.5.1');
  assert.equal(s.updater.state().status.type, 'ready');
  const t = setup();
  t.updater.configure();
  t.autoUpdater.nextCheck = failingDownload;
  await t.updater.check({ manual: false });
  t.autoUpdater.emit('error', new Error('ENOSPC'));
  t.autoUpdater.nextCheck = null;
  await t.updater.check({ manual: false });
  t.autoUpdater.nextCheck = failingDownload;
  await t.updater.check({ manual: false });
  t.autoUpdater.emit('error', new Error('ENOSPC'));
  assert.equal(t.delays.slice(-1)[0].failures, 1, 'update-not-available in between reset the download count');
});

test('updater: auto turned back on while an update is ready adds the install-on-quit handler', async () => {
  const s = setup();
  s.updater.configure();
  s.autoUpdater.nextCheck = findsUpdate('0.5.1');
  await s.updater.check({ manual: false });
  await s.updater.setAuto(false);
  assert.equal(s.autoUpdater.autoInstallOnAppQuit, false);
  s.autoUpdater.finishDownload('0.5.1');
  assert.equal(s.autoUpdater.quitHandlerAdded, false, 'finished with auto off: electron-updater adds no handler');
  await s.updater.setAuto(true);
  assert.equal(s.autoUpdater.autoInstallOnAppQuit, true);
  assert.equal(s.autoUpdater.quitHandlerAdded, true, 'auto on again: closing VEYVO installs the update');
  // auto off again: the handler stays, its flag says no
  await s.updater.setAuto(false);
  assert.equal(s.autoUpdater.autoInstallOnAppQuit, false);
  // no handler is forced while nothing is ready
  const t = setup({ stored: { v: 1, auto: false, last: null } });
  t.updater.configure();
  await t.updater.setAuto(true);
  assert.equal(t.autoUpdater.quitHandlerAdded, false);
});

test('updater: resume checks after 30 s only when the last check is over 1 h old', async () => {
  const s = setup({ delay: 10 * 3600e3 });
  s.updater.configure();
  s.updater.start();
  await s.clock.advance(5000);
  assert.equal(s.autoUpdater.checks, 1);
  await s.clock.advance(30 * 60e3);
  s.updater.onResume();
  await s.clock.advance(60e3);
  assert.equal(s.autoUpdater.checks, 1, 'last check 30 min ago: nothing');
  await s.clock.advance(31 * 60e3);
  s.updater.onResume();
  await s.clock.advance(29e3);
  assert.equal(s.autoUpdater.checks, 1);
  await s.clock.advance(1e3);
  assert.equal(s.autoUpdater.checks, 2, 'over 1 h: a check 30 s after the resume');
});

test('updater: ready guard; no more checks after update-downloaded, a manual check re-sends ready, ready once per version', async () => {
  const s = setup();
  s.updater.configure();
  s.autoUpdater.nextCheck = findsUpdate('0.5.1');
  s.updater.start();
  await s.clock.advance(5000);
  assert.deepEqual(s.sent.slice(-1)[0], { type: 'available', version: '0.5.1', manual: false, pageUrl: 'https://github.com/PepiBikerBTW/VEYVO/releases/tag/v0.5.1' });
  s.autoUpdater.emit('download-progress', { percent: 41.6, transferred: 416, total: 1000 });
  assert.deepEqual(s.sent.slice(-1)[0], { type: 'progress', percent: 42, transferred: 416, total: 1000, version: '0.5.1' });
  // a timer firing while downloading does not start a second check
  await s.clock.advance(1000);
  assert.equal(s.autoUpdater.checks, 1);
  s.autoUpdater.emit('update-downloaded', { version: '0.5.1' });
  s.autoUpdater.emit('update-downloaded', { version: '0.5.1' });
  assert.deepEqual(s.sent.filter(x => x.type === 'ready'), [{ type: 'ready', version: '0.5.1', install: 'restart', auto: true }]);
  assert.deepEqual(s.clock.pending(), [], 'no timer while ready');
  await s.clock.advance(48 * 3600e3);
  s.updater.onResume();
  await s.clock.advance(60e3);
  assert.equal(s.autoUpdater.checks, 1, 'no checkForUpdates after update-downloaded');
  const before = s.sent.length;
  await s.updater.check({ manual: true });
  assert.equal(s.autoUpdater.checks, 1);
  assert.deepEqual(s.sent.slice(before), [{ type: 'ready', version: '0.5.1', install: 'restart', auto: true }]);
  assert.deepEqual(s.updater.state(), { auto: true, mode: 'desktop', install: 'restart', status: { type: 'ready', version: '0.5.1', install: 'restart', auto: true } });
});

test('updater: a failed downloadPromise causes no unhandledRejection', async () => {
  const s = setup();
  const seen = [];
  const onUnhandled = reason => seen.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    s.updater.configure();
    s.autoUpdater.nextCheck = findsUpdate('0.5.1', { downloadPromise: Promise.reject(new Error('net::ERR_CONNECTION_RESET')) });
    await s.updater.check({ manual: false });
    s.autoUpdater.emit('error', new Error('net::ERR_CONNECTION_RESET'));
    await flush(); await flush();
  } finally { process.off('unhandledRejection', onUnhandled); }
  assert.deepEqual(seen, []);
  const error = s.sent.slice(-1)[0];
  assert.deepEqual(error, { type: 'error', code: 'network', message: 'net::ERR_CONNECTION_RESET', stage: 'download', manual: false });
  assert.equal(s.delays.slice(-1)[0].result, 'error', 'a download error retries on the error schedule');
});

test('updater: a background error keeps current; a manual error is sent exactly once', async () => {
  const s = setup();
  s.updater.configure();
  await s.updater.check({ manual: false });
  assert.deepEqual(s.types(), ['checking', 'current']);
  s.autoUpdater.nextCheck = async u => { const e = new Error('net::ERR_NAME_NOT_RESOLVED\n    at stack line'); u.emit('error', e); throw e; };
  await s.updater.check({ manual: false });
  assert.deepEqual(s.types(), ['checking', 'current'], 'the background error stays quiet');
  assert.equal(s.updater.state().status.type, 'current');
  const long = 'x'.repeat(500) + '\nsecond line';
  s.autoUpdater.nextCheck = async u => { const e = new Error(long); u.emit('error', e); throw e; };
  await s.updater.check({ manual: true });
  const errors = s.sent.filter(x => x.type === 'error');
  assert.equal(errors.length, 1);
  assert.deepEqual(errors[0], { type: 'error', code: 'failed', message: 'x'.repeat(200), stage: 'check', manual: true });
  assert.equal(s.types().filter(t => t === 'checking').length, 2, 'the manual check announces itself');
  // with no status yet, a background error is shown
  const fresh = setup();
  fresh.updater.configure();
  fresh.autoUpdater.nextCheck = async () => { throw new Error('HttpError: 403 Forbidden'); };
  await fresh.updater.check();
  assert.deepEqual(fresh.sent, [{ type: 'checking' }, { type: 'error', code: 'rate_limited', message: 'HttpError: 403 Forbidden', stage: 'check', manual: false }]);
});

test('updater: portable never downloads or installs; newer points at the release tag', async () => {
  const s = setup({ portable: true });
  s.updater.configure();
  assert.equal(s.autoUpdater.autoDownload, false);
  assert.equal(s.autoUpdater.autoInstallOnAppQuit, false);
  s.autoUpdater.nextCheck = findsUpdate('0.5.1');
  await s.updater.check({ manual: false });
  assert.deepEqual(s.sent.slice(-1)[0], { type: 'newer', version: '0.5.1', pageUrl: 'https://github.com/PepiBikerBTW/VEYVO/releases/tag/v0.5.1', portable: true });
  assert.equal(s.autoUpdater.downloads, 0);
  await assert.rejects(s.updater.install(), error => error.code === 'unsupported');
  await s.updater.setAuto(true);
  assert.equal(s.autoUpdater.autoDownload, false, 'auto on still downloads nothing in the portable version');
  assert.equal(s.autoUpdater.downloads, 0);
  assert.equal(s.updater.state().mode, 'portable');
  assert.equal(s.updater.state().install, null);
  assert.equal(s.stored().last.type, 'newer', 'newer is persisted');
});

test('updater: auto off announces the update; install() downloads it; setAuto(true) downloads a waiting one', async () => {
  const s = setup({ stored: { v: 1, auto: false, last: null } });
  s.updater.configure();
  assert.equal(s.autoUpdater.autoDownload, false);
  assert.equal(s.autoUpdater.autoInstallOnAppQuit, false);
  s.autoUpdater.nextCheck = findsUpdate('0.5.1');
  await s.updater.check({ manual: false });
  assert.deepEqual(s.sent.slice(-1)[0], { type: 'available', version: '0.5.1', manual: true, pageUrl: 'https://github.com/PepiBikerBTW/VEYVO/releases/tag/v0.5.1' });
  assert.equal(s.autoUpdater.downloads, 0, 'nothing downloads without a tap');
  await s.updater.install();
  await flush();
  assert.equal(s.autoUpdater.downloads, 1);
  assert.equal(s.autoUpdater.autoInstallOnAppQuit, true);
  await s.updater.install().then(() => assert.fail('no second download'), error => assert.equal(error.code, 'no_update'));
  s.autoUpdater.emit('update-downloaded', { version: '0.5.1' });
  assert.deepEqual(s.sent.slice(-1)[0], { type: 'ready', version: '0.5.1', install: 'restart', auto: false });

  const t = setup({ stored: { v: 1, auto: false, last: null } });
  t.updater.configure();
  t.autoUpdater.nextCheck = findsUpdate('0.5.1');
  await t.updater.check({ manual: false });
  assert.deepEqual(await t.updater.setAuto(true), { auto: true });
  await flush();
  assert.equal(t.autoUpdater.downloads, 1, 'turning auto on downloads the waiting update');
  assert.equal(t.autoUpdater.autoDownload, true);
  assert.equal(t.autoUpdater.autoInstallOnAppQuit, true);
  assert.deepEqual(t.writes.slice(-1)[0], { v: 1, auto: true, last: null });
  assert.deepEqual(await t.updater.setAuto(false), { auto: false });
  assert.equal(t.autoUpdater.autoInstallOnAppQuit, false);
  await assert.rejects(t.updater.setAuto('no'), error => error.code === 'invalid_request');
  // nothing waiting: install() rejects no_update
  const u = setup();
  u.updater.configure();
  await u.updater.check();
  await assert.rejects(u.updater.install(), error => error.code === 'no_update');
});

test('updater: install() flushes storage before quitAndInstall(true, true); a second call is a no-op', async () => {
  const s = setup();
  s.updater.configure();
  s.autoUpdater.nextCheck = findsUpdate('0.5.1');
  await s.updater.check();
  s.autoUpdater.emit('update-downloaded', { version: '0.5.1' });
  await s.updater.install();
  await s.updater.install();
  assert.deepEqual(s.order, ['flush', 'defer', 'quitAndInstall']);
  assert.deepEqual(s.autoUpdater.installs, [[true, true]]);
  await s.updater.check({ manual: false });
  assert.equal(s.autoUpdater.checks, 1, 'no check while installing');
  // not packaged: install() does nothing
  const dev = setup({ packaged: false });
  dev.updater.configure();
  assert.equal(await dev.updater.install(), undefined);
  await dev.updater.check({ manual: true });
  assert.deepEqual(dev.sent, [{ type: 'development', version: '0.5.0' }]);
  assert.equal(dev.autoUpdater.checks, 0);
  assert.deepEqual(dev.clock.pending(), [], 'no timer when not packaged');
  assert.equal(dev.updater.state().mode, 'development');
});

test('updater: session-end turns autoInstallOnAppQuit off', () => {
  const s = setup();
  s.updater.configure();
  assert.equal(s.autoUpdater.autoInstallOnAppQuit, true);
  s.updater.onSessionEnd();
  assert.equal(s.autoUpdater.autoInstallOnAppQuit, false);
});

test('updater: current and newer are persisted; the saved result is dropped after a version change', async () => {
  const s = setup({ version: '0.5.0' });
  s.updater.configure();
  await s.updater.check();
  const last = s.stored().last;
  assert.equal(last.type, 'current');
  assert.equal(last.version, '0.5.0');
  assert.equal(last.installed, '0.5.0');
  assert.match(last.checkedAt, /^\d{4}-\d{2}-\d{2}T/);
  const restarted = setup({ version: '0.5.0', stored: s.stored() });
  assert.deepEqual(restarted.updater.state().status, { type: 'current', version: '0.5.0', checkedAt: last.checkedAt, restored: true });
  const upgraded = setup({ version: '0.5.1', stored: s.stored() });
  assert.equal(upgraded.updater.state().status, null, 'recorded by 0.5.0, now 0.5.1');
  // the portable app's restored newer keeps its portable flag (Settings shows the portable text)
  const portable = setup({ version: '0.5.0', portable: true });
  portable.updater.configure();
  portable.autoUpdater.nextCheck = findsUpdate('0.5.1');
  await portable.updater.check();
  const reopened = setup({ version: '0.5.0', portable: true, stored: portable.stored() });
  assert.equal(reopened.updater.state().status.type, 'newer');
  assert.equal(reopened.updater.state().status.portable, true);
  assert.equal(reopened.updater.state().status.restored, true);
  const broken = setup({ stored: 'nonsense' });
  assert.deepEqual(broken.updater.state(), { auto: true, mode: 'desktop', install: 'restart', status: null });
});

test('updater: fileLogger appends ISO lines and rotates at 512 KB', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyvo-log-'));
  const log = fileLogger(() => dir, { now: () => Date.UTC(2026, 10, 29, 8, 0, 0) });
  log.info('Checking for update');
  log.warn('error', { code: 7 });
  const text = fs.readFileSync(path.join(dir, 'updater.log'), 'utf8');
  assert.equal(text, '2026-11-29T08:00:00.000Z info Checking for update\n2026-11-29T08:00:00.000Z warn error { code: 7 }\n');
  fs.writeFileSync(path.join(dir, 'updater.log'), 'x'.repeat(512 * 1024 - 10));
  log.error(new Error('boom'));
  assert.equal(fs.statSync(path.join(dir, 'updater.old.log')).size, 512 * 1024 - 10);
  assert.match(fs.readFileSync(path.join(dir, 'updater.log'), 'utf8'), /^2026-11-29T08:00:00.000Z error Error: boom/);
  assert.equal(fs.readFileSync(path.join(dir, 'updater.log'), 'utf8').split('\n').length, 2, 'one line, stack folded');
  fs.rmSync(dir, { recursive: true, force: true });
  // an unwritable folder never throws
  const blocked = path.join(os.tmpdir(), 'veyvo-log-file-' + process.pid);
  fs.writeFileSync(blocked, '');
  assert.doesNotThrow(() => fileLogger(blocked).info('ignored'));
  fs.rmSync(blocked, { force: true });
});

test('updater: updateErrorKind and firstLine', () => {
  const coded = (code, message) => Object.assign(new Error(message), { code });
  const table = [
    [new Error('net::ERR_INTERNET_DISCONNECTED'), 'network'],
    [coded('ERR_UPDATER_LATEST_VERSION_NOT_FOUND', 'Unable to find latest version on GitHub, please ensure a production release exists: Error: net::ERR_INTERNET_DISCONNECTED'), 'network'],
    [coded('ENOTFOUND', 'getaddrinfo ENOTFOUND github.com'), 'network'],
    [new Error('connect ETIMEDOUT 140.82.121.4:443'), 'network'],
    [new Error('read ECONNRESET'), 'network'],
    [new Error('socket hang up'), 'network'],
    [coded('ERR_UPDATER_LATEST_VERSION_NOT_FOUND', 'Unable to find latest version on GitHub'), 'not_published'],
    [coded('ERR_UPDATER_CHANNEL_FILE_NOT_FOUND', 'Cannot find latest.yml'), 'not_published'],
    [new Error('ERR_UPDATER_NO_PUBLISHED_VERSIONS: No published versions on GitHub'), 'not_published'],
    [new Error('HttpError: 403 Forbidden "rate limit exceeded"'), 'rate_limited'],
    [new Error('HttpError: 429'), 'rate_limited'],
    [new Error('HttpError: 4030 is not a status'), 'failed'],
    [new Error('sha512 checksum mismatch'), 'failed'],
    [null, 'failed'],
    ['string error', 'failed']
  ];
  for (const [error, kind] of table) assert.equal(updateErrorKind(error), kind, String(error && error.message || error));
  assert.equal(firstLine('one\r\ntwo'), 'one');
  assert.equal(firstLine(null), '');
  assert.equal(firstLine('y'.repeat(300)).length, 200);
});

test('preload: exposes updaterState and setAutoUpdate on their channels', async () => {
  const exposed = {};
  const invoked = [];
  const ipcRenderer = { invoke: (channel, ...args) => { invoked.push([channel, ...args]); return Promise.resolve(); }, on() {}, removeListener() {} };
  const sandboxRequire = name => { if (name !== 'electron') throw new Error('sandboxed preload cannot require ' + name); return { contextBridge: { exposeInMainWorld: (key, api) => { exposed[key] = api; } }, ipcRenderer }; };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'electron', 'preload.js'), 'utf8'), { require: sandboxRequire });
  const api = exposed.veyvo;
  assert.equal(typeof api.updaterState, 'function');
  assert.equal(typeof api.setAutoUpdate, 'function');
  await api.updaterState();
  await api.setAutoUpdate(false);
  await api.checkForUpdates({ manual: true });
  await api.checkForUpdates();
  await api.checkForUpdates({ manual: 'yes' });
  assert.deepEqual(JSON.parse(JSON.stringify(invoked)), [['updater-state'], ['updater-set-auto', false], ['updater-check', { manual: true }], ['updater-check', { manual: false }], ['updater-check', { manual: false }]]);
  const main = fs.readFileSync(path.join(ROOT, 'electron', 'main.js'), 'utf8');
  for (const channel of ['updater-state', 'updater-set-auto']) assert.match(main, new RegExp("\\bhandle\\('" + channel + "'"), channel);
});
