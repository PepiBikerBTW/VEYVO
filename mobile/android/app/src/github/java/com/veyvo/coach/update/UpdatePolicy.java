package com.veyvo.coach.update;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * The trust rules of the in-app updater, as plain Java (no android.* imports) so the JVM tests in
 * src/testGithub can run them:
 *  - which download address and which redirect hops are allowed,
 *  - the size, digest and version formats,
 *  - the versionCode base of a version (build.gradle: major * 1000000 + minor * 10000 + patch * 100 + build),
 *  - the install mode ('silent', 'needs-permission' or 'confirm'),
 *  - what a PackageInstaller status means for VEYVO.
 */
final class UpdatePolicy {

    static final Pattern VERSION_RE = Pattern.compile("^\\d{1,4}\\.\\d{1,2}\\.\\d{1,2}$");
    static final Pattern NAME_RE = Pattern.compile("^[A-Za-z0-9._-]{1,100}\\.apk$");
    static final Pattern DIGEST_RE = Pattern.compile("^sha256:[0-9a-f]{64}$");
    static final String DOWNLOAD_PREFIX = "https://github.com/PepiBikerBTW/VEYVO/releases/download/";
    // GitHub answers a release download with a redirect to one of these hosts (observed, not documented).
    // Set.of needs API 30, so this is an unmodifiable HashSet.
    static final Set<String> REDIRECT_HOSTS = Collections.unmodifiableSet(
        new HashSet<>(Arrays.asList("release-assets.githubusercontent.com", "objects.githubusercontent.com"))
    );
    static final long MAX_BYTES = 64L * 1024 * 1024;
    static final int MAX_HOPS = 5;

    // Mirrors of android.content.pm.PackageInstaller.STATUS_* (UpdatePolicyTest checks them against the SDK).
    static final int STATUS_PENDING_USER_ACTION = -1;
    static final int STATUS_SUCCESS = 0;
    static final int STATUS_FAILURE = 1;
    static final int STATUS_FAILURE_BLOCKED = 2;
    static final int STATUS_FAILURE_ABORTED = 3;
    static final int STATUS_FAILURE_INVALID = 4;
    static final int STATUS_FAILURE_CONFLICT = 5;
    static final int STATUS_FAILURE_STORAGE = 6;
    static final int STATUS_FAILURE_INCOMPATIBLE = 7;
    static final int STATUS_FAILURE_TIMEOUT = 8;

    static final String MODE_SILENT = "silent";
    static final String MODE_NEEDS_PERMISSION = "needs-permission";
    static final String MODE_CONFIRM = "confirm";

    /** Job 7301 runs no sooner than this after VEYVO left the screen (localStorage needs time to reach the disk). */
    static final long BACKGROUND_DELAY_MS = 60_000L;
    /** At most one background commit per this time (a failing install does not loop). */
    static final long BACKGROUND_THROTTLE_MS = 10 * 60_000L;
    /** backgroundStep(): commit now. */
    static final long BACKGROUND_NOW = 0;
    /** backgroundStep(): not a case for a background install; no new job. */
    static final long BACKGROUND_NEVER = -1;

    /** A tap on Install while that version's session is still live: */
    static final String TAP_JOIN = "join";         // it is installing (silent, or the user approved): nothing to do
    static final String TAP_RELAUNCH = "relaunch"; // its confirm dialog was closed without an answer: open it again
    static final String TAP_RECOMMIT = "recommit"; // the same, but the dialog cannot be opened: a new session

    private UpdatePolicy() {}

    /**
     * The arguments of download(): the address must be exactly the release asset folder of that version
     * (or the debug test origin) followed by a plain .apk file name. Throws update_invalid otherwise.
     */
    static void checkDownload(String version, String url, Long size, String digest, String testOrigin) throws UpdateException {
        if (version == null || !VERSION_RE.matcher(version).matches()) throw invalid("The version is not major.minor.patch");
        if (url == null) throw invalid("The download address is missing");
        String release = DOWNLOAD_PREFIX + "v" + version + "/";
        boolean test = false;
        String name;
        if (url.startsWith(release)) {
            name = url.substring(release.length());
        } else if (testOrigin != null && url.startsWith(testOrigin)) {
            name = url.substring(testOrigin.length());
            test = true;
        } else {
            throw invalid("The download address is not a VEYVO release file of version " + version);
        }
        if (!NAME_RE.matcher(name).matches()) throw invalid("The download file name is not allowed");
        // The name pattern already rules these out; checked again on the parsed address.
        if (url.indexOf('%') >= 0) throw invalid("The download address has an escaped character");
        URI uri = parse(url);
        if (uri.getRawQuery() != null || uri.getRawFragment() != null || uri.getRawUserInfo() != null) {
            throw invalid("The download address has a query, a fragment or user info");
        }
        if (!test && uri.getPort() != -1) throw invalid("The download address has a port");
        if (size != null && (size < 1 || size > MAX_BYTES)) throw invalid("The download size is out of range");
        if (digest != null && !DIGEST_RE.matcher(digest).matches()) throw invalid("The digest is not sha256:<64 hex>");
    }

