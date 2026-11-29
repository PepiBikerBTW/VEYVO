package com.veyvo.coach.update;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.pm.SigningInfo;
import android.os.Build;
import android.os.SystemClock;
import android.util.Log;
import com.getcapacitor.JSObject;
import com.veyvo.coach.BuildConfig;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * The GitHub APK's self-updater (github flavor only). One instance per process (get(Context)).
 *
 * Who does what: src/platform.js reads the release feed and calls download() with the release asset; this
 * class re-checks the address (UpdatePolicy), downloads it into no_backup/veyvo-updater/, checks the archive
 * (package, version, versionCode, same signer as the installed app) and installs it with a PackageInstaller
 * session, either on a tap (install()) or in the background through job 7301 when Android can install it
 * without a prompt.
 *
 * Threads: every read and write of the state runs on one single-thread executor (`executor`). The download
 * stream runs on its own worker (`io`) so getState() answers while a download runs; the worker only touches
 * its Job and hands the result back to the executor.
 */
public final class Updater {

    static final String TAG = "VeyvoUpdater";
    static final int JOB_ID = 7301;
    static final long BACKGROUND_DELAY_MS = UpdatePolicy.BACKGROUND_DELAY_MS;
    static final long WATCHDOG_MS = 10 * 60_000L;
    static final int CONNECT_TIMEOUT_MS = 15_000;
    static final int READ_TIMEOUT_MS = 30_000;
    static final int MAX_ABANDONED = 8;
    static final long PROGRESS_EVERY_MS = 250;
    static final int PROGRESS_STEP = 2;

    static final String IDLE = "idle";
    static final String DOWNLOADING = "downloading";
    static final String READY = "ready";
    static final String INSTALLING = "installing";

    /** Receives the `status` events (C2). */
    interface Listener {
        void onStatus(JSObject event);
    }

    /** The answer to one plugin call. */
    interface Callback {
        void resolve(JSObject result);

        void reject(String code, String message);
    }

    private static final Callback LOG_ONLY = new Callback() {
        @Override
        public void resolve(JSObject result) {}

        @Override
        public void reject(String code, String message) {
            Log.w(TAG, "background install: " + code + " " + message);
        }
    };

    @SuppressLint("StaticFieldLeak") // holds the application context only; `visible` is cleared in onStop
    private static Updater instance;

    static synchronized Updater get(Context context) {
        if (instance == null) instance = new Updater(context.getApplicationContext());
        return instance;
    }

    /** The persisted state, no_backup/veyvo-updater/state.json (C7). Executor thread only. */
    private static final class State {
        boolean auto = true;
        String phase = IDLE;
        String version;
        long code;
        String sha256;
        long size;
        boolean needsTap;
        String failedVersion;
        String failedCode;
        int sessionId = -1;
        final ArrayList<Integer> abandoned = new ArrayList<>();
        long lastBgAt;
    }

    /** One running download. The waiters list is touched on the executor only. */
    private static final class Job {
        final String version;
        final String url;
        final Long size;
        final String digest;
        final AtomicBoolean cancelled = new AtomicBoolean();
        final List<Callback> waiters = new ArrayList<>();
        volatile long transferred;
        volatile long total;

        Job(String version, String url, Long size, String digest) {
            this.version = version;
            this.url = url;
            this.size = size;
            this.digest = digest;
        }
    }

    private final Context ctx;
    private final String pkg;
    private final File dir;
    private final ExecutorService executor = Executors.newSingleThreadExecutor(r -> new Thread(r, "VeyvoUpdater"));
    private final ExecutorService io = Executors.newSingleThreadExecutor(r -> new Thread(r, "VeyvoUpdater-download"));
    private final String installedVersion;
    private final long installedCode;

    // Process-wide (this singleton outlives the activity): a destroyed plugin clears its own listener
    // (clearListener), so the dead bridge and WebView are not kept alive.
    private final AtomicReference<Listener> listener = new AtomicReference<>();
    private volatile Activity visible;
    private volatile boolean busy;

    // Executor thread only.
    private State st;
    private boolean recovered;
    private Job job;
    private String lastReadyMode;
    // The system confirm dialog of the live session (PENDING_USER_ACTION). Dismissing it without an answer
    // (a touch outside on Android 8-13, a blocked background start) sends no status, so the session would
    // stay pending: a tap on Install opens it again, a newer download replaces it.
    private int confirmId = -1;
    private Intent confirmPending;
    // VEYVO came back on screen after that dialog was opened: the page shows Install again.
    private boolean confirmLeft;

    private Updater(Context context) {
        ctx = context;
        pkg = context.getPackageName();
        dir = new File(context.getNoBackupFilesDir(), "veyvo-updater");
        String name = "";
        long code = 0;
        try {
            PackageInfo info = ownPackage(0);
            name = info.versionName == null ? "" : info.versionName;
            code = versionCodeOf(info);
        } catch (PackageManager.NameNotFoundException e) {
            Log.e(TAG, "own package not found", e);
        }
        installedVersion = name;
        installedCode = code;
    }

    // ------------------------------------------------------------------ public entry points (any thread)

    void setListener(Listener l) {
        listener.set(l);
    }

    /** Clears the listener only if it is still `l` (a newer plugin instance may have set its own). */
    void clearListener(Listener l) {
        listener.compareAndSet(l, null);
    }

