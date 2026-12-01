// VEYVO accounts HTTP API (docs/accounts.md). Node only, no dependencies. The server never sees a password,
// a recovery code or anything that decrypts a backup: it stores hashes of derived keys and ciphertext.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const { randomBytes, createHash, createHmac, scrypt, timingSafeEqual } = require('node:crypto');

const LIMITS = Object.freeze({
  bodyBytes: 5 * 1024 * 1024, smallBodyBytes: 16 * 1024, blobBytes: 3 * 1024 * 1024,
  iterationsMin: 600000, iterationsMax: 2000000, sessionDays: 365, unusedDays: 30, recoverMinutes: 15,
  accounts: 5000, totalBytes: 60 * 1024 ** 3, freeBytes: 2 * 1024 ** 3,
  transfers: 10, transfersPerNetwork: 2, transfersPerWide: 3, stallMs: 10e3, stallBytes: 32 * 1024, stallFrom: 256 * 1024, perNetwork: 10, scryptRunning: 3, scryptWaiting: 48, limiterKeys: 100000,
  smallBodyMs: 10e3, bigBodyMs: 90e3, responseMs: 100e3
});
// [requests, per milliseconds] for one network (IPv4 address, IPv6 /64; a whole /48 gets WIDE times as much).
// login: attempts of a network; loginPair(Day): attempts of a network at one email (a right password gives its attempt back);
// loginEmail: all networks together at one email. It takes 20 networks a whole day of guessing to reach it; signed-in
// devices and the recovery code do not depend on it.
const RATES = Object.freeze({
  any: [300, 60e3], prelogin: [60, 15 * 60e3], login: [30, 15 * 60e3], loginPair: [10, 15 * 60e3], loginPairDay: [50, 86400e3], loginEmail: [1000, 86400e3],
  register: [10, 86400e3], registerAll: [300, 86400e3], recover: [10, 60 * 60e3], backup: [240, 60 * 60e3], confirm: [10, 15 * 60e3]
});
const WIDE = 4;

class HttpError extends Error { constructor(status, code, extra) { super(code); this.status = status; this.code = code; this.extra = extra || {}; } }
const bad = code => { throw new HttpError(400, code || 'invalid'); };
const sha = x => createHash('sha256').update(x).digest('hex');
const scryptHash = (value, salt) => new Promise((ok, no) => scrypt(value, Buffer.from(salt, 'hex'), 32, { N: 16384, r: 8, p: 1 }, (e, k) => (e ? no(e) : ok(k.toString('hex')))));
const same = (a, b) => { const x = Buffer.from(a, 'hex'), y = Buffer.from(b, 'hex'); return x.length === y.length && timingSafeEqual(x, y); };

/** The one stored form of an email: NFC, trimmed, lower case; null when it is not an email. */
function normalizeEmail(raw) {
  if (typeof raw !== 'string' || raw.length > 254) return null;
  const e = raw.normalize('NFC').trim().toLowerCase();
  return /^[^\s@<>"',;:\\()[\]\u0000-\u001f\u007f]{1,64}@[^\s@<>"',;:\\()[\]\u0000-\u001f\u007f]+\.[^\s@.]{2,}$/u.test(e) && e.length <= 254 ? e : null;
}
const b64 = (v, min, max) => {
  if (typeof v !== 'string' || v.length > Math.ceil(max / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(v)) return bad();
  const buf = Buffer.from(v, 'base64');
  if (buf.length < min || buf.length > max || buf.toString('base64') !== v) return bad();
  return buf;
};
const text = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) : '');

/** The key of an address in the limits: IPv4 as it is, IPv6 by its /64 (one household). */
function network(ip) {
  const v4 = /^(?:::ffff:)?(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4) return v4[1];
  if (!ip.includes(':')) return ip;
  const [a, b] = ip.toLowerCase().split('::'), head = a ? a.split(':') : [], tail = b ? b.split(':') : [];
  const full = b === undefined ? head : head.concat(Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), tail);
  return full.slice(0, 4).map(x => x.replace(/^0+(?=.)/, '')).join(':');
}

