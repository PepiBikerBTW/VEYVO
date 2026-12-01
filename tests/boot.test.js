// ui/boot.js: when VeyvoUI.app.start() throws (a saved state the app cannot show), the error box offers
// a way out - the stored state is kept under 'veyvo-state-corrupt-<time>' and the app restarts empty,
// so Settings › Data (automatic backups, import) can be reached again.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const BOOT = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'boot.js'), 'utf8');

function fakeEnv(stored) {
  const storage = new Map(stored === undefined ? [] : [['veyvo-state', stored]]);
  const made = [];
  const el = tag => {
    const node = { tag, children: [], attrs: {}, style: {}, listeners: {}, textContent: '',
      setAttribute(k, v) { this.attrs[k] = v; }, appendChild(c) { this.children.push(c); return c; },
      addEventListener(type, fn) { this.listeners[type] = fn; } };
    made.push(node);
    return node;
  };
  const body = el('body');
  let reloaded = 0;
  const root = {
    document: { createElement: el, body },
    localStorage: { getItem: k => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)), removeItem: k => storage.delete(k) },
    location: { reload: () => { reloaded += 1; } },
    VeyvoStore: { CORRUPT_KEY_PREFIX: 'veyvo-state-corrupt-' },
    VeyvoI18n: { has: () => false, t: k => k },
    VeyvoUI: { app: { start() { throw new Error('(notes[e.id] || []).concat is not a function'); } } }
  };
  root.globalThis = root;
  const context = vm.createContext({ globalThis: root, console: { error() {} } });
  return { root, context, storage, body, made, reloads: () => reloaded };
}

test('boot: a start failure offers "start without the saved data", which keeps a copy and restarts', () => {
  const stored = '{"schemaVersion":3,"runHistory":[{"id":"toString"}],"training":{"plan":{"id":"pl-x","weeks":"broken"}}}';
  const env = fakeEnv(stored);
  vm.runInContext(BOOT, env.context);
  const box = env.body.children[0];
  assert.equal(box.attrs.role, 'alert');
  assert.match(box.children[0].textContent, /concat is not a function/);
  const button = env.made.find(n => n.tag === 'button');
  assert.ok(button, 'a recovery button is offered');
  assert.equal(button.attrs['data-key'], 'boot-safe-start');
  button.listeners.click();
  const copies = [...env.storage.keys()].filter(k => k.startsWith('veyvo-state-corrupt-'));
  assert.equal(copies.length, 1, 'the stored state is kept under a corrupt-copy key');
  assert.equal(env.storage.get(copies[0]), stored, 'the v3 string is kept byte for byte');
  assert.equal(env.storage.has('veyvo-state'), false, 'the app starts empty next time');
  assert.equal(env.reloads(), 1);
});

test('boot: nothing stored -> only the error text, no recovery button', () => {
  const env = fakeEnv(undefined);
  vm.runInContext(BOOT, env.context);
  assert.equal(env.made.filter(n => n.tag === 'button').length, 0);
  assert.equal(env.body.children.length, 1);
});

test('boot: a v2 (0.5) state starts through the real store and app: migrated to v3, nothing lost', () => {
  // The real modules, no DOM: VeyvoStore.load + VeyvoUI.app.deriveFrom on the 0.5 owner seed of tests/ui-harness.cjs.
  globalThis.VeyvoFormat = require('../src/core/format.js');
  globalThis.VeyvoI18n = require('../src/core/i18n.js');
  globalThis.VeyvoRuns = require('../src/core/runs-model.js');
  globalThis.VeyvoStore = require('../src/core/store.js');
  globalThis.VeyvoWorkouts = require('../src/core/workouts.js');
  globalThis.VeyvoTraining = require('../src/training-context.js');
  globalThis.VeyvoPlatform = require('../src/platform.js');
  for (const file of ['dom.js', 'icons.js', 'motion.js', 'charts.js', 'app.js']) require(path.join(__dirname, '..', 'src', 'ui', file));
  const Store = globalThis.VeyvoStore;
  const v2 = { schemaVersion: 2, profile: { name: 'Pepa', goalDistanceKm: 5, targetSeconds: 1200, days: [1, 6], onboarded: true },
    runHistory: [{ id: 'm-1', source: 'manual', date: '2026-11-24', startTime: '18:10', type: 'run', distance: 5, movingSeconds: 1262, effort: 9, note: 'Bolest: koleno 3/10' }],
    recoveryLogs: [{ date: '2026-11-25', sleepHours: 7, fatigue: 4, soreness: 2, note: '' }] };
  const raw = JSON.stringify(v2);
  const map = new Map([['veyvo-state', raw]]);
  const storage = { getItem: k => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: k => map.delete(k) };
  const loaded = Store.load(storage);
  assert.equal(loaded.state.schemaVersion, 3);
  assert.equal(loaded.fromVersion, 2);
  assert.equal(map.get('veyvo-state-backup-v2'), raw);
  assert.deepEqual(loaded.state.runHistory, v2.runHistory);
  assert.deepEqual(loaded.state.training, Store.DEFAULT_TRAINING());
  const d = globalThis.VeyvoUI.app.deriveFrom(loaded.state, '2026-11-27');
  assert.equal(d.totals.count, 1);
  assert.equal(d.plan, null);
  assert.equal(d.planError, null);
  assert.equal(globalThis.VeyvoRuns.painOf(d.runs[0]).area, 'knee', 'pain from a 0.5 note line');
});