    void setBusy(boolean value) {
        busy = value;
        // the job skipped while busy tries again on its own; this covers input dropped after it gave up
        if (!value) post(() -> {
            ensureLoaded();
            if (backgroundEligible()) scheduleJob(BACKGROUND_DELAY_MS);
        });
    }

    /** Runs a task on the state executor; an unexpected exception is logged. */
    private void post(Runnable task) {
        executor.execute(() -> {
            try {
                task.run();
            } catch (RuntimeException e) {
                Log.e(TAG, "updater task failed", e);
            }
        });
    }

    /** Runs a plugin call on the state executor; an unexpected exception rejects it with update_failed. */
    private void post(Callback cb, Runnable task) {
        executor.execute(() -> {
            try {
                ensureLoaded();
                task.run();
            } catch (RuntimeException e) {
                Log.e(TAG, "updater call failed", e);
                cb.reject("update_failed", UpdatePolicy.firstLine(String.valueOf(e.getMessage())));
            }
        });
    }

    /** Plugin load: repairs what a dead process left behind (once per process). */
    void start() {
        post(this::init);
    }

    void getState(Callback cb) {
        post(cb, () -> cb.resolve(stateJson()));
    }

    void setAuto(boolean enabled, Callback cb) {
        post(cb, () -> {
            st.auto = enabled;
            persist();
            if (!enabled) cancelJob();
            cb.resolve(stateJson());
        });
    }

    void download(String version, String url, Long size, String digest, Callback cb) {
        post(cb, () -> startDownload(version, url, size, digest, cb));
    }

    void install(String version, Callback cb) {
        post(cb, () -> commit(false, version, cb));
    }

    /** After the "Install unknown apps" screen: the grant and the install mode it gives. */
    void grantResult(Callback cb) {
        post(cb, () -> {
            String mode = installMode();
            if (READY.equals(st.phase)) emitReady(null, null);
            JSObject out = new JSObject();
            out.put("granted", canInstall());
            out.put("install", mode);
            cb.resolve(out);
        });
    }

    void onActivityStart(Activity activity) {
        visible = activity;
        post(this::cancelJob);
    }

    void onActivityResume() {
        post(() -> {
            ensureLoaded();
            if (READY.equals(st.phase) && !installMode().equals(lastReadyMode)) emitReady(null, null);
            // Back from the system confirm dialog without an answer (or it never opened): the session is still
            // pending and no status arrives. The page offers Install again; a tap re-opens the dialog. If the
            // user did approve it (Android 8-11 resumes VEYVO while installing), the process ends seconds later.
            if (awaitingConfirm() && sessionLive()) {
                confirmLeft = true;
                JSObject event = event("ready");
                event.put("version", st.version);
                event.put("install", UpdatePolicy.MODE_CONFIRM);
                emit(event);
            }
        });
    }

    void onActivityStop() {
        visible = null;
        post(() -> {
            ensureLoaded();
            if (backgroundEligible()) scheduleJob(BACKGROUND_DELAY_MS);
        });
    }

    /** Job 7301: install a ready update without a prompt, if every condition still holds. */
    void runJob(Runnable done) {
        executor.execute(() -> {
            long retry = UpdatePolicy.BACKGROUND_NEVER;
            try {
                init();
                retry = installInBackground();
            } catch (RuntimeException e) {
                Log.e(TAG, "background install failed", e);
            } finally {
                done.run();
            }
            // after jobFinished: scheduling the same id from inside a running job would stop it
            if (retry > 0) scheduleJob(retry);
        });
    }

    /** InstallStatusReceiver: the outcome of a committed session. */
    void onInstallStatus(Intent intent, Runnable done) {
        executor.execute(() -> {
            try {
                ensureLoaded();
                handleStatus(intent);
            } catch (RuntimeException e) {
                Log.e(TAG, "install status failed", e);
            } finally {
                done.run();
            }
        });
    }

    // ------------------------------------------------------------------ state (executor thread)

    private void ensureLoaded() {
        if (st != null) return;
        st = readState();
    }

    /**
     * Repairs the state once per process: the update is installed (installed versionCode reached), the
     * process died while downloading or installing, or the file is gone. Deletes stray files and abandons
     * every session this app still has open (remembered so their ABORTED broadcast is ignored).
     */
    private void init() {
        ensureLoaded();
        if (recovered) return;
        recovered = true;
        if (st.code > 0 && installedCode >= st.code) {
            Log.i(TAG, "version " + st.version + " is installed");
            resetToIdle();
        }
        if (st.failedVersion != null && UpdatePolicy.baseCode(st.failedVersion) >= 0 &&
                UpdatePolicy.baseCode(st.failedVersion) / 100 <= installedCode / 100) {
            st.failedVersion = null;
            st.failedCode = null;
        }
        if (DOWNLOADING.equals(st.phase)) resetToIdle();
        clearConfirm();
        if (INSTALLING.equals(st.phase)) {
            st.sessionId = -1;
            if (apkIntact()) st.phase = READY;
            else resetToIdle();
        }
        if (READY.equals(st.phase) && !apkIntact()) resetToIdle();
        deleteStrayFiles();
        try {
            PackageInstaller pi = ctx.getPackageManager().getPackageInstaller();
            for (PackageInstaller.SessionInfo info : pi.getMySessions()) abandon(info.getSessionId());
        } catch (RuntimeException e) {
            Log.w(TAG, "could not list sessions", e);
        }
        persist();
    }