/** The /48 of an IPv6 /64 key, or null. */
const wide = net => (net.includes(':') ? net.split(':').slice(0, 3).join(':') + '/48' : null);

/** Counts per key in a sliding window. Every entry expires by its own span; the map never grows over maxKeys. */
function rateLimiter(now, maxKeys) {
  const hits = new Map();           // key -> { until, list }
  let swept = now();
  function sweep() { const t = now(); swept = t; for (const [k, e] of hits) if (e.until <= t) hits.delete(k); }
  return {
    size: () => hits.size,
    /** 0, or the seconds to wait. */
    take(name, key, factor) {
      const [max, span] = RATES[name], t = now(), k = name + '|' + key;
      if (t - swept > 60e3) sweep();
      let e = hits.get(k);
      const list = e ? e.list.filter(x => t - x < span) : [];
      if (list.length >= max * (factor || 1)) { e.list = list; return Math.ceil((span - (t - list[0])) / 1000); }
      if (!e) {
        if (hits.size >= maxKeys) sweep();
        if (hits.size >= maxKeys) hits.delete(hits.keys().next().value);
      }
      list.push(t);
      hits.set(k, { until: t + span, list });
      return 0;
    },
    give(name, key) { const e = hits.get(name + '|' + key); if (e) { e.list.pop(); if (!e.list.length) hits.delete(name + '|' + key); } }
  };
}

