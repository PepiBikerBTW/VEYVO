// Electron UI test: the GitHub Android app with its own updater plugin, driven through the real UI on the
// fake Android Capacitor shell of tests/visual/stub-preload.cjs (--veyvo-updater=native: a recording
// updater plugin the page steers through window.VeyvoAndroidStub; GitHub's API answers version 0.4.1).
//   electron tests/ui-android.cjs        (npm run test:ui runs it with the repo's Electron)
// Covers: the launch check asks GitHub once and hands the release to the plugin; download progress in
// Settings › Aktualizace; a silent-capable ready update toasts "installs on its own", Install shows
// "Instaluji…" and commits only after the last save had time to reach the disk; the one-time permission
// explainer (cancel, grant, refuse); auto off -> "Stáhnout a nainstalovat" downloads and then installs;
// failed states (signature: no release link; download: the release link); an unsaved run dialog tells
// the plugin the app is busy when it leaves the screen; a confirm dialog closed without an answer offers
// Install again and the tap reaches the plugin; a download that ends while the run dialog holds input
// does not install; after a restart a restored "available" is only re-checked, and right after an
// update the launch check runs at once; English has no Czech; no console errors.
'use strict';
const path = require('node:path');
const { run } = require('./ui-harness.cjs');

const ROOT = path.resolve(__dirname, '..');
const CZECH = /[ěščřžůťďňĚŠČŘŽŮŤĎŇ]|(?:\b(?:běh|týden|dnes|zítra|neděle|úterý|cíl)\b)/i;
const USER_TEXT = ['Kopce v druhé půlce', 'Pepa', 'Čeština'];
const APK = 'https://github.com/PepiBikerBTW/VEYVO/releases/download/v0.4.1/VEYVO-Android-0.4.1.apk';
const MB = 1048576;

