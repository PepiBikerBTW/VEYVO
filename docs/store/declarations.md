# Store declarations: drafted answers

Drafted answers for the forms in Google Play Console (*Policy and programs › App content*) and App Store Connect, for **VEYVO 0.7.0, the first store release**. They describe what the store builds actually do (see [architecture.md › Build channels](../architecture.md#build-channels)):

- **Google Play build (`play`):** permission INTERNET only. The app's own updater, with its install permissions, exists only in the `github` Android flavor; `mobile/scripts/check-android-build.sh play-aab` enforces that for every Play bundle. The only network traffic is the optional intervals.icu workout push (`POST https://intervals.icu/api/v1/athlete/0/events/bulk?upsert=true`) and the key check (`GET /api/v1/athlete/0`, which reads the account name), both started by the user with the user's own API key. With the optional account it also talks to `https://api.veyvo.app` (the publisher's own server, [accounts.md](../accounts.md)). No GitHub update check, no Strava, no Health Connect, no ads, analytics or crash-reporting SDKs. Android Auto Backup is on (`allowBackup="true"`) for app data, but the Capacitor Preferences file that holds the intervals.icu API key and the account's sign-in (`CapacitorStorage.xml`) is excluded from cloud backup (`res/xml/data_extraction_rules.xml`, `res/xml/backup_rules.xml`).
- **App Store build (`appstore`):** the same, plus read-only Apple Health (HealthKit) import of running workouts (date, start time, distance, duration, average and maximum heart rate, source app) that VEYVO stores on the iPhone and that leave it only inside the end-to-end encrypted backup of the optional account, and the Apple Watch hand-off through WorkoutKit (the workout goes to Apple's Workout app on the same iPhone). `PrivacyInfo.xcprivacy` declares no tracking and the data types of the optional account.

**New in 0.7.0: an optional account with a cloud backup** ([accounts.md](../accounts.md)). Email, password and a recovery code; no email is ever sent or verified. The device encrypts the backup (AES-256-GCM, key only on the runner's devices) before it is sent, so the server stores ciphertext it cannot read. The server stores: the email, hashes of derived keys, the data key wrapped twice, session hashes with a device name and times, encrypted backup versions (the newest 3 and the newest of each of the last 14 days on which a backup was made; no time limit without new uploads) with their number, time, size, checksum, device name and app version, the creation time, the privacy policy version and the explicit health consent (when, and to which version). IP addresses are only in memory, for rate limits. Cloudflare's tunnel carries the traffic and is a processor (it sees the email, the derived sign-in key, the token, the ciphertext and the IP address). Creating an account needs two ticked boxes: 18+ and the privacy policy, and a separate explicit consent to store an encrypted backup including health data. The account can be deleted in the app and by email (https://pepibikerbtw.github.io/VEYVO/account-deletion/).

**New in 0.6.0, all of it on the device:** a training plan generated from the goal, race date, running days and current running; seven yes/no health questions before any all-out session; a readiness check-in before key sessions (illness, pain, perceived recovery, morning heart rate); run feedback (feel, completion, pain, course, all-out, maximum heart rate); year of birth for a maximum-heart-rate estimate; a fitness estimate and race time ranges, saved before the race. No new network call. The only change in what leaves the device is the content of a workout the user sends to intervals.icu: plan workouts carry a description and can carry heart-rate limits (in the text, and as % of threshold or maximum heart rate in the steps). **Heart-rate limits derived from Apple Health runs are not sent**; health answers, recovery data, the run log and estimates never are. Files the user exports and the Apple Watch hand-off can carry any heart-rate limit.

Without the account the developer receives nothing from the app. Re-check every answer when a version adds a data flow: Health Connect on Android, Strava in a store build, crash reporting, purchases or anything readable sent to the server. The privacy policy (https://pepibikerbtw.github.io/VEYVO/privacy/) must change first, before that version ships.

Where a form asks for a contact email, use the public contact email from the store listing ([play-listing.en.md](play-listing.en.md)) or the developer account email.

---

## Google Play

### Privacy policy
`https://pepibikerbtw.github.io/VEYVO/privacy/` (cs + en on one page). The app links it in Settings › About.

### Ads
**No, my app does not contain ads.** No ad SDK, no house ads, no sponsored content.

### Advertising ID
**No.** The app does not use the advertising ID and the manifest has no `com.google.android.gms.permission.AD_ID`.

### App access
**"All or some functionality is restricted"**, because the backup needs a (free) account. Add one instruction named *Account (optional backup)* with the email and password of the demo account: the owner creates it in the app right before the review and types the values **only into the console, never into the repository** (see the [owner checklist](owner-checklist.md)). Paste:

```text
Every feature except the cloud backup works without an account: log runs, create a plan, charts, export. To test the backup, open More > Settings > Data and backups > Account and cloud backup > Sign in with the demo account above, or create your own (no email is sent or verified). The backup server belongs to the developer and is usually switched off at night (22:30 to 6:20 Prague time, UTC+1 in winter); VEYVO then says so and sends the backup later. To delete an account: Manage account > Delete account.
```

The intervals.icu push is an optional link to a third-party service, used with the user's own account, like sharing to a cloud drive.

If a reviewer flags intervals.icu anyway, add one more instruction named *intervals.icu (optional)*, leave username and password empty and paste:

```text
Besides VEYVO's own optional account, the only part that needs credentials is sending a workout to intervals.icu, a third-party service: it needs the user's own free intervals.icu account and its API key (intervals.icu › Settings › Developer Settings), pasted in VEYVO › Settings › Connections. The developer cannot share one. Every other export (files, text) works without it.
```

### Content rating (IARC questionnaire)
Email: the developer account email (IARC sends the certificate there).

| Question | Answer |
|---|---|
| Category | **All Other App Types** (not a game, not social, not news/education, not a store or aggregator) |
| Violence, blood, fear or horror | No |
| Sexuality, nudity, suggestive content | No |
| Profanity or crude humour | No |
| Alcohol, tobacco or drugs (references or use) | No. Food and drink tips mention ordinary food, sports drinks and gels; the race-day tips mention caffeine without any amount ("only if you have tried it in training") as sports nutrition (with an upper limit, "only if tested"). Caffeine in food and drink is not alcohol, tobacco or an illegal drug. |
| Gambling, simulated gambling, contests, loot boxes | No |
| Hate speech or discrimination | No |
| Users can interact or exchange content with each other (chat, posts, images, voice) | No |
| Shares the user's current location with other users | No |
| Users can buy digital goods | No |
| Unrestricted internet access (a web browser or search) | No. Source links and the privacy policy open as fixed pages in the system browser. |
| NFTs or blockchain | No |

Expected result: PEGI 3, USK 0, ESRB Everyone, IARC 3+. Retake the questionnaire before adding sharing between users, a web browser or purchases.

### Target audience and content
| Question | Answer |
|---|---|
| Target age groups | **18 and over** only |
| Could the store listing unintentionally appeal to children? | No (adult running training, graphite design, no characters or games) |
| Restrict minors (Play's optional age signal) | Optional; it fits the 18+ statement in the privacy policy |

No group under 13 is selected, so the Families policy does not apply.

### News app, COVID-19 tracing, government app, financial features
News app: **No**. COVID-19 contact tracing or status: **No**. Government app: **No**. Financial features: **My app doesn't provide any financial features**.

### Health apps declaration
| Item | Answer |
|---|---|
| Health and fitness: **Activity and fitness** | Yes: run journal, effort 1–10, heart rate of runs, generated training plan and workouts, time estimates as ranges, recovery and readiness check-in (sleep hours, fatigue, soreness, illness, pain, perceived recovery, morning heart rate) as training input |
| Health and fitness: **Nutrition and weight management** | Yes: the "Before the run" food and drink guide, fuel estimate for runs over 75 minutes, pre-run checklist, general race-day fuel tips and a neutral mention of caffeine without a dose (no weight or calorie tracking) |
| Period tracking, Sleep management, Stress management | No. Sleep hours are one input of the recovery check-in, not a sleep feature. One health question asks about pregnancy or a recent birth, only to leave out all-out sessions; nothing is tracked. |
| Medical (diagnosis, treatment, clinical decision support, medication), medical device, health research, human subjects research | **No** |
| Health Connect | **Not used** in this release |

**Why "Medical" stays No with the health questions and the readiness check-in** (Google's category definitions, read 2026-11-30):
- The health questions are a pre-exercise screening for a fitness plan. Any "yes" has one effect: the plan is built without all-out tests and tune-up races, and the app says to talk to a doctor. No condition is named, scored, diagnosed, monitored or treated, and a "no" is not presented as medical clearance.
- *Clinical Decision Support* is for healthcare professionals; *Diseases and Conditions Management*, *Physical Therapy and Rehabilitation*, *Medication and Treatment Management* and *Medical Reference (symptom checkers)* describe what VEYVO does not do. Illness or pain on the check-in only suggests an easy run or rest.
- *Reproductive and Sexual Health*: no, see the pregnancy question above.
- *Medical device apps*: no. VEYVO has no medical intended purpose, no CE mark and no clearance. Keep it that way: no text may claim to detect, predict or prevent illness or injury, or to make hard effort safe.
- The heart-rate limits are training zones (tracking fitness vitals such as heart rate belongs to *Activity and fitness* in Google's definition).

This reasoning holds only while a stored "yes" really removes every all-out session VEYVO itself schedules, also when it is answered after the plan exists, and while the doctor note is shown. Check it in the uploaded build (see [owner-checklist.md](owner-checklist.md)).

The description of both listings contains the required notice ("not a medical device and does not diagnose, treat, cure, or prevent any medical condition" plus the advice to consult a healthcare professional), and the app shows it on the first onboarding step and in Settings › About.

When Health Connect run import ships (later version): raise `minSdk` to 26, add the privacy rationale activity, fill the separate Health Connect declaration with a reason for each data type (exercise sessions, distance, heart rate), add "Health info" to Data safety if heart rate is read, and update this file and the privacy policy first.

### Data safety
Google's definitions: data is *collected* when it is transmitted off the device; data processed only on the device is not. Transfers to a destination the user picks in a specific user-initiated action, where the user expects it, are not *sharing*. The FAQ also says an app does not need to declare collection when the user uploads data straight to their own cloud account.

**The account (0.7.0).** Google: data that is end-to-end encrypted, so that nobody but the sender and recipient can read it, need not be declared as collected. The backup is, so its contents (runs, health answers, plan) are not declared for it. What the server can read is declared: **Personal info › Email address** and **Other info** (device name and sign-in times), collected, not shared (Cloudflare is a service provider), not ephemeral, **optional**, purposes **Account management** and **App functionality** (backup). IP addresses are used only in memory (ephemeral).

Two defensible readings of the other off-device flow, the user-initiated workout push to the user's own intervals.icu account:

**A. Conservative (recommended; it cannot be called under-declared):**

| Question | Answer |
|---|---|
| Does your app collect or share any of the required user data types? | **Yes** |
| Is all of the user data collected by your app encrypted in transit? | **Yes** (HTTPS only; the store build may only reach `https://intervals.icu` and `https://api.veyvo.app`) |
| Which of the following methods of account creation does your app support? | **Username and password** (the email is only the user name). Delete account URL: `https://pepibikerbtw.github.io/VEYVO/account-deletion/`. Delete some data without deleting the account: **No** |
| Do you provide a way for users to request that their data is deleted? | **Yes.** Users delete runs or all data in the app (Settings › Data and backups › Delete all data) and workouts they sent in their intervals.icu account; the account and its backups are deleted in the app (Manage account › Delete account) or on request by email. |
| Data types | **Personal info › Email address** and **Other info** (account, see above), **Health and fitness › Fitness info** (the planned workout) and **Health and fitness › Health info** (a heart-rate limit that can be part of it, estimated from heart rates the user logged or from the year of birth) |
| The health and fitness types: collected / shared | Collected: **Yes**. Shared: **No** (user-initiated transfer to the user's own account) |
| Processed ephemerally? | **No** (the workout stays in the user's intervals.icu calendar) |
| Required or optional? | **Optional: users can choose whether this data is collected** (only when they paste their own API key and press Send) |
| Purposes | **App functionality** only |
| Independent security review, UPI badge | No / not applicable |

*Health info* is new in 0.6.0. Google defines it as "information about a user's health, such as medical records or symptoms", so a training heart-rate limit may well count as Fitness info only. Declaring both follows the same rule as reading A: over-declaring an optional flow costs nothing. Drop it only if you are sure.

Not declared, with the reason: run history, recovery and readiness answers, health answers, injury answer, year of birth, race date, fitness estimates and predictions, the plan itself, nutrition notes and backups stay on the device or leave it only end-to-end encrypted in the account's backup (not collected in Google's sense); share-sheet exports (.fit, .workout, .zwo, text, backup .json) are on-device hand-offs to an app the user picks; the intervals.icu API key is a credential for the user's own account, not one of Play's data types, and only goes to intervals.icu; Android Auto Backup copies app data (without the API key) into the user's own Google account backup, which the developer cannot access.

**B. Minimal (also defensible) for the intervals.icu push:** leave Fitness info and Health info out, relying on the own-account upload FAQ, because that data never reaches the developer. Email address and Other info stay declared because of the account. Choose A unless Google's review says otherwise: a reviewer can see the network call to intervals.icu, and over-declaring an optional, user-started flow costs nothing.

Keep in sync: the privacy policy section 3, the listing line "The intervals.icu link is optional and uses your own API key", and this answer.

### Production access application (after the closed test)
Personal accounts created after 13 Nov 2023 apply in *Dashboard › Apply for production* after **at least 12 testers stayed opted in for 14 consecutive days**. Draft answers; replace every `{{…}}` with what really happened (Google checks them against the test's statistics):

| Question | Draft answer |
|---|---|
| How did you recruit users for your closed test? | Friends and running club members who run regularly, invited personally through a Google Group and a Czech/English invitation with instructions. |
| How easy was it to recruit testers? | Pick honestly (e.g. "Neither easy nor difficult"). |
| Describe the engagement you received from testers | {{TESTER_COUNT}} testers stayed opted in for the whole 14 days. They logged their own runs, created a training plan, used the recovery check-in, exported workouts to their watches (Garmin via intervals.icu, .fit and .zwo files, text) and switched between Czech and English. |
| Summarise the feedback and how you collected it | Feedback came by email replies to the invitation and Google Play private feedback. Main points: {{FEEDBACK_SUMMARY}}. |
| Who is the intended audience? | Adult recreational runners, mainly in Czechia, who want a simple running journal and a plan towards a goal such as 5 km under 20 minutes, without having to create an account. |
| How does your app provide value? | It turns the runner's own runs and answers into a training plan, paces for structured workouts, time estimates as ranges, progress charts and a goal gap, and sends the workouts to the runner's watch. Everything works offline; the optional account keeps an encrypted backup. |
| Expected installs in the first year | The lowest bracket offered (0–10K). |
| What changes did you make based on the closed test? | {{CHANGES_FROM_TEST}} (each fix shipped as a new closed-test release with a higher versionCode). |
| How did you decide the app is ready for production? | Testers used every main feature for 14 days without blocking problems, the reported issues were fixed and re-tested, the pre-launch report shows no crashes, and the app passes our unit and UI test suites. |

---

## Apple App Store

### App Privacy ("nutrition label")
**Answer since 0.7.0: "Yes, we collect data from this app"**, all of it optional (only with an account), **linked to the user's identity** (the account), **not used for tracking**, purpose **App Functionality** only:

| Data type | Why |
|---|---|
| Contact Info › **Email Address** | the sign-in name of the optional account |
| Other Data › **Other Data Types** | device name and sign-in times of the account, size and time of a backup |
| Health & Fitness › **Health** and **Fitness** | inside the backup, end-to-end encrypted. The developer cannot read it, so by Apple's definition of "collect" (data the developer can access) it could be left out. Declared on purpose: the backup can hold data derived from HealthKit and stays on the server. |

HealthKit-derived data goes to the server only inside the encrypted backup, with the runner's explicit consent, never to iCloud, never for advertising, marketing, data mining or research, and it is shared with nobody (guideline 5.1.3). The same types are in `NSPrivacyCollectedDataTypes` of `PrivacyInfo.xcprivacy`.

Reasoning for everything else, using Apple's definitions: *collect* means transmitting data off the device in a way that lets **you (the developer) or your third-party partners** access it longer than needed to serve the request in real time. *Third-party partners* are analytics tools, ad networks, SDKs and other vendors whose code is in the app.
- Runs, recovery and readiness answers, health answers, profile (year of birth included), plan, estimates, nutrition notes and anything imported from Apple Health are stored on the iPhone. The developer has no access to them. A system backup (iCloud or computer) the user turned on can include app data; that is between the user and Apple.
- Adding a workout to Apple Watch hands it to Apple's Workout app on the same iPhone (WorkoutKit); Apple syncs it to the watch. That is the operating system, not a partner of the developer.
- The only other off-device transfer is the optional workout push to intervals.icu: the user pastes their own key and presses Send, and the planned workout (date, name, description, steps, target paces, any heart-rate limits) goes straight from the iPhone into the user's own intervals.icu account. intervals.icu is a service the user signs up to, not a vendor of the developer, and there is no intervals.icu SDK in the app. No Apple Health run, heart rate or heart-rate limit derived from Health is sent there. Target paces and session lengths come from the runner's fitness, which can be based on runs imported from Health; they are not Health records.
- `PrivacyInfo.xcprivacy` agrees: `NSPrivacyTracking` false, no tracking domains.

**Account deletion (guideline 5.1.1(v)):** in the app under Settings › Data and backups › Account and cloud backup › Manage account › Delete account (password and a typed word), and on https://pepibikerbtw.github.io/VEYVO/account-deletion/.

Revisit the label before adding crash reporting, analytics, a token proxy or anything the server can read.

### Age rating questionnaire
| Section | Question | Answer |
|---|---|---|
| In-app controls | Parental controls | No |
| | Age assurance | No |
| Capabilities | Unrestricted web access | No (fixed links open in the system browser) |
| | User-generated content shared with others | No |
| | Messaging or chat | No |
| | Advertising | No |
| | Social media features | No |
| | Shared location | No |
| Mature themes | Profanity or crude humour; horror or fear; mature or suggestive themes; alcohol, tobacco or drug use or references | None (a race-day mention of caffeine without an amount is sports nutrition) |
| | Sexual content or nudity; graphic sexual content | None |
| | Cartoon, realistic, prolonged or graphic violence; guns or weapons | None |
| Medical and wellness | **Health or wellness topics** | **Yes** (training plan, recovery and readiness check-in, health questions before all-out sessions, food and drink tips) |
| | Medical or treatment information | **None** (reasoning below) |
| Gambling and contests | Simulated gambling; contests; real-money gambling; loot boxes | None / No |
| Other | Dating and relationships | No |
| Made for Kids | | No |

*Medical or treatment information* is "content that provides diagnoses or guidance around the management of medical conditions or health and wellness", for example medication guidance or treatment information; *Health or wellness topics* covers exercise recommendations (Apple's definitions, read 2026-11-30). VEYVO gives exercise recommendations; the health questions lead only to "no all-out sessions" and "talk to a doctor". If App Review disagrees, answer **Infrequent**: the rating becomes 13+, which costs nothing for an adult audience. Never **Frequent** (16+). The same holds for *Alcohol, tobacco, or drug use*, whose definition includes "licit substances": if a reviewer points at the caffeine tip, **Infrequent** also gives 13+.

Expected result: **9+** (driven by "Health or wellness topics"). The 18+ target in the privacy policy is about the audience the app is written for; it is not an App Store rating and needs no override.

### Regulated medical device status
Apple requires this status for new apps in Health & Fitness distributed in the EEA, the UK or the US (since 26 March 2026; App Store Connect › App Compliance, formerly App Information). Answer **No** for every region: VEYVO is a fitness app with no medical intended purpose, no CE or UKCA mark and no FDA clearance. This is your own legal self-assessment; the reasoning is the one under Google's Health apps declaration above.

### Export compliance
`Info.plist` sets `ITSAppUsesNonExemptEncryption` to `NO`, so App Store Connect does not ask. If it ever asks: the app uses only the encryption built into iOS (HTTPS through the system networking stack and WKWebView) and contains no encryption library of its own: **"None of the algorithms mentioned above"** / exempt, no documentation, no French declaration. Since 0.7.0 the app also encrypts its backup end to end. It uses WebCrypto (AES-256-GCM, PBKDF2, HKDF, SHA-256) of the system's WebKit, so still only encryption within Apple's operating system and no library of its own: the same answer. **This is your own export self-assessment: confirm it before the first upload with the account.**

### Content rights
"Does your app contain, show, or access third-party content?" **No.** Workout files are generated by VEYVO; intervals.icu receives the user's own workouts; watch and service names appear only as text.

### App Review information
- Sign-in required: **No** for the app; the optional backup has an account. Fill in the demo account (email and password) in *App Review Information* only, never in the repository or in the notes; the owner creates it in the app shortly before submitting.
- **The account server must be running during the review.** It is usually off 22:30–6:20 Prague time, which is most of the working day in California. Leave it on while an app is "Waiting for Review" or "In Review".
- Contact: name, phone in `+420 …` format and email go into App Store Connect *App Review Information* (not into the notes).
- Notes (max 4000 bytes), English:

> Check the menu paths in the note against the uploaded build before pasting (Apple Health and Apple Watch steps depend on the iPhone platform work).

<!-- field: app-review-notes | max: 4000 | unit: bytes -->
```text
VEYVO is a local-first running journal and training planner. No sign-in is needed: every feature works offline and data is stored on the device. An optional account only adds an encrypted backup and sync (7). There are no ads, no in-app purchases, no analytics and no tracking.

Language: the app starts in Czech. To review in English, tap "Více" (More, bottom right), then "Jazyk" (Language) and choose English.

How to try it (about 3 minutes):
1. On first launch, tap "Continue without an account". The guide asks for an optional name, a goal (for example 5 km), an optional race date and the days you can run, and shows the health notice.
   Plan setup follows (or open Plan > Create a plan): a few questions about current running, and, before any all-out session, seven yes/no health questions (such as heart condition or chest pain). Any "yes" means the plan has no all-out test and the app suggests talking to a doctor. This is general pre-exercise screening for a fitness plan, not a diagnosis. The answers are stored on the device and leave it only inside the encrypted backup of the optional account. The plan is calculated on the device; time estimates are shown as ranges.
2. To skip setup, close it. Tap "+ Log" (tab bar) and log a run, for example 5 km in 25:00 with effort 6. The result view shows the pace, any personal best and the next suggested run.
3. Overview, Plan and Progress now show the next run, the week, pace and volume charts and records, all computed on the device from the runs you log.
4. Apple Watch (WorkoutKit, iOS 17 or later): on Overview tap "Send to watch" on the next-run card (or in Plan on any session). Apple Watch is preselected. "Add to Apple Watch" opens Apple's workout preview, from which the structured workout (warm-up, intervals with pace or heart-rate alerts, cool-down) is added to the Workout app on a paired Apple Watch. "Schedule for <date>" adds it to the Workout app's scheduled workouts for that day after a permission prompt. On older iOS the workout is offered as a file through the share sheet. Other brands get a .fit or .zwo file, text, or the optional intervals.icu link.
5. Apple Health (HealthKit, read only): tap More > Settings > Connections > Apple Health > Import runs. iOS shows the Health permission sheet (read: workouts, walking + running distance, heart rate). VEYVO imports running workouts from the last 90 days (date, start time, distance, duration, average and maximum heart rate) into the run log on this iPhone; afterwards new runs are imported when the app opens. Nothing is written to Health. They leave the iPhone only inside the end-to-end encrypted backup of the optional account, with explicit consent, and are never used for advertising. If Health has no running workouts, VEYVO says so and manual entry keeps working.
6. More > Settings > About shows the privacy policy link and the health notice. Settings > Data and backups exports and restores a backup file and deletes all data.
7. Optional account: Settings > Data and backups > Account and cloud backup. Create one (18+, two consents; no email is sent) or use the demo account. The device encrypts the backup; the server cannot read it. Delete it under Manage account > Delete account. If the server is off, the app says so.

Optional third-party link: intervals.icu (sending workouts to the user's own calendar there) needs the user's own free intervals.icu account and API key, so it cannot be tested without one. It receives only the planned workout (heart-rate limits derived from Apple Health are left out). It is not required for any other feature; you can skip it.

Native and offline: all HTML, CSS and JavaScript ship inside the app binary (Capacitor); the app downloads no code and loads no remote web content. It uses HealthKit (read-only), the system share sheet and Files for exports, and works in airplane mode.

Privacy: the label covers the optional account. Privacy policy: https://pepibikerbtw.github.io/VEYVO/privacy/
```

### TestFlight (external testers, optional)
Beta App Description: reuse the promotional text from [appstore-listing.en.md](appstore-listing.en.md). Feedback email: the public contact email. *What to Test*: the "What's New" text there, plus "please create a plan, log a few runs, try Send to watch and switch the language in Settings".
