// VEYVO accounts server. Configuration from the environment (server/veyvo-accounts.service):
//   VEYVO_DATA    folder with the database and the encrypted backups (on /srv/apps)
//   VEYVO_SECRET  64 hex characters, only for this server
//   VEYVO_PORT    default 13020; VEYVO_REGISTRATION=open allows new accounts (closed otherwise)
//   node main.js init   makes a new empty store (never done by itself: a missing disk must not look like a new server)
'use strict';
const { openStore } = require('./store.js');
const { createApp, LIMITS } = require('./app.js');

const env = process.env;
process.umask(0o077);
if (!env.VEYVO_DATA || !/^[0-9a-f]{64}$/.test(env.VEYVO_SECRET || '')) { console.error('VEYVO_DATA and VEYVO_SECRET are required'); process.exit(2); }
if (process.argv[2] === 'init') { openStore(env.VEYVO_DATA, { init: true }).close(); console.log('store ready'); process.exit(0); }
// the journal holds no emails, addresses or tokens: only what happened
const log = line => console.log(line);
let store;
try { store = openStore(env.VEYVO_DATA); } catch (e) { console.error('store: ' + e.message); process.exit(3); }
const { server } = createApp({ store, secret: Buffer.from(env.VEYVO_SECRET, 'hex'), log, registration: () => env.VEYVO_REGISTRATION === 'open' });

function maintain() {
  try {
    const now = Date.now();
    store.endOld(now - LIMITS.sessionDays * 86400e3);
    store.dropUnused(now - LIMITS.unusedDays * 86400e3);
  } catch (e) { log('error maintenance ' + (e.code || e.name)); }
}
try { const n = store.sweep(); if (n) log('swept ' + n); } catch (e) { log('error sweep ' + (e.code || e.name)); }
server.listen(Number(env.VEYVO_PORT) || 13020, '127.0.0.1', () => { log('listening'); maintain(); });
const timer = setInterval(maintain, 6 * 3600e3);
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => {
  clearInterval(timer);
  const end = () => { try { store.close(); } catch { /* closed */ } process.exit(0); };
  server.close(end);
  server.closeIdleConnections();
  setTimeout(end, 5000).unref();
});