    /**
     * The address of redirect hop number hopIndex (1 for the first redirect), resolved against the current
     * address. Allowed: https on the default port, no user info, an ASCII host that is one of REDIRECT_HOSTS
     * (compared in lower case), or an address that still starts with DOWNLOAD_PREFIX; with a test origin,
     * also hops that stay on it. Throws update_invalid otherwise, and for more than MAX_HOPS hops.
     */
    static String nextHop(String current, String location, int hopIndex, String testOrigin) throws UpdateException {
        if (hopIndex > MAX_HOPS) throw invalid("Too many redirects");
        if (location == null || location.trim().isEmpty()) throw invalid("A redirect without an address");
        URI next;
        try {
            next = parse(current).resolve(new URI(location.trim())).normalize();
        } catch (URISyntaxException | IllegalArgumentException e) {
            throw invalid("The redirect address is not valid");
        }
        String text = next.toString();
        if (next.getRawUserInfo() != null) throw invalid("The redirect address has user info");
        if (next.getRawFragment() != null) throw invalid("The redirect address has a fragment");
        if (testOrigin != null && text.startsWith(testOrigin)) return text;
        if (!"https".equals(next.getScheme())) throw invalid("The redirect is not https");
        if (next.getPort() != -1 && next.getPort() != 443) throw invalid("The redirect uses another port");
        String host = next.getHost();
        if (host == null || !isAscii(host)) throw invalid("The redirect host is not a plain host name");
        host = host.toLowerCase(Locale.ROOT);
        if (REDIRECT_HOSTS.contains(host)) return text;
        if ("github.com".equals(host) && text.startsWith(DOWNLOAD_PREFIX) && text.indexOf('%') < 0) return text;
        throw invalid("The redirect goes to an unexpected host");
    }

    /** major * 1000000 + minor * 10000 + patch * 100 (build number 0), or -1 for a malformed version. */
    static long baseCode(String version) {
        if (version == null) return -1;
        Matcher m = Pattern.compile("^(\\d{1,4})\\.(\\d{1,2})\\.(\\d{1,2})$").matcher(version);
        if (!m.matches()) return -1;
        return Long.parseLong(m.group(1)) * 1000000L + Long.parseLong(m.group(2)) * 10000L + Long.parseLong(m.group(3)) * 100L;
    }

    /**
     * needs-permission: Android 8+ without the "Install unknown apps" grant.
     * silent: Android 12+ with the grant, no tap needed (no declined or abandoned session) and, on
     *         Android 14+, no other app recorded as the update owner.
     * confirm: everything else (Android 7, Android 8-11, or a tap is needed).
     */
    static String installMode(int sdk, boolean canInstall, boolean needsTap, boolean foreignOwner) {
        if (sdk >= 26 && !canInstall) return MODE_NEEDS_PERMISSION;
        if (sdk >= 31 && canInstall && !needsTap && (sdk < 34 || !foreignOwner)) return MODE_SILENT;
        return MODE_CONFIRM;
    }

    /**
     * A ready update that job 7301 may install without a prompt: ready, auto on, no tap needed, VEYVO not on
     * screen and the silent install mode. `busy` and the throttle only postpone it (backgroundStep).
     */
    static boolean backgroundEligible(boolean ready, boolean auto, boolean needsTap, boolean onScreen, String mode) {
        return ready && auto && !needsTap && !onScreen && MODE_SILENT.equals(mode);
    }