function createApp(opts) {
  const { store, secret, log = () => {}, now = () => Date.now(), privacyVersions = ['2026-12'], registration = () => true } = opts;
  const freeBytes = opts.freeBytes || (() => { const f = fs.statfsSync(store.dir); return f.bavail * f.bsize; });
  const deadlines = Object.assign({ smallBodyMs: LIMITS.smallBodyMs, bigBodyMs: LIMITS.bigBodyMs, responseMs: LIMITS.responseMs, stallMs: LIMITS.stallMs }, opts.deadlines);
  const rate = rateLimiter(now, opts.limiterKeys || LIMITS.limiterKeys);
  const tickets = new Map();        // recovery tickets in memory: hash -> { id, until, auth, recovery }
  const keyOf = email => createHmac('sha256', secret).update('rate|' + email).digest('hex');
  const limit = (name, key) => { const wait = rate.take(name, key); if (wait) throw new HttpError(429, 'too_many', { retryAfter: wait }); };
  const limitNet = (name, net) => {
    limit(name, net);
    const w = wide(net), wait = w && rate.take(name, w, WIDE);
    if (wait) throw new HttpError(429, 'too_many', { retryAfter: wait });
  };
  const busy = () => { throw new HttpError(503, 'busy', { retryAfter: 5 }); };
  // at most a few scrypt runs at a time and a short queue: more is refused instead of piling up
  let running = 0;
  const waiting = [];
  async function hashed(value, salt) {
    if (running >= LIMITS.scryptRunning) {
      if (waiting.length >= LIMITS.scryptWaiting) busy();
      await new Promise(r => waiting.push(r));
    } else running += 1;
    try { return await scryptHash(value, salt); } finally { const next = waiting.shift(); if (next) next(); else running -= 1; }
  }
  // transfers of backups: one per account, two per network, three per IPv6 /48, a few together (each one holds megabytes)
  const moving = new Map();         // account -> network
  function transfer(id, net) {
    const now = [...moving.values()], w = wide(net);
    if (moving.has(id) || now.length >= LIMITS.transfers || now.filter(x => x === net).length >= LIMITS.transfersPerNetwork
      || (w && now.filter(x => wide(x) === w).length >= LIMITS.transfersPerWide)) busy();
    moving.set(id, net);
    let open = true;
    return () => { if (open) { open = false; moving.delete(id); } };
  }
  const inFlight = new Map();       // network -> requests being handled
  const emailOf = body => normalizeEmail(body.email) || bad('email_invalid');

  /** Checks everything first (synchronous); the returned function does the slow hashing. */
  function passwordFields(body) {
    const kdf = body.kdf && typeof body.kdf === 'object' ? body.kdf : bad();
    if (!Number.isInteger(kdf.iterations) || kdf.iterations < LIMITS.iterationsMin || kdf.iterations > LIMITS.iterationsMax) bad();
    const kdfSalt = b64(kdf.salt, 16, 32).toString('base64'), auth = b64(body.auth, 32, 32);
    const authSalt = randomBytes(16).toString('hex'), wrappedPassword = b64(body.wrappedPassword, 60, 60).toString('base64');
    return async () => ({ kdfSalt, kdfIterations: kdf.iterations, authSalt, authHash: await hashed(auth, authSalt), wrappedPassword });
  }
  const recoveryFields = body => ({ recoveryHash: sha(b64(body.recoveryAuth, 32, 32)), wrappedRecovery: b64(body.wrappedRecovery, 60, 60).toString('base64') });
  function startSession(id, device) {
    const token = randomBytes(32).toString('base64url');
    store.addSession(id, sha(token), text(device, 60) || 'VEYVO', now());
    return token;
  }
  async function checkAuth(account, raw) {
    const auth = b64(raw, 32, 32);
    // an unknown account costs the same work, so the answer time says nothing
    const hash = await hashed(auth, account ? account.auth_salt : '00'.repeat(16));
    if (!account || !same(hash, account.auth_hash)) return false;
    // nothing may have changed while it was checked (a new password, a deletion)
    const fresh = store.byId(account.id);
    return !!fresh && fresh.auth_hash === account.auth_hash;
  }
  function sessionOf(req) {
    const m = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '');
    const row = m ? store.session(sha(m[1])) : null;
    if (!row) throw new HttpError(401, 'signed_out');
    if (now() - row.used_at > LIMITS.sessionDays * 86400e3) { store.endSession(row.token_hash); throw new HttpError(401, 'signed_out'); }
    if (now() - row.used_at > 3600e3) store.touch(row.token_hash, now());
    return { account: store.byId(row.account_id), hash: row.token_hash, device: row.device };
  }
  async function confirm(s, body) {
    limit('confirm', s.hash);
    if (!await checkAuth(s.account, body.auth)) throw new HttpError(403, 'wrong_password');
    if (!store.session(s.hash)) throw new HttpError(401, 'signed_out');
  }
  const backupRow = b => ({ revision: b.revision, createdAt: b.created_at, bytes: b.bytes, device: b.device, appVersion: b.app_version });

  const routes = {
    'GET /v1/health': async () => ({ ok: true }),
    'POST /v1/prelogin': async (body, req, ip) => {
      const email = emailOf(body);
      limitNet('prelogin', ip);
      const a = store.byEmail(email);
      // a made-up but stable salt for unknown emails: this answer does not tell who has an account
      return { kdf: a ? { salt: a.kdf_salt, iterations: a.kdf_iterations }
        : { salt: createHmac('sha256', secret).update('salt|' + email).digest().subarray(0, 16).toString('base64'), iterations: LIMITS.iterationsMin } };
    },
    'POST /v1/register': async (body, req, ip) => {
      const email = emailOf(body);
      if (!registration()) throw new HttpError(403, 'registration_closed');
      if (body.adult !== true || body.healthConsent !== true || !privacyVersions.includes(body.privacyVersion)) bad('consent_missing');
      const hash = passwordFields(body), recovery = recoveryFields(body);
      if (store.byEmail(email)) { limitNet('register', ip); throw new HttpError(409, 'email_taken'); }
      if (store.count() >= LIMITS.accounts) throw new HttpError(403, 'registration_closed');
      if (freeBytes() < LIMITS.freeBytes) throw new HttpError(507, 'server_full');
      limitNet('register', ip); limit('registerAll', '');
      const fields = Object.assign({ email, now: now(), privacyVersion: body.privacyVersion, healthConsent: body.privacyVersion }, await hash(), recovery);
      if (store.byEmail(email)) throw new HttpError(409, 'email_taken');
      const out = store.tx(() => { const id = store.create(fields); return { status: 201, token: startSession(id, body.device), revision: 0 }; });
      log('register');
      return out;
    },
    'POST /v1/login': async (body, req, ip) => {
      const email = emailOf(body);
      b64(body.auth, 32, 32);
      const pair = ip + '|' + keyOf(email);
      const broad = wide(ip) ? wide(ip) + '|' + keyOf(email) : null;
      limitNet('login', ip); limit('loginPair', pair); limit('loginPairDay', pair);
      const wait = broad && rate.take('loginPairDay', broad, WIDE);
      if (wait) throw new HttpError(429, 'too_many', { retryAfter: wait });
      limit('loginEmail', keyOf(email));
      const a = store.byEmail(email);
      if (!await checkAuth(a, body.auth)) throw new HttpError(401, 'wrong_login');
      for (const [n, k] of [['loginPair', pair], ['loginPairDay', pair], ['loginPairDay', broad], ['loginEmail', keyOf(email)]]) if (k) rate.give(n, k);
      log('login');
      return { token: startSession(a.id, body.device), wrappedPassword: a.wrapped_password, revision: a.revision };
    },
    'POST /v1/recover': async (body, req, ip) => {
      const email = emailOf(body), hash = sha(b64(body.recoveryAuth, 32, 32));
      limitNet('recover', ip);          // (per network only: the code has 160 bits, so nobody can be locked out of it)
      const a = store.byEmail(email);
      if (!same(hash, a ? a.recovery_hash : '00'.repeat(32)) || !a) throw new HttpError(401, 'wrong_recovery');
      const ticket = randomBytes(32).toString('base64url');
      for (const [k, v] of tickets) if (v.until < now() || v.id === a.id) tickets.delete(k);
      tickets.set(sha(ticket), { id: a.id, until: now() + LIMITS.recoverMinutes * 60e3, auth: a.auth_hash, recovery: a.recovery_hash });
      return { ticket, wrappedRecovery: a.wrapped_recovery };
    },
    // the old code stops working: a new one is made together with the new password
    'POST /v1/recover/finish': async body => {
      const key = typeof body.ticket === 'string' ? sha(body.ticket) : bad(), t = tickets.get(key);
      const valid = () => { const a = t && t.until >= now() ? store.byId(t.id) : null; return a && a.auth_hash === t.auth && a.recovery_hash === t.recovery; };
      if (!valid()) throw new HttpError(401, 'ticket_expired');
      const hash = passwordFields(body), r = recoveryFields(body);
      tickets.delete(key);              // once, whatever happens next
      const p = await hash();
      if (!valid()) throw new HttpError(401, 'ticket_expired');
      const out = store.tx(() => {
        store.setPassword(t.id, p); store.setRecovery(t.id, r); store.endSessions(t.id);
        return { token: startSession(t.id, body.device), revision: store.byId(t.id).revision };
      });
      log('recover');
      return out;
    },
    'GET /v1/account': async (body, req) => {
      const s = sessionOf(req);
      return {
        email: s.account.email, createdAt: s.account.created_at, revision: s.account.revision, backups: store.backups(s.account.id).map(backupRow),
        devices: store.sessions(s.account.id).map(x => ({ device: x.device, createdAt: x.created_at, usedAt: x.used_at, current: x.token_hash === s.hash }))
      };
    },
    'POST /v1/password': async (body, req) => {
      const s = sessionOf(req), hash = passwordFields(body);
      limit('confirm', s.hash);
      const p = await hash();
      await confirm(s, { auth: body.currentAuth });       // last: nothing is awaited between this check and the write
      store.tx(() => { store.setPassword(s.account.id, p); store.endSessions(s.account.id, s.hash); });
      return { ok: true };
    },
    'POST /v1/recovery-code': async (body, req) => {
      const s = sessionOf(req), r = recoveryFields(body);
      await confirm(s, body);
      store.setRecovery(s.account.id, r);
      return { ok: true };
    },
    'POST /v1/backup': async (body, req) => {
      const s = sessionOf(req);         // (the limit and the transfer slot were taken before the body was read)
      if (!Number.isInteger(body.baseRevision) || body.baseRevision < 0) bad();
      const blob = b64(body.blob, 30, LIMITS.blobBytes);
      if (freeBytes() < LIMITS.freeBytes || store.totalBytes() > LIMITS.totalBytes) throw new HttpError(507, 'server_full');
      const r = store.putBackup(s.account.id, body.baseRevision, blob, { now: now(), device: s.device, appVersion: text(body.appVersion, 20) });
      if (r.gone) throw new HttpError(401, 'signed_out');
      if (r.conflict) throw new HttpError(409, 'conflict', { revision: r.revision });
      return { revision: r.revision };
    },
    'GET /v1/backup': async (body, req, ip, url) => {
      const s = sessionOf(req), raw = url.searchParams.get('revision');
      if (raw !== null && !/^\d{1,9}$/.test(raw)) bad();
      const rev = raw === null ? s.account.revision : Number(raw), b = store.getBackup(s.account.id, rev);
      // a lost file is not an empty account
      if (b ? b.missing : rev > 0 && rev === s.account.revision) { log('error backup file missing or damaged'); throw new HttpError(410, 'backup_missing', { revision: rev }); }
      if (!b) throw new HttpError(404, 'no_backup');
      return Object.assign(backupRow(b), { blob: b.blob.toString('base64') });
    },
    'POST /v1/logout': async (body, req) => { store.endSession(sessionOf(req).hash); return { ok: true }; },
    'POST /v1/logout-others': async (body, req) => { const s = sessionOf(req); store.endSessions(s.account.id, s.hash); return { ok: true }; },
    'POST /v1/account/delete': async (body, req) => {
      const s = sessionOf(req);
      await confirm(s, body);
      store.remove(s.account.id);
      for (const [k, v] of tickets) if (v.id === s.account.id) tickets.delete(k);
      log('delete');
      return { ok: true };
    }
  };

  function readJson(req, max, ms, stall) {
    return new Promise((ok0, no0) => {
      let done = false;
      const timer = setTimeout(() => { no(new HttpError(408, 'timeout')); }, ms);
      // a big body has to keep moving: its slot is not for waiting
      let moved = 0;
      const pulse = stall ? setInterval(() => { if (moved < LIMITS.stallBytes) no(new HttpError(408, 'timeout')); moved = 0; }, stall) : null;
      const end = () => { clearTimeout(timer); clearInterval(pulse); };
      const ok = v => { end(); ok0(v); }, no = e => { end(); done = true; no0(e); };
      if (Number(req.headers['content-length']) > max) { req.resume(); return no(new HttpError(413, 'too_large')); }
      const parts = []; let size = 0;
      req.on('data', c => {
        if (done) return;
        size += c.length; moved += c.length;
        if (size > max) { req.resume(); no(new HttpError(413, 'too_large')); } else parts.push(c);
      });
      req.on('error', no);
      req.on('aborted', () => no(new HttpError(400, 'invalid')));
      req.on('end', () => {
        if (done) return;
        try { const v = JSON.parse(Buffer.concat(parts).toString('utf8')); if (!v || typeof v !== 'object' || Array.isArray(v)) throw 0; ok(v); } catch (e) { no(new HttpError(400, 'invalid')); }
      });
    });
  }

  async function handle(req, res) {
    const head = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
    let status = 200, out, net = null, release = null;
    const deadline = setTimeout(() => res.destroy(), deadlines.responseMs);
    let watch = null, left = Infinity;
    const done = () => {
      clearTimeout(deadline); clearInterval(watch);
      if (release) { release(); release = null; }
      if (net !== null) { const n = inFlight.get(net) - 1; if (n > 0) inFlight.set(net, n); else inFlight.delete(net); net = null; }
    };
    res.once('close', done);            // sent completely, or the client went away
    try {
      // only the Cloudflare tunnel reaches this port (127.0.0.1), so its client address can be trusted
      const ip = network(text(req.headers['cf-connecting-ip'], 45) || req.socket.remoteAddress || '');
      if (/^http$/i.test(req.headers['x-forwarded-proto'] || '')) throw new HttpError(403, 'https_only');      // (the tunnel says how the client came)
      if ((inFlight.get(ip) || 0) >= LIMITS.perNetwork) throw new HttpError(429, 'too_many', { retryAfter: 2 });
      inFlight.set(ip, (inFlight.get(ip) || 0) + 1); net = ip;
      limitNet('any', ip);
      const url = URL.parse(req.url, 'http://localhost') || bad();
      const name = (req.method === 'HEAD' ? 'GET' : req.method) + ' ' + url.pathname;
      if (!Object.hasOwn(routes, name)) throw new HttpError(404, 'not_found');
      let body = {};
      const big = url.pathname === '/v1/backup';
      if (big) {
        // only for somebody who is signed in, within the limits, and before a byte of the body is read
        const s = sessionOf(req);
        release = transfer(s.account.id, ip);
        limit('backup', s.account.id);      // (a refused slot costs the runner nothing)
      }
      if (req.method === 'POST') {
        if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw new HttpError(415, 'invalid');
        body = await readJson(req, big ? LIMITS.bodyBytes : LIMITS.smallBodyBytes, big ? deadlines.bigBodyMs : deadlines.smallBodyMs, big && !(Number(req.headers['content-length']) <= LIMITS.stallFrom) ? deadlines.stallMs : 0);
      }
      out = await routes[name](body, req, ip, url);
      if (out.status) { status = out.status; delete out.status; }
    } catch (e) {
      status = e instanceof HttpError ? e.status : 500;
      out = Object.assign({ error: e instanceof HttpError ? e.code : 'server' }, e && e.extra);
      if (e && e.extra && e.extra.retryAfter) head['Retry-After'] = String(e.extra.retryAfter);
      if (status === 500) log('error ' + (e && e.code || e && e.name) + ' at ' + String(e && e.stack).split('\n').slice(1, 3).map(x => x.trim().replace(/\(.*\//, '(')).join(' '));
    }
    if (res.headersSent || res.destroyed) return done();
    // a refused body is thrown away for a short while (so the client gets the answer), then the connection ends
    if (!req.complete && req.method === 'POST') {
      head.Connection = 'close';
      req.on('error', () => {});
      req.resume();
      const drain = setTimeout(() => req.destroy(), deadlines.smallBodyMs);
      req.once('close', () => clearTimeout(drain));
    }
    res.writeHead(status, head);
    res.end(req.method === 'HEAD' ? undefined : JSON.stringify(out));
    // a download nobody reads does not keep its slot
    if (release) watch = setInterval(() => { const rest = req.socket ? req.socket.writableLength : 0; if (rest > 0 && rest > left - LIMITS.stallBytes) res.destroy(); left = rest; }, deadlines.stallMs);
  }

  const server = http.createServer({ requestTimeout: 100e3, headersTimeout: 10e3, keepAliveTimeout: 95e3, connectionsCheckingInterval: 3e3, maxHeaderSize: 8192 }, (req, res) => { handle(req, res).catch(e => { log('error handle ' + (e && e.name)); res.destroy(); }); });
  server.maxConnections = 2000;
  return { server, rate };
}

module.exports = { createApp, normalizeEmail, network, LIMITS, RATES };
