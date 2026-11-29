// electron/main.js under Node with a fake 'electron' module: the IPC handlers that touch the disk or
// the browser (backup snapshots and their safety copies, the Strava connect flow, the updater
// channels). No window opens: app.whenReady() never resolves here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const MAIN = path.join(__dirname, '..', 'electron', 'main.js');
const EVENT = { senderFrame: { url: 'file:///C:/VEYVO/src/index.html', parent: null } };

function fakeAutoUpdater() {
  const emitter = new EventEmitter();
  const calls = { checkForUpdates: 0, downloadUpdate: 0, quitAndInstall: [] };
  const autoUpdater = {
    autoDownload: true, autoInstallOnAppQuit: true, allowPrerelease: true, disableWebInstaller: false, logger: null,
    on: (name, fn) => { emitter.on(name, fn); return autoUpdater; },
    emit: (name, ...args) => emitter.emit(name, ...args),
    checkForUpdates: async () => { calls.checkForUpdates++; return null; },
    downloadUpdate: async () => { calls.downloadUpdate++; return []; },
    quitAndInstall: (...args) => { calls.quitAndInstall.push(args); },
    calls
  };
  return autoUpdater;
}

function loadMain(options = {}) {
  const userData = options.userData || fs.mkdtempSync(path.join(os.tmpdir(), 'veyvo-main-'));
  const handlers = {};
  const shell = { openExternal: async () => {} };
  const noop = () => {};
  const electron = {
    app: {
      getPath: () => userData, getVersion: () => '0.4.0-test', isPackaged: options.packaged === true,
      requestSingleInstanceLock: () => true, setAppUserModelId: noop, on: noop, quit: noop,
      whenReady: () => new Promise(noop)
    },
    BrowserWindow: { getAllWindows: () => [] },
    ipcMain: { handle: (channel, fn) => { handlers[channel] = fn; } },
    shell,
    safeStorage: { isEncryptionAvailable: () => false },
    dialog: {}, session: { defaultSession: { flushStorageData() {} } }, Notification: function () {},
    powerMonitor: { on: noop }
  };
  const autoUpdater = fakeAutoUpdater();
  const updater = { autoUpdater };
  const original = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return electron;
    if (request === 'electron-updater') return updater;
    return original.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[require.resolve(MAIN)];
    require(MAIN);
  } finally {
    Module._load = original;
  }
  const call = (channel, ...args) => Promise.resolve().then(() => handlers[channel](EVENT, ...args));
  return { userData, handlers, shell, call, autoUpdater, backups: () => fs.readdirSync(path.join(userData, 'backups')).sort() };
}

test('main: a replace/wipe safety copy is its own file; the daily backup and earlier copies are never overwritten', async () => {
  const m = loadMain();
  const daily = await m.call('backup-snapshot', JSON.stringify({ n: 'ORIGINAL' }));
  assert.match(path.basename(daily.path), /^veyvo-\d{4}-\d{2}-\d{2}\.json$/);
  const first = await m.call('backup-snapshot', JSON.stringify({ n: 'BEFORE-REPLACE-1' }), { kind: 'replace' });
  const second = await m.call('backup-snapshot', JSON.stringify({ n: 'BEFORE-REPLACE-2' }), { kind: 'replace' });
  const wipe = await m.call('backup-snapshot', JSON.stringify({ n: 'BEFORE-WIPE' }), { kind: 'wipe' });
  assert.notEqual(first.path, second.path, 'a second replace on the same day keeps the first copy');
  assert.match(path.basename(wipe.path), /-before-wipe\.json$/);
  assert.equal(JSON.parse(fs.readFileSync(daily.path, 'utf8')).n, 'ORIGINAL', 'the daily file still holds the original');
  assert.equal(JSON.parse(fs.readFileSync(first.path, 'utf8')).n, 'BEFORE-REPLACE-1');
  assert.equal(JSON.parse(fs.readFileSync(second.path, 'utf8')).n, 'BEFORE-REPLACE-2');
  assert.equal(m.backups().length, 4);
  const list = await m.call('backup-list');
  assert.deepEqual(list.map(x => x.kind).sort(), ['daily', 'replace', 'replace', 'wipe']);
  assert.ok(list.every(x => /^\d{4}-\d{2}-\d{2}$/.test(x.date)));
  assert.equal(JSON.parse(await m.call('backup-read', path.basename(first.path))).n, 'BEFORE-REPLACE-1', 'a safety copy can be restored');
  await assert.rejects(m.call('backup-snapshot', '{}', { kind: '../evil' }), /invalid_data/);
  // pruning counts daily backups and safety copies separately
  const dir = path.join(m.userData, 'backups');
  for (let i = 1; i <= 20; i++) fs.writeFileSync(path.join(dir, 'veyvo-2025-01-' + String(i).padStart(2, '0') + '.json'), '{}');
  await m.call('backup-snapshot', '{}');
  const names = m.backups();
  assert.equal(names.filter(n => !n.includes('-before-')).length, 14, '14 daily backups');
  assert.equal(names.filter(n => n.includes('-before-')).length, 3, 'every safety copy is still there');
  fs.rmSync(m.userData, { recursive: true, force: true });
});

