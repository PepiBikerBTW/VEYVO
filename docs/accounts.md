# Accounts, sync and the encrypted backup (0.8)

An account is optional, and it is the first step of the welcome guide (0.8). It exists for two things: the runner's data survives deleting the app or changing the phone, and the runner's devices keep the same data. The data stays on the device; the server holds a backup that only the runner's devices can open, and sync is these backups taken over by the other devices.

| Part | File |
|---|---|
| Crypto and API client (`VeyvoAccount`, pure) | `src/core/account.js` |
| Sync engine, dialog `account` (`VeyvoUI.account`) | `src/ui/account.js`, `src/styles/pages/account.css` |
| Server (Node, no dependencies) | `server/app.js` (HTTP), `server/store.js` (SQLite + files), `server/main.js` (process) |
| Second copy | `server/copy.js`, `server/veyvo-accounts-copy.{service,timer}` |
| Tests | `tests/account.test.js` (crypto + real server), `tests/account-ui.test.js` (engine, texts), `tests/ui-account.cjs` (the screens against the real server) |

The server address is `VeyvoAccount.SERVER`; `ACCOUNT_HOST` in `src/platform.js` allows the same host in every build channel. A test checks that they agree and that the address is nowhere else in `src/`. Accounts and encryption do not depend on the domain name: a new domain means changing these two lines (and the tunnel).

## Protocol

JSON over HTTPS, `https://api.veyvo.app`. Errors are `{ error: code }`.

**Keys** (all on the device):

```
password      --PBKDF2-SHA-256, 600 000, account salt--> master --HKDF--> auth key (sent)   + wrap key (never leaves)
recovery code (160 random bits, 32 Crockford characters) --HKDF--> recovery auth key (sent) + recovery wrap key (never leaves)
data key (256 random bits)  encrypts backups; stored on the server wrapped by both wrap keys (AES-256-GCM)
```

The server stores scrypt(auth key) and SHA-256(recovery auth key). It never sees the password, the code or the data key. Wrong password and unknown email look the same, also in `prelogin` (a made-up but stable salt).

**A backup blob** is `VB1`, a flag byte (1: gzip) and the sealed content `{ savedAt, device, id, parents, gone, text }`. `id` is random and `parents` are the ids of the contents it was made from (newest first, at most 2000, about 20 kB in the blob): they tell a device whether what it knows is an ancestor of what the server has, whatever revision numbers the server shows. `gone` is the pain of runs that were deleted (`VeyvoStore.deletedPain`, at most 200). The additional data binds the account's email and the revision, so the server cannot swap blobs between accounts or pass an old one off as a newer one. `createdAt` and `device` of a downloaded backup therefore come from inside; the list in `GET /v1/account` is only the server's word.

| Call | |
|---|---|
| `POST /v1/prelogin` | the salt and iterations of an email |
| `POST /v1/register` | a new account (needs `adult: true`, `healthConsent: true` and a known privacy version) |
| `POST /v1/login` | a session token and the wrapped data key |
| `POST /v1/recover`, `/v1/recover/finish` | recovery code → wrapped data key and a 15-minute ticket → new password and new code; every session ends |
| `GET /v1/account` | email, revision, backup versions, devices |
| `POST /v1/password`, `/v1/recovery-code` | both need the password; a new password ends the other sessions |
| `POST /v1/backup` | `{ baseRevision, blob }`; 409 `conflict` when somebody else wrote since |
| `GET /v1/backup[?revision=n]` | the newest or the given version |
| `POST /v1/logout`, `/v1/logout-others`, `/v1/account/delete` | delete needs the password |
| `GET /v1/health` | `{ ok: true }` |

**Codes the client adds or the app must treat with care:**
- `offline`: no answer, or the tunnel answers 502/503/504/52x/530. Usually the server is asleep.
- `busy` (`retryAfter`): too much at once. Tried again later.
- `rolled_back`: the server offers something older than this device has seen. Never restored or overwritten on its own.
- `backup_missing`: the server lost that version's file. Not an empty account; an older version may be there.
- `damaged`, `newer`: the blob cannot be opened, or a newer VEYVO wrote it.

**Limits:** blob 3 MiB, plain text 50 MiB, 20 devices, 5000 accounts, 60 GiB in total; 240 backup transfers an hour per account, 10 at a time, at most 2 per network (IPv4 address, IPv6 /64) and 3 per IPv6 /48 (`busy`); a transfer of more than 256 kB that moves less than 32 kB in 10 s is ended; attempts per network and per email (`RATES` in `server/app.js`). App side: request body 5 Mi characters, response 10 MiB, 15 s per request and 60 s for `/v1/backup`.

## What the server stores

