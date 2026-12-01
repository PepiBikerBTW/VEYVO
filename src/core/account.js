/*
 * VeyvoAccount - the optional account: an end-to-end encrypted backup on the VEYVO server (docs/accounts.md).
 *
 * Nothing that decrypts a backup leaves the device:
 *   password  --PBKDF2-SHA-256 (600 000, the account's salt)--> master --HKDF--> authKey (sent to the server)
 *                                                                      --HKDF--> wrapKey (stays here)
 *   recovery code (160 random bits)                              --HKDF--> recovery authKey, recovery wrapKey
 *   data key (256 random bits) encrypts backups (AES-256-GCM); the server stores it wrapped by both wrapKeys.
 *
 * Classic UMD script, pure: WebCrypto and the HTTP function are passed in. The signed-in session
 * { v, email, token, key } goes to VeyvoPlatform.secrets (one string, sessionToText / sessionFromText).
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.VeyvoAccount = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  // the only place with the server's address (a new domain: change it here and in VeyvoPlatform's allowlist)
  const SERVER = 'https://api.veyvo.app';
  const ITERATIONS = 600000;
  const ITERATIONS_MAX = 2000000;
  const PASSWORD_MIN = 10;
  const PASSWORD_MAX = 200;
  const PRIVACY_VERSION = '2026-12';
  const MAX_BLOB = 3 * 1024 * 1024;
  const MAX_PLAIN = 50 * 1024 * 1024;
  const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';        // Crockford: no I, L, O, U
  const MAGIC = [0x56, 0x42, 0x31];                           // 'VB1', then one flag byte (1: gzip)

  const enc = s => new TextEncoder().encode(s);
  function fail(code, extra) { const e = new Error(code); e.code = code; return Object.assign(e, extra || {}); }
  function toB64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  function fromB64(text) {
    if (typeof text !== 'string') throw fail('bad_data');
    let s;
    try { s = atob(text); } catch (e) { throw fail('bad_data'); }
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  /** What a server may say, or a refusal: types first, so nothing unexpected reaches the app. */
  const num = v => (Number.isSafeInteger(v) && v >= 0 ? v : undefined);
  function rev(v) { const n = num(v); if (n === undefined) throw fail('server'); return n; }
  function tok(v) { if (typeof v !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(v)) throw fail('server'); return v; }
  const str = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, max) : '');
  function concat(list) {
    const out = new Uint8Array(list.reduce((n, x) => n + x.length, 0));
    let at = 0;
    for (const x of list) { out.set(x, at); at += x.length; }
    return out;
  }

  /** The one form of an email (the same rules as the server), or null. */
  function normalizeEmail(raw) {
    if (typeof raw !== 'string' || raw.length > 254) return null;
    const e = raw.normalize('NFC').trim().toLowerCase();
    return /^[^\s@<>"',;:\\()[\]\u0000-\u001f\u007f]{1,64}@[^\s@<>"',;:\\()[\]\u0000-\u001f\u007f]+\.[^\s@.]{2,}$/u.test(e) ? e : null;
  }
  /** null when the password may be used, else 'short' | 'long' | 'email' | 'simple'. */
  function passwordProblem(password, email) {
    const p = typeof password === 'string' ? password.normalize('NFKC') : '';
    if (Array.from(p).length < PASSWORD_MIN) return 'short';
    if (p.length > PASSWORD_MAX) return 'long';
    const low = p.toLowerCase(), mail = normalizeEmail(email);
    if (mail && (low === mail || low === mail.split('@')[0])) return 'email';
    if (new Set(Array.from(low)).size < 5 || /^(?:0?1234567890?|password\d*|heslo\d*|qwert[yz]u?i?o?p?\d*)$/.test(low)) return 'simple';
    return null;
  }

  // ---------------------------------------------------------------- recovery code

  function codeFromBytes(bytes) {
    let bits = 0, n = 0, out = '';
    for (const b of bytes) { n = (n << 8) | b; bits += 8; while (bits >= 5) { out += ALPHABET[(n >> (bits - 5)) & 31]; bits -= 5; n &= (1 << bits) - 1; } }
    return out.match(/.{4}/g).join('-');
  }
  /** The 20 bytes of a typed code (spaces, dashes, lower case, O/0 and I/L/1 are forgiven), or null. */
  function bytesFromCode(text) {
    const s = String(text || '').toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
    if (!/^[0-9A-HJKMNP-TV-Z]{32}$/.test(s)) return null;
    const out = new Uint8Array(20);
    let bits = 0, n = 0, at = 0;
    for (const c of s) { n = (n << 5) | ALPHABET.indexOf(c); bits += 5; if (bits >= 8) { out[at++] = (n >> (bits - 8)) & 255; bits -= 8; n &= (1 << bits) - 1; } }
    return out;
  }

  // ---------------------------------------------------------------- sessions

  /** One string for the secret store. */
  function sessionToText(s) { return JSON.stringify({ v: 1, email: s.email, token: s.token, key: s.key }); }
  function sessionFromText(text) {
    try {
      const s = JSON.parse(text);
      if (s && s.v === 1 && normalizeEmail(s.email) === s.email && /^[A-Za-z0-9_-]{43}$/.test(s.token) && fromB64(s.key).length === 32) return { email: s.email, token: s.token, key: s.key };
    } catch (e) { /* not a session */ }
    return null;
  }

  // ---------------------------------------------------------------- client

  /**
   * create({ http, crypto?, server?, device? }) -> client. http is VeyvoPlatform.http. Every method rejects with
   * error.code: 'offline' (no answer: no network, or the server is asleep), 'server', 'too_many' (retryAfter),
   * 'signed_out', 'wrong_login', 'wrong_password', 'wrong_recovery', 'code_invalid', 'ticket_expired', 'email_invalid', 'email_taken',
   * 'password_weak' (problem), 'registration_closed', 'server_full', 'conflict' (revision), 'no_backup', 'too_large',
   * 'damaged' (cannot be decrypted), 'newer' (written by a newer VEYVO), 'unsupported' (no WebCrypto), 'busy' (retryAfter),
   * 'backup_missing' (revision: the server lost that file; older ones may be there), 'rolled_back' (the server offers
   * something older than this device has already seen).
   */
  function create(options) {
    const o = options || {};
    const http = o.http, server = o.server || SERVER, device = o.device || 'VEYVO';
    const C = o.crypto || root.crypto;
    const supported = !!(C && C.subtle && typeof C.getRandomValues === 'function' && typeof http === 'function');
    const S = supported ? C.subtle : null;
    const random = n => C.getRandomValues(new Uint8Array(n));
    const need = () => { if (!supported) throw fail('unsupported'); };

    async function call(method, path, body, token) {
      let r;
      const headers = { Accept: 'application/json' };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (token) headers.Authorization = 'Bearer ' + token;
      try { r = await http(Object.assign({ url: server + path, method, headers }, body === undefined ? {} : { body: JSON.stringify(body) })); }
      catch (e) { throw e && (e.code === 'too_large' || e.code === 'host_not_allowed' || e.code === 'unsupported') ? e : fail('offline'); }
      const j = r && r.json && typeof r.json === 'object' && !Array.isArray(r.json) ? r.json : null;
      if (r && r.ok && j && !j.error) return j;
      if (j && j.error === 'busy') throw fail('busy', { status: r.status, retryAfter: num(j.retryAfter) });
      // the tunnel answers 502/503/504/52x/530 when the server is switched off
      if (!r || !r.status || r.status === 502 || r.status === 503 || r.status === 504 || (r.status >= 520 && r.status <= 530)) throw fail('offline');
      if (j && typeof j.error === 'string' && /^[a-z_]{2,40}$/.test(j.error)) throw fail(j.error, { status: r.status, revision: num(j.revision), retryAfter: num(j.retryAfter) });
      // a page instead of an answer (hotel Wi-Fi, a proxy)
      throw fail(r.ok ? 'offline' : r.status === 413 ? 'too_large' : r.status === 429 ? 'too_many' : 'server', { status: r.status });
    }

    async function hkdf(secret, info, bits) {
      const k = await S.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
      return new Uint8Array(await S.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: enc(info) }, k, bits || 256));
    }
    const aes = (raw, use) => S.importKey('raw', raw, 'AES-GCM', false, use);
    async function seal(raw, plain, aad) {
      const iv = random(12);
      return concat([iv, new Uint8Array(await S.encrypt({ name: 'AES-GCM', iv, additionalData: enc(aad) }, await aes(raw, ['encrypt']), plain))]);
    }
    async function open(raw, sealed, aad) {
      if (sealed.length < 28) throw fail('damaged');
      try { return new Uint8Array(await S.decrypt({ name: 'AES-GCM', iv: sealed.subarray(0, 12), additionalData: enc(aad) }, await aes(raw, ['decrypt']), sealed.subarray(12))); }
      catch (e) { throw fail('damaged'); }
    }
    async function fromPassword(password, kdf) {
      const salt = fromB64(kdf && kdf.salt);
      // a server must not be able to weaken the derivation
      if (!Number.isInteger(kdf.iterations) || kdf.iterations < ITERATIONS || kdf.iterations > ITERATIONS_MAX || salt.length < 16) throw fail('server');
      const base = await S.importKey('raw', enc(String(password).normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
      const master = new Uint8Array(await S.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: kdf.iterations }, base, 256));
      return { auth: await hkdf(master, 'veyvo/auth/v1'), wrap: await hkdf(master, 'veyvo/wrap/v1') };
    }
    async function fromCode(bytes) { return { auth: await hkdf(bytes, 'veyvo/recovery-auth/v1'), wrap: await hkdf(bytes, 'veyvo/recovery-wrap/v1') }; }
    const WRAP_P = 'veyvo/data-key/password/v1', WRAP_R = 'veyvo/data-key/recovery/v1', BLOB = 'veyvo/backup/v1';

    async function newPassword(password, dataKey) {
      const kdf = { salt: toB64(random(16)), iterations: ITERATIONS }, k = await fromPassword(password, kdf);
      return { kdf, auth: toB64(k.auth), wrappedPassword: toB64(await seal(k.wrap, dataKey, WRAP_P)) };
    }
    async function newRecovery(dataKey) {
      const bytes = random(20), k = await fromCode(bytes);
      return { code: codeFromBytes(bytes), fields: { recoveryAuth: toB64(k.auth), wrappedRecovery: toB64(await seal(k.wrap, dataKey, WRAP_R)) } };
    }
    function mailOf(email) { const e = normalizeEmail(email); if (!e) throw fail('email_invalid'); return e; }
    function strong(password, email) { const p = passwordProblem(password, email); if (p) throw fail('password_weak', { problem: p }); }
    async function authFor(session, password) {
      const { kdf } = await call('POST', '/v1/prelogin', { email: session.email });
      return toB64((await fromPassword(password, kdf)).auth);
    }

    async function pack(text) {
      let plain = enc(text), flag = 0;
      if (plain.length > MAX_PLAIN) throw fail('too_large');
      if (typeof CompressionStream === 'function') {
        try { plain = new Uint8Array(await new Response(new Blob([plain]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()); flag = 1; } catch (e) { plain = enc(text); flag = 0; }
      }
      return { plain, flag };
    }
    async function unpack(plain, flag) {
      if (!(flag & 1)) return new TextDecoder().decode(plain);
      if (typeof DecompressionStream !== 'function') throw fail('unsupported');
      const reader = new Blob([plain]).stream().pipeThrough(new DecompressionStream('gzip')).getReader();
      const parts = [];
      let size = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > MAX_PLAIN) throw fail('damaged');
          parts.push(value);
        }
      } catch (e) { throw fail('damaged'); }
      return new TextDecoder().decode(concat(parts));
    }
    /**
     * 'VB1', flag, sealed content. The content is { savedAt, device, id, parents, gone, text }; the additional data binds the account and the
     * revision, so the server cannot pass off an older backup, or somebody else's, as this one.
     */
    const aadOf = (session, revision, flag) => BLOB + '/' + flag + '/' + revision + '/' + session.email;
    // a random id of this content and the ids of the contents it was made from (newest first)
    const idOf = v => (typeof v === 'string' && /^[0-9a-f]{16,64}$/.test(v) ? v : null);
    const idsOf = v => (Array.isArray(v) ? v.slice(0, 2000).map(idOf).filter(Boolean) : []);
    // the pain of deleted runs (VeyvoStore.deletedPain)
    const goneOf = v => (Array.isArray(v) ? v.slice(0, 200).filter(g => g && typeof g.k === 'string' && /^[0-9a-z]{1,14}$/.test(g.k) && typeof g.area === 'string' && g.area.length <= 12 && (g.level === null || (Number.isInteger(g.level) && g.level >= 0 && g.level <= 10)))
      .map(g => ({ k: g.k, area: g.area, level: g.level, stopped: g.stopped === true })) : []);
    async function encryptBackup(session, revision, text, origin) {
      const o = origin || {};
      const { plain, flag } = await pack(JSON.stringify({ savedAt: Date.now(), device, id: idOf(o.id), parents: idsOf(o.parents), gone: goneOf(o.gone), text })), head = new Uint8Array(MAGIC.concat([flag]));
      const out = concat([head, await seal(fromB64(session.key), plain, aadOf(session, revision, flag))]);
      if (out.length > MAX_BLOB) throw fail('too_large');
      return out;
    }
    async function decryptBackup(session, revision, bytes) {
      if (bytes.length < 32 || bytes[0] !== MAGIC[0] || bytes[1] !== MAGIC[1]) throw fail('damaged');
      if (bytes[2] !== MAGIC[2] || bytes[3] > 1) throw fail('newer');
      const plain = await unpack(await open(fromB64(session.key), bytes.subarray(4), aadOf(session, revision, bytes[3])), bytes[3]);
      let doc = null;
      try { doc = JSON.parse(plain); } catch (e) { /* not ours */ }
      if (!doc || typeof doc.text !== 'string') throw fail('damaged');
      return { text: doc.text, createdAt: num(doc.savedAt) || null, device: str(doc.device, 60), id: idOf(doc.id), parents: idsOf(doc.parents), gone: goneOf(doc.gone) };
    }

    return {
      supported,
      /** -> { session, recoveryCode }. adult: the runner confirmed being 18+ and the privacy policy. */
      async register({ email, password, adult, healthConsent }) {
        need();
        const mail = mailOf(email);
        strong(password, mail);
        const dataKey = random(32), p = await newPassword(password, dataKey), r = await newRecovery(dataKey);
        const res = await call('POST', '/v1/register', Object.assign({ email: mail, adult: adult === true, healthConsent: healthConsent === true, privacyVersion: PRIVACY_VERSION, device }, p, r.fields));
        return { session: { email: mail, token: tok(res.token), key: toB64(dataKey) }, recoveryCode: r.code, revision: rev(res.revision) };
      },
      /** -> { session, revision } */
      async login({ email, password }) {
        need();
        const mail = mailOf(email);
        const { kdf } = await call('POST', '/v1/prelogin', { email: mail });
        const k = await fromPassword(password, kdf);
        const res = await call('POST', '/v1/login', { email: mail, auth: toB64(k.auth), device });
        const key = await open(k.wrap, fromB64(res.wrappedPassword), WRAP_P);
        return { session: { email: mail, token: tok(res.token), key: toB64(key) }, revision: rev(res.revision) };
      },
      /** A forgotten password: the old code opens the data key; new password, new code. -> { session, recoveryCode, revision } */
      async recover({ email, code, password }) {
        need();
        const mail = mailOf(email), bytes = bytesFromCode(code);
        if (!bytes) throw fail('code_invalid');
        strong(password, mail);
        const k = await fromCode(bytes);
        const t = await call('POST', '/v1/recover', { email: mail, recoveryAuth: toB64(k.auth) });
        const dataKey = await open(k.wrap, fromB64(t.wrappedRecovery), WRAP_R);
        const p = await newPassword(password, dataKey), r = await newRecovery(dataKey);
        const res = await call('POST', '/v1/recover/finish', Object.assign({ ticket: tok(t.ticket), device }, p, r.fields));
        return { session: { email: mail, token: tok(res.token), key: toB64(dataKey) }, recoveryCode: r.code, revision: rev(res.revision) };
      },
      async changePassword(session, { current, password }) {
        need();
        strong(password, session.email);
        const currentAuth = await authFor(session, current);
        await call('POST', '/v1/password', Object.assign({ currentAuth }, await newPassword(password, fromB64(session.key))), session.token);
      },
      /** -> the new code; the old one stops working. */
      async newRecoveryCode(session, { password }) {
        need();
        const auth = await authFor(session, password), r = await newRecovery(fromB64(session.key));
        await call('POST', '/v1/recovery-code', Object.assign({ auth }, r.fields), session.token);
        return r.code;
      },
      /** The server's word (not proven): { email, createdAt, revision, backups: [...], devices: [...] }. */
      async account(session) {
        const r = await call('GET', '/v1/account', undefined, session.token);
        return {
          email: str(r.email, 254), createdAt: num(r.createdAt) || null, revision: rev(r.revision),
          backups: (Array.isArray(r.backups) ? r.backups : []).slice(0, 50).map(b => ({ revision: rev(b && b.revision), createdAt: num(b.createdAt) || null, bytes: num(b.bytes) || 0, device: str(b.device, 60), appVersion: str(b.appVersion, 20) })),
          devices: (Array.isArray(r.devices) ? r.devices : []).slice(0, 50).map(d => ({ device: str(d && d.device, 60), createdAt: num(d && d.createdAt) || null, usedAt: num(d && d.usedAt) || null, current: !!(d && d.current === true) }))
        };
      },
      /** text: VeyvoStore.exportBackup. baseRevision: the newest revision this device has seen (0: none). id, parents: the random id of this
       * content and of the ones it was made from, kept inside the encryption. -> { revision } */
      async upload(session, text, { baseRevision, appVersion, id, parents, gone }) {
        need();
        const base = rev(baseRevision), blob = await encryptBackup(session, base + 1, text, { id, parents, gone });
        try {
          const r = await call('POST', '/v1/backup', { baseRevision: base, blob: toB64(blob), appVersion: String(appVersion || '') }, session.token);
          if (r.revision !== base + 1) throw fail('server');
          return { revision: base + 1 };
        } catch (e) {
          if (e.code === 'conflict' && !(e.revision > base)) throw fail('rolled_back', { revision: e.revision });
          throw e;
        }
      },
      /**
       * -> { text, revision, createdAt, device, id, parents, gone, appVersion }: the newest one without a revision. minRevision: the highest
       * revision this device has seen; a newest one below it is refused ('rolled_back').
       */
      async download(session, revision, opts) {
        need();
        const min = num(opts && opts.minRevision) || 0;
        let r;
        try { r = await call('GET', '/v1/backup' + (revision === undefined ? '' : '?revision=' + rev(revision)), undefined, session.token); }
        catch (e) { if (e.code === 'no_backup' && revision === undefined && min > 0) throw fail('rolled_back', { revision: 0 }); throw e; }
        const got = rev(r.revision);
        if (revision !== undefined && got !== revision) throw fail('server');
        if (revision === undefined && got < min) throw fail('rolled_back', { revision: got });
        const d = await decryptBackup(session, got, fromB64(r.blob));
        return { text: d.text, revision: got, createdAt: d.createdAt, device: d.device, id: d.id, parents: d.parents, gone: d.gone, appVersion: str(r.appVersion, 20) };
      },
      async logout(session) { await call('POST', '/v1/logout', {}, session.token); },
      async logoutOthers(session) { await call('POST', '/v1/logout-others', {}, session.token); },
      async remove(session, { password }) {
        need();
        await call('POST', '/v1/account/delete', { auth: await authFor(session, password) }, session.token);
      },
      _test: { encryptBackup, decryptBackup }
    };
  }

  return Object.freeze({ SERVER, PRIVACY_VERSION, PASSWORD_MIN, create, normalizeEmail, passwordProblem, codeFromBytes, bytesFromCode, sessionToText, sessionFromText });
});
