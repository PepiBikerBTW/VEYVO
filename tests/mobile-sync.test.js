// mobile/scripts/sync-web.mjs: build channels for the store copies in mobile/www, and the iOS project
// files that App Store Connect checks (Info.plist keys, privacy manifest, HealthKit entitlement).
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');
const SYNC = path.join(ROOT, 'mobile', 'scripts', 'sync-web.mjs');
const IOS_APP = path.join(ROOT, 'mobile', 'ios', 'App', 'App');

let helpers = null;
async function sync() {
  if (!helpers) helpers = await import(pathToFileURL(SYNC).href);
  return helpers;
}

const codeLines = (text) => text.split('\n').filter((line) => {
  const t = line.trim();
  return !(t.startsWith('*') || t.startsWith('//') || t.startsWith('/*'));
});

test('stripChannelBlocks keeps github blocks only in the github channel', async () => {
  const { stripChannelBlocks } = await sync();
  const src = ['a();', '  // #if-channel github', '  updater();', '  // #end-channel', 'b();'].join('\n');
  assert.equal(stripChannelBlocks(src, 'github').text, ['a();', '  updater();', 'b();'].join('\n'));
  for (const channel of ['play', 'appstore']) {
    const out = stripChannelBlocks(src, channel);
    assert.equal(out.text, ['a();', 'b();'].join('\n'));
    assert.equal(out.removed, 1);
  }
  const multi = ['// #if-channel play, appstore', 'store();', '// #end-channel'].join('\n');
  assert.equal(stripChannelBlocks(multi, 'appstore').text, 'store();');
  assert.equal(stripChannelBlocks(multi, 'github').text, '');
});

test('stripChannelBlocks rejects broken markers', async () => {
  const { stripChannelBlocks } = await sync();
  assert.throws(() => stripChannelBlocks('// #if-channel github\nx();', 'play'), /never closed/);
  assert.throws(() => stripChannelBlocks('x();\n// #end-channel', 'play'), /without #if-channel/);
  assert.throws(() => stripChannelBlocks('// #if-channel github\n// #if-channel play\n// #end-channel\n// #end-channel', 'play'), /nested/);
  assert.throws(() => stripChannelBlocks('// #if-channel windows\n// #end-channel', 'play'), /unknown channel/);
});

test('setBuildChannel rewrites the channel of the real src/build-info.js', async () => {
  const { setBuildChannel } = await sync();
  const source = fs.readFileSync(path.join(ROOT, 'src', 'build-info.js'), 'utf8');
  for (const channel of ['play', 'appstore', 'github']) {
    const out = setBuildChannel(source, channel);
    const sandbox = {};
    sandbox.globalThis = sandbox;
    vm.runInNewContext(out, sandbox);
    assert.equal(sandbox.VEYVO_BUILD.channel, channel);
  }
  assert.throws(() => setBuildChannel('const x = 1;', 'play'), /exactly one/);
});

test('store channels strip every GitHub updater call from the real src/ files and stay valid JS', async () => {
  const { stripChannelBlocks } = await sync();
  const files = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name.endsWith('.js')) files.push(p);
    }
  })(path.join(ROOT, 'src'));
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    for (const channel of ['play', 'appstore']) {
      const { text } = stripChannelBlocks(source, channel, path.relative(ROOT, file));
      assert.doesNotThrow(() => new vm.Script(text, { filename: file }), path.relative(ROOT, file) + ' (' + channel + ')');
      assert.deepEqual(codeLines(text).filter((line) => line.includes('api.github.com')), [], path.relative(ROOT, file));
    }
  }
});

const readText = (file) => fs.readFileSync(file, 'utf8');