- the email (the sign-in name, not verified, never written to);
- the KDF salt and iterations, scrypt of the auth key with its salt, SHA-256 of the recovery auth key, the data key wrapped twice;
- per session: SHA-256 of the token, the device name, the time of the sign-in and of the last use (accurate to an hour);
- per backup version: revision, time, size, SHA-256, device name, app version, and the ciphertext file. Kept: the newest 3 and the newest of each of the last 14 days on which a backup was made (days without one do not count, so nothing disappears while no new backup comes);
- the time the account was created, the privacy policy version and the explicit health consent (when, and to which version).

IP addresses are only in memory, for the limits. The journal holds only what happened (`register`, `login`, `error …`), no emails, addresses or tokens. Cloudflare terminates TLS and is a processor: it sees the IP address, the email, the auth key, the token and the ciphertext. It cannot read backups.

Retention: until the runner deletes the account. Sessions unused for 365 days end. Accounts that never sent a backup and were not used for 30 days are deleted. The second copy keeps deleted data for up to 8 days. Files no row knows about (an upload or a deletion that a power cut interrupted) are moved to `swept/` in the data folder at the next start and deleted after 8 days: after a wrong restore they may be the only copy of somebody's newest backup.

### What this does and does not protect

- Whoever holds the server's data (a stolen disk, a break-in) can **guess a weak password offline**: every guess costs scrypt over PBKDF2 with 600 000 rounds. `passwordProblem` refuses the worst ones; a long password is the protection. The recovery code cannot be guessed.
- **A password change or a new recovery code does not rotate the data key.** Somebody who already had the data key keeps it. A new key needs a new account.
- Cloudflare and the server see the auth key during sign-in. It opens the account (and can delete it) but not a backup.
- On Android and iPhone the session with the data key is in the app's private storage without extra encryption (Capacitor Preferences; excluded from Android's cloud backup, but a direct phone-to-phone transfer can copy it, and it is part of an iPhone backup). On Windows `safeStorage` encrypts it.
- On a phone "Uložit do souboru" leaves the text file with the code in the app's cache folder (`exports/`) until the system clears it.
- A dishonest server can refuse service, delete data or keep old data. It cannot read, forge or silently roll back a backup (`minRevision`, the bound revision).

## The app's engine

`createEngine(deps)` in `src/ui/account.js` has no DOM and gets everything injected.

**Storage.** Session in `VeyvoPlatform.secrets` under `veyvo-account` (one string). Bookkeeping in `localStorage['veyvo-account-meta']` (`readMeta`). No secrets and no email there: `tag` is a short hash that only tells accounts apart, `revision` / `id` / `hash` the content device and server have in common, `seen` the highest revision this device has ever seen (passed as `minRevision`, kept after signing out), `mark` the server's time and size of that revision, `pending` an upload without an answer, `before` / `undone` the data from before a decision or a merge, `out` a sign-out whose secret could not be deleted. `localStorage['veyvo-account-base']` holds the ids and short hashes (`VeyvoStore.mergeDigest`, keys hashed too) of the common content, and the place and level of pain on its runs; no other content. Emptied on a sign-out and an account deletion; on a wipe (whatever is open then) everything but the ids of the backups. Neither is in the state, in backups or in undo.

**When it uploads.** 10 s after the last change (at most 1 min after the first), when the app goes to the background or closes, 3 s after a start, on "Synchronizovat teď". One upload at a time. The content is `VeyvoStore.exportBackup` as in Settings; nothing is sent while its fingerprint is unchanged (export time, app version and what belongs to the device do not count: Strava, intervals.icu, Apple Health, `ui`), unless an upload has no answer yet. Before it sends anything the app asks `GET /v1/account`: a lower revision is `rolled_back`, a higher one is merged first, and an equal one is compared (the server's time and size, else the content's `id`), so a server that was restored and reused the number is noticed. "Synchronizovat teď" also looks whether the file is really there and uploads it again when the server lost it.

**When it looks for the other devices' changes** (`look`, `mayLook`). 3 s after a start, on return to the app and every minute while it is visible, online and no dialog is open over the page. A look is one `GET /v1/account`; a higher revision is merged as below. It is not shown as "saving". A look without an answer changes no state and comes less and less often (up to 10 min). An empty device that finds the account's first data asks (`new`). When nothing of this device was waiting and the merged content is the same as the other device's (`sameDigest`), nothing is sent back; after 3 real answers without a change here (`ECHOES`) looks come every 10 min.