    private void startDownload(String version, String url, Long size, String digest, Callback cb) {
        ensureLoaded();
        try {
            UpdatePolicy.checkDownload(version, url, size, digest, BuildConfig.UPDATE_TEST_ORIGIN);
        } catch (UpdateException e) {
            cb.reject(e.code, e.getMessage());
            return;
        }
        if (job != null && version.equals(job.version)) {
            job.waiters.add(cb);
            return;
        }
        if (version.equals(st.version) && (READY.equals(st.phase) || INSTALLING.equals(st.phase)) && apkFile(version).isFile()) {
            cb.resolve(stateJson());
            return;
        }
        if (INSTALLING.equals(st.phase) && sessionLive()) {
            if (!awaitingConfirm()) {
                cb.reject("update_failed", "Version " + st.version + " is being installed");
                return;
            }
            // only waiting in a dismissed confirm dialog: the newer version replaces it
            Log.i(TAG, "session " + st.sessionId + " of " + st.version + " waits for a confirmation; replaced by " + version);
            abandon(st.sessionId);
            st.sessionId = -1;
            clearConfirm();
        }
        if (job != null) {
            Job old = job;
            job = null;
            old.cancelled.set(true);
            for (Callback w : old.waiters) w.reject("update_download", "Replaced by version " + version);
            old.waiters.clear();
        }
        resetToIdle();
        deleteStrayFiles();
        if (version.equals(st.failedVersion)) {
            st.failedVersion = null;
            st.failedCode = null;
        }
        long need = 3 * (size != null ? size : UpdatePolicy.MAX_BYTES);
        if (!dir.isDirectory() && !dir.mkdirs()) {
            persist();
            cb.reject("update_storage", "The update folder cannot be created");
            return;
        }
        if (dir.getUsableSpace() < need) {
            persist();
            cb.reject("update_storage", "Not enough free space for the update");
            return;
        }
        st.phase = DOWNLOADING;
        st.version = version;
        st.size = size != null ? size : 0;
        persist();
        Job j = new Job(version, url, size, digest);
        j.total = size != null ? size : 0;
        j.waiters.add(cb);
        job = j;
        io.execute(() -> runDownload(j));
    }

    private void finishDownload(Job j, long code, String sha, long length, UpdateException error) {
        if (job != j) {
            // replaced by another version: that download already cleared the folder and answered the waiters
            if (!j.version.equals(st.version)) deleteFiles(j.version);
            return;
        }
        job = null;
        List<Callback> waiters = new ArrayList<>(j.waiters);
        j.waiters.clear();
        if (error == null) {
            st.phase = READY;
            st.code = code;
            st.sha256 = sha;
            st.size = length;
            st.needsTap = false;
            st.sessionId = -1;
            persist();
            Log.i(TAG, "version " + j.version + " is downloaded and verified");
            emitReady(null, null);
            // finished after VEYVO left the screen: onStop found it still downloading and scheduled nothing
            if (backgroundEligible()) scheduleJob(BACKGROUND_DELAY_MS);
            JSObject state = stateJson();
            for (Callback w : waiters) w.resolve(state);
            return;
        }
        Log.w(TAG, "download of " + j.version + " failed: " + error.code + " " + error.getMessage());
        resetToIdle();
        if (UpdatePolicy.recordsFailure(error.code)) {
            st.failedVersion = j.version;
            st.failedCode = error.code;
        }
        persist();
        for (Callback w : waiters) w.reject(error.code, error.getMessage());
    }

