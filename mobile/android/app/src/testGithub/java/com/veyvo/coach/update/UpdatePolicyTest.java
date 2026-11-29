package com.veyvo.coach.update;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import android.content.pm.PackageInstaller;
import org.junit.Test;

/** JVM tests of the updater's trust rules (`npm run test:android` in mobile/). */
public class UpdatePolicyTest {

    private static final String TEST = "http://127.0.0.1:8787/";
    private static final String V = "0.5.0";
    private static final String GOOD = "https://github.com/PepiBikerBTW/VEYVO/releases/download/v0.5.0/VEYVO-Android-0.5.0.apk";
    private static final String DIGEST = "sha256:" + "ab".repeat(32);

    private interface Check {
        void run() throws UpdateException;
    }

    private static void invalid(String label, Check check) {
        try {
            check.run();
            fail(label + ": expected update_invalid");
        } catch (UpdateException e) {
            assertEquals(label, "update_invalid", e.code);
        }
    }

    private static void ok(String label, Check check) {
        try {
            check.run();
        } catch (UpdateException e) {
            fail(label + ": " + e.code + " " + e.getMessage());
        }
    }

    private static String hop(String current, String location, int index, String testOrigin) throws UpdateException {
        return UpdatePolicy.nextHop(current, location, index, testOrigin);
    }

    // ---------------------------------------------------------------- download address

    @Test
    public void acceptsTheExactReleaseFolderOfTheVersion() {
        ok("plain", () -> UpdatePolicy.checkDownload(V, GOOD, null, null, null));
        ok("size and digest", () -> UpdatePolicy.checkDownload(V, GOOD, 6_000_000L, DIGEST, null));
        ok("debug build still takes the real address", () -> UpdatePolicy.checkDownload(V, GOOD, null, null, TEST));
    }

    @Test
    public void refusesOtherFoldersHostsAndSchemes() {
        String folder = "https://github.com/PepiBikerBTW/VEYVO/releases/download/";
        invalid("other version folder", () -> UpdatePolicy.checkDownload(V, folder + "v0.5.1/VEYVO-Android-0.5.0.apk", null, null, null));
        invalid("no v prefix", () -> UpdatePolicy.checkDownload(V, folder + "0.5.0/VEYVO-Android-0.5.0.apk", null, null, null));
        invalid("other repository", () -> UpdatePolicy.checkDownload(V, "https://github.com/someone/VEYVO/releases/download/v0.5.0/a.apk", null, null, null));
        invalid("lookalike host", () -> UpdatePolicy.checkDownload(V, "https://github.com.evil.example/PepiBikerBTW/VEYVO/releases/download/v0.5.0/a.apk", null, null, null));
        invalid("http", () -> UpdatePolicy.checkDownload(V, GOOD.replace("https:", "http:"), null, null, null));
        invalid("port 444", () -> UpdatePolicy.checkDownload(V, GOOD.replace("github.com/", "github.com:444/"), null, null, null));
        invalid("userinfo", () -> UpdatePolicy.checkDownload(V, GOOD.replace("https://", "https://user@"), null, null, null));
        invalid("escaped dot", () -> UpdatePolicy.checkDownload(V, folder + "v0.5.0/%2e%2e/x.apk", null, null, null));
        invalid("escaped name", () -> UpdatePolicy.checkDownload(V, folder + "v0.5.0/VEYVO%2eapk", null, null, null));
        invalid("sub folder", () -> UpdatePolicy.checkDownload(V, folder + "v0.5.0/../v0.4.0/x.apk", null, null, null));
        invalid("query", () -> UpdatePolicy.checkDownload(V, GOOD + "?x=1", null, null, null));
        invalid("fragment", () -> UpdatePolicy.checkDownload(V, GOOD + "#x", null, null, null));
        invalid("not an apk", () -> UpdatePolicy.checkDownload(V, folder + "v0.5.0/VEYVO-Setup-0.5.0.exe", null, null, null));
        invalid("empty name", () -> UpdatePolicy.checkDownload(V, folder + "v0.5.0/.apk", null, null, null));
        invalid("long name", () -> UpdatePolicy.checkDownload(V, folder + "v0.5.0/" + "a".repeat(101) + ".apk", null, null, null));
        invalid("null address", () -> UpdatePolicy.checkDownload(V, null, null, null, null));
    }