**When it does not.** While `hold` is set:
- `new`: signed in on this device and the server has a backup the runner has not decided about (restore, merge, or keep this device's data). Also: a session whose bookkeeping is gone; a device that comes back with an older bookkeeping than the server (a system backup, a long sign-out); a merge for which nothing tells what changed where (below); a merge that looks like a loss on the other device; and **an Undo of a restore, of a merge decision or of an automatic merge**. That Undo calls `engine.undone()` itself before the data goes back, whatever the data looks like; what is on its way to or from the server then changes nothing on the device. A kill right after it is noticed at the next start by the fingerprint of the data before the decision.
- `empty`: this device has no runs, recovery, plan or planned workouts any more but a backup exists ("Smazat všechna data", lost storage). It is noticed without a session too (signed out by the server, a lost secret store), so a later sign-in asks. It ends by itself only when exactly the last backed-up content is back (Undo).

An empty state is never uploaded.

**An upload without an answer.** Its random id and fingerprint are written down before it is sent. When the newest backup (or one of its parents) has that id, it did arrive: the revision is adopted without a merge, and what was deleted since stays deleted.

**Merge.** Download the newest, `VeyvoStore.parseBackup`, `VeyvoStore.mergeThreeWay(ours, theirs, base)`. `base` is the digest of the content this device knows, used only when that content is an ancestor of the newest one (`id` in `parents`). When the digest is gone or of an older form (`MERGE_NORM`), that revision is downloaded again. **When there is no usable base** (more than 2000 backups behind, the version is no longer kept, histories that split after a restored server) **nothing is merged by itself**: the runner decides (`new`), unless both sides are the same anyway. The runner's own Sloučit is the two-way merge of `applyBackup`: it keeps every run, log and entry of both sides, keeps this device's version where both have one, and so can bring back what was deleted elsewhere.
- Per run (id), recovery log (date), planned session (date), override, accepted score, declined proposal, prediction and history entry, and per part (name, birth year, goal, running days, plan, intake, health answers, theme, language, nutrition): what only one side changed is taken, deletions included; changed on both, ours stays (two edits of a run or a log: ours, with the other's values in the blanks); an edited entry survives a deletion elsewhere. Two new plans: ours stays active, the other goes to the history. Connections and `ui` belong to the device.
- **Health answers:** when only one side answered since the base, its answer is the newer one: a "yes" whatever the dates say, an all-"no" unless its date is older than the other side's. When both answered, the newer date wins, and on the same day every "yes" of both counts. Illness and pain on a log or a run stay when both sides changed the record and either says so; when only one side changed it, that edit is the newer answer. A run that was edited on one device and deleted on another survives and keeps the stronger pain of both versions (`gone`). "The pain is gone" holds only against pain the confirming side knew, "a doctor cleared me" only for its own answers. The date rules and "either side says so" also hold for the two-way merge and for Settings' Sloučit. So a "yes", illness or pain is never lost unless it was answered differently later, or the run or log was deleted.
- When the merge would remove more than half of the runs (at least 3) or of the recovery logs (at least 10), or the plan without an entry in its history, nothing is merged: the runner decides (`new`). A run that lives on under the id of its Strava or Apple Health copy does not count.
- `safeMerge` checks the result with the planner: when both sides were fine and the mixture is not, the plan and what belongs to it (paces, day changes) come from one side.
- If the merge changes anything: it waits until no Undo is offered (at most 20 s; a look does not wait) and no dialog is open ("Synchronizovat teď": no dialog with unsaved input), else `later`; nothing is applied after an Undo or a sign-out, then a safety copy (`backup.snapshot(json, { kind: 'merge' })`, newest 3), then one update with its own Undo (nutrition included). What is then exactly on the server is not uploaded again. At most 3 merges, then it waits.

**Errors.** `offline`, `busy`, `server`, `too_many`, `server_full`, `conflict`, `safety_failed` are retried: 1, 2, 4, 8, 16, then 30 min (at least `retryAfter`, plus up to a quarter at random), and on return to the app or when the phone is online. `newer`, `damaged`, `rolled_back` and `backup_missing` stop it: nothing on the server is overwritten until the runner chooses a version or "Zálohovat odsud jako novou verzi", or a new app version tries at start. `signed_out` drops the session and keeps the data; signing in to the same account goes on without a question while the server has nothing newer. A session that vanished from the secret store counts the same. When the secret cannot be deleted on sign-out, it is overwritten, else marked as not to be used (`out`), the runner is told, and every start tries again (and ends it on the server).

**Dialog** `account { mode: 'create' | 'signIn' | 'recover' | 'restore' | 'main', from? }`: pages `intro`, `create`, `signIn`, `recover`, `code`, `restore`, `main`, `password`, `newCode`, `remove`. On an empty device a backup is restored directly; otherwise (and for older versions) the import preview of Settings decides (`settings { section: 'data', backupText, backupName, backupApplied, backupGuard, backupRefused }`). The preview belongs to the sign-in it was opened with (`engine.mark()`): after another sign-in it is closed and refused. Where the client is not `supported` (no WebCrypto, no native http) the dialog and the group explain it and the other entry points are hidden. A `file://` page and Capacitor's Android origin are secure contexts; on iPhone check it on a real device.

## Operations

The server runs as a systemd user service of the owner (lingering on), bound to `127.0.0.1:13020`. Nothing else is open; the Cloudflare tunnel brings the traffic. It is switched off most nights.

| | |
|---|---|
| Code | `~/.local/lib/veyvo-accounts/current` (a link to a versioned folder) |
| Settings | `~/.config/veyvo-accounts/server.env` (mode 600): `VEYVO_DATA`, `VEYVO_COPY`, `VEYVO_SECRET` (64 hex), `VEYVO_PORT`, `VEYVO_REGISTRATION` |
| Data | `VEYVO_DATA` under `/srv/apps` : `veyvo.sqlite3`, `users/<account id>/<revision>.bin`, `users/.store-id` |
| Second copy | `VEYVO_COPY` on the RAID: `veyvo-<time>.sqlite3` snapshots, `users/`, `copy.json` |

Never commit `server.env`. Losing `VEYVO_SECRET` is harmless for the data (it only makes salts for unknown emails and keys of the limits).

**First start.** `node main.js init` makes a new empty store; the server never makes one by itself, so a missing disk does not look like a new server. `VEYVO_REGISTRATION=open` allows new accounts, anything else closes registration (existing accounts keep working).

**Deploy a new version.** Copy `server/*.js` into a new folder `~/.local/lib/veyvo-accounts/<version>`, run `node --test tests/account.test.js` in the repository, point `current` at the new folder, `systemctl --user restart veyvo-accounts`, then check `curl -s http://127.0.0.1:13020/v1/health` and `journalctl --user -u veyvo-accounts -n 20`. Roll back by pointing `current` back. The unit files are installed into `~/.config/systemd/user/` (`systemctl --user daemon-reload`, `enable --now veyvo-accounts.service veyvo-accounts-copy.timer`). A new privacy policy version must be added to `privacyVersions` in `createApp` and the server deployed before an app that sends it.

**Tunnel.** `cloudflared` runs as its own user service with the hostname `api.veyvo.app` → `http://127.0.0.1:13020`. Its credentials stay in `~/.cloudflared` and never in the repository. The server trusts `CF-Connecting-IP` only because nothing but the tunnel reaches its port. When the machine is off, Cloudflare answers 530; the app shows that as "the server is asleep".

**Watch.** `journalctl --user -u veyvo-accounts -u veyvo-accounts-copy --since -2d`; look for `error`, `copy failed`, `MISSING OR DAMAGED`. Registration and uploads stop by themselves below 2 GiB of free space (`server_full`).

**Second copy.** `veyvo-accounts-copy.timer` runs `copy.js` 10 minutes after the start of the user's services and then every 6 hours of running time. It takes a consistent snapshot of the database (integrity checked), copies every backup file whose SHA-256 matches, and keeps one snapshot a day for 8 days; data deleted from the primary leaves the copy 8 days after the copy first missed it. It refuses to replace a fuller copy: another store id, no accounts at all, or fewer than half of them (from 10 accounts on). Only when that is really right: `node copy.js --force`.

**Restore from the copy on the RAID** (a dead or wrong primary disk):
1. Stop both: `systemctl --user stop veyvo-accounts veyvo-accounts-copy.timer`.
2. Put the broken data aside (rename the folder; do not delete it) and make an empty `VEYVO_DATA` on a healthy disk (mode 700).
3. Choose the newest good snapshot: `sqlite3 -readonly veyvo-….sqlite3 'PRAGMA integrity_check'`. Copy it as `VEYVO_DATA/veyvo.sqlite3` and the copy's `users/` (with `.store-id`) to `VEYVO_DATA/users/`.
4. **Repeat the deletions made since the snapshot**: restoring brings back accounts that were deleted after it was taken. Delete every account whose deletion you know of (an emailed request, a `delete` line in the journal since the snapshot's time; the journal does not say whose, so compare with the newest readable database when there is one).
5. Start the server, check `/v1/health` and the journal. Files missing from the copy answer `backup_missing`. Devices that had seen newer revisions get `rolled_back`, stop, and ask their runner; nothing is overwritten by itself.
6. Start the timer again. If it refuses because of fewer accounts, look why before `--force`.

Test a restore into a scratch folder and another port now and then.

**Delete an account on request by email.** The request must come from the account's address (it is not verified at sign-up). Stop the server, then in the code folder with the variables of `server.env`:

```bash
node --disable-warning=ExperimentalWarning -e "const s=require('./store.js').openStore(process.env.VEYVO_DATA);const a=s.byEmail(process.argv[1]);if(a){s.remove(a.id);console.log('deleted')}else console.log('no such account');s.close()" 'the address'
```

Start the server again and answer the runner. The second copy follows within about 8 days.

**What nobody can do:** read a backup, reset a password without the recovery code, or hand out the contents of an account.
