// Windows update controller around electron-updater. Every Electron and timer API comes in through
// `deps`, so tests/updater-main.test.js drives it with a fake autoUpdater and fake timers. Nothing
// here touches autoUpdater until configure() runs (main.js calls it in app.whenReady()).
//
// Statuses sent to the renderer ('updater-status') follow the C4 vocabulary of src/platform.js:
// checking, available{version, manual}, progress, ready{version, install:'restart', auto}, current,
// newer{version, pageUrl, portable}, error{code, message, stage, manual}, development.
//
// Schedule: the first check runs 5 s after the page loaded (start), then a setTimeout chain whose
// delays come from deps.nextDelay (Platform.util.nextUpdateDelay). A resume from sleep checks after
// 30 s when the last check is over 1 h old. No timer runs while an update is ready to install.
// Checks continue when automatic updates are off; nothing then downloads without a tap.
const fs = require('fs');
const path = require('path');
const util = require('util');

const RELEASE_PAGE_PREFIX = 'https://github.com/PepiBikerBTW/VEYVO/releases/tag/v';
const LOG_FILE = 'updater.log';
const OLD_LOG_FILE = 'updater.old.log';
const LOG_MAX_BYTES = 512 * 1024;
const DEFAULT_TIMING = Object.freeze({ firstCheckMs: 5000, resumeGapMs: 3600e3, resumeDelayMs: 30e3, everyMs: 4 * 3600e3 });
const NETWORK_RE = /net::ERR_|ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENETUNREACH|socket hang up/i;
const NOT_PUBLISHED_RE = /ERR_UPDATER_(CHANNEL_FILE_NOT_FOUND|LATEST_VERSION_NOT_FOUND|NO_PUBLISHED_VERSIONS)/;
const RATE_LIMIT_RE = /\b(403|429)\b/;
const PERSISTED_TYPES = ['current', 'newer'];

/** The first line of an error message, at most 200 characters. */
function firstLine(message) {
  return String(message == null ? '' : message).split(/\r?\n/)[0].trim().slice(0, 200);
}

/**
 * electron-updater error -> 'network' | 'not_published' | 'rate_limited' | 'failed'. Network runs first:
 * ERR_UPDATER_LATEST_VERSION_NOT_FOUND also wraps a lost connection.
 */
function updateErrorKind(error) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  const message = error && error.message != null ? String(error.message) : String(error == null ? '' : error);
  const text = code + ' ' + message;
  if (NETWORK_RE.test(text)) return 'network';
  if (NOT_PUBLISHED_RE.test(text)) return 'not_published';
  if (RATE_LIMIT_RE.test(message)) return 'rate_limited';
  return 'failed';
}

/**
 * { info, warn, error, debug } appending 'ISO level message' lines to <dir>/updater.log. Past 512 KB the
 * file becomes updater.old.log (replacing the previous one). `dir` may be a function, resolved on the
 * first write. Write errors are ignored: logging never breaks an update.
 */
function fileLogger(dir, options) {
  const o = options || {};
  const maxBytes = Number.isInteger(o.maxBytes) && o.maxBytes > 0 ? o.maxBytes : LOG_MAX_BYTES;
  const now = typeof o.now === 'function' ? o.now : Date.now;
  let folder = null;
  function write(level, args) {
    try {
      if (!folder) { folder = typeof dir === 'function' ? dir() : dir; fs.mkdirSync(folder, { recursive: true }); }
      const file = path.join(folder, LOG_FILE);
      const line = `${new Date(now()).toISOString()} ${level} ${util.format(...args).replace(/\r?\n/g, ' | ')}\n`;
      let size = 0;
      try { size = fs.statSync(file).size; } catch {}
      if (size > 0 && size + Buffer.byteLength(line) > maxBytes) {
        try { fs.renameSync(file, path.join(folder, OLD_LOG_FILE)); } catch {}
      }
      fs.appendFileSync(file, line);
    } catch {}
  }
  return {
    info: (...args) => write('info', args),
    warn: (...args) => write('warn', args),
    error: (...args) => write('error', args),
    debug: (...args) => write('debug', args)
  };
}