    /**
     * Commits the downloaded file. Foreground (a tap): the outcome arrives as events; background (job
     * 7301): the same, and failures are only logged.
     */
    private void commit(boolean background, String version, Callback cb) {
        if (INSTALLING.equals(st.phase)) {
            if (sessionLive()) {
                if (version != null && version.equals(st.version)) {
                    String tap = UpdatePolicy.tapOnLiveSession(awaitingConfirm(), visible != null);
                    if (UpdatePolicy.TAP_RELAUNCH.equals(tap) && launchConfirm(st.version)) {
                        cb.resolve(started());
                        return;
                    }
                    if (UpdatePolicy.TAP_JOIN.equals(tap)) {
                        cb.resolve(started());
                        return;
                    }
                    // the dialog cannot be opened again: drop that session and commit a new one below
                    Log.i(TAG, "session " + st.sessionId + " abandoned for a new one");
                    abandon(st.sessionId);
                    st.phase = READY;
                    st.sessionId = -1;
                    clearConfirm();
                }
            } else {
                st.phase = READY;
                st.sessionId = -1;
                clearConfirm();
            }
        }
        if (!READY.equals(st.phase) || version == null || !version.equals(st.version)) {
            cb.reject("no_update", "No downloaded update for version " + version);
            return;
        }
        File apk = apkFile(st.version);
        try {
            if (!apk.isFile() || st.sha256 == null || !st.sha256.equals(sha256Of(apk))) {
                throw new UpdateException("update_invalid", "The downloaded file changed after its check");
            }
            verify(apk, st.version);
        } catch (UpdateException e) {
            failFatal(e.code, e.getMessage());
            cb.reject(e.code, e.getMessage());
            return;
        } catch (IOException e) {
            failFatal("update_invalid", "The downloaded file cannot be read");
            cb.reject("update_invalid", "The downloaded file cannot be read");
            return;
        }

        PackageInstaller pi = ctx.getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams params = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        params.setAppPackageName(pkg);
        params.setSize(apk.length());
        if (Build.VERSION.SDK_INT >= 26) params.setInstallReason(PackageManager.INSTALL_REASON_USER);
        if (Build.VERSION.SDK_INT >= 31) params.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
        int id;
        try {
            id = pi.createSession(params);
        } catch (IOException | RuntimeException e) {
            String code = noSpace(e) ? "update_storage" : "update_failed";
            Log.w(TAG, "createSession failed", e);
            if (background) emitReady(code, UpdatePolicy.firstLine(e.getMessage()));
            cb.reject(code, UpdatePolicy.firstLine(e.getMessage()));
            return;
        }
        st.sessionId = id;
        st.phase = INSTALLING;
        persist();
        PackageInstaller.Session session = null;
        try {
            session = pi.openSession(id);
            try (InputStream in = new FileInputStream(apk); OutputStream out = session.openWrite("base.apk", 0, apk.length())) {
                byte[] buffer = new byte[64 * 1024];
                int n;
                while ((n = in.read(buffer)) != -1) out.write(buffer, 0, n);
                session.fsync(out);
            }
            Intent status = new Intent(ctx, InstallStatusReceiver.class).setPackage(pkg);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
            PendingIntent sender = PendingIntent.getBroadcast(ctx, id, status, flags);
            session.commit(sender.getIntentSender());
        } catch (IOException | RuntimeException e) {
            Log.w(TAG, "session " + id + " failed", e);
            abandon(id);
            st.phase = READY;
            st.sessionId = -1;
            persist();
            String code = noSpace(e) ? "update_storage" : "update_failed";
            if (background) emitReady(code, UpdatePolicy.firstLine(e.getMessage()));
            cb.reject(code, UpdatePolicy.firstLine(e.getMessage()));
            return;
        } finally {
            if (session != null) {
                try {
                    session.close();
                } catch (RuntimeException ignored) {
                    // the session is committed or abandoned either way
                }
            }
        }
        Log.i(TAG, "session " + id + " committed for " + st.version + (background ? " (background)" : ""));
        JSObject event = event("installing");
        event.put("version", st.version);
        emit(event);
        cb.resolve(started());
    }

    /** Ready, auto on, no tap needed, not on screen and silent (UpdatePolicy.backgroundEligible). */
    private boolean backgroundEligible() {
        return UpdatePolicy.backgroundEligible(READY.equals(st.phase), st.auto, st.needsTap, visible != null, installMode());
    }

    /**
     * Commits when every condition holds and it is neither busy nor throttled. Returns the delay of the next
     * try (busy or throttled) or BACKGROUND_NEVER.
     */
    private long installInBackground() {
        long now = System.currentTimeMillis();
        long step = UpdatePolicy.backgroundStep(backgroundEligible(), busy, now, st.lastBgAt);
        if (step != UpdatePolicy.BACKGROUND_NOW) return step;
        st.lastBgAt = now;
        persist();
        commit(true, st.version, LOG_ONLY);
        return UpdatePolicy.BACKGROUND_NEVER;
    }