    @Test
    public void theTestOriginOnlyExistsWhenItIsSet() {
        ok("test origin", () -> UpdatePolicy.checkDownload("0.5.1", TEST + "VEYVO-Android-0.5.1.apk", 10L, null, TEST));
        invalid("no test origin refuses 127.0.0.1", () -> UpdatePolicy.checkDownload("0.5.1", TEST + "VEYVO-Android-0.5.1.apk", 10L, null, null));
        invalid("test origin with a sub folder", () -> UpdatePolicy.checkDownload("0.5.1", TEST + "x/VEYVO.apk", null, null, TEST));
        invalid("test origin lookalike", () -> UpdatePolicy.checkDownload("0.5.1", "http://127.0.0.1:8788/VEYVO.apk", null, null, TEST));
        invalid("test origin with user info", () -> UpdatePolicy.checkDownload("0.5.1", "http://127.0.0.1:8787@evil.example/VEYVO.apk", null, null, TEST));
    }

    @Test
    public void versionSizeAndDigestFormats() {
        for (String bad : new String[] { "", "0.5", "0.5.0.1", "v0.5.0", "0.5.0-beta", "12345.0.0", "0.100.0", "0.5.100", " 0.5.0" }) {
            invalid("version '" + bad + "'", () -> UpdatePolicy.checkDownload(bad, GOOD, null, null, null));
        }
        invalid("null version", () -> UpdatePolicy.checkDownload(null, GOOD, null, null, null));
        assertTrue(UpdatePolicy.VERSION_RE.matcher("2099.99.99").matches());
        assertTrue(UpdatePolicy.VERSION_RE.matcher("0.5.0").matches());

        invalid("size 0", () -> UpdatePolicy.checkDownload(V, GOOD, 0L, null, null));
        invalid("size -1", () -> UpdatePolicy.checkDownload(V, GOOD, -1L, null, null));
        invalid("size over 64 MiB", () -> UpdatePolicy.checkDownload(V, GOOD, UpdatePolicy.MAX_BYTES + 1, null, null));
        ok("size 1", () -> UpdatePolicy.checkDownload(V, GOOD, 1L, null, null));
        ok("size 64 MiB", () -> UpdatePolicy.checkDownload(V, GOOD, 64L * 1024 * 1024, null, null));

        invalid("digest without prefix", () -> UpdatePolicy.checkDownload(V, GOOD, null, "ab".repeat(32), null));
        invalid("upper-case digest", () -> UpdatePolicy.checkDownload(V, GOOD, null, "sha256:" + "AB".repeat(32), null));
        invalid("short digest", () -> UpdatePolicy.checkDownload(V, GOOD, null, "sha256:" + "ab".repeat(31), null));
        invalid("sha512 digest", () -> UpdatePolicy.checkDownload(V, GOOD, null, "sha512:" + "ab".repeat(32), null));
        byte[] bytes = UpdatePolicy.digestBytes(DIGEST);
        assertEquals(32, bytes.length);
        assertEquals((byte) 0xab, bytes[31]);
        assertNull(UpdatePolicy.digestBytes("sha256:xyz"));
        assertEquals("ab".repeat(32), UpdatePolicy.hex(bytes));
    }

    // ---------------------------------------------------------------- redirect hops

    @Test
    public void followsGithubRedirectHosts() throws UpdateException {
        String assets = "https://release-assets.githubusercontent.com/github-production-release-asset/1/abc?sp=r&sv=2018-11-09&rscd=attachment%3B+filename%3DVEYVO.apk";
        assertEquals(assets, hop(GOOD, assets, 1, null));
        String objects = "https://objects.githubusercontent.com/github-production-release-asset-2e65be/1/abc?X-Amz-Signature=x";
        assertEquals(objects, hop(GOOD, objects, 1, null));
        assertEquals("upper-case host", "https://Release-Assets.GitHubUserContent.com/x", hop(GOOD, "https://Release-Assets.GitHubUserContent.com/x", 1, null));
        assertEquals("default port", "https://objects.githubusercontent.com:443/x", hop(GOOD, "https://objects.githubusercontent.com:443/x", 1, null));
        String moved = "https://github.com/PepiBikerBTW/VEYVO/releases/download/v0.5.0/VEYVO-Android-0.5.0.apk";
        assertEquals("stays under the release prefix", moved, hop(GOOD, moved, 1, null));
    }

