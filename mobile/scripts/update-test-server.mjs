// Development only: a local release feed for testing the Android updater on the emulator.
//
//   node mobile/scripts/update-test-server.mjs --dir <feed folder> [--port 8787] [fault flags]
//   adb reverse tcp:8787 tcp:8787
//
// Serves GET /<name>.apk from <feed folder> on 127.0.0.1 only. githubDebug builds accept
// http://127.0.0.1:8787/<name>.apk as a download address (BuildConfig.UPDATE_TEST_ORIGIN and the
// cleartext rule in src/githubDebug); release builds never do.
//
// Fault flags (each applies to every .apk request):
//   --corrupt            flip one byte in the middle of the file (same length)
//   --size-lie           send the file plus 4096 extra bytes, chunked (no Content-Length)
//   --redirect-to <url>  answer 302 with Location: <url>
//   --status <n>         answer with HTTP status <n> and no file
import { createServer } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const NAME_RE = /^\/([A-Za-z0-9._-]{1,100}\.apk)$/;

function parseArgs(argv) {
  const opts = { dir: null, port: 8787, corrupt: false, sizeLie: false, redirectTo: null, status: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dir') opts.dir = argv[++i];
    else if (arg === '--port') opts.port = Number(argv[++i]);
    else if (arg === '--corrupt') opts.corrupt = true;
    else if (arg === '--size-lie') opts.sizeLie = true;
    else if (arg === '--redirect-to') opts.redirectTo = argv[++i];
    else if (arg === '--status') opts.status = Number(argv[++i]);
    else usage('unknown argument ' + arg);
  }
  if (!opts.dir) usage('--dir is required');
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) usage('--port must be 1-65535');
  if (opts.status !== null && (!Number.isInteger(opts.status) || opts.status < 100 || opts.status > 599)) usage('--status must be 100-599');
  if (opts.redirectTo !== null && !/^https?:\/\//.test(opts.redirectTo || '')) usage('--redirect-to needs an http(s) URL');
  opts.dir = resolve(opts.dir);
  return opts;
}

function usage(message) {
  console.error('update-test-server: ' + message);
  console.error('usage: node mobile/scripts/update-test-server.mjs --dir <feed> [--port 8787] [--corrupt] [--size-lie] [--redirect-to <url>] [--status <n>]');
  process.exit(2);
}

const opts = parseArgs(process.argv.slice(2));

const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const match = NAME_RE.exec(url.pathname);
  const log = (status, note) => console.log(new Date().toISOString(), req.method, url.pathname, status, note || '');
  if (req.method !== 'GET' || !match) {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found\n');
    log(404);
    return;
  }
  if (opts.status !== null) {
    res.writeHead(opts.status, { 'Content-Type': 'text/plain' }).end('status ' + opts.status + '\n');
    log(opts.status, '--status');
    return;
  }
  if (opts.redirectTo) {
    res.writeHead(302, { Location: opts.redirectTo }).end();
    log(302, '--redirect-to ' + opts.redirectTo);
    return;
  }
  const file = join(opts.dir, match[1]);
  let body;
  try {
    if (!statSync(file).isFile()) throw new Error('not a file');
    body = readFileSync(file);
  } catch (error) {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found\n');
    log(404, 'no such file in ' + opts.dir);
    return;
  }
  if (opts.corrupt && body.length) {
    body = Buffer.from(body);
    const at = Math.floor(body.length / 2);
    body[at] ^= 0xff;
  }
  const headers = { 'Content-Type': 'application/vnd.android.package-archive', 'Cache-Control': 'no-store' };
  if (opts.sizeLie) {
    res.writeHead(200, headers); // no Content-Length: chunked, so only the byte count can catch it
    res.write(body);
    res.end(Buffer.alloc(4096, 0x41));
    log(200, (body.length + 4096) + ' bytes (--size-lie)');
    return;
  }
  headers['Content-Length'] = String(body.length);
  res.writeHead(200, headers).end(body);
  log(200, body.length + ' bytes' + (opts.corrupt ? ' (--corrupt)' : ''));
});

server.listen(opts.port, '127.0.0.1', () => {
  console.log('update-test-server: serving ' + opts.dir + ' on http://127.0.0.1:' + opts.port + '/');
});
