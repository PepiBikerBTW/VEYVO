// The accounts server (server/) on this computer, for tests/ui-account.cjs: a child process of the system's Node,
// because Electron's own Node need not have node:sqlite. Sends its port; ends with its parent.
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openStore } = require('../../server/store.js');
const { createApp } = require('../../server/app.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'veyvo-acc-ui-'));
const store = openStore(dir, { init: true });
const { server } = createApp({ store, secret: Buffer.alloc(32, 5), freeBytes: () => 100e9 });
server.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));
process.on('disconnect', () => {
  server.closeAllConnections();
  server.close();
  try { store.close(); fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp dir */ }
  process.exit(0);
});