    @Test
    public void resolvesRelativeLocations() throws UpdateException {
        assertEquals(
            "https://github.com/PepiBikerBTW/VEYVO/releases/download/v0.5.0/other.apk",
            hop(GOOD, "other.apk", 1, null)
        );
        assertEquals("https://objects.githubusercontent.com/a/b", hop("https://objects.githubusercontent.com/x/y", "/a/b", 2, null));
        invalid("relative path that leaves the release prefix", () -> hop(GOOD, "/PepiBikerBTW/VEYVO/archive/x.apk", 1, null));
        invalid("dot segments that leave the release prefix", () -> hop(GOOD, "../../../../../evil/x.apk", 1, null));
        invalid("absolute dot segments", () -> hop(GOOD, "https://github.com/PepiBikerBTW/VEYVO/releases/download/../../../evil/x.apk", 1, null));
    }

    @Test
    public void refusesUnsafeHops() {
        invalid("lookalike host", () -> hop(GOOD, "https://release-assets.githubusercontent.com.evil.example/x", 1, null));
        invalid("sub domain", () -> hop(GOOD, "https://evil.objects.githubusercontent.com/x", 1, null));
        invalid("other host", () -> hop(GOOD, "https://example.com/x.apk", 1, null));
        invalid("http", () -> hop(GOOD, "http://objects.githubusercontent.com/x", 1, null));
        invalid("port 444", () -> hop(GOOD, "https://objects.githubusercontent.com:444/x", 1, null));
        invalid("userinfo", () -> hop(GOOD, "https://user:pw@objects.githubusercontent.com/x", 1, null));
        invalid("fragment", () -> hop(GOOD, "https://objects.githubusercontent.com/x#y", 1, null));
        invalid("IDN host", () -> hop(GOOD, "https://objects.githubusercontеnt.com/x", 1, null));
        invalid("punycode host", () -> hop(GOOD, "https://xn--objects-githubusercontent-9qc.com/x", 1, null));
        invalid("escaped path under the release prefix", () -> hop(GOOD, "https://github.com/PepiBikerBTW/VEYVO/releases/download/v0.5.0/%2e%2e/x.apk", 1, null));
        invalid("other scheme", () -> hop(GOOD, "file:///sdcard/x.apk", 1, null));
        invalid("no location", () -> hop(GOOD, null, 1, null));
        invalid("empty location", () -> hop(GOOD, " ", 1, null));
        invalid("broken location", () -> hop(GOOD, "https://objects.githubusercontent.com/a b", 1, null));
    }

    @Test
    public void allowsFiveHopsAtMost() throws UpdateException {
        String next = "https://objects.githubusercontent.com/x";
        for (int i = 1; i <= UpdatePolicy.MAX_HOPS; i++) assertEquals(next, hop(next, next, i, null));
        invalid("6 hops", () -> hop(next, next, 6, null));
    }

    @Test
    public void hopsMayStayOnTheTestOrigin() throws UpdateException {
        assertEquals(TEST + "b.apk", hop(TEST + "a.apk", "/b.apk", 1, TEST));
        assertEquals(TEST + "b.apk", hop(TEST + "a.apk", TEST + "b.apk", 1, TEST));
        invalid("test origin null refuses 127.0.0.1", () -> hop(TEST + "a.apk", TEST + "b.apk", 1, null));
        invalid("other port of the test host", () -> hop(TEST + "a.apk", "http://127.0.0.1:9999/b.apk", 1, TEST));
        invalid("test origin to an outside host", () -> hop(TEST + "a.apk", "https://example.com/x.apk", 1, TEST));
        assertEquals("test origin to a GitHub host", "https://objects.githubusercontent.com/x", hop(TEST + "a.apk", "https://objects.githubusercontent.com/x", 1, TEST));
    }

    // ---------------------------------------------------------------- values

    @Test
    public void baseCodeMatchesBuildGradle() {
        assertEquals(50000L, UpdatePolicy.baseCode("0.5.0"));
        assertEquals(40100L, UpdatePolicy.baseCode("0.4.1"));
        assertEquals(1020300L, UpdatePolicy.baseCode("1.2.3"));
        assertEquals(2099999900L, UpdatePolicy.baseCode("2099.99.99"));
        assertEquals(-1L, UpdatePolicy.baseCode("0.5"));
        assertEquals(-1L, UpdatePolicy.baseCode(null));
        // a test upload (VEYVO_BUILD_NUMBER 1-99) keeps the same base: code / 100
        assertEquals(UpdatePolicy.baseCode("0.5.0") / 100, 50099L / 100);
    }