/**
 * createUpdater(deps) -> { configure, start, check, install, state, setAuto, onResume, onSessionEnd }
 * deps: autoUpdater, app, send(status), flushStorage(), readState() -> object|null (sync),
 *       writeState(obj) -> Promise, log, portable, fail(code, message) -> Error,
 *       nextDelay({ result, failures, random }), now, setTimeout, clearTimeout, random, setImmediate,
 *       timing? ({ firstCheckMs, resumeGapMs, resumeDelayMs, everyMs })
 */
function createUpdater(deps) {
  const d = deps || {};
  const app = d.app;
  const log = d.log || { info() {}, warn() {}, error() {}, debug() {} };
  const portable = Boolean(d.portable);
  const T = { ...DEFAULT_TIMING, ...(d.timing || {}) };
  const now = d.now || Date.now;
  const setTimer = d.setTimeout || setTimeout;
  const clearTimer = d.clearTimeout || clearTimeout;
  const random = d.random || Math.random;
  const defer = d.setImmediate || setImmediate;
  const nextDelay = typeof d.nextDelay === 'function' ? d.nextDelay : () => T.everyMs;
  const fail = d.fail || ((code, message) => Object.assign(new Error(`[${code}] ${message || code}`), { code }));

  let loaded = false;
  let persisted = { v: 1, auto: true, last: null };
  let configured = false;
  let started = false;
  // 'idle' | 'checking' | 'downloading' | 'ready'
  let phase = 'idle';
  let manualCheck = false;
  let downloadManual = false;
  let installing = false;
  let failures = 0;          // failed checks in a row (network and other real errors only)
  let downloadFailures = 0;  // failed downloads in a row: their own backoff, a good check does not reset it
  let lastCheckAt = 0;
  let lastStatus = null;
  let readyVersion = null;
  let available = null; // { version, manual } while a found update waits for a tap (auto off)
  let timer = null;
  let resumeTimer = null;

  const packaged = () => Boolean(app && app.isPackaged);
  const version = () => app.getVersion();
  const mode = () => (!packaged() ? 'development' : portable ? 'portable' : 'desktop');
  const autoOn = () => persisted.auto && !portable;

  function load() {
    if (loaded) return;
    loaded = true;
    let raw = null;
    try { raw = d.readState ? d.readState() : null; } catch (error) { log.warn('updater state unreadable:', error && error.message); }
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      persisted = { v: 1, auto: typeof raw.auto === 'boolean' ? raw.auto : true, last: raw.last && typeof raw.last === 'object' ? raw.last : null };
    }
  }
  function save() {
    return Promise.resolve().then(() => d.writeState({ v: 1, auto: persisted.auto, last: persisted.last }));
  }
  /** The persisted current/newer result, only while it was recorded by this installed version. */
  function restoredLast() {
    const last = persisted.last;
    if (!last || PERSISTED_TYPES.indexOf(last.type) < 0 || last.installed !== version()) return null;
    const status = { type: last.type, version: typeof last.version === 'string' ? last.version : null, checkedAt: typeof last.checkedAt === 'string' ? last.checkedAt : null, restored: true };
    if (typeof last.pageUrl === 'string') status.pageUrl = last.pageUrl;
    // only the portable app emits `newer` on Windows; its Settings text says so
    if (last.type === 'newer' && portable) status.portable = true;
    return status;
  }
  function applyFlags() {
    d.autoUpdater.autoDownload = autoOn();
    d.autoUpdater.autoInstallOnAppQuit = autoOn();
  }
  /**
   * electron-updater adds its install-on-quit hook only when a download finishes with
   * autoInstallOnAppQuit set. Switched on later (auto back on, or a tap during a download made with auto
   * off), the hook has to be added now. addQuitHandler is idempotent; the hook re-reads the flag at quit.
   */
  function ensureQuitHandler() {
    const u = d.autoUpdater;
    if (!u.autoInstallOnAppQuit || typeof u.addQuitHandler !== 'function') return;
    try { u.addQuitHandler(); } catch (error) { log.warn('quit handler not added:', error && error.message); }
  }

  /** Remembers the status (also without a window) and sends it to the renderer. */
  function emit(status) {
    lastStatus = status;
    try { d.send(status); } catch (error) { log.warn('updater status not sent:', error && error.message); }
    if (PERSISTED_TYPES.indexOf(status.type) >= 0) {
      persisted.last = { type: status.type, version: status.version, pageUrl: status.pageUrl || null, checkedAt: new Date(now()).toISOString(), installed: version() };
      save().catch(error => log.warn('updater state not saved:', error && error.message));
    }
  }

  function clearSchedule() {
    if (timer) { clearTimer(timer); timer = null; }
  }
  function scheduleNext(result, count) {
    clearSchedule();
    if (!packaged() || phase === 'ready' || installing) return;
    const ms = nextDelay({ result, failures: count == null ? failures : count, random: random() });
    timer = setTimer(() => { timer = null; check({ manual: false }); }, ms);
  }

  function startDownload(manual) {
    phase = 'downloading';
    downloadManual = manual;
    available = null;
    Promise.resolve().then(() => d.autoUpdater.downloadUpdate()).catch(error => log.warn('download failed:', error && error.message));
  }

  function configure() {
    if (configured) return;
    configured = true;
    load();
    const u = d.autoUpdater;
    u.logger = log;
    u.disableWebInstaller = true;
    u.allowPrerelease = false;
    applyFlags();
    u.on('checking-for-update', () => {
      if (manualCheck || !lastStatus) emit({ type: 'checking' });
    });
    u.on('update-available', info => {
      const v = String(info && info.version || '');
      const pageUrl = RELEASE_PAGE_PREFIX + v;
      if (portable) { emit({ type: 'newer', version: v, pageUrl, portable: true }); return; }
      if (autoOn()) {
        phase = 'downloading';
        downloadManual = manualCheck;
        available = null;
        emit({ type: 'available', version: v, manual: false, pageUrl });
      } else {
        available = { version: v, manual: true };
        emit({ type: 'available', version: v, manual: true, pageUrl });
      }
    });
    u.on('update-not-available', () => {
      available = null;
      downloadFailures = 0;
      emit({ type: 'current', version: version() });
    });
    u.on('download-progress', p => {
      const progress = p || {};
      const status = { type: 'progress', percent: Math.max(0, Math.min(100, Math.round(Number(progress.percent) || 0))), transferred: Number(progress.transferred) || 0, total: Number(progress.total) || 0 };
      if (lastStatus && lastStatus.version) status.version = lastStatus.version;
      emit(status);
    });
    u.on('update-downloaded', info => {
      const v = String(info && info.version || '');
      phase = 'ready';
      available = null;
      downloadFailures = 0;
      clearSchedule();
      if (resumeTimer) { clearTimer(resumeTimer); resumeTimer = null; }
      if (readyVersion === v) return;
      readyVersion = v;
      emit({ type: 'ready', version: v, install: 'restart', auto: persisted.auto });
    });
    u.on('error', error => {
      // A failed check rejects checkForUpdates() and is reported there; only download errors land here.
      log.error('updater error:', error && (error.stack || error.message));
      if (phase !== 'downloading') return;
      phase = 'idle';
      // its own counter: the check before it succeeded (and reset `failures`), so a download that keeps
      // failing still backs off 15 -> 30 -> 60 -> 120 min
      downloadFailures++;
      const kind = updateErrorKind(error);
      emit({ type: 'error', code: kind === 'failed' ? 'update_download' : kind, message: firstLine(error && error.message || 'Update failed'), stage: 'download', manual: downloadManual });
      scheduleNext('error', downloadFailures);
    });
  }

  /** Called once the page has loaded: the first check runs after firstCheckMs. */
  function start() {
    if (started) return;
    started = true;
    clearSchedule();
    timer = setTimer(() => { timer = null; check({ manual: false }); }, T.firstCheckMs);
  }

  async function check(options) {
    load();
    const manual = Boolean(options && options.manual === true);
    if (!packaged()) { emit({ type: 'development', version: version() }); return; }
    if (installing) return;
    if (phase === 'ready' || phase === 'checking' || phase === 'downloading') {
      if (manual) {
        try { d.send(lastStatus || { type: 'checking' }); } catch {}
      } else if (phase === 'downloading' && !timer) {
        scheduleNext('ok');
      }
      return;
    }
    phase = 'checking';
    manualCheck = manual;
    let result = 'ok';
    try {
      const r = await d.autoUpdater.checkForUpdates();
      if (r && r.downloadPromise && typeof r.downloadPromise.catch === 'function') r.downloadPromise.catch(error => log.warn('download failed:', error && error.message));
      failures = 0;
    } catch (error) {
      const kind = updateErrorKind(error);
      result = kind === 'not_published' || kind === 'rate_limited' ? kind : 'error';
      // not_published and rate_limited have their own delays and do not count as failures
      if (result === 'error') failures++;
      log.warn('update check failed:', kind, error && error.message);
      const quiet = !manual && lastStatus && ['checking', 'error', 'development'].indexOf(lastStatus.type) < 0;
      if (!quiet) emit({ type: 'error', code: kind, message: firstLine(error && error.message || 'Update failed'), stage: 'check', manual });
    } finally {
      if (phase === 'checking') phase = 'idle';
      manualCheck = false;
      lastCheckAt = now();
      scheduleNext(result);
    }
  }

  async function install() {
    load();
    if (!packaged()) return;
    if (portable) throw fail('unsupported', 'the portable version cannot update itself');
    if (installing) return;
    if (phase === 'ready') {
      installing = true;
      clearSchedule();
      try { d.flushStorage(); } catch (error) { log.warn('storage not flushed:', error && error.message); }
      defer(() => d.autoUpdater.quitAndInstall(true, true));
      return;
    }
    if (available && available.manual && phase === 'idle') {
      d.autoUpdater.autoInstallOnAppQuit = true;
      startDownload(true);
      return;
    }
    throw fail('no_update', 'no update is waiting');
  }

  async function setAuto(enabled) {
    load();
    if (typeof enabled !== 'boolean') throw fail('invalid_request', 'auto must be a boolean');
    const before = persisted.auto;
    persisted.auto = enabled;
    try { await save(); } catch (error) {
      persisted.auto = before;
      throw fail('failed', firstLine(error && error.message || 'the setting could not be saved'));
    }
    if (configured) {
      applyFlags();
      if (phase === 'ready') ensureQuitHandler();
      if (enabled && !portable && available && available.manual && phase === 'idle' && packaged()) startDownload(false);
    }
    return { auto: persisted.auto };
  }

  function state() {
    load();
    const m = mode();
    return { auto: persisted.auto, mode: m, install: m === 'desktop' ? 'restart' : null, status: lastStatus || restoredLast() };
  }

  /** powerMonitor 'resume': check after 30 s when the last check is over 1 h old. */
  function onResume() {
    if (!packaged() || phase === 'ready' || installing) return;
    if (now() - lastCheckAt <= T.resumeGapMs) return;
    if (resumeTimer) clearTimer(resumeTimer);
    resumeTimer = setTimer(() => { resumeTimer = null; check({ manual: false }); }, T.resumeDelayMs);
  }

  /** Windows is logging off or shutting down: never start the installer then. */
  function onSessionEnd() {
    d.autoUpdater.autoInstallOnAppQuit = false;
  }

  return { configure, start, check, install, state, setAuto, onResume, onSessionEnd };
}

module.exports = { createUpdater, updateErrorKind, firstLine, fileLogger };