test('iOS Info.plist, privacy manifest and entitlements carry the App Store settings', () => {
  const info = readText(path.join(IOS_APP, 'Info.plist'));
  assert.match(info, /<key>ITSAppUsesNonExemptEncryption<\/key>\s*<false\/>/);
  assert.match(info, /<key>NSHealthShareUsageDescription<\/key>\s*<string>[^<]{20,}<\/string>/);
  assert.doesNotMatch(info, /UIBackgroundModes/);
  assert.match(info, /<key>UISupportedInterfaceOrientations<\/key>\s*<array>\s*<string>UIInterfaceOrientationPortrait<\/string>\s*<\/array>/);

  const privacy = readText(path.join(IOS_APP, 'PrivacyInfo.xcprivacy'));
  assert.match(privacy, /<key>NSPrivacyTracking<\/key>\s*<false\/>/);
  assert.match(privacy, /<key>NSPrivacyTrackingDomains<\/key>\s*<array\/>/);
  // the optional account (docs/store/declarations.md): nothing of it is used for tracking
  assert.deepEqual([...privacy.matchAll(/<string>NSPrivacyCollectedDataType(EmailAddress|Health|Fitness|OtherDataTypes)<\/string>/g)].map(m => m[1]), ['EmailAddress', 'Health', 'Fitness', 'OtherDataTypes']);
  assert.equal((privacy.match(/<key>NSPrivacyCollectedDataTypeTracking<\/key>\s*<false\/>/g) || []).length, 4);
  assert.match(privacy, /NSPrivacyAccessedAPICategoryUserDefaults<\/string>\s*<key>NSPrivacyAccessedAPITypeReasons<\/key>\s*<array>\s*<string>CA92\.1<\/string>/);
  assert.match(privacy, /NSPrivacyAccessedAPICategoryFileTimestamp<\/string>\s*<key>NSPrivacyAccessedAPITypeReasons<\/key>\s*<array>\s*<string>C617\.1<\/string>/);

  const entitlements = readText(path.join(IOS_APP, 'App.entitlements'));
  assert.match(entitlements, /<key>com\.apple\.developer\.healthkit<\/key>\s*<true\/>/);
  assert.match(entitlements, /<key>com\.apple\.developer\.healthkit\.access<\/key>\s*<array\/>/);

  for (const lang of ['en', 'cs']) {
    const strings = fs.readFileSync(path.join(IOS_APP, lang + '.lproj', 'InfoPlist.strings'), 'utf8');
    assert.match(strings, /^"NSHealthShareUsageDescription" = "[^"]{20,}";$/m, lang);
  }

  const pbx = fs.readFileSync(path.join(IOS_APP, '..', 'App.xcodeproj', 'project.pbxproj'), 'utf8');
  assert.equal((pbx.match(/CODE_SIGN_ENTITLEMENTS = App\/App\.entitlements;/g) || []).length, 2);
  assert.equal((pbx.match(/PRODUCT_BUNDLE_IDENTIFIER = com\.veyvo\.coach;/g) || []).length, 2);
  assert.equal((pbx.match(/TARGETED_DEVICE_FAMILY = 1;/g) || []).length, 2);
  assert.match(pbx, /PrivacyInfo\.xcprivacy in Resources/);
  assert.match(pbx, /InfoPlist\.strings in Resources/);
});

// ---------------------------------------------------------------- the app's own Swift plugins (JS <-> Swift contract)

const swift = (name) => readText(path.join(IOS_APP, name));
const swiftMethods = (source) => [...source.matchAll(/CAPPluginMethod\(name: "([A-Za-z]+)", returnType: CAPPluginReturnPromise\)/g)].map((m) => m[1]);