    @Test
    public void firstLineIsShort() {
        assertEquals("a", UpdatePolicy.firstLine(" a \nb"));
        assertEquals(200, UpdatePolicy.firstLine("x".repeat(300)).length());
        assertEquals("", UpdatePolicy.firstLine(null));
    }

    // ---------------------------------------------------------------- mappings

    @Test
    public void installModeTable() {
        String silent = UpdatePolicy.MODE_SILENT;
        String needs = UpdatePolicy.MODE_NEEDS_PERMISSION;
        String confirm = UpdatePolicy.MODE_CONFIRM;
        // sdk, canInstall, needsTap, foreignOwner -> mode
        Object[][] table = {
            { 24, true, false, false, confirm },
            { 25, true, true, false, confirm },
            { 26, false, false, false, needs },
            { 26, true, false, false, confirm },
            { 30, true, false, false, confirm },
            { 30, false, true, false, needs },
            { 31, true, false, false, silent },
            { 31, true, true, false, confirm },
            { 31, false, false, false, needs },
            { 33, true, false, true, silent }, // the update owner exists from Android 14 only
            { 34, true, false, false, silent },
            { 34, true, false, true, confirm },
            { 34, true, true, false, confirm },
            { 34, false, false, true, needs },
            { 36, true, false, false, silent },
            { 36, true, false, true, confirm },
        };
        for (Object[] row : table) {
            String got = UpdatePolicy.installMode((Integer) row[0], (Boolean) row[1], (Boolean) row[2], (Boolean) row[3]);
            assertEquals(java.util.Arrays.toString(row), row[4], got);
        }
    }

    @Test
    public void statusActionTable() {
        Object[][] table = {
            { PackageInstaller.STATUS_PENDING_USER_ACTION, "confirm", null },
            { PackageInstaller.STATUS_SUCCESS, "success", null },
            { PackageInstaller.STATUS_FAILURE_ABORTED, "declined", null },
            { PackageInstaller.STATUS_FAILURE_CONFLICT, "fatal", "update_signature" },
            { PackageInstaller.STATUS_FAILURE_INVALID, "fatal", "update_invalid" },
            { PackageInstaller.STATUS_FAILURE_INCOMPATIBLE, "fatal", "update_invalid" },
            { PackageInstaller.STATUS_FAILURE_STORAGE, "retry", "update_storage" },
            { PackageInstaller.STATUS_FAILURE_BLOCKED, "retry", "update_blocked" },
            { PackageInstaller.STATUS_FAILURE, "retry", "update_failed" },
            { PackageInstaller.STATUS_FAILURE_TIMEOUT, "retry", "update_failed" },
            { 99, "retry", "update_failed" },
        };
        for (Object[] row : table) {
            UpdatePolicy.StatusAction action = UpdatePolicy.statusAction((Integer) row[0]);
            assertEquals("status " + row[0], row[1], action.kind);
            assertEquals("status " + row[0], row[2], action.code);
        }
    }

    @Test
    public void statusMirrorsMatchTheSdk() {
        // compile-time constants of the SDK stub, so this runs on the JVM
        int[] sdk = {
            PackageInstaller.STATUS_PENDING_USER_ACTION, PackageInstaller.STATUS_SUCCESS, PackageInstaller.STATUS_FAILURE,
            PackageInstaller.STATUS_FAILURE_BLOCKED, PackageInstaller.STATUS_FAILURE_ABORTED, PackageInstaller.STATUS_FAILURE_INVALID,
            PackageInstaller.STATUS_FAILURE_CONFLICT, PackageInstaller.STATUS_FAILURE_STORAGE, PackageInstaller.STATUS_FAILURE_INCOMPATIBLE,
            PackageInstaller.STATUS_FAILURE_TIMEOUT,
        };
        int[] mirror = {
            UpdatePolicy.STATUS_PENDING_USER_ACTION, UpdatePolicy.STATUS_SUCCESS, UpdatePolicy.STATUS_FAILURE,
            UpdatePolicy.STATUS_FAILURE_BLOCKED, UpdatePolicy.STATUS_FAILURE_ABORTED, UpdatePolicy.STATUS_FAILURE_INVALID,
            UpdatePolicy.STATUS_FAILURE_CONFLICT, UpdatePolicy.STATUS_FAILURE_STORAGE, UpdatePolicy.STATUS_FAILURE_INCOMPATIBLE,
            UpdatePolicy.STATUS_FAILURE_TIMEOUT,
        };
        assertArrayEquals(sdk, mirror);
    }

