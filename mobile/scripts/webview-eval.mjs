// Development only: evaluates JavaScript in the WebView of a running VEYVO debug build and prints the result.
//
//   node mobile/scripts/webview-eval.mjs "<js expression>" [--port 9229] [--package com.veyvo.coach]
//
// Finds the DevTools socket of the app (webview_devtools_remote_<pid> in /proc/net/unix), forwards it with
// `adb forward tcp:<port> localabstract:…`, and sends Runtime.evaluate { awaitPromise, returnByValue }
// through Node's global WebSocket (Node 22+). Promises are awaited, so this works:
//   node mobile/scripts/webview-eval.mjs "Capacitor.Plugins.VeyvoUpdater.getState()"
// adb comes from $ANDROID_HOME/platform-tools, ~/Android/Sdk/platform-tools or PATH; ANDROID_SERIAL picks
// the device. Debug builds only: release builds do not expose WebView debugging.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

function usage(message) {
  if (message) console.error('webview-eval: ' + message);
  console.error('usage: node mobile/scripts/webview-eval.mjs "<js>" [--port 9229] [--package com.veyvo.coach]');
  process.exit(2);
}

const args = process.argv.slice(2);
let expression = null;
let port = 9229;
let pkg = 'com.veyvo.coach';
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--port') port = Number(args[++i]);
  else if (args[i] === '--package') pkg = args[++i];
  else if (expression === null) expression = args[i];
  else usage('unexpected argument ' + args[i]);
}
if (!expression) usage('the JavaScript expression is missing');
if (!Number.isInteger(port) || port < 1 || port > 65535) usage('--port must be 1-65535');
if (!/^[A-Za-z0-9_.]+$/.test(pkg || '')) usage('--package is not a package name');
if (typeof WebSocket !== 'function') usage('this needs Node 22 or newer (global WebSocket)');

function adbPath() {
  for (const sdk of [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, join(homedir(), 'Android', 'Sdk')]) {
    if (!sdk) continue;
    const candidate = join(sdk, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
    if (existsSync(candidate)) return candidate;
  }
  return 'adb';
}
const ADB = adbPath();
const adb = (...a) => execFileSync(ADB, a, { encoding: 'utf8' });

function devtoolsSocket() {
  const pid = adb('shell', 'pidof', pkg).trim().split(/\s+/)[0];
  if (!/^\d+$/.test(pid || '')) throw new Error(pkg + ' is not running');
  const unix = adb('shell', 'cat', '/proc/net/unix');
  const name = 'webview_devtools_remote_' + pid;
  if (!unix.split('\n').some((line) => line.trim().endsWith('@' + name))) {
    throw new Error('no DevTools socket ' + name + ' (is this a debug build with the WebView loaded?)');
  }
  return name;
}

async function main() {
  const socket = devtoolsSocket();
  adb('forward', 'tcp:' + port, 'localabstract:' + socket);
  try {
    const pages = await (await fetch('http://127.0.0.1:' + port + '/json')).json();
    const page = pages.find((p) => p.type === 'page' && /^https?:\/\/localhost\//.test(p.url || '')) || pages.find((p) => p.webSocketDebuggerUrl);
    if (!page || !page.webSocketDebuggerUrl) throw new Error('no debuggable page in the WebView');
    const result = await evaluate(page.webSocketDebuggerUrl, expression);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    try { adb('forward', '--remove', 'tcp:' + port); } catch (error) { /* already gone */ }
  }
}

function evaluate(wsUrl, js) {
  return new Promise((resolvePromise, rejectPromise) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => { ws.close(); rejectPromise(new Error('no answer within 60 s')); }, 60000);
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: js, awaitPromise: true, returnByValue: true } }));
    });
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id !== 1) return;
      clearTimeout(timer);
      ws.close();
      if (msg.error) return rejectPromise(new Error(msg.error.message || JSON.stringify(msg.error)));
      const { result, exceptionDetails } = msg.result || {};
      if (exceptionDetails) {
        const text = (exceptionDetails.exception && (exceptionDetails.exception.description || exceptionDetails.exception.value)) || exceptionDetails.text;
        return rejectPromise(new Error(String(text)));
      }
      resolvePromise(result && 'value' in result ? result.value : result);
    });
    ws.addEventListener('error', () => { clearTimeout(timer); rejectPromise(new Error('WebSocket error')); });
  });
}

main().catch((error) => {
  console.error('webview-eval: ' + error.message);
  process.exit(1);
});