test('main: strava-connect rejects (and stops listening) when the browser cannot be opened', async () => {
  const m = loadMain();
  m.shell.openExternal = async () => { throw new Error('ShellExecute failed'); };
  let timer;
  const result = await Promise.race([
    m.call('strava-connect', 'secret-123456').then(() => 'resolved', error => error),
    new Promise(resolve => { timer = setTimeout(() => resolve('pending'), 3000); })
  ]);
  clearTimeout(timer);
  assert.ok(result instanceof Error, 'the connect attempt settles: ' + result);
  assert.equal(result.code, 'failed');
  assert.match(result.message, /ShellExecute failed/);
  // a browser that opens still gives { pending: true }
  m.shell.openExternal = async () => {};
  assert.deepEqual(await m.call('strava-connect', 'secret-123456'), { pending: true });
  await m.call('strava-disconnect');
  fs.rmSync(m.userData, { recursive: true, force: true });
});

test('main: updater-state in development, auto on by default, no status yet', async () => {
  const m = loadMain();
  assert.deepEqual(await m.call('updater-state'), { auto: true, mode: 'development', install: null, status: null });
  fs.rmSync(m.userData, { recursive: true, force: true });
});

test('main: updater-set-auto takes a boolean only and persists it in userData/updater-state.json', async () => {
  const m = loadMain();
  for (const bad of ['yes', 1, null, undefined, { enabled: false }]) {
    await assert.rejects(m.call('updater-set-auto', bad), error => error.code === 'invalid_request' && /\[invalid_request\]/.test(error.message), String(bad));
  }
  assert.equal(fs.existsSync(path.join(m.userData, 'updater-state.json')), false, 'a rejected value writes nothing');
  assert.deepEqual(await m.call('updater-set-auto', false), { auto: false });
  const saved = JSON.parse(fs.readFileSync(path.join(m.userData, 'updater-state.json'), 'utf8'));
  assert.equal(saved.v, 1);
  assert.equal(saved.auto, false);
  assert.equal((await m.call('updater-state')).auto, false);
  const again = loadMain({ userData: m.userData });
  assert.equal((await again.call('updater-state')).auto, false, 'a restart reads the saved setting back');
  assert.deepEqual(await again.call('updater-set-auto', true), { auto: true });
  assert.equal(JSON.parse(fs.readFileSync(path.join(m.userData, 'updater-state.json'), 'utf8')).auto, true);
  fs.rmSync(m.userData, { recursive: true, force: true });
});

test('main: updater-install and updater-check do nothing to electron-updater when not packaged', async () => {
  const m = loadMain();
  assert.equal(await m.call('updater-install'), undefined);
  await m.call('updater-check', { manual: true });
  await m.call('updater-check');
  assert.deepEqual(m.autoUpdater.calls, { checkForUpdates: 0, downloadUpdate: 0, quitAndInstall: [] });
  fs.rmSync(m.userData, { recursive: true, force: true });
});

test('main: PORTABLE_EXECUTABLE_FILE in a packaged app means the portable mode', async () => {
  const before = process.env.PORTABLE_EXECUTABLE_FILE;
  process.env.PORTABLE_EXECUTABLE_FILE = 'C:\\Users\\me\\VEYVO-Portable.exe';
  let m;
  try { m = loadMain({ packaged: true }); } finally {
    if (before === undefined) delete process.env.PORTABLE_EXECUTABLE_FILE; else process.env.PORTABLE_EXECUTABLE_FILE = before;
  }
  assert.deepEqual(await m.call('updater-state'), { auto: true, mode: 'portable', install: null, status: null });
  await assert.rejects(m.call('updater-install'), error => error.code === 'unsupported');
  const installed = loadMain({ packaged: true });
  assert.equal((await installed.call('updater-state')).mode, 'desktop');
  assert.equal((await installed.call('updater-state')).install, 'restart');
  fs.rmSync(m.userData, { recursive: true, force: true });
  fs.rmSync(installed.userData, { recursive: true, force: true });
});