    @Test
    public void onlyArchiveFailuresAreRecorded() {
        assertTrue(UpdatePolicy.recordsFailure("update_invalid"));
        assertTrue(UpdatePolicy.recordsFailure("update_signature"));
        assertTrue(UpdatePolicy.recordsFailure("update_not_newer"));
        assertFalse(UpdatePolicy.recordsFailure("update_download"));
        assertFalse(UpdatePolicy.recordsFailure("update_storage"));
        assertFalse(UpdatePolicy.recordsFailure("update_failed"));
    }

    @Test
    public void redirectHostsCannotBeChanged() {
        try {
            UpdatePolicy.REDIRECT_HOSTS.add("example.com");
            fail("REDIRECT_HOSTS is modifiable");
        } catch (UnsupportedOperationException expected) {
            assertFalse(UpdatePolicy.REDIRECT_HOSTS.contains("example.com"));
        }
    }
    // ---------------------------------------------------------------- background install job (7301)

    @Test
    public void backgroundInstallNeedsEveryCondition() {
        String silent = UpdatePolicy.MODE_SILENT;
        assertTrue("ready, auto, off screen, silent", UpdatePolicy.backgroundEligible(true, true, false, false, silent));
        assertFalse("not ready", UpdatePolicy.backgroundEligible(false, true, false, false, silent));
        assertFalse("auto off", UpdatePolicy.backgroundEligible(true, false, false, false, silent));
        assertFalse("a tap is needed", UpdatePolicy.backgroundEligible(true, true, true, false, silent));
        assertFalse("on screen", UpdatePolicy.backgroundEligible(true, true, false, true, silent));
        assertFalse("confirm mode", UpdatePolicy.backgroundEligible(true, true, false, false, UpdatePolicy.MODE_CONFIRM));
        assertFalse("no permission", UpdatePolicy.backgroundEligible(true, true, false, false, UpdatePolicy.MODE_NEEDS_PERMISSION));
    }

    @Test
    public void aSkippedBackgroundInstallTriesAgain() {
        long now = 1_800_000_000_000L;
        long delay = UpdatePolicy.BACKGROUND_DELAY_MS;
        long throttle = UpdatePolicy.BACKGROUND_THROTTLE_MS;
        assertEquals("not eligible: no new job", UpdatePolicy.BACKGROUND_NEVER, UpdatePolicy.backgroundStep(false, false, now, 0));
        assertEquals("not eligible even when busy", UpdatePolicy.BACKGROUND_NEVER, UpdatePolicy.backgroundStep(false, true, now, 0));
        assertEquals("first time: commit now", UpdatePolicy.BACKGROUND_NOW, UpdatePolicy.backgroundStep(true, false, now, 0));
        assertEquals("busy: try again after the delay", delay, UpdatePolicy.backgroundStep(true, true, now, 0));
        assertEquals("throttled: try again when it ends", throttle - 2 * 60_000L, UpdatePolicy.backgroundStep(true, false, now, now - 2 * 60_000L));
        assertEquals("throttle nearly over: at least the delay", delay, UpdatePolicy.backgroundStep(true, false, now, now - throttle + 1000));
        assertEquals("throttle over: commit", UpdatePolicy.BACKGROUND_NOW, UpdatePolicy.backgroundStep(true, false, now, now - throttle));
        assertEquals("clock moved back: commit", UpdatePolicy.BACKGROUND_NOW, UpdatePolicy.backgroundStep(true, false, now, now + 60_000L));
        assertTrue("the delay leaves localStorage a minute", delay >= 60_000L);
    }

    @Test
    public void installTappedAgainReopensADismissedConfirmDialog() {
        // the session installs (silent, or approved): the tap joins it
        assertEquals(UpdatePolicy.TAP_JOIN, UpdatePolicy.tapOnLiveSession(false, true));
        assertEquals(UpdatePolicy.TAP_JOIN, UpdatePolicy.tapOnLiveSession(false, false));
        // the confirm dialog was closed without an answer (no status arrives): open it again
        assertEquals(UpdatePolicy.TAP_RELAUNCH, UpdatePolicy.tapOnLiveSession(true, true));
        // it cannot be opened (VEYVO not on screen): a new session instead of staying stuck
        assertEquals(UpdatePolicy.TAP_RECOMMIT, UpdatePolicy.tapOnLiveSession(true, false));
    }
}