run('VEYVO UI on Android: the native updater (download, permission, install, busy guard)', async t => {
  const calls = name => t.js(`VeyvoAndroidStub.calls().filter(c => c.name === ${JSON.stringify(name)})`);
  const releaseRequests = () => t.js("VeyvoAndroidStub.calls().filter(c => c.name === 'CapacitorHttp.request' && /releases\\/latest$/.test(c.options.url)).length");
  const openUpdates = () => t.exec("VeyvoUI.app.dialogs.open('settings', { section: 'updates' }); await T.wait(() => T.$('dialog[open] [data-key=\"set-up-check\"]'), 3000, 'Aktualizace');");
  const dialogText = () => t.js('T.text(T.dialog())');

  await t.seed({ 'veyvo-state': t.ownerState() });
  t.equal(await t.js("[VeyvoPlatform.kind, VeyvoPlatform.build.channel, VeyvoPlatform.updates.supported, document.documentElement.dataset.platform]"), ['android', 'github', true, 'android'], 'the fake Android shell runs the GitHub build');

  // ------------------------------------------------------------ 1. launch: one release request, the plugin downloads
  await t.js("T.wait(() => VeyvoAndroidStub.calls().some(c => c.name === 'download'), 4000, 'launch download')");
  t.equal((await calls('download')).map(c => c.options), [{ version: '0.4.1', url: APK, size: 6291456, digest: 'sha256:' + 'ab'.repeat(32) }], 'the launch check hands version, URL, size and digest to the plugin');
  await t.js('T.sleep(300)');
  t.equal(await releaseRequests(), 1, 'one release request at launch');
  t.equal(await t.js("[VeyvoUI.app.updates.mode, VeyvoUI.app.updates.auto, VeyvoUI.app.updates.status().type, VeyvoUI.app.updates.status().manual]"), ['native', true, 'available', false], 'auto on: the found version downloads in the background');
  t.ok((await calls('addListener')).length === 1, 'one native status listener');
  t.equal(await t.js("localStorage.getItem('veyvo-update-check')"), null, 'the 0.4 daily-check key is gone');

  // ------------------------------------------------------------ 2. progress
  await openUpdates();
  t.match(await dialogText(), /Stahuje se na pozadí\. Než se nainstaluje, VEYVO ověří/, 'available: downloading in the background, signer checked first');
  t.ok(await t.js("T.$('dialog[open] [data-key=\"set-up-auto\"]').checked"), 'the auto switch is on');
  t.match(await dialogText(), /Nové verze se stáhnou samy, instalaci pak potvrdíš\./, 'install mode confirm: the switch promises no install on its own');
  t.ok(await t.js("T.$('dialog[open] [data-key=\"set-up-check\"]').disabled"), 'no second check while it downloads');
  await t.exec(`VeyvoAndroidStub.emit({ type: 'progress', version: '0.4.1', percent: 40, transferred: ${Math.round(2.4 * MB)}, total: ${6 * MB} });`);
  await t.js("T.wait(() => T.$('dialog[open] [role=\"progressbar\"][aria-valuenow=\"40\"]'), 3000, 'progress 40')");
  t.match(await dialogText(), /Staženo 40\s%/, 'download progress shows 40 %');

  // ------------------------------------------------------------ 3. ready (silent) -> toast, Install waits for the flush
  await t.exec("VeyvoAndroidStub.emit({ type: 'ready', version: '0.4.1', install: 'silent' });");
  t.match(await t.js("T.wait(() => /0\\.4\\.1/.test(T.toast()) && T.toast(), 3000, 'ready toast')"), /Verze 0\.4\.1 je připravená\. Nainstaluje se sama, až VEYVO na chvíli opustíš\./, 'ready + silent: "installs on its own once you leave VEYVO"');
  t.match(await dialogText(), /Nainstaluje se sama, až VEYVO na chvíli opustíš\. Nebo ji nainstaluj hned/, 'Settings: it installs on its own, or now');
  t.match(await dialogText(), /Nové verze se stáhnou samy a nainstalují se, až VEYVO na chvíli opustíš\./, 'silent mode: the switch says updates install on their own');
  t.equal(await t.js("T.text('dialog[open] [data-key=\"set-up-install\"]')"), 'Nainstalovat', 'the Install button');
  await t.js("T.wait(() => Number(localStorage.getItem('veyvo-update-next')) > Date.now() + 3.5 * 3600e3, 3000, 'next check in about 4 h')");
  t.ok(true, 'the finished check schedules the next one in about 4 hours');
  // a save right before: the install waits until it had 10 s to reach the disk
  const savedAt = await t.exec("VeyvoUI.app.update(s => { s.profile = Object.assign({}, s.profile, { name: 'Pepa' }); }, { render: false }); return Date.now();");
  await t.js('T.toastAction()');
  await t.js("T.wait(() => /Instaluji verzi 0\\.4\\.1/.test(T.text(T.dialog())), 2000, 'installing state')");
  t.match(await t.js('T.toast()'), /Instaluji verzi 0\.4\.1\. VEYVO se za chvíli zavře/, 'toast: installing, VEYVO closes in a moment');
  t.match(await dialogText(), /VEYVO se za chvíli zavře\. Pak ho znovu otevři\./, 'Settings: installing');
  await t.js('T.sleep(1500)');
  t.equal((await calls('install')).length, 0, 'not committed right after a save');
  await t.js("T.wait(() => VeyvoAndroidStub.calls().some(c => c.name === 'install'), 12000, 'install after the flush wait')");
  const waited = (await t.js('Date.now()')) - savedAt;
  t.ok(waited >= 9500, 'install committed ' + Math.round(waited / 100) / 10 + ' s after the last save (at least 10 s)');
  t.equal((await calls('install')).map(c => c.options), [{ version: '0.4.1' }], 'the plugin installs 0.4.1');

  // ------------------------------------------------------------ 4. needs-permission: explainer, cancel, grant, refuse
  await t.exec("VeyvoAndroidStub.emit({ type: 'ready', version: '0.4.1', install: 'needs-permission' });");
  await t.js("T.wait(() => /Poprvé povolíš VEYVO instalovat aktualizace/.test(T.text(T.dialog())), 3000, 'permission text')");
  t.ok(true, 'Settings: the first install asks for the permission');
  t.equal(await t.js('T.toast()').then(s => /je připravená/.test(s)), false, 'the same version is not announced again today');
  const before = (await calls('install')).length;
  await t.exec("T.click('dialog[open] [data-key=\"set-up-install\"]'); await T.wait(() => /Povol instalaci aktualizací/.test(T.text('.dlg-title', T.dialog())), 3000, 'explainer');");
  t.match(await dialogText(), /Android se jednou zeptá, jestli VEYVO smí instalovat aplikace\..*Další verze se pak nainstalují samy\./, 'the explainer (Android 12+: later versions install on their own)');
  await t.exec("T.click(T.byText('dialog[open] .dlg-foot button', 'Teď ne')); await T.wait(() => T.dialogs() === 1, 3000, 'explainer closed'); await T.sleep(100);");
  t.equal([(await calls('allowInstalls')).length, (await calls('install')).length], [0, before], '"Teď ne": no settings screen, no install');
  await t.exec("T.click('dialog[open] [data-key=\"set-up-install\"]'); await T.wait(() => T.dialogs() === 2, 3000, 'explainer again'); T.click(T.byText('dialog[open] .dlg-foot button', 'Otevřít nastavení'));");
  await t.js("T.wait(() => VeyvoAndroidStub.calls().filter(c => c.name === 'install').length > " + before + ", 6000, 'install after the grant')");
  t.equal((await calls('allowInstalls')).length, 1, '"Otevřít nastavení" opens the Android permission screen');
  t.ok(true, 'granted: the update installs');
  // refused: no install, a hint where to find it later
  await t.exec("VeyvoAndroidStub.set('granted', false); VeyvoAndroidStub.set('silentCapable', true); VeyvoAndroidStub.emit({ type: 'ready', version: '0.4.1', install: 'needs-permission' });");
  await t.js("T.wait(() => /Poprvé povolíš/.test(T.text(T.dialog())), 3000, 'needs permission again')");
  const installs = (await calls('install')).length;
  await t.exec("T.click('dialog[open] [data-key=\"set-up-install\"]'); await T.wait(() => T.dialogs() === 2, 3000, 'explainer'); T.click(T.byText('dialog[open] .dlg-foot button', 'Otevřít nastavení'));");
  t.match(await t.js("T.wait(() => /Bez povolení/.test(T.toast()) && T.toast(), 3000, 'missing permission toast')"), /Bez povolení se aktualizace nenainstaluje\. Najdeš ji v Nastavení › Aktualizace\./, 'refused: a hint where to find the update');
  t.equal((await calls('install')).length, installs, 'refused: nothing installs');
  await t.exec("VeyvoAndroidStub.set('granted', true);");
  // a cancelled system dialog
  await t.exec("VeyvoAndroidStub.emit({ type: 'declined', version: '0.4.1' });");
  await t.js("T.wait(() => /Instalace se zrušila/.test(T.text(T.dialog())), 3000, 'declined line')");
  t.match(await dialogText(), /Klepni na Nainstalovat a potvrď instalaci v Androidu/, 'declined: tap Install and confirm in Android');

  // ------------------------------------------------------------ 5. auto off: the switch, then "Stáhnout a nainstalovat"
  await t.exec("T.click('dialog[open] [data-key=\"set-up-auto\"]'); await T.wait(() => VeyvoAndroidStub.calls().some(c => c.name === 'setAuto'), 3000, 'setAuto');");
  await t.js("T.wait(() => /Vypnuto: VEYVO o nové verzi jen dá vědět/.test(T.text(T.dialog())), 3000, 'auto off text')");
  t.equal((await calls('setAuto')).map(c => c.options), [{ enabled: false }], 'the switch turns the plugin\'s auto mode off');
  t.equal(await t.js("[T.$('dialog[open] [data-key=\"set-up-auto\"]').checked, VeyvoUI.app.updates.auto]"), [false, false], 'the switch is off');
  // 0.4.2 is out; the next automatic check only announces it
  await t.exec("VeyvoAndroidStub.set('release', '0.4.2'); localStorage.setItem('veyvo-update-next', '0'); window.dispatchEvent(new Event('focus'));");
  await t.js("T.wait(() => VeyvoUI.app.updates.status() && VeyvoUI.app.updates.status().version === '0.4.2', 4000, 'available 0.4.2')");
  t.equal(await t.js("[VeyvoUI.app.updates.status().type, VeyvoUI.app.updates.status().manual]"), ['available', true], 'auto off: available, waiting for a tap');
  t.equal((await calls('download')).filter(c => c.options.version === '0.4.2').length, 0, 'auto off: nothing downloads on its own');
  t.match(await dialogText(), /Stáhni ji, až se ti to bude hodit\./, 'Settings: download it when it suits you');
  t.equal(await t.js("T.text('dialog[open] [data-key=\"set-up-install\"]')"), 'Stáhnout a nainstalovat', 'the button downloads and installs');
  t.match(await t.js('T.toast()'), /Je dostupná nová verze 0\.4\.2/, 'a toast offers the download');
  const toastLabels = await t.js("[...document.querySelectorAll('#toast-root .toast:not(.is-leaving) .toast-action')].map(b => b.textContent.replace(/\\s+/g, ' ').trim())");
  t.ok(toastLabels.includes('Stáhnout a nainstalovat'), 'the toast says it downloads and installs (the app closes), not just "Stáhnout"');
  await t.exec("VeyvoAndroidStub.set('install', 'silent'); T.click('dialog[open] [data-key=\"set-up-install\"]'); await T.wait(() => VeyvoAndroidStub.calls().some(c => c.name === 'download' && c.options.version === '0.4.2'), 3000, 'download 0.4.2');");
  t.ok(true, '"Stáhnout a nainstalovat" downloads 0.4.2');
  await t.exec("VeyvoAndroidStub.emit({ type: 'ready', version: '0.4.2', install: 'silent' });");
  await t.js("T.wait(() => VeyvoAndroidStub.calls().some(c => c.name === 'install' && c.options.version === '0.4.2'), 6000, 'install 0.4.2')");
  const order = (await t.js('VeyvoAndroidStub.calls()')).filter(c => (c.name === 'download' || c.name === 'install') && c.options.version === '0.4.2').map(c => c.name);
  t.equal(order, ['download', 'install'], 'then installs it, in that order');

  // ------------------------------------------------------------ 5b. the confirm dialog closed without an answer
  // Android sends no status then and the session stays pending; on resume the plugin says ready{confirm}
  // (its phase stays 'installing', getState flags awaitingConfirm), and a tap goes back to the plugin,
  // which opens the dialog again.
  await t.js("T.wait(() => VeyvoUI.app.updates.status().type === 'installing', 3000, 'installing 0.4.2')");
  await t.exec("VeyvoAndroidStub.set('install', 'confirm'); VeyvoAndroidStub.emit({ type: 'confirming', version: '0.4.2' }); VeyvoAndroidStub.emit({ type: 'ready', version: '0.4.2', install: 'confirm' }); VeyvoAndroidStub.set('phase', 'installing'); VeyvoAndroidStub.set('awaitingConfirm', true);");
  await t.js("T.wait(() => T.$('dialog[open] [data-key=\"set-up-install\"]'), 3000, 'Install again after the dismissed dialog')");
  t.equal(await t.js("[VeyvoUI.app.updates.status().type, T.$('dialog[open] [data-key=\"set-up-check\"]').disabled]"), ['ready', false], 'resume: ready again, the check button works');
  t.match(await dialogText(), /Klepni na Nainstalovat a potvrď instalaci v Androidu/, 'Settings: tap Install and confirm');
  const confirmTaps = (await calls('install')).filter(c => c.options.version === '0.4.2').length;
  await t.exec("T.click('dialog[open] [data-key=\"set-up-install\"]');");
  await t.js("T.wait(() => VeyvoAndroidStub.calls().filter(c => c.name === 'install' && c.options.version === '0.4.2').length > " + confirmTaps + ", 12000, 'install tapped again')");
  t.ok(true, 'the tap reaches the plugin (it re-opens the confirm dialog) instead of doing nothing');
  // a manual check of the same version while still pending says ready, not "Instaluji…"
  await t.exec("VeyvoAndroidStub.emit({ type: 'ready', version: '0.4.2', install: 'confirm' }); VeyvoAndroidStub.set('phase', 'installing'); VeyvoAndroidStub.set('awaitingConfirm', true); T.click('dialog[open] [data-key=\"set-up-check\"]');");
  await t.js("T.wait(() => VeyvoUI.app.updates.status().type === 'ready', 4000, 'check says ready')");
  t.equal(await t.js("T.sleep(300).then(() => VeyvoUI.app.updates.status().type)"), 'ready', 'a check keeps offering Install');
  await t.exec("VeyvoAndroidStub.set('phase', 'ready'); VeyvoAndroidStub.set('awaitingConfirm', false);");

  // ------------------------------------------------------------ 6. failures
  await t.exec("VeyvoAndroidStub.emit({ type: 'error', version: '0.4.2', code: 'update_signature', message: 'INSTALL_FAILED_UPDATE_INCOMPATIBLE', stage: 'install' });");
  await t.js("T.wait(() => T.text('dialog[open] .set-ustate-t') === 'Aktualizace se nepovedla', 3000, 'failed title')");
  t.match(await dialogText(), /Aktualizace není podepsaná stejně jako tvoje VEYVO, proto se nenainstaluje\./, 'signature: the reason in words');
  t.equal(await t.js("[!!T.$('dialog[open] [data-key=\"set-up-release\"]'), !!T.$('dialog[open] .set-err-detail')]"), [false, false], 'signature: no release link, no raw detail');
  // a download the plugin refused: the release link stays as the manual way out, except for a wrong signer
  const downloads = (await calls('download')).length;
  await t.exec("VeyvoAndroidStub.set('failDownload', 'update_signature'); T.click('dialog[open] [data-key=\"set-up-check\"]'); await T.wait(() => VeyvoAndroidStub.calls().filter(c => c.name === 'download').length > " + downloads + ", 3000, 'manual retry');");
  t.ok(true, 'a manual check retries a version that failed its checks');
  await t.js("T.wait(() => VeyvoUI.app.updates.status().type === 'error' && VeyvoUI.app.updates.status().stage === 'download', 3000, 'download error')");
  t.equal(await t.js("!!T.$('dialog[open] [data-key=\"set-up-release\"]')"), false, 'a wrong signer never offers the release page');
  await t.exec("VeyvoAndroidStub.set('failDownload', 'update_download'); T.click('dialog[open] [data-key=\"set-up-check\"]'); await T.wait(() => VeyvoUI.app.updates.status().code === 'update_download', 3000, 'update_download');");
  await t.js("T.wait(() => T.$('dialog[open] [data-key=\"set-up-release\"]'), 3000, 'release link')");
  t.match(await dialogText(), /Aktualizaci se nepodařilo stáhnout\. VEYVO to zkusí znovu samo\./, 'a failed download says it retries on its own');
  t.ok(true, 'a failed download offers the release page');
  await t.exec("VeyvoAndroidStub.set('failDownload', null);");
  // Install with a file that fails its re-check: the plugin deletes it and says error{stage:'install'};
  // the page shows that one reason and never brings back the stale "ready"
  await t.exec("VeyvoAndroidStub.emit({ type: 'ready', version: '0.4.2', install: 'silent' }); await T.wait(() => T.$('dialog[open] [data-key=\"set-up-install\"]'), 3000, 'ready 0.4.2');");
  await t.exec("VeyvoAndroidStub.set('failInstall', 'update_invalid'); T.click('dialog[open] [data-key=\"set-up-install\"]');");
  await t.js("T.wait(() => /neprošla kontrolou/.test(T.toast()), 12000, 'update_invalid toast')");
  await t.js('T.sleep(300)');
  t.equal(await t.js("[VeyvoUI.app.updates.status().type, VeyvoUI.app.updates.status().stage, VeyvoUI.app.updates.status().code, document.querySelectorAll('#toast-root .toast:not(.is-leaving)').length]"), ['error', 'install', 'update_invalid', 1], 'a deleted file: one error toast, the status stays the install error');
  t.match(await dialogText(), /Stažená aktualizace neprošla kontrolou, proto ji VEYVO smazalo\./, 'Settings: the file failed its check and is gone');
  // a commit that fails for another reason keeps the file: back to ready, with the reason as a toast
  await t.exec("VeyvoAndroidStub.emit({ type: 'ready', version: '0.4.2', install: 'silent' }); await T.wait(() => T.$('dialog[open] [data-key=\"set-up-install\"]'), 3000, 'ready again');");
  await t.exec("VeyvoAndroidStub.set('failInstall', 'update_failed'); T.click('dialog[open] [data-key=\"set-up-install\"]');");
  await t.js("T.wait(() => /Aktualizaci se nepodařilo nainstalovat/.test(T.toast()), 12000, 'update_failed toast')");
  t.equal(await t.js("[VeyvoUI.app.updates.status().type, VeyvoUI.app.updates.status().version]"), ['ready', '0.4.2'], 'a failed commit goes back to ready');
  await t.exec("VeyvoAndroidStub.set('failInstall', null);");
  await t.js('T.closeDialogs()');

  // ------------------------------------------------------------ 6b. a long download does not close the app over unsaved input
  await t.exec("VeyvoAndroidStub.set('release', '0.4.3'); localStorage.setItem('veyvo-update-next', '0'); window.dispatchEvent(new Event('focus'));");
  await t.js("T.wait(() => VeyvoUI.app.updates.status() && VeyvoUI.app.updates.status().version === '0.4.3' && VeyvoUI.app.updates.status().manual, 4000, 'available 0.4.3')");
  await t.exec("window.__flow = VeyvoUI.app.updates.install(); await T.wait(() => VeyvoAndroidStub.calls().some(c => c.name === 'download' && c.options.version === '0.4.3'), 3000, 'download 0.4.3');");
  // while it downloads the user starts logging a run
  await t.exec("VeyvoUI.app.dialogs.open('run', { mode: 'new' }); await T.wait(() => T.$('dialog[open] [data-key=\"rd-distance\"]'), 3000, 'run dialog'); T.input('dialog[open] [data-key=\"rd-distance\"]', '6,2'); await T.sleep(50);");
  await t.exec("VeyvoAndroidStub.emit({ type: 'ready', version: '0.4.3', install: 'silent' }); await window.__flow; await T.sleep(200);");
  t.equal((await calls('install')).filter(c => c.options.version === '0.4.3').length, 0, 'downloaded while the run dialog holds input: no install');
  t.equal(await t.js("VeyvoUI.app.updates.status().type"), 'ready', 'it waits as ready');
  t.match(await t.js("[...document.querySelectorAll('#toast-root .toast:not(.is-leaving)')].map(e => e.textContent.replace(/\\s+/g, ' ')).join(' | ')"), /Verze 0\.4\.3 je připravená k instalaci\./, 'a toast offers the install for later');
  t.equal(await t.js("T.$('dialog[open] [data-key=\"rd-distance\"]').value"), '6,2', 'the typed distance is still there');
  await t.exec("VeyvoUI.app.dialogs.closeAll(); await T.sleep(100); const d = T.dialog(); if (d) { const yes = T.byText('dialog[open] .dlg-foot button', 'Zahodit'); if (yes) yes.click(); else d.querySelector('.dlg-foot .btn-danger-solid').click(); } await T.wait(() => T.dialogs() === 0, 3000, 'run dialog closed');");
  await t.exec("window.__flow = VeyvoUI.app.updates.install(); await window.__flow;");
  t.equal((await calls('install')).filter(c => c.options.version === '0.4.3').map(c => c.options), [{ version: '0.4.3' }], 'without the dialog the tap installs 0.4.3');
  await t.exec("T.$$('#toast-root .toast-close').forEach(b => b.click()); await T.sleep(250);");

  // ------------------------------------------------------------ 7. an unsaved run dialog keeps a background install away
  const hide = hidden => t.exec(`Object.defineProperty(document, 'hidden', { value: ${hidden}, configurable: true }); document.dispatchEvent(new Event('visibilitychange')); delete document.hidden; await T.sleep(80);`);
  await t.exec("VeyvoUI.app.dialogs.open('run', { mode: 'new' }); await T.wait(() => T.$('dialog[open] [data-key=\"rd-distance\"]'), 3000, 'run dialog'); T.input('dialog[open] [data-key=\"rd-distance\"]', '7,5'); await T.sleep(50);");
  await hide(true);
  t.equal((await calls('setBusy')).at(-1).options, { busy: true }, 'leaving the app with unsaved input: setBusy({ busy: true })');
  await hide(false);
  await t.exec("VeyvoUI.app.dialogs.closeAll(); await T.sleep(100); const d = T.dialog(); if (d) { const yes = T.byText('dialog[open] .dlg-foot button', 'Zahodit'); if (yes) yes.click(); else d.querySelector('.dlg-foot .btn-danger-solid').click(); } await T.wait(() => T.dialogs() === 0, 3000, 'run dialog closed');");
  await hide(true);
  t.equal((await calls('setBusy')).at(-1).options, { busy: false }, 'without unsaved input: setBusy({ busy: false })');
  await hide(false);
  // 0.6: a half-filled plan setup does the same
  await t.exec("VeyvoUI.app.dialogs.open('planSetup', { reason: 'settings' }); await T.wait(() => T.$('dialog[open] [data-key=\"ps-dist:10\"]'), 3000, 'plan setup'); await T.sleep(50);");
  await hide(true);
  t.equal((await calls('setBusy')).at(-1).options, { busy: false }, 'an untouched plan setup does not block an update');
  await hide(false);
  await t.exec("T.click('dialog[open] [data-key=\"ps-dist:10\"]'); await T.sleep(50);");
  await hide(true);
  t.equal((await calls('setBusy')).at(-1).options, { busy: true }, 'a half-filled plan setup: setBusy({ busy: true })');
  await hide(false);
  await t.exec("VeyvoUI.app.dialogs.closeAll(); await T.sleep(100); const pd = T.dialog(); if (pd) { const yes = T.byText('dialog[open] .dlg-foot button', 'Zahodit'); if (yes) yes.click(); } await T.wait(() => T.dialogs() === 0, 3000, 'plan setup closed');");

  // ------------------------------------------------------------ 8. English
  await t.exec("T.$$('#toast-root .toast-close').forEach(b => b.click()); await T.sleep(250); VeyvoUI.app.setLanguage('en'); await T.sleep(100);");
  const strip = text => USER_TEXT.reduce((s, u) => s.split(u).join(''), text);
  for (const event of [{ type: 'ready', version: '0.4.2', install: 'needs-permission' }, { type: 'progress', version: '0.4.2', percent: 10, transferred: MB, total: 6 * MB },
    { type: 'ready', version: '0.4.2', install: 'silent' }, { type: 'declined', version: '0.4.2' }, { type: 'error', version: '0.4.2', code: 'update_storage', message: 'ENOSPC', stage: 'install' }]) {
    await t.exec(`VeyvoUI.app.dialogs.closeAll(); await T.wait(() => T.dialogs() === 0, 3000); VeyvoAndroidStub.emit(${JSON.stringify(event)}); VeyvoUI.app.dialogs.open('settings', { section: 'updates' }); await T.wait(() => T.$('dialog[open] [data-key="set-up-check"]'), 3000); await T.sleep(120);`);
    const text = strip(await t.js('T.dialog().innerText'));
    const hit = text.match(CZECH);
    t.ok(!hit, 'English Settings › Updates (' + event.type + ') has no Czech' + (hit ? ' (found "' + text.slice(Math.max(0, hit.index - 40), hit.index + 40) + '")' : ''));
  }
  await t.exec("VeyvoAndroidStub.set('granted', true); VeyvoAndroidStub.emit({ type: 'ready', version: '0.4.2', install: 'needs-permission' }); await T.sleep(80); T.click('dialog[open] [data-key=\"set-up-install\"]'); await T.wait(() => T.dialogs() === 2, 3000, 'explainer en');");
  const explainer = strip(await t.js('T.dialog().innerText'));
  t.match(explainer, /Allow updates to install/, 'the explainer in English');
  t.match(explainer, /After that you only confirm each new version\./, 'auto off: the explainer does not promise installs on their own');
  t.ok(!CZECH.test(explainer), 'the explainer has no Czech');
  await t.exec("T.click(T.byText('dialog[open] .dlg-foot button', 'Not now')); await T.wait(() => T.dialogs() === 1, 3000); await T.closeDialogs();");
  await t.exec("VeyvoUI.app.setLanguage('cs'); await T.sleep(100);");

  // ------------------------------------------------------------ 9. after a restart
  // a restored 'available' (the last session found 0.4.2) is only looked up again; offline, the failed
  // re-check must not leave "downloading in the background" with the Check button off
  const record = type => JSON.stringify({ type, version: type === 'current' ? '0.4.0' : '0.4.2', pageUrl: 'https://github.com/PepiBikerBTW/VEYVO/releases/tag/v0.4.2', checkedAt: '2026-11-28T08:00:00.000Z', installed: '0.4.0' });
  await t.exec(`localStorage.setItem('veyvo-stub-release', ''); localStorage.setItem('veyvo-update-status', ${JSON.stringify(record('available'))}); localStorage.setItem('veyvo-update-next', String(Date.now() + 3 * 3600e3)); localStorage.setItem('veyvo-last-version', '0.4.0');`);
  await t.reload();
  await t.js("T.wait(() => VeyvoAndroidStub.calls().some(c => c.name === 'CapacitorHttp.request'), 4000, 're-check of the restored version')");
  await t.js("T.wait(() => VeyvoUI.app.updates.status() && VeyvoUI.app.updates.status().type === 'error', 4000, 'failed re-check')");
  await openUpdates();
  t.equal(await t.js("[VeyvoUI.app.updates.status().type, T.$('dialog[open] [data-key=\"set-up-check\"]').disabled, /Stahuje se na pozadí/.test(T.text(T.dialog())), !!T.$('dialog[open] [data-key=\"set-up-install\"]')]"), ['error', false, false, false], 'restored available + offline: no fake download, the Check button works');
  await t.js('T.closeDialogs()');
  // just updated (0.3.9 ran last): the check runs at once, although the last one set the next for 3 h later
  await t.exec(`localStorage.setItem('veyvo-stub-release', '0.4.0'); localStorage.setItem('veyvo-update-status', ${JSON.stringify(record('current'))}); localStorage.setItem('veyvo-update-next', String(Date.now() + 3 * 3600e3)); localStorage.setItem('veyvo-last-version', '0.3.9');`);
  await t.reload();
  await t.js("T.wait(() => VeyvoAndroidStub.calls().some(c => c.name === 'CapacitorHttp.request'), 4000, 'check right after the update')");
  t.ok(true, 'after an update the launch check runs at once');
  t.match(await t.js("T.wait(() => /Aktualizováno na verzi 0\\.4\\.0/.test(T.toast()) && T.toast(), 4000, 'updated toast')"), /Aktualizováno na verzi 0\.4\.0\./, 'the "updated" toast');
  await t.js("T.wait(() => VeyvoUI.app.updates.status() && VeyvoUI.app.updates.status().type === 'current' && !VeyvoUI.app.updates.status().restored, 4000, 'current')");
  t.ok(true, 'Settings knows the answer at once (not "Zatím nezkontrolováno" for hours)');
  await t.exec("localStorage.removeItem('veyvo-stub-release');");
  t.noErrors();
}, {
  width: 412, height: 915,
  preload: path.join(ROOT, 'tests', 'visual', 'stub-preload.cjs'), sandbox: false,
  args: ['--veyvo-platform=android', '--veyvo-updater=native', '--veyvo-release=0.4.1'], timeout: 210000
});
