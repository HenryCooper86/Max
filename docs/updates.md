# App updates over the air

Max's helmet apps update themselves, so a rider does not have to reinstall a package for every change. The relay hosts
the newest build of each app, the apps ask it whether there is something newer, and each one checks what it downloads
before it uses it.

| App              | How it updates                                                                      | Who confirms                              |
| ---------------- | ----------------------------------------------------------------------------------- | ----------------------------------------- |
| Android          | Downloads the new APK from the relay, checks it, and installs it                    | The rider taps **Install**, then confirms |
| RDK helmet board | Downloads a signed release from the relay, builds it, and switches when Max is idle | Nobody: it runs by itself                 |
| iOS              | Through TestFlight, which updates testers' phones itself; the app shows a notice    | TestFlight                                |

Apple does not allow an iPhone app to replace its own code, so iOS updates go through TestFlight (and later the App
Store). The relay only tells the iOS app that a newer build exists.

## Build numbers

Every update carries one build number: the number of commits on `main` up to the published commit
(`git rev-list --count <commit>`). It is the Android `versionCode`, the iOS build number and the board's release
sequence. An app installs only a build whose number is higher than its own, so nothing can be downgraded through an
update. The version name (for example 0.2.1) is `version` in the root `package.json`.

## What the relay serves

The relay serves `GET /updates/<platform>/<file>` from `UPDATES_DIR` (default `~/.max-relay/updates`), with `android`,
`ios` and `rdk` as the platforms. Each platform has a `manifest.json` that names the newest build; the board's also has
`manifest.json.sig`. The routes are public and read-only: the APK is handed out anyway and the repository is public.
Manifests are sent with `Cache-Control: no-cache`, the files they name are cached forever because their names never
change, and directories are never listed. The code is `server/app-updates.ts`.

## How each app checks an update

**Android** (`android/app/src/main/java/io/github/henrycooper86/max/updates/`) looks for a new build when it starts and
at most every six hours while open. The settings panel's **App updates** section shows the installed version, the new
one and its notes, and the Settings button says "Update ready". Before installing, the app checks that the download
has the size and SHA-256 the manifest gives, that it is Max's package with the promised `versionCode`, and that it is
signed by the same key as the installed app. **Install** is disabled during a hands-free conversation, and if one starts
while the update downloads, the app waits until it ends. Android shows its own confirmation for every update; the first
time, it also asks the rider to allow Max to install apps.

The updater stays off in debug builds, in installs from Google Play (Play updates those), and in any install whose
signing key is not the release key. A phone that has a debug-signed build has to uninstall it once and install the
release-signed APK; from then on it updates itself.

**The RDK board** runs `rdk/remote/self-update.sh` from the `max-update.timer` systemd timer: 15 minutes after boot,
then every six hours.

1. It verifies the manifest's Ed25519 signature with the public key in the release that is running
   (`rdk/update-signing.pub.pem`). A manifest that the maintainer did not sign is ignored.
2. It starts only when the helmet has been idle for 10 minutes: no conversation and no movement, judged from the
   phone's location and from the camera. Otherwise it tries again on the next run.
3. It downloads the archive and checks its size and SHA-256.
4. It builds the release with the build script inside it, as `rdk/deploy.sh` does, at low priority. The running
   services are not touched.
5. It switches to the new release only when the helmet is still idle by the same rule. If it is not idle again within
   six hours, it keeps the build for the next run.
6. `rdk/remote/activate.sh` switches, proves the new release works, and puts the previous one back if it does not. A
   release that failed, or failed to build three times, is never tried again.

Set `MAX_AUTO_UPDATE=0` in `/etc/max/agent.env` to turn updates off; disabling the timer is not enough, because the
next deploy turns it back on. The log is in `journalctl -u max-update`, and
`systemctl start max-update.service` checks at once. Deploying from the Mac with `rdk/deploy.sh` still works. A board
starts updating itself after its first deploy of a release that has the timer. See [rdk/README.md](../rdk/README.md).

**iOS** checks `/updates/ios/manifest.json` when it starts and at most every six hours. When the build there is newer
than its own, its settings show "Version X (build N) is on TestFlight" with a button that opens TestFlight. It opens
only `testflight.apple.com` links.

## Publishing an update

Publish from the maintainer's Mac, on `main` after the change is merged, and after the relay is deployed:

```bash
npm run publish:updates -- --android --rdk --notes-en "Faster wake word" --notes-zh "唤醒词更快"
```

Add `--dry-run` to see what would happen without uploading anything.

- **`--android`** starts the **Android update** GitHub workflow (`.github/workflows/app-update-android.yml`) for the
  current commit. The workflow builds the APK and signs it with the release key held in the repository's secrets. The
  script then downloads the APK and checks its signing certificate against the pinned one, its package name and its
  `versionCode`. The release key never leaves GitHub.
- **`--rdk`** archives the commit and signs the manifest with `~/.max-release/rdk-update-ed25519.pem`. That key exists
  only on the maintainer's Mac. Keep a backup of it somewhere safe: without it, boards can be updated only over SSH,
  until a release with a new public key is deployed to each one from the Mac.
- **`--ios`** writes the iOS manifest. Run it only after the **iOS TestFlight** workflow
  (`.github/workflows/ios-testflight.yml`) has uploaded this build. It needs `IOS_TESTFLIGHT_URL`, the public
  TestFlight link.

The script uploads over SSH with the `LIGHTSAIL_HOST` and `LIGHTSAIL_KEY` settings from `deploy.local.env`. Each file
goes up under a temporary name and is then renamed into place, with the manifest last, so an app never sees a manifest
that names a missing file. The script keeps the three newest builds of each app. Finally it fetches the live manifest
and checks that it matches what was uploaded.

### One-time setup

| What                                                                                                   | Where                                           | Needed for   |
| ------------------------------------------------------------------------------------------------------ | ----------------------------------------------- | ------------ |
| Repository variable `MAX_RELAY_HOST` (for example `max.bionicloud.net`)                                | GitHub › Settings › Secrets and variables       | Android, iOS |
| `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`    | GitHub secrets (already set)                    | Android      |
| `AMAP_ANDROID_KEY` (optional)                                                                          | GitHub secret                                   | Android maps |
| `APP_STORE_CONNECT_KEY_ID`, `APP_STORE_CONNECT_ISSUER_ID`, `APP_STORE_CONNECT_KEY_P8`, `APPLE_TEAM_ID` | GitHub secrets, from an Apple Developer account | iOS          |
| `IOS_TESTFLIGHT_URL`                                                                                   | `deploy.local.env`                              | iOS          |
| `~/.max-release/rdk-update-ed25519.pem`                                                                | The maintainer's Mac                            | Board        |
| Android build tools (`apksigner`, `aapt2`) and `gh` signed in                                          | The maintainer's Mac                            | Android      |