test('VeyvoWorkoutKit and VeyvoHealth: plugin names and methods match what src/platform.js calls', () => {
  const platform = readText(path.join(ROOT, 'src', 'platform.js'));
  const plugins = {
    'VeyvoWorkoutKitPlugin.swift': { jsName: 'VeyvoWorkoutKit', methods: ['isSupported', 'preview', 'schedule', 'listScheduled', 'clearScheduled'] },
    'VeyvoHealthPlugin.swift': { jsName: 'VeyvoHealth', methods: ['isAvailable', 'requestAuthorization', 'importRuns'] }
  };
  for (const [file, want] of Object.entries(plugins)) {
    const source = swift(file);
    assert.match(source, new RegExp('public let jsName = "' + want.jsName + '"'), file);
    assert.match(source, /public class \w+: CAPPlugin, CAPBridgedPlugin \{/, file + ' is a bridged Capacitor plugin');
    assert.deepEqual(swiftMethods(source), want.methods, file + ' pluginMethods');
    for (const method of want.methods) {
      assert.match(source, new RegExp('@objc func ' + method + '\\(_ call: CAPPluginCall\\)'), file + ' implements ' + method);
      assert.match(platform, new RegExp("call\\('" + method + "'"), 'platform.js calls ' + want.jsName + '.' + method);
    }
    assert.match(platform, new RegExp("hasPlugin\\('" + want.jsName + "'\\)"), 'platform.js looks for ' + want.jsName);
  }
  // every error code the Swift side rejects with has a cs + en text
  globalThis.window = globalThis.window || {};
  const Platform = require('../src/platform.js');
  const codes = new Set();
  for (const file of Object.keys(plugins)) for (const m of swift(file).matchAll(/"((?:watch|health)_[a-z_]+)"/g)) codes.add(m[1]);
  assert.ok(codes.size >= 9, [...codes].join(', '));
  for (const code of codes) for (const locale of ['cs', 'en']) assert.ok(Platform.MESSAGES[locale].error[code], code + ' ' + locale);
  // the request fields the plugins read are the ones watchPayload / health.importRuns send
  const wk = swift('VeyvoWorkoutKitPlugin.swift');
  for (const key of ['workoutJson', 'planId', 'indoor', 'date', 'hour']) assert.match(wk, new RegExp('call\\.get(?:String|Bool|Int)\\("' + key + '"\\)'), 'WorkoutKit reads ' + key);
  const hk = swift('VeyvoHealthPlugin.swift');
  for (const key of ['since', 'limit']) assert.match(hk, new RegExp('call\\.get(?:String|Int)\\("' + key + '"\\)'), 'Health reads ' + key);
  for (const key of ['healthId', 'startDate', 'date', 'startTime', 'distanceKm', 'movingSeconds', 'averageHeartrate', 'maxHeartrate', 'sourceName']) {
    assert.match(hk, new RegExp('"' + key + '"'), 'Health rows carry ' + key);
  }
});

test('the native plugins are registered by the bridge subclass, compiled by the App target, read-only for Health', () => {
  const bridge = swift('VeyvoBridgeViewController.swift');
  assert.match(bridge, /class VeyvoBridgeViewController: CAPBridgeViewController/);
  assert.match(bridge, /override func capacitorDidLoad\(\)/);
  assert.match(bridge, /bridge\?\.registerPluginInstance\(VeyvoWorkoutKitPlugin\(\)\)/);
  assert.match(bridge, /bridge\?\.registerPluginInstance\(VeyvoHealthPlugin\(\)\)/);
  assert.match(swift('SceneDelegate.swift'), /window\?\.rootViewController = VeyvoBridgeViewController\(\)/);
  assert.match(swift(path.join('Base.lproj', 'Main.storyboard')), /customClass="VeyvoBridgeViewController" customModule="App" customModuleProvider="target"/);

  const pbx = readText(path.join(IOS_APP, '..', 'App.xcodeproj', 'project.pbxproj'));
  const ids = [...pbx.matchAll(/^\t\t([0-9A-F]{24}) \/\*/gm)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length, 'object ids are unique');
  for (const file of ['VeyvoBridgeViewController.swift', 'VeyvoWorkoutKitPlugin.swift', 'VeyvoHealthPlugin.swift']) {
    const ref = new RegExp('([0-9A-F]{24}) /\\* ' + file.replace('.', '\\.') + ' \\*/ = \\{isa = PBXFileReference; lastKnownFileType = sourcecode\\.swift; path = ' + file.replace('.', '\\.') + '; sourceTree = "<group>"; \\};').exec(pbx);
    assert.ok(ref, file + ' has a file reference');
    const build = new RegExp('([0-9A-F]{24}) /\\* ' + file.replace('.', '\\.') + ' in Sources \\*/ = \\{isa = PBXBuildFile; fileRef = ' + ref[1]).exec(pbx);
    assert.ok(build, file + ' has a build file');
    const sources = /\/\* Begin PBXSourcesBuildPhase section \*\/([\s\S]*?)\/\* End PBXSourcesBuildPhase section \*\//.exec(pbx)[1];
    assert.ok(sources.includes(build[1] + ' /* ' + file + ' in Sources */'), file + ' is in the Sources phase');
    const group = /504EC3061FED79650016851F \/\* App \*\/ = \{([\s\S]*?)\};/.exec(pbx)[1];
    assert.ok(group.includes(ref[1] + ' /* ' + file + ' */'), file + ' is in the App group');
  }
  // WorkoutKit exists from iOS 17 only: weak-linked so iOS 15 and 16 still launch
  assert.equal((pbx.match(/OTHER_LDFLAGS = \(\s*"\$\(inherited\)",\s*"-weak_framework",\s*WorkoutKit,\s*\);/g) || []).length, 2);
  const wk = swift('VeyvoWorkoutKitPlugin.swift');
  const guarded = wk.split('\n').filter((line) => /WorkoutScheduler|WorkoutPlan\(|CustomWorkout\(|\.workoutPreview\(/.test(line) && !line.trim().startsWith('//'));
  assert.ok(guarded.length > 5);
  assert.match(wk, /#if canImport\(WorkoutKit\)\nimport WorkoutKit\n#endif/);
  assert.equal((wk.match(/@available\(iOS 17\.0, \*\)/g) || []).length, 4, 'builder, preview host, preview session and scheduler are iOS 17+');
  assert.equal((wk.match(/if #available\(iOS 17\.0, \*\)/g) || []).length, 5, 'every plugin method checks iOS 17 at run time');

  const hk = swift('VeyvoHealthPlugin.swift');
  assert.match(hk, /requestAuthorization\(toShare: nil, read: readTypes\)/, 'Health access is read only');
  assert.doesNotMatch(hk, /\.save\(|HKWorkoutBuilder|toShare: \[/, 'VEYVO never writes to Health');
  assert.doesNotMatch(readText(path.join(IOS_APP, 'Info.plist')), /NSHealthUpdateUsageDescription/, 'no write permission text for a read-only app');
  // the types read are the ones the permission text promises (workouts with distance, duration and heart rate)
  assert.deepEqual([...hk.matchAll(/quantityType\(forIdentifier: \.(\w+)\)/g)].map((m) => m[1]).filter((v, i, a) => a.indexOf(v) === i).sort(), ['distanceWalkingRunning', 'heartRate']);
});

test('Android Auto Backup leaves out Capacitor Preferences, where the intervals.icu API key lives', () => {
  const main = path.join(ROOT, 'mobile', 'android', 'app', 'src', 'main');
  const manifest = fs.readFileSync(path.join(main, 'AndroidManifest.xml'), 'utf8');
  assert.match(manifest, /android:fullBackupContent="@xml\/backup_rules"/);
  assert.match(manifest, /android:dataExtractionRules="@xml\/data_extraction_rules"/);
  // platform.js keeps only secrets in Preferences; its Android store is SharedPreferences group 'CapacitorStorage'.
  assert.match(fs.readFileSync(path.join(ROOT, 'src', 'platform.js'), 'utf8'), /plugin\('Preferences'\)\.set\(\{ key: SECRET_PREFIX \+ name/);
  const exclude = /<exclude domain="sharedpref" path="CapacitorStorage\.xml" \/>/;
  assert.match(fs.readFileSync(path.join(main, 'res', 'xml', 'backup_rules.xml'), 'utf8'), exclude);
  const rules = fs.readFileSync(path.join(main, 'res', 'xml', 'data_extraction_rules.xml'), 'utf8');
  assert.match(rules.slice(rules.indexOf('<cloud-backup>'), rules.indexOf('</cloud-backup>')), exclude);
});

// ---------------------------------------------------------------- Android: flavors and the in-app updater (github flavor)

const ANDROID = path.join(ROOT, 'mobile', 'android');
const APP_SRC = path.join(ANDROID, 'app', 'src');
const UPDATE_JAVA = path.join(APP_SRC, 'github', 'java', 'com', 'veyvo', 'coach', 'update');
const javaFiles = (dir) => {
  const out = [];
  (function walk(d) {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name.endsWith('.java')) out.push(p);
    }
  })(dir);
  return out;
};
const filesUnder = (dir) => {
  const out = [];
  (function walk(d) {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, entry.name);
      if (entry.isDirectory()) walk(p); else out.push(path.relative(dir, p).split(path.sep).join('/'));
    }
  })(dir);
  return out.sort();
};
// Java without // and /* */ comments, so a comment can neither satisfy nor break a rule.
const javaCode = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:"])\/\/.*$/gm, '$1');
const UPDATER_METHODS = ['getState', 'setAuto', 'setBusy', 'download', 'install', 'allowInstalls'];

test('VeyvoUpdater: the Java plugin name and methods match what src/platform.js calls', () => {
  const plugin = readText(path.join(UPDATE_JAVA, 'VeyvoUpdaterPlugin.java'));
  assert.match(plugin, /@CapacitorPlugin\(name = "VeyvoUpdater"\)\npublic class VeyvoUpdaterPlugin extends Plugin \{/);
  const methods = [...javaCode(plugin).matchAll(/@PluginMethod\s+public void (\w+)\(PluginCall call\)/g)].map((m) => m[1]);
  assert.deepEqual(methods, UPDATER_METHODS);
  assert.match(plugin, /@ActivityCallback\s+private void allowInstallsResult\(PluginCall call, ActivityResult result\)/);
  assert.match(plugin, /startActivityForResult\(call, intent, "allowInstallsResult"\)/);
  // events go out without retention (a late listener calls getState instead of replaying stale progress)
  assert.match(plugin, /notifyListeners\("status", event\)/);
  assert.doesNotMatch(javaCode(plugin), /notifyListeners\([^)]*,\s*true\)/);
  // the request fields the plugin reads are the ones platform.js sends
  for (const key of ['version', 'url', 'enabled', 'busy']) assert.match(plugin, new RegExp('call\\.get(?:String|Boolean)\\("' + key + '"\\)'), 'reads ' + key);
  for (const key of ['size', 'digest']) assert.match(plugin, new RegExp('data\\.opt\\("' + key + '"\\)'), 'reads ' + key);

  const platform = readText(path.join(ROOT, 'src', 'platform.js'));
  assert.match(platform, /hasPlugin\('VeyvoUpdater'\)/, 'platform.js looks for VeyvoUpdater');
  for (const method of UPDATER_METHODS) assert.match(platform, new RegExp("call\\('" + method + "'"), 'platform.js calls VeyvoUpdater.' + method);
  assert.match(platform, /addListener\('status'/, 'platform.js listens to the status events');

  // the status events the Java side sends (C2)
  const updater = readText(path.join(UPDATE_JAVA, 'Updater.java'));
  const types = new Set([...updater.matchAll(/event\("([a-z]+)"\)/g)].map((m) => m[1]));
  assert.deepEqual([...types].sort(), ['confirming', 'declined', 'error', 'installing', 'progress', 'ready']);
});

// The lifecycle rules UpdatePolicyTest cannot reach (they need android.*): checked on the source.
test('VeyvoUpdater: the background job, the confirm dialog and the listener lifecycle are wired', () => {
  const plugin = javaCode(readText(path.join(UPDATE_JAVA, 'VeyvoUpdaterPlugin.java')));
  const updater = javaCode(readText(path.join(UPDATE_JAVA, 'Updater.java')));
  const body = (name) => {
    const start = updater.search(new RegExp('\\b(?:void|long|boolean) ' + name + '\\('));
    assert.ok(start >= 0, name);
    let depth = 0, i = updater.indexOf('{', start);
    for (let j = i; j < updater.length; j++) {
      if (updater[j] === '{') depth++;
      else if (updater[j] === '}' && --depth === 0) return updater.slice(i, j + 1);
    }
    return '';
  };
  // a destroyed plugin clears only its own listener: the process-wide Updater does not keep the dead bridge
  assert.match(plugin, /private final Updater\.Listener listener = event -> notifyListeners\("status", event\);/);
  assert.match(plugin, /updater\.setListener\(listener\)/);
  assert.match(plugin, /protected void handleOnDestroy\(\) \{\s*if \(updater != null\) updater\.clearListener\(listener\);\s*\}/);
  assert.match(updater, /void clearListener\(Listener l\) \{\s*listener\.compareAndSet\(l, null\);\s*\}/);
  // job 7301: scheduled on stop, after a download that finished off screen, again after a busy or throttled skip
  assert.match(body('onActivityStop'), /if \(backgroundEligible\(\)\) scheduleJob\(BACKGROUND_DELAY_MS\);/);
  assert.match(body('finishDownload'), /emitReady\(null, null\);\s*if \(backgroundEligible\(\)\) scheduleJob\(BACKGROUND_DELAY_MS\);/);
  assert.match(body('runJob'), /done\.run\(\);\s*\}\s*if \(retry > 0\) scheduleJob\(retry\);/, 'the retry is scheduled after jobFinished');
  assert.match(body('installInBackground'), /UpdatePolicy\.backgroundStep\(backgroundEligible\(\), busy, now, st\.lastBgAt\)/);
  assert.match(body('setBusy'), /if \(!value\)[\s\S]*scheduleJob\(BACKGROUND_DELAY_MS\)/);
  // a confirm dialog left without an answer: resume offers Install again, a tap re-opens it, a newer download replaces it
  assert.match(body('onActivityResume'), /if \(awaitingConfirm\(\) && sessionLive\(\)\) \{\s*confirmLeft = true;[\s\S]*event\("ready"\)[\s\S]*UpdatePolicy\.MODE_CONFIRM/);
  assert.match(body('commit'), /UpdatePolicy\.tapOnLiveSession\(awaitingConfirm\(\), visible != null\)[\s\S]*TAP_RELAUNCH[\s\S]*launchConfirm\(st\.version\)[\s\S]*abandon\(st\.sessionId\)/);
  assert.match(body('startDownload'), /if \(!awaitingConfirm\(\)\) \{\s*cb\.reject\("update_failed"[\s\S]*abandon\(st\.sessionId\);\s*st\.sessionId = -1;\s*clearConfirm\(\);/);
  assert.match(body('handleStatus'), /confirmId = id;\s*confirmPending = confirm;\s*if \(!launchConfirm\(version\)\) needTap\(id\);/);
  for (const name of ['resetToIdle', 'needTap', 'init']) assert.match(body(name), /clearConfirm\(\);/, name + ' forgets the confirm dialog');
  assert.match(updater, /out\.put\("awaitingConfirm", awaitingConfirm\(\) && confirmLeft\);/);
  const platform = readText(path.join(ROOT, 'src', 'platform.js'));
  assert.match(platform, /awaitingConfirm: r\.awaitingConfirm === true/, 'platform.js reads awaitingConfirm');
});

test('VeyvoUpdater: every error code the Java side rejects with has a cs and en text', () => {
  globalThis.window = globalThis.window || {};
  const Platform = require('../src/platform.js');
  const codes = new Set();
  for (const file of javaFiles(path.join(APP_SRC, 'github', 'java'))) {
    for (const m of readText(file).matchAll(/"(update_[a-z_]+|no_update)"/g)) codes.add(m[1]);
  }
  assert.ok(codes.size >= 8, [...codes].join(', '));
  for (const code of codes) for (const locale of ['cs', 'en']) assert.ok(Platform.MESSAGES[locale].error[code], code + ' ' + locale);
});

test('Android manifests: the installer permissions, receiver and job exist only in the github flavor', () => {
  const INSTALLER = /REQUEST_INSTALL_PACKAGES|UPDATE_PACKAGES_WITHOUT_USER_ACTION/;
  const main = readText(path.join(APP_SRC, 'main', 'AndroidManifest.xml'));
  assert.doesNotMatch(main, INSTALLER, 'src/main stays INTERNET only');
  assert.doesNotMatch(main, /InstallStatusReceiver|InstallJobService|networkSecurityConfig|usesCleartextTraffic/);
  assert.deepEqual([...main.matchAll(/<uses-permission android:name="([^"]+)"/g)].map((m) => m[1]), ['android.permission.INTERNET']);

  const github = readText(path.join(APP_SRC, 'github', 'AndroidManifest.xml'));
  assert.match(github, /<uses-permission android:name="android\.permission\.REQUEST_INSTALL_PACKAGES" \/>/);
  assert.match(github, /<uses-permission android:name="android\.permission\.UPDATE_PACKAGES_WITHOUT_USER_ACTION" \/>/);
  assert.match(github, /<receiver\s+android:name="\.update\.InstallStatusReceiver"\s+android:exported="false"\s*\/>/);
  assert.match(github, /<service\s+android:name="\.update\.InstallJobService"\s+android:exported="false"\s+android:permission="android\.permission\.BIND_JOB_SERVICE"\s*\/>/);
  assert.doesNotMatch(github, /intent-filter|exported="true"/);

  // the play flavor only has its empty ChannelPlugins; the updater never lives in src/main
  assert.deepEqual(filesUnder(path.join(APP_SRC, 'play')), ['java/com/veyvo/coach/ChannelPlugins.java']);
  assert.doesNotMatch(javaCode(readText(path.join(APP_SRC, 'play', 'java', 'com', 'veyvo', 'coach', 'ChannelPlugins.java'))), /registerPlugin|update/);
  assert.equal(fs.existsSync(path.join(APP_SRC, 'main', 'java', 'com', 'veyvo', 'coach', 'update')), false);
  assert.ok(!fs.existsSync(path.join(APP_SRC, 'release')), 'src/release would be ignored by the unanchored release/ in .gitignore');

  // githubDebug: cleartext to the local test feed only
  const debugManifest = readText(path.join(APP_SRC, 'githubDebug', 'AndroidManifest.xml'));
  assert.match(debugManifest, /<application android:networkSecurityConfig="@xml\/veyvo_update_test_network" \/>/);
  const network = readText(path.join(APP_SRC, 'githubDebug', 'res', 'xml', 'veyvo_update_test_network.xml'));
  assert.deepEqual([...network.matchAll(/<domain[^>]*>([^<]+)<\/domain>/g)].map((m) => m[1]), ['127.0.0.1']);
  assert.doesNotMatch(network, /base-config|<certificates/);
});

test('MainActivity registers the flavor plugins before the bridge starts', () => {
  const main = javaCode(readText(path.join(APP_SRC, 'main', 'java', 'com', 'veyvo', 'coach', 'MainActivity.java')));
  assert.match(main, /protected void onCreate\(Bundle savedInstanceState\) \{\s*ChannelPlugins\.register\(this\);\s*super\.onCreate\(savedInstanceState\);/);
  const github = javaCode(readText(path.join(APP_SRC, 'github', 'java', 'com', 'veyvo', 'coach', 'ChannelPlugins.java')));
  assert.match(github, /static void register\(BridgeActivity activity\) \{\s*activity\.registerPlugin\(VeyvoUpdaterPlugin\.class\);\s*\}/);
  const play = javaCode(readText(path.join(APP_SRC, 'play', 'java', 'com', 'veyvo', 'coach', 'ChannelPlugins.java')));
  assert.match(play, /static void register\(BridgeActivity activity\) \{\}/);
});

test('VeyvoUpdater Java: API-level guards and the safety rules hold', () => {
  const sources = javaFiles(UPDATE_JAVA).map((file) => javaCode(readText(file)));
  const all = sources.join('\n');
  // present
  assert.match(all, /PendingIntent\.FLAG_MUTABLE/);
  assert.match(all, /Build\.VERSION\.SDK_INT >= 31 \? PendingIntent\.FLAG_MUTABLE : 0/, 'FLAG_MUTABLE only on API 31+');
  assert.match(all, /new Intent\(.*InstallStatusReceiver\.class\)\.setPackage\(pkg\)/, 'explicit status intent');
  assert.match(all, /setRequireUserAction\(.*USER_ACTION_NOT_REQUIRED\)/);
  assert.match(all, /if \(Build\.VERSION\.SDK_INT >= 31\) params\.setRequireUserAction/);
  assert.match(all, /GET_SIGNATURES \| \(Build\.VERSION\.SDK_INT >= 28 \? PackageManager\.GET_SIGNING_CERTIFICATES : 0\)/);
  assert.match(all, /setInstanceFollowRedirects\(false\)/);
  assert.match(all, /getNoBackupFilesDir\(\)/);
  assert.match(all, /MessageDigest\.isEqual/);
  for (const line of all.split('\n').filter((l) => l.includes('setInstallReason('))) {
    assert.match(line, /if \(Build\.VERSION\.SDK_INT >= 26\)/, 'setInstallReason needs API 26: ' + line.trim());
  }
  // API 33+ variants behind their guards, the older calls kept for Android 7-12
  assert.match(all, /if \(Build\.VERSION\.SDK_INT >= 33\) \{\s*info = pm\.getPackageArchiveInfo\(file\.getPath\(\), PackageManager\.PackageInfoFlags\.of\(flags\)\);/);
  assert.match(all, /if \(Build\.VERSION\.SDK_INT >= 33\) return pm\.getPackageInfo\(ctx\.getPackageName\(\), PackageManager\.PackageInfoFlags\.of\(flags\)\);/);
  assert.match(all, /if \(Build\.VERSION\.SDK_INT >= 3[34]\) \{\s*confirm = broadcast\.getParcelableExtra\(Intent\.EXTRA_INTENT, Intent\.class\);/);
  assert.match(all, /if \(Build\.VERSION\.SDK_INT >= 28\) return info\.getLongVersionCode\(\);/);
  assert.match(all, /if \(Build\.VERSION\.SDK_INT < 34\) return false;/, 'the update owner exists from Android 14');
  assert.match(all, /if \(Build\.VERSION\.SDK_INT < 26\) return true;/, 'canRequestPackageInstalls exists from Android 8');
  // the state file is replaced atomically, and the state has one thread
  assert.match(all, /new File\(dir, "state\.json\.tmp"\)[\s\S]*getFD\(\)\.sync\(\)[\s\S]*tmp\.renameTo\(new File\(dir, "state\.json"\)\)/);
  assert.match(all, /private final ExecutorService executor = Executors\.newSingleThreadExecutor/);
  assert.match(all, /static final int JOB_ID = 7301;/);
  // every job waits at least BACKGROUND_DELAY_MS (the callers pass it, or backgroundStep's retry, which is never shorter)
  assert.match(all, /private void scheduleJob\(long latencyMs\) \{[\s\S]*?\.setMinimumLatency\(latencyMs\)/);
  assert.deepEqual([...javaCode(all).matchAll(/scheduleJob\((\w+)\)/g)].map((m) => m[1]).filter((x) => x !== 'BACKGROUND_DELAY_MS' && x !== 'retry' && x !== 'long'), []);
  assert.match(all, /static final long BACKGROUND_DELAY_MS = 60_000L;/);
  // absent: no trust overrides, no immutable status intent, no helpers that need a new dependency
  for (const banned of [/FLAG_IMMUTABLE/, /X509TrustManager/, /setHostnameVerifier/, /setSSLSocketFactory/, /IntentCompat/, /PackageInfoCompat/, /Set\.of\(|List\.of\(|Map\.of\(/, /notifyListeners\([^)]*true\)/]) {
    assert.doesNotMatch(all, banned, String(banned));
  }
  for (const file of filesUnder(path.join(APP_SRC, 'github'))) {
    assert.doesNotMatch(readText(path.join(APP_SRC, 'github', file)), /127\.0\.0\.1/, 'the test origin lives in build.gradle (debug only): ' + file);
  }
  // UpdatePolicy runs on the JVM: no android.* imports
  assert.doesNotMatch(readText(path.join(UPDATE_JAVA, 'UpdatePolicy.java')), /^import android\./m);
  assert.ok(fs.existsSync(path.join(APP_SRC, 'testGithub', 'java', 'com', 'veyvo', 'coach', 'update', 'UpdatePolicyTest.java')));
});

test('build.gradle: github and play flavors, the web-channel guard and the debug-only test origin', () => {
  const gradle = readText(path.join(ANDROID, 'app', 'build.gradle'));
  assert.match(gradle, /flavorDimensions = \['channel'\]/);
  assert.match(gradle, /productFlavors \{\s*github \{\s*dimension 'channel'\s*\}\s*play \{\s*dimension 'channel'\s*\}\s*\}/);
  assert.match(gradle, /buildFeatures \{\s*buildConfig true\s*\}/);
  assert.match(gradle, /buildConfigField 'String', 'UPDATE_TEST_ORIGIN', '"http:\/\/127\.0\.0\.1:8787\/"'/);
  assert.match(gradle, /buildConfigField 'String', 'UPDATE_TEST_ORIGIN', 'null'/);
  assert.match(gradle, /debug \{[^}]*UPDATE_TEST_ORIGIN', '"http/, 'the test origin is set in the debug build type only');
  assert.match(gradle, /checkVeyvoWebChannel\$\{veyvoFlavor\}/);
  assert.match(gradle, /merge\$\{veyvoFlavor\}\(Debug\|Release\)Assets/);
  assert.match(gradle, /but this is the '\$\{flavor\}' build/);
  assert.doesNotMatch(gradle, /applicationIdSuffix|versionNameSuffix/);
  assert.equal((gradle.match(/applicationId "com\.veyvo\.coach"/g) || []).length, 1);
  // the guard parses build-info.js the way setBuildChannel does: comment lines skipped, `channel: '<value>'`
  assert.match(gradle, /!\(t\.startsWith\('\*'\) \|\| t\.startsWith\('\/\*'\) \|\| t\.startsWith\('\/\/'\)\)/);
  assert.match(gradle, /\\bchannel\\s\*:\\s\*\['"\]\(\[a-z\]\+\)\['"\]/);
  assert.equal(readText(path.join(ANDROID, 'variables.gradle')).match(/minSdkVersion = (\d+)/)[1], '24', 'the API guards assume minSdk 24');
});

test('the web copy of a store build has no updater plugin name, and the scripts build the right flavor', async () => {
  const { STORE_FORBIDDEN, stripChannelBlocks } = await sync();
  assert.ok(STORE_FORBIDDEN.some((re) => re.test('VeyvoUpdater')), 'STORE_FORBIDDEN has /VeyvoUpdater/');
  for (const sample of ['https://api.github.com/x', 'releases/latest', 'VEYVO.apk']) assert.ok(STORE_FORBIDDEN.some((re) => re.test(sample)), sample);
  const platform = readText(path.join(ROOT, 'src', 'platform.js'));
  for (const channel of ['play', 'appstore']) {
    assert.doesNotMatch(stripChannelBlocks(platform, channel).text, /VeyvoUpdater/, 'VeyvoUpdater only inside #if-channel github (' + channel + ')');
  }

  const pkg = JSON.parse(readText(path.join(ROOT, 'mobile', 'package.json')));
  assert.match(pkg.scripts['build:debug'], /&& \.\/gradlew assembleGithubDebug$/);
  assert.match(pkg.scripts['build:release'], /&& \.\/gradlew assembleGithubRelease$/);
  assert.match(pkg.scripts['build:github:apk'], /--channel github .*&& \.\/gradlew assembleGithubRelease$/);
  assert.match(pkg.scripts['build:play:aab'], /--channel play .*&& \.\/gradlew bundlePlayRelease$/);
  assert.match(pkg.scripts['build:play:debug'], /--channel play .*&& \.\/gradlew assemblePlayDebug$/);
  assert.equal(pkg.scripts['test:android'], 'cd android && ./gradlew testGithubDebugUnitTest');
  for (const [name, script] of Object.entries(pkg.scripts)) {
    assert.doesNotMatch(script, /gradlew (assembleDebug|assembleRelease|bundleRelease)\b/, name + ' uses a flavor task');
  }

  const check = readText(path.join(ROOT, 'mobile', 'scripts', 'check-android-build.sh'));
  assert.match(check, /^set -euo pipefail$/m);
  const checkCode = check.split('\n').filter((line) => !line.trim().startsWith('#')).join('\n');
  assert.doesNotMatch(checkCode, /grep -[a-zA-Z]*q/, 'grep -q breaks under pipefail (SIGPIPE)');
  assert.match(checkCode, /grep -acE/);
  for (const kind of ['github-apk', 'play-apk', 'play-aab']) assert.ok(checkCode.includes(kind + ')') || checkCode.includes(kind + '|'), kind);
  const server = readText(path.join(ROOT, 'mobile', 'scripts', 'update-test-server.mjs'));
  assert.match(server, /\.listen\(opts\.port, '127\.0\.0\.1'/, 'the test feed binds 127.0.0.1 only');
});

test('release signer pin and the CI checks', () => {
  const pin = readText(path.join(ANDROID, 'veyvo-update-cert.sha256'));
  assert.match(pin, /^[0-9a-f]{64}\n?$/);
  assert.equal(pin.trim(), 'e2f418eceb0fe6225553cece656c2d57926e6b4652272013673ebafe82467ab3', 'the certificate of VEYVO-Android-0.4.1.apk');

  const release = readText(path.join(ROOT, '.github', 'workflows', 'release.yml'));
  assert.match(release, /--pin mobile\/android\/veyvo-update-cert\.sha256/);
  assert.match(release, /gh release create "\$GITHUB_REF_NAME" --draft --verify-tag/);
  // a re-run never rebuilds a published release (its files' digests are already on phones)
  assert.match(release, /gh release view "\$GITHUB_REF_NAME" --json isDraft --jq \.isDraft/);
  assert.match(release, /already published; its files are never replaced[\s\S]*exit 1/);
  // the printed manual steps create the git-ignored release/ folder before copying into it
  assert.match(release, /build:github:apk && mkdir -p \.\.\/release && cp android\//);
  assert.match(release, /echo "mkdir -p \.\.\/release"\n\s*echo "cp android\//);
  assert.match(release, /concurrency: release-\$\{\{ github\.ref \}\}/);
  assert.match(release, /needs: \[windows, android\]/);
  assert.match(release, /gh release edit "\$GITHUB_REF_NAME" --draft=false --latest/);
  assert.match(release, /\.\/gradlew assembleGithubRelease --no-daemon/);
  assert.match(release, /\.\/gradlew bundlePlayRelease --no-daemon/);
  assert.match(release, /app\/build\/outputs\/bundle\/playRelease\/app-play-release\.aab/);
  assert.match(release, /check-android-build\.sh play-aab/);
  assert.doesNotMatch(release, /softprops\/action-gh-release/, 'uploads go to the draft through gh');
  assert.doesNotMatch(release, /gradlew (assembleRelease|bundleRelease|assembleDebug)\b/);

  const ci = readText(path.join(ROOT, '.github', 'workflows', 'ci.yml'));
  assert.match(ci, /\.\/gradlew assembleGithubDebug testGithubDebugUnitTest --no-daemon/);
  assert.match(ci, /check-android-build\.sh github-apk mobile\/android\/app\/build\/outputs\/apk\/github\/debug\/app-github-debug\.apk/);
  assert.match(ci, /if \.\/gradlew assemblePlayDebug --no-daemon > "\$RUNNER_TEMP\/guard\.log" 2>&1; then/);
  assert.match(ci, /grep -c "but this is the 'play' build"/);
  assert.match(ci, /check-android-build\.sh play-aab mobile\/android\/app\/build\/outputs\/bundle\/playRelease\/app-play-release\.aab/);
});
