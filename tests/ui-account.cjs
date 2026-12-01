// Electron UI test: the optional account (src/ui/account.js) against the real accounts server (server/), which runs as
// a child process on this computer; the http IPC channel stands for the internet.
//   electron tests/ui-account.cjs            (npm run test:ui runs it with the repo's Electron)
// Covers: create an account (consents, password rules, the code shown once and confirmed), the first backup, no secret
// in the page's storage, state, saved copies or console; the server asleep at night; another device's backup merged
// with a safety copy and Undo; Smazat všechna data leaves the backup on the server alone; a fresh profile signs in from
// the welcome guide and restores; a device with data gets the import preview; wrong password; forgotten password with
// a new code; password change, versions, sign out; delete the account; English; phone layout; no console errors.
// VEYVO_SHOTS=<folder> saves screenshots of every screen at phone width in both themes.
'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { fork } = require('node:child_process');
const { webcrypto } = require('node:crypto');
const { run } = require('./ui-harness.cjs');
const A = require('../src/core/account.js');
const Store = require('../src/core/store.js');

const EMAIL = 'bezec@example.com', PASS = 'modrá tramvaj 42', PASS2 = 'zelený vlak 77', SHOTS = process.env.VEYVO_SHOTS || '';
const child = fork(path.join(__dirname, 'fixtures', 'account-server.cjs'), [], { execPath: process.env.VEYVO_NODE || 'node', env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '' }), execArgv: [], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
const started = new Promise((ok, no) => { child.once('message', m => ok(m.port)); child.once('error', no); child.once('exit', c => no(new Error('the accounts server ended: ' + c))); });
started.catch(() => {});
process.on('exit', () => { try { child.kill(); } catch { /* gone */ } });