    /**
     * What job 7301 does when it runs: BACKGROUND_NOW commits; BACKGROUND_NEVER gives up (a later onStop or
     * download schedules it again); a positive value is the delay of the next try: a dialog with unsaved input
     * (busy) tries again after BACKGROUND_DELAY_MS, the throttle once it has passed.
     */
    static long backgroundStep(boolean eligible, boolean busy, long now, long lastBgAt) {
        if (!eligible) return BACKGROUND_NEVER;
        if (busy) return BACKGROUND_DELAY_MS;
        if (lastBgAt > 0 && now >= lastBgAt && now - lastBgAt < BACKGROUND_THROTTLE_MS) {
            return Math.max(BACKGROUND_DELAY_MS, BACKGROUND_THROTTLE_MS - (now - lastBgAt));
        }
        return BACKGROUND_NOW;
    }

    /**
     * Install tapped again while the session of that version is live. awaitingConfirm: the session waits for
     * the user in the system dialog VEYVO opened (it was dismissed without an answer, which sends no status);
     * canLaunch: VEYVO is on screen to open that dialog again.
     */
    static String tapOnLiveSession(boolean awaitingConfirm, boolean canLaunch) {
        if (!awaitingConfirm) return TAP_JOIN;
        return canLaunch ? TAP_RELAUNCH : TAP_RECOMMIT;
    }

    /** What a PackageInstaller status means. */
    static final class StatusAction {
        static final String CONFIRM = "confirm";   // show the system dialog (foreground) or wait for a tap
        static final String SUCCESS = "success";   // installed: clear the state
        static final String DECLINED = "declined"; // the user cancelled: keep the file, a tap is needed
        static final String FATAL = "fatal";       // the archive is unusable: delete it, record `failed`
        static final String RETRY = "retry";       // keep the file, a tap is needed, show the error

        final String kind;
        final String code;

        StatusAction(String kind, String code) {
            this.kind = kind;
            this.code = code;
        }
    }

    static StatusAction statusAction(int status) {
        switch (status) {
            case STATUS_PENDING_USER_ACTION:
                return new StatusAction(StatusAction.CONFIRM, null);
            case STATUS_SUCCESS:
                return new StatusAction(StatusAction.SUCCESS, null);
            case STATUS_FAILURE_ABORTED:
                return new StatusAction(StatusAction.DECLINED, null);
            case STATUS_FAILURE_CONFLICT:
                return new StatusAction(StatusAction.FATAL, "update_signature");
            case STATUS_FAILURE_INVALID:
            case STATUS_FAILURE_INCOMPATIBLE:
                return new StatusAction(StatusAction.FATAL, "update_invalid");
            case STATUS_FAILURE_STORAGE:
                return new StatusAction(StatusAction.RETRY, "update_storage");
            case STATUS_FAILURE_BLOCKED:
                return new StatusAction(StatusAction.RETRY, "update_blocked");
            case STATUS_FAILURE:
            case STATUS_FAILURE_TIMEOUT:
            default:
                return new StatusAction(StatusAction.RETRY, "update_failed");
        }
    }

    /** Codes recorded in `failed`: that version is not downloaded again automatically. */
    static boolean recordsFailure(String code) {
        return "update_invalid".equals(code) || "update_signature".equals(code) || "update_not_newer".equals(code);
    }

    /** "sha256:<hex>" -> the 32 bytes, or null. */
    static byte[] digestBytes(String digest) {
        if (digest == null || !DIGEST_RE.matcher(digest).matches()) return null;
        String hex = digest.substring("sha256:".length());
        byte[] out = new byte[32];
        for (int i = 0; i < 32; i++) out[i] = (byte) Integer.parseInt(hex.substring(i * 2, i * 2 + 2), 16);
        return out;
    }

    static String hex(byte[] bytes) {
        StringBuilder out = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) out.append(String.format(Locale.ROOT, "%02x", b & 0xff));
        return out.toString();
    }

    /** The first line of a message, at most 200 characters. */
    static String firstLine(String message) {
        if (message == null) return "";
        String line = message.trim();
        int nl = line.indexOf('\n');
        if (nl >= 0) line = line.substring(0, nl).trim();
        return line.length() > 200 ? line.substring(0, 200) : line;
    }

    private static URI parse(String url) throws UpdateException {
        try {
            return new URI(url);
        } catch (URISyntaxException | NullPointerException e) {
            throw invalid("The address is not valid");
        }
    }

    private static boolean isAscii(String text) {
        for (int i = 0; i < text.length(); i++) if (text.charAt(i) > 0x7e || text.charAt(i) < 0x21) return false;
        return true;
    }

    private static UpdateException invalid(String message) {
        return new UpdateException("update_invalid", message);
    }
}