    private void handleStatus(Intent intent) {
        int id = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1);
        int status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
        String message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE);
        Log.i(TAG, "session " + id + " status " + status + (message != null ? ": " + message : ""));
        if (id < 0 || st.abandoned.contains(id) || id != st.sessionId) return;
        String version = st.version;
        UpdatePolicy.StatusAction action = UpdatePolicy.statusAction(status);
        switch (action.kind) {
            case UpdatePolicy.StatusAction.CONFIRM: {
                Intent confirm = confirmIntent(intent);
                if (confirm == null) {
                    needTap(id);
                    return;
                }
                confirmId = id;
                confirmPending = confirm;
                if (!launchConfirm(version)) needTap(id);
                return;
            }
            case UpdatePolicy.StatusAction.SUCCESS:
                resetToIdle();
                st.failedVersion = null;
                st.failedCode = null;
                persist();
                return;
            case UpdatePolicy.StatusAction.DECLINED: {
                st.phase = READY;
                st.sessionId = -1;
                clearConfirm();
                st.needsTap = true;
                persist();
                JSObject event = event("declined");
                event.put("version", version);
                emit(event);
                lastReadyMode = null;
                return;
            }
            case UpdatePolicy.StatusAction.FATAL:
                failFatal(action.code, message != null ? message : "Android refused the update");
                return;
            default:
                st.phase = READY;
                st.sessionId = -1;
                clearConfirm();
                st.needsTap = true;
                persist();
                emitReady(action.code, UpdatePolicy.firstLine(message != null ? message : "Android did not install the update"));
        }
    }

    /**
     * Opens the system confirm dialog of the pending session (confirmPending) and says 'confirming'. False
     * when VEYVO is not on screen or there is no dialog to open; a start that throws gives needTap.
     */
    private boolean launchConfirm(String version) {
        Activity activity = visible;
        Intent confirm = confirmPending;
        if (activity == null || confirm == null) return false;
        int id = confirmId;
        confirmLeft = false;
        activity.runOnUiThread(() -> {
            try {
                activity.startActivity(confirm);
                JSObject event = event("confirming");
                event.put("version", version);
                emit(event);
            } catch (RuntimeException e) {
                Log.w(TAG, "the confirm dialog cannot be opened", e);
                post(() -> needTap(id));
            }
        });
        return true;
    }

    /** The live session is the one waiting in the confirm dialog VEYVO opened. */
    private boolean awaitingConfirm() {
        return INSTALLING.equals(st.phase) && st.sessionId >= 0 && confirmId == st.sessionId && confirmPending != null;
    }

    private void clearConfirm() {
        confirmId = -1;
        confirmPending = null;
        confirmLeft = false;
    }

    /** A prompt is needed while VEYVO is not on screen: drop the session, wait for a tap. */
    private void needTap(int id) {
        if (id != st.sessionId) return;
        abandon(id);
        clearConfirm();
        st.phase = READY;
        st.sessionId = -1;
        st.needsTap = true;
        persist();
        emitReady(null, null);
    }

    /** The archive is unusable: delete it, record the failure, tell the page. */
    private void failFatal(String code, String message) {
        String version = st.version;
        resetToIdle();
        if (version != null && UpdatePolicy.recordsFailure(code)) {
            st.failedVersion = version;
            st.failedCode = code;
        }
        persist();
        JSObject event = event("error");
        event.put("version", version == null ? JSONObject.NULL : version);
        event.put("code", code);
        event.put("message", UpdatePolicy.firstLine(message));
        event.put("stage", "install");
        emit(event);
    }

    private void resetToIdle() {
        if (st.version != null) deleteFiles(st.version);
        st.phase = IDLE;
        st.version = null;
        st.code = 0;
        st.sha256 = null;
        st.size = 0;
        st.needsTap = false;
        st.sessionId = -1;
        clearConfirm();
    }

    private JSObject stateJson() {
        String mode = installMode();
        if (READY.equals(st.phase)) lastReadyMode = mode;
        Job j = job;
        long transferred = 0;
        long total = 0;
        if (j != null && j.version.equals(st.version)) {
            transferred = j.transferred;
            total = j.total;
        } else if (READY.equals(st.phase) || INSTALLING.equals(st.phase)) {
            transferred = st.size;
            total = st.size;
        }
        JSObject out = new JSObject();
        out.put("auto", st.auto);
        out.put("phase", st.phase);
        // installing, but only waiting in a confirm dialog the user left without an answer (C2 extension):
        // the page shows Install again instead of "Instaluji…"
        out.put("awaitingConfirm", awaitingConfirm() && confirmLeft);
        out.put("version", st.version == null ? JSONObject.NULL : st.version);
        out.put("install", mode);
        out.put("silentCapable", Build.VERSION.SDK_INT >= 31);
        out.put("transferred", transferred);
        out.put("total", total);
        if (st.failedVersion != null) {
            JSObject failed = new JSObject();
            failed.put("version", st.failedVersion);
            failed.put("code", st.failedCode);
            out.put("failed", failed);
        } else {
            out.put("failed", JSONObject.NULL);
        }
        out.put("sdk", Build.VERSION.SDK_INT);
        out.put("installedVersion", installedVersion);
        out.put("installedCode", installedCode);
        return out;
    }

    private String installMode() {
        return UpdatePolicy.installMode(Build.VERSION.SDK_INT, canInstall(), st.needsTap, foreignUpdateOwner());
    }

    private boolean canInstall() {
        if (Build.VERSION.SDK_INT < 26) return true;
        return ctx.getPackageManager().canRequestPackageInstalls();
    }

    /** Android 14+: another app (a store) is recorded as this app's update owner, so updates need a prompt. */
    private boolean foreignUpdateOwner() {
        if (Build.VERSION.SDK_INT < 34) return false;
        try {
            String owner = ctx.getPackageManager().getInstallSourceInfo(pkg).getUpdateOwnerPackageName();
            return owner != null && !owner.equals(pkg);
        } catch (PackageManager.NameNotFoundException | RuntimeException e) {
            return false;
        }
    }

    private boolean sessionLive() {
        if (st.sessionId < 0) return false;
        try {
            return ctx.getPackageManager().getPackageInstaller().getSessionInfo(st.sessionId) != null;
        } catch (RuntimeException e) {
            return false;
        }
    }

    private void abandon(int id) {
        try {
            ctx.getPackageManager().getPackageInstaller().abandonSession(id);
        } catch (RuntimeException e) {
            // already finished or never existed
        }
        if (!st.abandoned.contains(id)) st.abandoned.add(id);
        while (st.abandoned.size() > MAX_ABANDONED) st.abandoned.remove(0);
    }

    private void scheduleJob(long latencyMs) {
        JobScheduler scheduler = (JobScheduler) ctx.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (scheduler == null) return;
        JobInfo info = new JobInfo.Builder(JOB_ID, new ComponentName(ctx, InstallJobService.class))
            .setMinimumLatency(latencyMs)
            .build();
        try {
            scheduler.schedule(info);
        } catch (RuntimeException e) {
            Log.w(TAG, "could not schedule the background install", e);
        }
    }

    private void cancelJob() {
        JobScheduler scheduler = (JobScheduler) ctx.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (scheduler != null) scheduler.cancel(JOB_ID);
    }

    // ------------------------------------------------------------------ events

    private JSObject event(String type) {
        JSObject event = new JSObject();
        event.put("type", type);
        return event;
    }

    private void emitReady(String errorCode, String errorMessage) {
        String mode = installMode();
        lastReadyMode = mode;
        JSObject event = event("ready");
        event.put("version", st.version == null ? JSONObject.NULL : st.version);
        event.put("install", mode);
        if (errorCode != null) {
            JSObject error = new JSObject();
            error.put("code", errorCode);
            error.put("message", errorMessage == null ? "" : errorMessage);
            event.put("error", error);
        }
        emit(event);
    }

    private void emit(JSObject event) {
        Listener l = listener.get();
        if (l == null) return;
        try {
            l.onStatus(event);
        } catch (RuntimeException e) {
            Log.w(TAG, "status listener failed", e);
        }
    }

    private static JSObject started() {
        JSObject out = new JSObject();
        out.put("started", true);
        return out;
    }

    // ------------------------------------------------------------------ download (io thread)

    private void runDownload(Job j) {
        File part = partFile(j.version);
        File apk = apkFile(j.version);
        try {
            long[] length = new long[1];
            String sha = fetch(j, part, length);
            if (j.cancelled.get()) throw new UpdateException("update_download", "Cancelled");
            if (apk.exists() && !apk.delete()) throw new UpdateException("update_storage", "The old update file cannot be replaced");
            if (!part.renameTo(apk)) throw new UpdateException("update_storage", "The update file cannot be stored");
            long code = verify(apk, j.version);
            post(() -> finishDownload(j, code, sha, length[0], null));
        } catch (UpdateException e) {
            deleteQuietly(part);
            deleteQuietly(apk);
            post(() -> finishDownload(j, 0, null, 0, e));
        } catch (IOException e) {
            deleteQuietly(part);
            deleteQuietly(apk);
            UpdateException mapped = noSpace(e)
                ? new UpdateException("update_storage", "Not enough free space for the update")
                : new UpdateException("update_download", UpdatePolicy.firstLine(e.getClass().getSimpleName() + ": " + e.getMessage()));
            post(() -> finishDownload(j, 0, null, 0, mapped));
        } catch (RuntimeException e) {
            deleteQuietly(part);
            deleteQuietly(apk);
            Log.e(TAG, "download failed", e);
            UpdateException mapped = new UpdateException("update_failed", UpdatePolicy.firstLine(String.valueOf(e.getMessage())));
            post(() -> finishDownload(j, 0, null, 0, mapped));
        }
    }

    /** Follows the redirects by hand (UpdatePolicy.nextHop), streams into `part` and returns the SHA-256 hex. */
    private String fetch(Job j, File part, long[] length) throws IOException, UpdateException {
        String testOrigin = BuildConfig.UPDATE_TEST_ORIGIN;
        long deadline = SystemClock.elapsedRealtime() + WATCHDOG_MS;
        String current = j.url;
        for (int hop = 0; ; hop++) {
            if (j.cancelled.get()) throw new UpdateException("update_download", "Cancelled");
            if (SystemClock.elapsedRealtime() > deadline) throw new UpdateException("update_download", "The download took longer than 10 minutes");
            HttpURLConnection connection = (HttpURLConnection) new URL(current).openConnection();
            try {
                connection.setInstanceFollowRedirects(false);
                connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
                connection.setReadTimeout(READ_TIMEOUT_MS);
                connection.setUseCaches(false);
                connection.setRequestProperty("Accept", "application/octet-stream");
                connection.setRequestProperty("Accept-Encoding", "identity");
                connection.setRequestProperty("User-Agent", "VEYVO-Android/" + installedVersion);
                int status = connection.getResponseCode();
                if (status >= 300 && status < 400 && status != 304) {
                    current = UpdatePolicy.nextHop(current, connection.getHeaderField("Location"), hop + 1, testOrigin);
                    continue;
                }
                if (status != 200) throw new UpdateException("update_download", "HTTP " + status);
                long limit = j.size != null ? j.size : UpdatePolicy.MAX_BYTES;
                long announced = connection.getContentLengthLong();
                if (j.size != null && announced >= 0 && announced != j.size) {
                    throw new UpdateException("update_invalid", "The server announced " + announced + " bytes instead of " + j.size);
                }
                if (announced > limit) throw new UpdateException("update_invalid", "The update is larger than allowed");
                if (j.size == null && announced > 0) j.total = announced;
                return stream(j, connection.getInputStream(), part, limit, deadline, length);
            } finally {
                connection.disconnect();
            }
        }
    }

    private String stream(Job j, InputStream body, File part, long limit, long deadline, long[] length)
        throws IOException, UpdateException {
        MessageDigest md = sha256Digest();
        long received = 0;
        long lastAt = 0;
        int lastPercent = -1;
        try (InputStream in = body; FileOutputStream out = new FileOutputStream(part)) {
            byte[] buffer = new byte[64 * 1024];
            int n;
            while ((n = in.read(buffer)) != -1) {
                if (j.cancelled.get()) throw new UpdateException("update_download", "Cancelled");
                if (SystemClock.elapsedRealtime() > deadline) throw new UpdateException("update_download", "The download took longer than 10 minutes");
                received += n;
                if (received > limit) throw new UpdateException("update_invalid", "The server sent more bytes than expected");
                md.update(buffer, 0, n);
                out.write(buffer, 0, n);
                j.transferred = received;
                long now = SystemClock.elapsedRealtime();
                int percent = percent(received, j.total);
                if (now - lastAt >= PROGRESS_EVERY_MS && (j.total <= 0 || percent >= lastPercent + PROGRESS_STEP)) {
                    lastAt = now;
                    lastPercent = percent;
                    emitProgress(j, received);
                }
            }
            out.flush();
            out.getFD().sync();
        }
        if (j.size != null && received != j.size) throw new UpdateException("update_invalid", "Received " + received + " bytes instead of " + j.size);
        if (received == 0) throw new UpdateException("update_invalid", "The update file is empty");
        byte[] sha = md.digest();
        byte[] want = UpdatePolicy.digestBytes(j.digest);
        if (want != null && !MessageDigest.isEqual(want, sha)) throw new UpdateException("update_invalid", "The SHA-256 digest does not match");
        if (j.total <= 0) j.total = received;
        if (lastPercent < 100) emitProgress(j, received);
        length[0] = received;
        return UpdatePolicy.hex(sha);
    }

    private void emitProgress(Job j, long received) {
        JSObject event = event("progress");
        event.put("version", j.version);
        event.put("percent", percent(received, j.total));
        event.put("transferred", received);
        event.put("total", j.total);
        emit(event);
    }

    private static int percent(long received, long total) {
        if (total <= 0) return 0;
        return (int) Math.max(0, Math.min(100, received * 100 / total));
    }

    // ------------------------------------------------------------------ archive checks (any thread)

    /** Package, versionCode, versionName and signer of the downloaded archive; returns its versionCode. */
    private long verify(File file, String version) throws UpdateException {
        PackageManager pm = ctx.getPackageManager();
        // Both flags: some Android 9-10 builds fill signingInfo of an archive only with GET_SIGNATURES set too.
        int flags = PackageManager.GET_SIGNATURES | (Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : 0);
        PackageInfo info;
        if (Build.VERSION.SDK_INT >= 33) {
            info = pm.getPackageArchiveInfo(file.getPath(), PackageManager.PackageInfoFlags.of(flags));
        } else {
            info = pm.getPackageArchiveInfo(file.getPath(), flags);
        }
        if (info == null) throw new UpdateException("update_invalid", "The file is not an Android package");
        if (!pkg.equals(info.packageName)) throw new UpdateException("update_signature", "The package is not VEYVO");
        long code = versionCodeOf(info);
        if (code <= installedCode) throw new UpdateException("update_not_newer", "versionCode " + code + " is not above " + installedCode);
        if (!version.equals(info.versionName) || code / 100 != UpdatePolicy.baseCode(version) / 100) {
            throw new UpdateException("update_invalid", "The package is version " + info.versionName + " (" + code + "), not " + version);
        }
        if (!sameSigner(pm, info)) throw new UpdateException("update_signature", "The package is signed with another key");
        return code;
    }

    private boolean sameSigner(PackageManager pm, PackageInfo archive) {
        if (Build.VERSION.SDK_INT >= 28) {
            Signature[] certs = null;
            SigningInfo signing = archive.signingInfo;
            if (signing != null) {
                if (signing.hasMultipleSigners()) {
                    certs = signing.getApkContentsSigners();
                } else {
                    Signature[] history = signing.getSigningCertificateHistory();
                    if (history != null && history.length > 0) certs = new Signature[] { history[history.length - 1] };
                }
            } else {
                certs = archive.signatures;
            }
            if (certs == null || certs.length == 0) return false;
            for (Signature cert : certs) {
                if (!pm.hasSigningCertificate(pkg, sha256Digest().digest(cert.toByteArray()), PackageManager.CERT_INPUT_SHA256)) return false;
            }
            return true;
        }
        Signature[] theirs = archive.signatures;
        Signature[] ours;
        try {
            ours = ownPackage(PackageManager.GET_SIGNATURES).signatures;
        } catch (PackageManager.NameNotFoundException e) {
            return false;
        }
        if (theirs == null || ours == null || theirs.length == 0 || ours.length == 0) return false;
        return new HashSet<>(Arrays.asList(theirs)).equals(new HashSet<>(Arrays.asList(ours)));
    }

    private PackageInfo ownPackage(int flags) throws PackageManager.NameNotFoundException {
        PackageManager pm = ctx.getPackageManager();
        if (Build.VERSION.SDK_INT >= 33) return pm.getPackageInfo(ctx.getPackageName(), PackageManager.PackageInfoFlags.of(flags));
        return pm.getPackageInfo(ctx.getPackageName(), flags);
    }

    private static long versionCodeOf(PackageInfo info) {
        if (Build.VERSION.SDK_INT >= 28) return info.getLongVersionCode();
        return info.versionCode;
    }

    /** The system's install confirmation intent of a PENDING_USER_ACTION broadcast, without URI grants. */
    private static Intent confirmIntent(Intent broadcast) {
        Intent confirm;
        if (Build.VERSION.SDK_INT >= 34) {
            // the typed getter exists from API 33, but Android 13 has a bug in it (AndroidX uses it from 34 too)
            confirm = broadcast.getParcelableExtra(Intent.EXTRA_INTENT, Intent.class);
        } else {
            confirm = broadcast.getParcelableExtra(Intent.EXTRA_INTENT);
        }
        if (confirm == null) return null;
        int grants = Intent.FLAG_GRANT_READ_URI_PERMISSION |
            Intent.FLAG_GRANT_WRITE_URI_PERMISSION |
            Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION |
            Intent.FLAG_GRANT_PREFIX_URI_PERMISSION;
        confirm.setFlags(confirm.getFlags() & ~grants); // Intent.removeFlags needs API 26
        // Android 16 blocks launching a nested intent that came from another app unless this is cleared; the
        // intent is the system installer's own confirm screen, delivered to a receiver nobody else can reach.
        if (Build.VERSION.SDK_INT >= 36) {
            try {
                confirm.removeLaunchSecurityProtection();
            } catch (RuntimeException | LinkageError e) {
                Log.w(TAG, "removeLaunchSecurityProtection is not available", e);
            }
        }
        return confirm;
    }

    // ------------------------------------------------------------------ files

    private File apkFile(String version) {
        return new File(dir, "VEYVO-" + version + ".apk");
    }

    private File partFile(String version) {
        return new File(dir, "VEYVO-" + version + ".apk.part");
    }

    private boolean apkIntact() {
        if (st.version == null) return false;
        File apk = apkFile(st.version);
        return apk.isFile() && (st.size <= 0 || apk.length() == st.size);
    }

    private void deleteFiles(String version) {
        deleteQuietly(apkFile(version));
        deleteQuietly(partFile(version));
    }

    /** Everything in the folder except state.json and the file of a ready or installing update. */
    private void deleteStrayFiles() {
        File[] files = dir.listFiles();
        if (files == null) return;
        String keep = (READY.equals(st.phase) || INSTALLING.equals(st.phase)) && st.version != null ? apkFile(st.version).getName() : null;
        for (File f : files) {
            String name = f.getName();
            if (name.equals("state.json") || name.equals(keep)) continue;
            deleteQuietly(f);
        }
    }

    private static void deleteQuietly(File f) {
        if (f.exists() && !f.delete()) Log.w(TAG, "could not delete " + f.getName());
    }

    private static boolean noSpace(Throwable e) {
        for (Throwable t = e; t != null; t = t.getCause()) {
            String m = t.getMessage();
            if (m != null && (m.contains("ENOSPC") || m.contains("No space left"))) return true;
        }
        return false;
    }

    private static MessageDigest sha256Digest() {
        try {
            return MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    private static String sha256Of(File file) throws IOException {
        MessageDigest md = sha256Digest();
        try (InputStream in = new FileInputStream(file)) {
            byte[] buffer = new byte[64 * 1024];
            int n;
            while ((n = in.read(buffer)) != -1) md.update(buffer, 0, n);
        }
        return UpdatePolicy.hex(md.digest());
    }

    // ------------------------------------------------------------------ state.json (written through a temp file and rename)

    private State readState() {
        State s = new State();
        File file = new File(dir, "state.json");
        if (!file.isFile()) return s;
        try (InputStream in = new FileInputStream(file)) {
            byte[] bytes = new byte[(int) Math.min(file.length(), 64 * 1024)];
            int read = 0;
            int n;
            while (read < bytes.length && (n = in.read(bytes, read, bytes.length - read)) != -1) read += n;
            JSONObject o = new JSONObject(new String(bytes, 0, read, StandardCharsets.UTF_8));
            s.auto = o.optBoolean("auto", true);
            String phase = o.optString("phase", IDLE);
            s.phase = Arrays.asList(IDLE, DOWNLOADING, READY, INSTALLING).contains(phase) ? phase : IDLE;
            String version = o.isNull("version") ? null : o.optString("version", null);
            s.version = version != null && UpdatePolicy.VERSION_RE.matcher(version).matches() ? version : null;
            s.code = o.optLong("code", 0);
            s.sha256 = o.isNull("sha256") ? null : o.optString("sha256", null);
            s.size = o.optLong("size", 0);
            s.needsTap = o.optBoolean("needsTap", false);
            JSONObject failed = o.optJSONObject("failed");
            if (failed != null) {
                s.failedVersion = failed.optString("version", null);
                s.failedCode = failed.optString("code", null);
                if (s.failedVersion == null || s.failedCode == null) s.failedVersion = s.failedCode = null;
            }
            s.sessionId = o.optInt("sessionId", -1);
            JSONArray abandoned = o.optJSONArray("abandoned");
            if (abandoned != null) {
                for (int i = 0; i < abandoned.length(); i++) s.abandoned.add(abandoned.optInt(i, -1));
            }
            s.lastBgAt = o.optLong("lastBgAt", 0);
            if (s.version == null) s.phase = IDLE;
        } catch (Exception e) {
            Log.w(TAG, "state.json is unreadable, starting over", e);
            return new State();
        }
        return s;
    }

    private void persist() {
        try {
            JSONObject o = new JSONObject();
            o.put("v", 1);
            o.put("auto", st.auto);
            o.put("phase", st.phase);
            o.put("version", st.version == null ? JSONObject.NULL : st.version);
            o.put("code", st.code);
            o.put("sha256", st.sha256 == null ? JSONObject.NULL : st.sha256);
            o.put("size", st.size);
            o.put("needsTap", st.needsTap);
            if (st.failedVersion != null) {
                JSONObject failed = new JSONObject();
                failed.put("version", st.failedVersion);
                failed.put("code", st.failedCode);
                o.put("failed", failed);
            } else {
                o.put("failed", JSONObject.NULL);
            }
            o.put("sessionId", st.sessionId);
            o.put("abandoned", new JSONArray(st.abandoned));
            o.put("lastBgAt", st.lastBgAt);
            if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("cannot create " + dir.getName());
            File tmp = new File(dir, "state.json.tmp");
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                out.write(o.toString().getBytes(StandardCharsets.UTF_8));
                out.flush();
                out.getFD().sync();
            }
            if (!tmp.renameTo(new File(dir, "state.json"))) throw new IOException("cannot replace state.json");
        } catch (Exception e) {
            Log.w(TAG, "could not save state.json", e);
        }
    }
}