run('VEYVO UI: account and encrypted backup', async t => {
  const base = 'http://127.0.0.1:' + (await started);
  const net = { offline: false, sent: [], ip: 1 };
  const direct = async r => {
    const res = await fetch(base + new URL(r.url).pathname + new URL(r.url).search, { method: r.method, headers: Object.assign({ 'CF-Connecting-IP': '203.0.113.' + (net.ip = net.ip % 250 + 1) }, r.headers), body: r.body });
    const text = await res.text();
    return { status: res.status, ok: res.ok, text, headers: Object.fromEntries(res.headers) };
  };
  const secrets = new Map();
  t.ipc.set('http-request', async r => {
    if (!r.url.startsWith('https://api.veyvo.app/')) throw new Error('[network] offline test stub');
    if (net.offline === '530') return { status: 530, ok: false, text: '<html>error 1033</html>', headers: {} };
    if (net.offline) throw new Error('[timeout] no answer within 15 s');
    net.sent.push(r);
    return direct(r);
  });
  t.ipc.set('secret-get', n => (secrets.has(n) ? secrets.get(n) : null));
  t.ipc.set('secret-set', (n, v) => { secrets.set(n, v); });
  t.ipc.set('secret-remove', n => { secrets.delete(n); });
  // another device of the same account, without the app
  const device = A.create({ http: async r => { const x = await direct(r); let json = null; try { json = JSON.parse(x.text); } catch { /* not JSON */ } return Object.assign(x, { json }); }, crypto: webcrypto, device: 'iPhone' });

  const status = () => t.js('VeyvoUI.account.status()');
  const dialogText = () => t.js('T.text(T.dialog())');
  const key = k => '[data-key="' + k + '"]';
  const click = k => t.exec(`T.click('${key(k)}', T.dialog() || document)`);
  const input = (k, v) => t.exec(`T.input('${key(k)}', ${JSON.stringify(v)}, T.dialog())`);
  const until = (expr, label) => t.js(`T.wait(() => ${expr}, 20000, ${JSON.stringify(label)})`);
  const page = mode => until(`!!T.$('.acc-p-${mode}') && !T.$('.acc-dlg .btn.is-busy')`, 'account page ' + mode);
  const state = want => until(`VeyvoUI.account.status().state === '${want}'`, 'account state ' + want);
  const openAccount = mode => t.exec(`await T.closeDialogs(); VeyvoUI.app.dialogs.open('account', { mode: '${mode}' }); await T.wait(() => T.$('.acc-dlg'), 4000, 'account dialog');`);
  let shot = 0;
  const shoot = async name => {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    const size = t.win.getContentSize();
    await t.setSize(390, 844);
    for (const theme of ['dark', 'light']) {
      await t.exec(`document.documentElement.dataset.theme = '${theme}'; document.documentElement.dataset.motion = 'off'; T.$$('#toast-root .toast').forEach(x => x.remove()); await T.sleep(900);`);
      const img = await t.win.webContents.capturePage();
      fs.writeFileSync(path.join(SHOTS, String(++shot).padStart(2, '0') + '-' + name + '-' + theme + '.png'), img.toPNG());
    }
    await t.exec("document.documentElement.dataset.theme = VeyvoUI.app.theme(); delete document.documentElement.dataset.motion;");
    await t.setSize(size[0], size[1]);
  };
  const layout = async label => {
    const size = t.win.getContentSize();
    for (const w of [360, 390]) {
      await t.setSize(w, 780);
      await t.js('T.settled()');
      const bad = await t.js(`(() => { const d = T.dialog(), b = d.querySelector('.dlg-body'); const out = [];
        if (b.scrollWidth > b.clientWidth + 1) out.push('sideways ' + b.scrollWidth + ' > ' + b.clientWidth);
        for (const el of d.querySelectorAll('button, input:not([type=checkbox]):not(.sr-only), label.check-row')) { if (!T.visible(el) || el.matches('.btn-link') || el.closest('#toast-root')) continue; const r = el.getBoundingClientRect(); if (r.height < 43.5 || r.width < 43.5) out.push((el.dataset.key || el.className) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height)); }
        return out; })()`);
      t.equal(bad, [], label + ' at ' + w + ' px: no sideways scroll, targets >= 44 px');
    }
    await t.setSize(size[0], size[1]);
  };

  // ------------------------------------------------------------ 1. Settings, create an account
  await t.seed({ 'veyvo-state': t.ownerState() });
  t.equal((await status()).state, 'off', 'without an account nothing happens');
  t.equal(net.sent.length, 0, 'and nothing is sent');
  await t.exec("VeyvoUI.app.dialogs.open('settings', { section: 'data' }); await T.wait(() => T.$('[data-group=\"account\"]'), 4000, 'account group');");
  t.equal(await t.js("T.$$('.set-main [data-group]').map(x => x.dataset.group)[0]"), 'account', 'Data a zálohy starts with "Účet a záloha v cloudu"');
  t.match(await t.js("T.text('[data-group=\"account\"]')"), /Účet a záloha v cloudu.*zůstávají v tomto zařízení.*server je neumí přečíst/, 'the group explains itself');
  await click('set-acc-create');
  await page('create');
  t.equal(await t.js("['acc-email', 'acc-password'].map(k => T.need('[data-key=\"' + k + '\"]').autocomplete)"), ['username', 'new-password'], 'autocomplete for password managers');
  await input('acc-email', 'neco'); await click('acc-submit');
  t.match(await dialogText(), /Tohle není e-mailová adresa/, 'a bad email is refused');
  await input('acc-email', EMAIL);
  await input('acc-password', 'krátké'); t.match(await t.js("T.text('.acc-strength')"), /aspoň 10 znaků/, 'short password');
  await input('acc-password', EMAIL); t.match(await t.js("T.text('.acc-strength')"), /stejné jako e-mail/, 'email as password');
  await input('acc-password', 'aaaaaaaaaaaa'); t.match(await t.js("T.text('.acc-strength')"), /moc jednoduché/, 'simple password');
  await input('acc-password', PASS); t.match(await t.js("T.text('.acc-strength')"), /Dlouhé heslo|jde použít/, 'a good password');
  await click('acc-submit');
  t.match(await dialogText(), /Bez obou souhlasů/, 'both consents are needed');
  t.equal(net.sent.length, 0, 'nothing was sent before the consents');
  await click('acc-show-password');
  t.equal(await t.js("[T.need('[data-key=\"acc-password\"]').type, T.need('[data-key=\"acc-password\"]').value]"), ['text', PASS], 'Zobrazit shows the password and keeps it');
  await click('acc-show-password');
  await click('acc-adult'); await click('acc-submit');
  t.match(await dialogText(), /Bez obou souhlasů/, 'the health consent is a separate one');
  await shoot('create'); await layout('create');
  await click('acc-health');
  await click('acc-policy');
  t.equal(t.ipc.calls['open-external'].at(-1), ['https://pepibikerbtw.github.io/VEYVO/privacy/'], 'the privacy policy opens');
  net.offline = '530'; await click('acc-submit');
  await until("/spí nebo není dostupný/.test(T.text(T.dialog()))", 'asleep');
  t.match(await dialogText(), /v bezpečí v tomto zařízení/, 'a sleeping server says so calmly');
  t.equal(await t.js("T.need('[data-key=\"acc-password\"]').value"), PASS, 'the form keeps what was typed');
  net.offline = false; await click('acc-submit');
  await page('code');

  // ------------------------------------------------------------ 2. the recovery code
  const code = await t.js("T.$$('.acc-code-g').map(x => x.textContent).join('-')");
  t.match(code, /^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/, 'the recovery code is shown');
  t.match(await dialogText(), /Kdo ztratí heslo i kód, přijde o zálohu/, 'and what losing it means');
  t.equal(await t.exec("const g = T.$$('.acc-code-g'); return [g.length, g.every(x => x.scrollWidth <= x.clientWidth + 1), T.need('.acc-code').clientWidth > 250];"), [8, true, true], 'all 8 groups are readable');
  await shoot('code'); await layout('code');
  await click('acc-save');
  await until("/Soubor s kódem je uložený/.test(T.toast())", 'saved');
  const file = t.ipc.calls['file-save'].at(-1)[0];
  t.equal([file.name, file.mime, file.data.includes(code), file.data.includes(EMAIL)], ['veyvo-obnovovaci-kod.txt', 'text/plain', true, true], 'saved to a file');
  await t.clickOn('.acc-dlg ' + key('acc-copy'));
  await until("/Kód je zkopírovaný/.test(T.toast())", 'copied');
  const clip = String((await t.clipboard.readText()) || ''); // not readable on every display server
  if (clip) t.equal(clip, code, 'copied');
  await t.clipboard.writeText('');
  await t.key('Escape');
  await until("T.dialogs() === 3", 'leave question');
  t.match(await dialogText(), /Odejít bez uloženého kódu/, 'closing without storing the code asks');
  await t.exec("T.dialog().querySelector('.dlg-foot .btn-secondary').click(); await T.wait(() => T.dialogs() === 2, 4000, 'stay');");
  await input('acc-word', 'AAAA'); await click('acc-submit');
  t.match(await dialogText(), /To nejsou poslední 4 znaky/, 'the last four characters are checked');
  await input('acc-word', code.slice(-4).toLowerCase()); await click('acc-submit');
  await page('main'); await state('saved');
  await until("T.$$('.acc-dlg [data-key^=\"acc-version-\"]').length === 1", 'one version');
  t.match(await dialogText(), new RegExp(EMAIL.replace('.', '\\.') + '.*Synchronizováno.*Verze zálohy.*Windows|VEYVO.*Přihlášená zařízení.*toto zařízení'), 'signed in: state, versions, devices');
  t.ok(!(await t.js("document.body.textContent")).includes(code), 'the code is not on the page any more');
  await shoot('main'); await layout('main');
  const main = A.sessionFromText(secrets.get('veyvo-account'));
  t.equal([main.email, secrets.size], [EMAIL, 1], 'the session is in the secret store');
  const first = await device.download(main);
  t.equal(Store.parseBackup(first.text).state.runHistory.length, t.OWNER_RUNS.length, 'the backup holds the runs');

  // ------------------------------------------------------------ 3. the server sleeps
  const addRun = (date, km) => t.exec(`VeyvoUI.app.update(s => VeyvoStore.addRun(s, { date: '${date}', type: 'run', distance: '${km}', time: '30:00' }, { today: VeyvoUI.app.today() }), { reason: 'run-add' });`);
  await addRun('2026-11-26', 6);
  t.equal((await status()).state, 'waiting', 'a change waits');
  net.offline = true;
  await click('acc-now'); await state('offline');
  await until("/Server záloh teď spí/.test(T.text('.acc-status'))", 'asleep text');
  t.match(await dialogText(), /Server spí.*odešlou se později sama/, 'asleep: the data is safe and goes out later');
  await until("/teď nejde načíst/.test(T.text(T.dialog()))", 'lists unavailable');
  await shoot('asleep');
  t.ok((await status()).nextTry > Date.now(), 'it is tried again on its own');
  await t.reload();
  t.equal([(await status()).signedIn, (await status()).dirty], [true, true], 'after a restart it still waits');
  net.offline = false;
  await openAccount('main'); await page('main'); await click('acc-now'); await state('saved');
  t.equal(Store.parseBackup((await device.download(main)).text).state.runHistory.length, t.OWNER_RUNS.length + 1, 'in the morning it is sent');

  // ------------------------------------------------------------ 4. another device wrote in between
  const other = await device.login({ email: EMAIL, password: PASS });
  const known = await device.download(other.session), doc = JSON.parse(known.text);
  doc.state.runHistory.push({ id: 'm-iphone-1', source: 'manual', date: '2026-11-20', startTime: null, type: 'easy', distance: 7, movingSeconds: 2500, effort: 4, note: '' });
  await device.upload(other.session, JSON.stringify(doc), { baseRevision: other.revision, appVersion: '0.7.0', id: 'ab'.repeat(8), parents: [known.id, ...known.parents] });
  await addRun('2026-11-27', 4);
  t.ipc.reset('backup-snapshot');
  await click('acc-now'); await state('saved');
  t.ok(await t.js("T.state().runHistory.some(r => r.id === 'm-iphone-1') && T.state().runHistory.some(r => r.date === '2026-11-27')"), 'both runs are here');
  t.equal(t.ipc.calls['backup-snapshot'].filter(c => c[1] && c[1].kind === 'merge').length, 1, 'a safety copy was made first');
  const both = Store.parseBackup((await device.download(other.session)).text).state.runHistory;
  t.ok(both.some(r => r.id === 'm-iphone-1') && both.some(r => r.date === '2026-11-27'), 'and both are on the server');
  t.equal((await status()).revision, 4, 'four versions so far');

  // ------------------------------------------------------------ 5. no secret outside the secret store
  const token = A.sessionFromText(secrets.get('veyvo-account'));
  const page1 = JSON.stringify(await t.js("Object.entries(Object.assign({}, localStorage))")) + JSON.stringify(await t.js('T.state()')) + JSON.stringify(t.ipc.calls['backup-snapshot']) + t.errors.join() + (await t.js('document.documentElement.outerHTML'));
  for (const secret of [PASS, code, code.replace(/-/g, ''), token.token, token.key]) t.ok(!page1.includes(secret), 'no secret in storage, state, copies, page or console');
  t.ok(!JSON.stringify(await t.js("Object.entries(Object.assign({}, localStorage))")).includes(EMAIL), 'the email is not in localStorage either');
  const sent = JSON.stringify(net.sent);
  for (const secret of [PASS, code, token.key, 'm-seed-9']) t.ok(!sent.includes(secret), 'and nothing readable was sent');

  // ------------------------------------------------------------ 6. Smazat všechna data
  await t.exec("await T.closeDialogs(); VeyvoUI.app.dialogs.open('settings', { section: 'data' }); await T.wait(() => T.$('[data-key=\"set-wipe-start\"]'), 4000, 'danger zone');");
  t.match(await t.js("T.text('[data-group=\"danger\"]')"), /Záloha na serveru VEYVO zůstane a nic ji nepřepíše/, 'the danger zone says the backup stays');
  await click('set-wipe-start'); await input('set-wipe-input', 'SMAZAT'); await click('set-wipe-go');
  await until('T.state().runHistory.length === 0', 'wiped'); await state('hold');
  t.match(await t.js("T.text('[data-group=\"account\"]')"), /Čeká na tebe.*Rozhodni, jestli ji sem obnovit/, 'Settings asks for a decision');
  await addRun('2026-11-27', 3);
  t.equal(await t.js("VeyvoUI.account.backupNow().then(r => r.code)"), 'undecided', 'no upload over it');
  t.equal((await device.account(other.session)).revision, 4, 'the server still has the old backup');
  await openAccount('main'); await page('main'); await click('acc-decide');
  await until("!!T.$('.acc-p-restore [data-key=\"acc-restore\"]')", 'backup found');
  t.match(await dialogText(), /data chybí nebo byla smazaná.*Sloučit, nebo nahradit.*Nechat data v tomto zařízení/, 'the decision after a wipe');
  await shoot('decide'); await layout('decide');
  await click('acc-restore');
  await until("!!T.$('[data-key=\"set-merge\"]')", 'import preview');
  t.match(await t.js("T.text('.set-import')"), /Záloha z/, 'the import preview of Settings');
  await shoot('preview');
  await t.setSize(390, 844);
  await t.exec("T.need('[data-group=\"account\"]').scrollIntoView();");
  await shoot('settings');
  await t.setSize(1480, 940);
  await t.js('T.settled()');
  await click('set-merge');
  await state('saved');
  t.equal([await t.js('T.state().runHistory.length'), (await status()).revision], [t.OWNER_RUNS.length + 4, 5], 'merged and backed up');

  // ------------------------------------------------------------ 7. a fresh phone: sign in from the welcome guide
  secrets.clear();
  await t.seed({});
  await until("!!T.$('.onb-dlg')", 'welcome guide');
  await until("!!T.$('[data-key=\"onb-acc-signin\"]')", 'account step');
  t.match(await t.js("T.text('.onb-dlg')"), /Začni účtem.*Vytvořit účet.*Už účet mám.*Pokračovat bez účtu/, 'the guide starts with the account');
  await shoot('onboarding'); await layout('welcome guide');
  await click('onb-acc-signin');
  await page('signIn');
  await input('acc-email', EMAIL.toUpperCase()); await input('acc-password', PASS + 'x'); await click('acc-submit');
  await until("/E-mail nebo heslo nesedí/.test(T.text(T.dialog()))", 'wrong password');
  t.ok(true, 'a wrong password says so');
  await shoot('signin'); await layout('sign in');
  await input('acc-password', PASS); await click('acc-submit');
  await until("!!T.$('.acc-p-restore [data-key=\"acc-restore\"]')", 'backup found');
  t.equal((await status()).hold, 'new', 'nothing is uploaded before the decision');
  t.match(await dialogText(), /zatím nejsou žádná data.*13běhů/, 'what the backup holds');
  await shoot('restore'); await layout('restore');
  await click('acc-restore');
  await until('T.state().runHistory.length === ' + (t.OWNER_RUNS.length + 4), 'restored'); await state('saved');
  t.equal([await t.js('T.state().profile.name'), await t.js('T.state().profile.onboarded'), (await status()).revision], ['Pepa', true, 5], 'the profile is back; nothing new was uploaded');
  await until("!T.$('.onb-dlg') && !T.$('.acc-dlg')", 'the guide is over');
  t.equal(await t.js('T.state().profile.goalDistanceKm'), 5, 'and it did not touch the restored profile');
  await t.reload();
  t.equal([await t.js('T.state().runHistory.length'), (await status()).state], [t.OWNER_RUNS.length + 4, 'saved'], 'also after a restart');

  // ------------------------------------------------------------ 8. a device with its own data
  secrets.clear();
  const own = t.ownerState(); own.runHistory = own.runHistory.slice(0, 1).map(r => Object.assign({}, r, { id: 'm-own', date: '2026-10-02', distance: 9, movingSeconds: 3300 }));
  await t.seed({ 'veyvo-state': own });
  await openAccount('signIn'); await page('signIn');
  await input('acc-email', EMAIL); await input('acc-password', PASS); await click('acc-submit');
  await until("!!T.$('[data-key=\"acc-keep\"]')", 'decision');
  t.match(await dialogText(), /už nějaká data jsou/, 'a device with data has to decide');
  await click('acc-later');
  await until('T.dialogs() === 0', 'closed');
  t.equal([await t.js('T.state().runHistory.length'), (await device.account(other.session)).revision], [1, 5], '"Rozhodnout později" changes nothing anywhere');
  await openAccount('main'); await page('main'); await click('acc-decide');
  await until("!!T.$('.acc-p-restore [data-key=\"acc-restore\"]')", 'decision again');
  await click('acc-restore');
  await until("!!T.$('[data-key=\"set-merge\"]')", 'preview'); await click('set-merge'); await state('saved');
  t.equal([await t.js('T.state().runHistory.length'), (await device.account(other.session)).revision], [t.OWNER_RUNS.length + 5, 6], 'merged, then backed up');

  // ------------------------------------------------------------ 8b. Undo of a decision, a stale page, a preview of another sign-in
  const revNow = async () => (await device.account(other.session)).revision;
  const flush = () => t.exec("window.dispatchEvent(new Event('pagehide')); await T.sleep(400); await T.wait(() => VeyvoUI.account.status().state !== 'saving', 20000, 'flush');");
  const signIn = async () => { await openAccount('signIn'); await page('signIn'); await input('acc-email', EMAIL); await input('acc-password', PASS); await click('acc-submit'); await until("!!T.$('.acc-p-restore [data-key=\"acc-restore\"]')", 'decision'); };
  const decideMerge = async () => { await click('acc-restore'); await until("!!T.$('[data-key=\"set-merge\"]')", 'preview'); await click('set-merge'); await state('saved'); };
  secrets.clear();
  await t.seed({ 'veyvo-state': own });
  await signIn();
  await click('acc-restore');
  await until("!!T.$('[data-key=\"set-replace\"]')", 'preview'); await click('set-replace');
  await t.exec("await T.wait(() => T.$('.dlg-confirm'), 4000, 'confirm'); T.dialog().querySelector('.dlg-foot .btn-danger-solid').click();");
  await until('T.state().runHistory.length === ' + (t.OWNER_RUNS.length + 5), 'replaced'); await state('saved');
  await t.exec('await T.toastAction();');
  await state('hold'); await flush();
  t.equal([await t.js('T.state().runHistory.length'), (await status()).hold, await revNow()], [1, 'new', 6], 'Undo of a restore: asked again, nothing uploaded');
  // the preview belongs to the sign-in it was opened with
  await openAccount('main'); await page('main'); await click('acc-decide');
  await until("!!T.$('.acc-p-restore [data-key=\"acc-restore\"]')", 'decision'); await click('acc-restore');
  await until("!!T.$('[data-key=\"set-merge\"]')", 'preview');
  await t.exec("VeyvoUI.app.dialogs.open('account', { mode: 'main' }); await T.wait(() => T.$('.acc-dlg [data-key=\"acc-signout\"]'), 4000, 'account');");
  await click('acc-signout');
  await t.exec("await T.wait(() => T.$('.dlg-confirm'), 4000, 'confirm'); T.dialog().querySelector('.dlg-foot .btn-primary').click(); await T.wait(() => T.$('.acc-p-intro'), 6000, 'signed out'); VeyvoUI.app.dialogs.close(); await T.sleep(300);");
  t.equal([await t.js("!!T.$('[data-key=\"set-merge\"]')"), await t.js('T.state().runHistory.length')], [false, 1], 'a preview of another sign-in is closed and cannot be applied');
  // a backup that carries data of VEYVO 0.3: its Undo asks too and takes that data out again
  const before03 = await device.download(other.session), doc03 = JSON.parse(before03.text);
  doc03.legacy = { chatHistory: [{ a: 1 }] };
  await device.upload(other.session, JSON.stringify(doc03), { baseRevision: before03.revision, appVersion: '0.7.0', id: 'ef'.repeat(8), parents: [before03.id, ...before03.parents] });
  await signIn();
  await click('acc-restore');
  await until("!!T.$('[data-key=\"set-replace\"]')", 'preview'); await click('set-replace');
  await t.exec("await T.wait(() => T.$('.dlg-confirm'), 4000, 'confirm'); T.dialog().querySelector('.dlg-foot .btn-danger-solid').click();");
  await until('T.state().runHistory.length > 5', 'replaced'); await state('saved');
  t.ok(await t.js("!!localStorage.getItem('veyvo-state-backup-v1')"), 'the data of 0.3 came along');
  await t.exec('await T.toastAction();'); await state('hold'); await flush();
  t.equal([await t.js('T.state().runHistory.length'), await revNow(), await t.js("localStorage.getItem('veyvo-state-backup-v1')")], [1, before03.revision + 1, null], 'its Undo: asked again, nothing uploaded, the data of 0.3 is out again');
  secrets.clear();
  // data that comes in while "Obnovit data" is on the screen
  const empty = t.ownerState(); empty.runHistory = []; empty.recoveryLogs = []; empty.plannedWorkouts = [];
  await t.seed({ 'veyvo-state': empty });
  await signIn();
  t.ok(!(await t.js("!!T.$('[data-key=\"acc-keep\"]')")), 'an empty device is offered the restore');
  await addRun('2026-11-25', 5);
  await click('acc-restore');
  await until("!!T.$('[data-key=\"acc-keep\"]')", 'the decision instead');
  t.equal([await t.js('T.state().runHistory.length'), (await status()).hold], [1, 'new'], 'a stale restore page does not replace new data');
  await decideMerge();
  // emptied after the server signed it out
  const before = await revNow();
  await device.logoutOthers(other.session);
  await addRun('2026-11-24', 5); await flush(); await state('signedOut');
  await t.exec("await T.closeDialogs(); VeyvoUI.app.dialogs.open('settings', { section: 'data' }); await T.wait(() => T.$('[data-key=\"set-wipe-start\"]'), 4000, 'danger zone');");
  t.match(await t.js("T.text('[data-group=\"danger\"]')"), /Záloha na serveru VEYVO zůstane/, 'signed out: the danger zone still says it');
  await click('set-wipe-start'); await input('set-wipe-input', 'SMAZAT'); await click('set-wipe-go'); await until('T.state().runHistory.length === 0', 'wiped');
  t.equal(await t.js("(b => [b.digest, b.pending, b.gone])(JSON.parse(localStorage.getItem('veyvo-account-base')))"), [null, [], []], 'no trace of the runs in the bookkeeping');
  await addRun('2026-11-26', 3);
  await signIn(); await flush();
  t.equal([(await status()).hold, await revNow()], ['new', before], 'signing in again asks and overwrites nothing');
  await decideMerge();
  // an automatic merge waits for another Undo, and its own Undo takes nutrition back too
  await t.exec("await T.closeDialogs(); await T.wait(() => !T.toast(), 12000, 'no toast');");
  const got = await device.download(other.session), far = JSON.parse(got.text);
  far.state.runHistory.push({ id: 'm-far', source: 'manual', date: '2026-09-01', startTime: null, type: 'easy', distance: 4, movingSeconds: 1500, effort: 3, note: '' });
  far.nutrition = { note: 'banán' };
  await device.upload(other.session, JSON.stringify(far), { baseRevision: got.revision, appVersion: '0.7.0', id: 'cd'.repeat(8), parents: [got.id, ...got.parents] });
  const kept = await t.js('T.state().runHistory.length');
  await t.exec("VeyvoUI.app.update(s => VeyvoStore.addRun(s, { date: '2026-11-27', type: 'run', distance: '6', time: '31:00' }, { today: VeyvoUI.app.today() }), { toast: 'ULOŽENO', undo: true }); window.dispatchEvent(new Event('pagehide')); await T.sleep(700);");
  t.match(await t.js('T.toast()'), /ULOŽENO.*Vrátit/, 'an offered Undo is not replaced');
  await until("/Převzaty změny z tvého/.test(T.toast())", 'merge toast');
  t.equal([await t.js('T.state().runHistory.length'), await t.js("localStorage.getItem('veyvo-pre-run-v1')")], [kept + 2, '{"note":"banán"}'], 'then the other device is merged');
  await t.exec('await T.toastAction();');
  await state('hold');
  t.equal([await t.js('T.state().runHistory.length'), await t.js("localStorage.getItem('veyvo-pre-run-v1')")], [kept + 1, null], 'its Undo takes back the run and the nutrition, and asks');
  await openAccount('main'); await page('main'); await click('acc-decide');
  await until("!!T.$('.acc-p-restore [data-key=\"acc-restore\"]')", 'decision');
  await decideMerge();
  const total = await t.js('T.state().runHistory.length');

  // ------------------------------------------------------------ 9. versions, password, devices, sign out
  await openAccount('main'); await page('main');
  await until("T.$$('.acc-dlg [data-key^=\"acc-version-\"]').length >= 3", 'versions');
  await t.exec("T.$$('.acc-dlg [data-key^=\"acc-version-\"]')[1].click();");
  await until("!!T.$('[data-key=\"set-replace\"]')", 'preview of an older version');
  t.ok(true, 'an older version opens in the import preview');
  await click('set-import-cancel');
  await openAccount('main'); await page('main'); await click('acc-password-open'); await page('password');
  await input('acc-current', 'spatne heslo'); await input('acc-password', PASS2); await click('acc-submit');
  await until("/Heslo nesedí/.test(T.text(T.dialog()))", 'wrong current password');
  await shoot('password'); await layout('password');
  await input('acc-current', PASS); await click('acc-submit');
  await until("/Heslo je změněné/.test(T.toast())", 'changed'); await page('main');
  let gone = null;
  try { await device.account(other.session); } catch (e) { gone = e.code; }
  t.equal(gone, 'signed_out', 'a password change signs the other devices out');
  await click('acc-code-open'); await page('newCode');
  await input('acc-current', PASS2); await click('acc-submit'); await page('code');
  const code2 = await t.js("T.$$('.acc-code-g').map(x => x.textContent).join('-')");
  t.ok(code2 !== code, 'a new recovery code');
  await input('acc-word', code2.slice(-4)); await click('acc-submit'); await page('main');
  await click('acc-signout');
  await until("/Odhlásit se z účtu/.test(T.text(T.dialog()))", 'confirm');
  await t.exec("T.dialog().querySelector('.dlg-foot .btn-primary').click(); await T.wait(() => T.$('.acc-p-intro'), 6000, 'signed out');");
  t.equal([secrets.size, await t.js('T.state().runHistory.length')], [0, total], 'signed out: the data stays');
  await shoot('intro'); await layout('intro');

  // ------------------------------------------------------------ 10. forgotten password
  await click('acc-to-signin'); await page('signIn'); await click('acc-to-recover'); await page('recover');
  await input('acc-email', EMAIL); await input('acc-code', code); await input('acc-password', PASS); await click('acc-submit');
  await until("/obnovovací kód nesedí/.test(T.text(T.dialog()))", 'old code');
  t.ok(true, 'the old code does not work');
  await input('acc-code', 'ABCD'); await click('acc-submit');
  t.match(await dialogText(), /není celý obnovovací kód/, 'half a code is refused here');
  await shoot('recover'); await layout('recover');
  await input('acc-code', code2.toLowerCase().replace(/-/g, ' ')); await input('acc-password', 'třetí heslo 99'); await click('acc-submit');
  await page('code');
  const code3 = await t.js("T.$$('.acc-code-g').map(x => x.textContent).join('-')");
  t.ok(code3 !== code2, 'a new code after a forgotten password');
  await input('acc-word', code3.slice(-4)); await click('acc-submit');
  await until("!!T.$('[data-key=\"acc-keep\"]')", 'the backup opens with the code');
  t.match(await dialogText(), /Našli jsme tvoji zálohu/, 'the backup is there');
  await click('acc-keep');
  await t.exec("await T.wait(() => T.$('.dlg-confirm'), 4000, 'confirm'); T.dialog().querySelector('.dlg-foot .btn-primary').click();");
  await page('main'); await state('saved');

  // ------------------------------------------------------------ 11. English, then delete the account
  await t.exec("VeyvoUI.app.setLanguage('en'); await T.sleep(150);");
  for (const mode of ['main', 'password', 'newCode', 'remove']) {
    if (mode !== 'main') await click({ password: 'acc-password-open', newCode: 'acc-code-open', remove: 'acc-remove-open' }[mode]);
    await page(mode);
    // the page itself: a Czech toast from before the switch may still be up in the dialog
    const text = await t.js("T.text('.acc-dlg .dlg-head') + ' ' + T.text('.acc-dlg .dlg-body')");
    t.ok(text.length > 40 && !/[ěščřžůťďň]/i.test(text), 'English: no Czech on ' + mode + ': ' + ((/.{0,30}[ěščřžůťďň].{0,30}/i.exec(text) || [''])[0] || 'ok'));
    if (mode === 'remove') break;
    if (mode !== 'main') { await click('acc-back'); await page('main'); }
  }
  await shoot('remove-en'); await layout('remove');
  t.equal(await t.js("T.need('[data-key=\"acc-submit\"]').disabled"), true, 'delete needs the word and the password');
  await input('acc-word', 'delete'); await input('acc-current', 'wrong password 1');
  t.equal(await t.js("T.need('[data-key=\"acc-submit\"]').disabled"), false, 'now it can be pressed');
  await click('acc-submit');
  await until("/The password is not right/.test(T.text(T.dialog()))", 'wrong password');
  await input('acc-current', 'třetí heslo 99'); await click('acc-submit');
  await page('intro');
  t.match(await t.js('T.toast()'), /deleted.*stayed/, 'deleted');
  let after = null;
  try { await device.login({ email: EMAIL, password: 'třetí heslo 99' }); } catch (e) { after = e.code; }
  t.equal([after, secrets.size, await t.js('T.state().runHistory.length')], ['wrong_login', 0, total], 'the account is gone, the data on the device stays');
  for (const mode of ['create', 'signIn', 'recover']) {
    await openAccount(mode); await page(mode);
    t.ok(!/[ěščřžůťďň]/i.test(await dialogText()), 'English: no Czech on ' + mode);
  }
  await t.exec('await T.closeDialogs();');
  // the phone's "More" sheet
  await t.setSize(390, 844);
  await t.exec("VeyvoUI.app.setLanguage('cs'); await T.sleep(100); VeyvoUI.app.dialogs.open('more'); await T.wait(() => T.$('.dlg-more'), 4000, 'more');");
  t.match(await dialogText(), /Účet a záloha/, 'the "Více" sheet leads to the account');
  await t.exec("T.byText('.list-row', 'Účet a záloha', T.dialog()).click(); await T.wait(() => T.$('.acc-p-intro'), 4000, 'account');");
  t.ok(true, 'and opens it');

  // ------------------------------------------------------------ 11b. a first run: the account, then the plan
  await t.exec('await T.closeDialogs();');
  await t.setSize(1480, 940);
  secrets.clear();
  await t.seed({});
  await until("!!T.$('[data-key=\"onb-acc-create\"]')", 'welcome guide');
  await click('onb-acc-create'); await page('create');
  await input('acc-email', 'nova@example.com'); await input('acc-password', PASS); await click('acc-adult'); await click('acc-health');
  net.offline = true; await click('acc-submit');
  await until("/spí nebo není dostupný/.test(T.text(T.dialog()))", 'asleep');
  await t.key('Escape'); await t.js('T.sleep(300)');
  await until('T.dialogs() === 1', 'back in the guide');
  t.equal(await t.js("T.text('.onb-dlg .dlg-title')"), 'Začni účtem', 'the server sleeps: back at the first step');
  await click('onb-next');
  await until("!!T.$('[data-key=\"onb-name\"]')", 'goal');
  t.ok(true, 'and the guide goes on without an account');
  await t.exec("await T.closeDialogs(); await T.sleep(700); await T.closeDialogs();");
  net.offline = false;
  await t.reload();
  await until("/Účet se minule nepodařilo vytvořit/.test(T.toast() || '')", 'reminder');
  t.ok(true, 'the next start reminds');
  await t.reload(); await t.js('T.sleep(800)');
  t.ok(!/nepodařilo vytvořit/.test((await t.js('T.toast()')) || ''), 'and only once');
  await t.seed({});
  await until("!!T.$('[data-key=\"onb-acc-create\"]')", 'welcome guide');
  await click('onb-acc-create'); await page('create');
  await input('acc-email', 'nova@example.com'); await input('acc-password', PASS); await click('acc-adult'); await click('acc-health'); await click('acc-submit');
  await page('code');
  const fresh = await t.js("T.$$('.acc-code-g').map(x => x.textContent).join('-')");
  await input('acc-word', fresh.slice(-4)); await click('acc-submit');
  await until("T.dialogs() === 1 && !!T.$('[data-key=\"onb-name\"]')", 'the goal step after the account');
  t.equal([(await status()).signedIn, await t.js("T.text('.onb-dlg .dlg-title')")], [true, 'Jak ti říkat a kam míříš'], 'after the account the guide goes on with the goal');
  await t.exec("T.click('[data-key=\"onb-next\"]'); await T.sleep(80); T.click('[data-key=\"onb-next\"]'); await T.sleep(80); T.click('[data-key=\"onb-next\"]');");
  await until("!!T.$('dialog[open] [data-key^=\"ps-\"]')", 'plan setup');
  t.ok(true, 'and then with the plan');
  await t.exec('await T.closeDialogs();');

  // ------------------------------------------------------------ 12. sync: the other device's change comes by itself
  await t.seed({ 'veyvo-state': t.ownerState() });
  await t.exec("await VeyvoUI.account.backupNow(); await T.sleep(200);");
  if ((await status()).hold) { await openAccount('main'); await page('main'); await t.exec('await T.closeDialogs();'); }
  const pc = await device.login({ email: 'nova@example.com', password: PASS });
  t.equal([(await status()).hold, (await status()).state, pc.revision], [null, 'saved', 1], 'the first data of the new account is on the server');
  const newest = await device.download(pc.session), doc2 = JSON.parse(newest.text);
  doc2.state.runHistory.push({ id: 'm-pc-1', source: 'manual', date: '2026-11-19', startTime: null, type: 'easy', distance: 7, movingSeconds: 2500, effort: 4, note: 'z počítače' });
  doc2.state.runHistory.sort((a, b) => (a.date < b.date ? -1 : 1));
  await device.upload(pc.session, JSON.stringify(doc2), { baseRevision: 1, appVersion: '0.8.0', id: 'cd'.repeat(8), parents: [newest.id, ...newest.parents] });
  const there = "T.state().runHistory.some(r => r.note === 'z počítače')";
  await t.exec("VeyvoUI.app.dialogs.open('more'); await T.sleep(15500); window.dispatchEvent(new Event('focus')); await T.sleep(900);");
  t.equal(await t.js(there), false, 'while a dialog is open nothing changes under it');
  await t.exec("await T.closeDialogs(); window.dispatchEvent(new Event('focus'));");
  await until(there, 'the change of the other device');
  await until("/Převzaty změny z tvého jiného zařízení/.test(T.toast() || '')", 'told');
  await state('saved');
  t.equal([(await status()).revision, (await device.account(pc.session)).revision], [2, 2], 'nothing is sent back');

  // ------------------------------------------------------------ 12b. a restore while the guide is open ends it
  secrets.clear();
  await t.seed({});
  await until("!!T.$('[data-key=\"onb-acc-signin\"]')", 'welcome guide');
  await click('onb-acc-signin'); await page('signIn');
  await input('acc-email', 'nova@example.com'); await input('acc-password', PASS); await click('acc-submit');
  await until("!!T.$('[data-key=\"acc-later\"]') && !!T.$('[data-key=\"acc-restore\"]')", 'backup found');
  await click('acc-later');
  await until("T.dialogs() === 1 && !!T.$('[data-key=\"onb-name\"]')", 'the goal step');
  t.equal(await t.exec("return [T.$$('.onb-seg').length, T.need('[data-key=\"onb-back\"]').disabled];"), [3, true], 'signed in: the account step is gone');
  await input('onb-name', 'Někdo'); await click('onb-next');
  await until("!!T.$('[data-key^=\"onb-days:\"]')", 'days');
  await t.exec("VeyvoUI.app.dialogs.open('account', { mode: 'restore' });");
  await until("T.dialogs() === 2 && !!T.$('[data-key=\"acc-restore\"]')", 'restore');
  await click('acc-restore');
  await until("T.state().runHistory.length > 0 && !T.$('.onb-dlg') || !!T.$('.acc-p-main')", 'restored');
  await t.exec('await T.closeDialogs(); await T.sleep(300);');
  t.equal([await t.js("!!T.$('.onb-dlg')"), await t.js('T.state().profile.name'), await t.js('T.state().profile.targetSeconds')], [false, 'Pepa', 1200], 'the guide is over and the restored profile stays');
  await t.exec('await T.sleep(600); await T.closeDialogs();');

  // ------------------------------------------------------------ 13. a device that cannot encrypt
  await t.exec("await T.closeDialogs();");
  t.equal(t.errors.filter(e => /veyvo-account|Bearer/.test(e)), [], 'nothing of the account in the console');
  t.noErrors();
}, { timeout: 420000 });
