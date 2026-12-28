# Distribution channels

Knightmare ships as two independent, simultaneously installable desktop
applications:

| | Knightmare (stable) | Knightmare Dev |
| --- | --- | --- |
| Identifier | `com.github.benruub1.knightmare` | `com.github.benruub1.knightmare.dev` |
| Product name | `Knightmare` | `Knightmare Dev` |
| Executable | `knightmare` / `knightmare.exe` | `knightmare-dev` / `knightmare-dev.exe` |
| Tauri config | `src-tauri/tauri.conf.json` | base + `src-tauri/tauri.dev.conf.json` |
| MSI upgrade code | `fb68bc38-9afc-53e3-b634-a037bd3e1cc0` | `e9db3212-f032-519a-b072-0ccaee713a99` |
| Update endpoint | `/releases/latest/download/latest.json` | `/releases/download/dev/latest.json` |
| Signing key | `TAURI_SIGNING_PRIVATE_KEY_PROD` | `TAURI_SIGNING_PRIVATE_KEY_DEV` |
| Version shape | `1.2.3` | `1.2.3-dev.<run>.<attempt>` |
| Data directory | `<app data>/com.github.benruub1.knightmare` | `<app data>/com.github.benruub1.knightmare.dev` |

Main branch builds are **not** a third installable channel. They use the stable
identity, version shape `1.2.3-main.<run>.<attempt>`, and the Stable signing
key, but they are uploaded only as 30-day workflow artifacts. They never
publish release metadata.

Both channels ship MSI and NSIS installers on Windows, plus a Debian package
(`.deb`) built by the Linux CI jobs. The Dev identifier is the stable
identifier plus `.dev`, so the two share the existing company prefix without
inventing a new one.

The stable application keeps its production identifier, product name, data
directory and versioning. The Dev application uses a different identifier,
binary name, data directory, updater endpoint and signing key, so neither
application can read or overwrite the other's database, preferences, webview
storage or update channel.

## Isolation guarantees

- **Database:** both applications call `app_local_data_dir()`, which Tauri
  scopes to the bundle identifier (`%LOCALAPPDATA%\<identifier>` on Windows,
  `~/.local/share/<identifier>` on Linux). The stable database is never
  copied, migrated or opened by the Dev application. On Windows only, a
  database left in the old roaming `app_data_dir()` location by a pre-1.0
  build is imported once into the local directory; the old file is kept.
- **Preferences:** the frontend stores preferences in the webview's
  `localStorage`, which is also scoped to the identifier.
- **Engine settings:** engine profiles live in the per-application database.
  The optional `KNIGHTMARE_STOCKFISH` environment variable is an explicit
  process-level override and is not application state.
- **Updater:** each application embeds its own endpoint and public key. A Dev
  manifest is never served by the stable endpoint, and a stable release is
  never published as a Dev update.
- **Installers:** the Windows product names, Start Menu entries and install
  directories differ (`Knightmare` and `Knightmare Dev`), and each channel has
  its own persistent WiX upgrade code. MSI upgrades only match installers with
  the same upgrade code, so Stable and Dev can never upgrade or uninstall each
  other. The Linux package and binary are `knightmare-dev`. Both applications
  can be installed and launched at the same time.

## Windows installation

Users install Knightmare by downloading `knightmare-setup.exe` from the
[Releases page](https://github.com/benruub1/Knightmare/releases), running it,
and launching Knightmare from the Start Menu. Git, pnpm, Rust and a terminal
are not required.

- **NSIS** is the recommended installer. It is configured with
  `installMode: "currentUser"`, so it installs without administrator rights
  under `%LOCALAPPDATA%\Knightmare` (or `%LOCALAPPDATA%\Knightmare Dev`) and
  creates a Start Menu shortcut directly under
  `%APPDATA%\Microsoft\Windows\Start Menu\Programs\`.
- **MSI** remains available for managed deployments. WiX installs
  per-machine by default and may prompt for administrator rights; the two
  channels have independent upgrade codes, so they cannot uninstall or upgrade
  each other.
- The product names are `Knightmare` and `Knightmare Dev`, so both channels
  can be installed, launched and updated side by side.
- Installers and application updates replace only the program files. The
  database, webview storage and preferences live under
  `%LOCALAPPDATA%\<identifier>` and are never overwritten by an update.
- Passive NSIS updates also leave existing Start Menu and desktop shortcuts
  untouched: the `bundle.windows.nsis.installerHooks` preinstall hook
  (`src-tauri/windows/installer-hooks.nsh`) prevents Tauri's shortcut
  migration helper from re-saving shortcuts when the desktop and Start Menu
  links already point at the binary being installed (or the saved binary name
  is unchanged), so a pinned or positioned desktop shortcut is not moved or
  recreated. A shortcut created by an older binary-name or MSI installation is
  still migrated/rebuilt because its target path actually changes; after a
  WiX→NSIS migration the shortcut may be recreated once.
- MSI major upgrades likewise leave existing desktop and Start Menu shortcuts
  untouched. The bundled WiX template (`src-tauri/windows/main.wxs`, selected
  through `bundle.windows.wix.template`) creates shortcut components only on a
  fresh install; otherwise Windows Installer rewrites the `.lnk` files on every
  update, which can reset their desktop positions. Guarded custom actions
  remove the shortcuts only on a real uninstall, not while the previous MSI
  product is being replaced during an upgrade.
- Uninstalling removes program files and shortcuts. It does not delete the
  database, user files or preferences.

The current stable installers are also available directly from the latest
release:

- NSIS: `https://github.com/benruub1/Knightmare/releases/latest/download/knightmare-setup.exe`
- MSI: `https://github.com/benruub1/Knightmare/releases/latest/download/knightmare.msi`

These links always resolve to the newest non-prerelease Stable release. Dev
and main branch builds never appear there.

## Linux installation

The Linux CI jobs also produce a Debian package. Install the `.deb` attached
to a Stable or Dev release with the system package manager:

```sh
sudo apt install ./Knightmare_<version>_amd64.deb
```

Stable and Dev use different package identifiers and binary names
(`knightmare` and `knightmare-dev`), so both can be installed side by side.
Linux builds do not participate in the Tauri updater channel; install a newer
`.deb` to upgrade. A main-branch `.deb` is available as a 30-day workflow
artifact rather than a release asset.

## Versioning

- The stable base version is the `version` in `src-tauri/tauri.conf.json`. It
  must also match `package.json` and `src-tauri/Cargo.toml`.
- Dev versions are derived from the stable base:
  `<base>-dev.<GITHUB_RUN_NUMBER>.<GITHUB_RUN_ATTEMPT>`. The suffix is a valid
  SemVer prerelease and increases monotonically for each workflow run.
- Local Dev builds have no CI run number. They use
  `<base>-dev.0.<UTC minute of day>` so a locally installed Dev build always
  compares *below* a published CI build (`run >= 1`) and can still update from
  the Dev release channel.
- Main branch test builds use
  `<base>-main.<GITHUB_RUN_NUMBER>.<GITHUB_RUN_ATTEMPT>`. This is a SemVer
  prerelease of the current stable base, so it sorts below the corresponding
  stable release. The workflow uploads it as a workflow artifact only; it is
  never published to `/releases/latest`.
- WiX does not accept a SemVer prerelease as the MSI `ProductVersion`, so the
  Dev and main builds set `bundle.windows.wix.version` to a numeric version.
  Dev uses `<major>.<minor>.<run>.<attempt>`; main uses
  `<major>.<minor>.<patch>.<run>`. The application version, updater comparison
  and installer filenames still use the SemVer version.
- Production tags are `v<stable SemVer>`, for example `v1.0.1`. The production
  workflow rejects tags with a prerelease suffix and rejects a version that is
  not newer than the latest stable GitHub release.
- `node scripts/set-version.mjs <version>` updates `package.json`,
  `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json` and (for prerelease
  versions) `src-tauri/tauri.dev.conf.json` together.

`pnpm check:distribution` verifies the stable identifier, the Dev identifier
(derived from the stable one), the separate endpoints, public keys and WiX
upgrade codes, the Windows/Linux bundle targets, the updater permissions, and
the version agreement between `package.json`, `Cargo.toml` and the Tauri
config. Run it before every release.

## Local builds

### Prerequisites

- Node.js 24 and pnpm 12.14.0
- Rust stable with the platform's native toolchain
- Linux: the usual Tauri 2 WebKitGTK development packages
- Windows: MSVC build tools and WebView2

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm check:distribution
```

### Dev build

Unsigned local Dev build (no updater `.sig` files):

```sh
pnpm build:dev
```

Signed local Dev build (opt-in; produces updater signatures):

```sh
export TAURI_SIGNING_PRIVATE_KEY_DEV="$HOME/.tauri/knightmare-keys/dev.key"
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD_DEV="$(cat "$HOME/.tauri/knightmare-keys/dev.password")"
node scripts/build-channel.mjs dev --sign
```

`build:dev` detects a key path, reads it, and maps the `_DEV` variables onto
`TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, matching
CI. The private key is never passed on the command line or written to a log.

Updater signatures are emitted for the Windows MSI/NSIS targets used by the
release workflows. A Linux bundle build can finish without `.sig` files even
with `--sign`; that is platform behavior, not a signing failure.
Signing is explicit: `pnpm build:dev` stays unsigned even if a key happens to
be present in the environment. Release signing is performed by the GitHub
Actions workflows. A custom version must keep the numeric
`<major>.<minor>.<patch>-dev.<run>.<attempt>` shape because it is also
converted to the MSI version:

```sh
node scripts/build-channel.mjs dev --version 1.0.0-dev.123.1
```

### Stable build

Unsigned local Stable build (normal installers, no updater signatures):

```sh
pnpm build:stable
```

Signed local Stable build (opt-in):

```sh
export TAURI_SIGNING_PRIVATE_KEY_PROD="$HOME/.tauri/knightmare-keys/stable.key"
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD_PROD="$(cat "$HOME/.tauri/knightmare-keys/stable.password")"
node scripts/build-channel.mjs stable --sign
```

`TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` are also
accepted for Stable. `pnpm build:prod` remains as an alias for
`pnpm build:stable`.

`--sign` is required to enable updater artifacts. Without it the wrapper
disables updater artifacts, so local installers build without any signing
credentials. `--sign` fails with a clear error if no channel key is
available. This keeps signing exclusive to GitHub Actions while still
allowing an explicit local signed build for debugging.

The wrapper temporarily sets the version in all version-bearing files, merges
the channel config, builds with `KNIGHTMARE_CHANNEL=dev|prod`, and restores
the tracked files afterwards. Pass `--no-restore` only in CI or when you
deliberately want the version changes left in the working tree.

> A direct `pnpm tauri build` does not apply the channel overlay. Use the
> `build:dev` / `build:stable` scripts for channel builds.

### Artefacts

Tauri writes bundles under `src-tauri/target/release/bundle/`:

- Windows: `nsis/*-setup.exe` and `msi/*.msi`, with `.sig` files when signed.
  - Stable: `Knightmare_<version>_x64-setup.exe`,
    `Knightmare_<version>_x64_en-US.msi`.
  - Dev: `Knightmare Dev_<version>_x64-setup.exe`,
    `Knightmare Dev_<version>_x64_en-US.msi`.
- Linux: `deb/*.deb` (the CI jobs build this target) and
  `appimage/*.AppImage` when the local platform config includes it.
- The signed update manifest is generated separately by
  `scripts/release-manifest.mjs` in CI. It renames the assets to
  `knightmare-setup.exe` / `knightmare.msi` and
  `knightmare-dev-setup.exe` / `knightmare-dev.msi`.

Linux builds skip the startup updater check on purpose. The published
updater artefacts are Windows-only; a Linux build must not fail startup
because the manifest has no Linux entry.

## CI publishing

The Windows release jobs run on `windows-latest` and use the official Tauri
updater signing flow. Separate Ubuntu jobs build the Linux `.deb` for the same
version. **GitHub Actions is the only release-signing environment.** Local
`pnpm build:stable` / `pnpm build:dev` builds are unsigned unless `--sign` is
passed explicitly.

- Each workflow maps its channel secret onto Tauri's standard
  `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`
  variables only for the build step. The Stable workflow never reads a Dev
  secret and the Dev workflow never reads a Stable secret. The main build
  workflow uses only the Stable secret because its artifacts have the stable
  identity.
- The main build workflow runs on pushes to `main`, the Dev workflow runs only
  on manual `workflow_dispatch`, and the Stable workflow runs on Stable tags.
  None run on `pull_request`, so fork pull requests cannot access the signing
  secrets.
- The private key is never written to the workspace or uploaded. The release
  directory is verified to contain only the installers, their `.sig` files and
  `latest.json` before publishing.
- Signing failure, missing credentials, a wrong-channel key, an invalid
  signature, a cross-channel signature or a tampered artifact all stop the
  workflow before publication.

### Main branch build workflow

`.github/workflows/main-build.yml` runs on every push to `main` and on manual
`workflow_dispatch`.

1. Preflight checks the Stable signing secrets.
2. Runs the same TypeScript, Rust and distribution checks as the release
   workflows.
3. Computes `VERSION=<base>-main.<run>.<attempt>`.
4. Builds and signs the stable application identity with
   `TAURI_SIGNING_PRIVATE_KEY_PROD`.
5. Generates a **test-only** `latest.json` whose URLs point at a
   `main-<version>` tag that is never published, then verifies the MSI and NSIS
   signatures with `scripts/verify-signatures.mjs`.
6. A separate Ubuntu job builds the same main version with
   `--bundles deb`, producing a Linux Debian package without updater
   signatures.
7. Uploads four workflow artifacts, retained for 30 days:
   - `Knightmare-<version>-<sha>-NSIS` (installer and `.sig`);
   - `Knightmare-<version>-<sha>-MSI` (installer and `.sig`);
   - `Knightmare-<version>-<sha>-DEB` (Linux `.deb`);
   - `Knightmare-<version>-<sha>-updater` (`latest.json` and `.sig` files).

The workflow has `contents: read` and no release commands. A main push can
therefore build and sign installers, but it cannot create a release or
overwrite the Stable `latest.json` served by
`https://github.com/<owner>/<repo>/releases/latest/download/latest.json`.
Existing stable installations only see metadata attached to a published,
non-prerelease Stable release.

### Dev workflow

`.github/workflows/dev-release.yml` runs only on manual `workflow_dispatch`.
Pushes to the `dev` branch do not build or publish Dev releases.

1. Preflight checks the Dev signing secrets and the optional releases token.
2. Runs `pnpm typecheck`, `pnpm test`, `pnpm check:distribution`,
   `cargo check --all-targets` and `cargo test`.
3. Computes `VERSION=<base>-dev.<run>.<attempt>`.
4. Builds and signs Knightmare Dev with `TAURI_SIGNING_PRIVATE_KEY_DEV`.
5. Generates `release/latest.json`.
6. Verifies the MSI and NSIS signatures with
   `scripts/verify-signatures.mjs`: the Dev public key must accept them, the
   Stable public key must reject them, a tampered copy must be rejected, and
   the release directory must contain no unexpected files.
7. Publishes a prerelease tagged `dev-<version>` containing the MSI and NSIS
   installers and the manifest, then a Linux job builds the matching `.deb`
   with `--bundles deb` and attaches it to the same prerelease.
8. Creates the rolling `dev` release if needed and uploads the newest
   `latest.json` to it with `--clobber`.

The Dev application endpoint is
`https://github.com/<owner>/<repo>/releases/download/dev/latest.json`.
Because it is a fixed URL, the newest Dev build is always served from the
rolling `dev` release. The versioned prerelease keeps the history and the
installers.

Both channels ship NSIS and MSI on Windows and a `.deb` on Linux. The Dev MSI
uses the numeric `<major>.<minor>.<run>.<attempt>` WiX version derived at build
time while the app version remains a SemVer prerelease.

### Production workflow

`.github/workflows/prod-release.yml` runs on tags matching `v*`.

1. Preflight checks the production signing secrets.
2. Rejects a tag whose commit is not reachable from `main`, so a `dev` commit
   cannot be published as Stable.
3. Rejects tags that are not stable SemVer (`v1.0.1` is accepted,
   `v1.0.1-dev.1` is not).
4. Rejects a tag whose version does not match `package.json`,
   `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json`.
5. Rejects a version that is not newer than the latest stable GitHub release.
6. Runs the same TypeScript, Rust and distribution checks.
7. Builds and signs Knightmare with `TAURI_SIGNING_PRIVATE_KEY_PROD`.
8. Generates `release/latest.json`.
9. Verifies the MSI and NSIS signatures with
   `scripts/verify-signatures.mjs`: the Stable public key must accept them,
   the Dev public key must reject them, a tampered copy must be rejected, and
   the release directory must contain no unexpected files.
10. Publishes the stable release `v<version>` with the installers and
    `latest.json`, and marks it as the latest release.
11. A separate Ubuntu job builds the matching `.deb` with `--bundles deb` and
    attaches it to the same stable release.

The stable endpoint is
`https://github.com/<owner>/<repo>/releases/latest/download/latest.json`.
GitHub's `releases/latest` only resolves to a non-prerelease, non-draft
release, so a Dev prerelease can never become the stable update.

### Repository visibility and `UPDATE_REPO`

The Tauri updater downloads release assets anonymously. GitHub release assets
in a **private** repository are not anonymously readable, so an updater
pointed at a private repository will receive 403/404 responses and the app
will continue startup without updating.

`benruub1/Knightmare` is **public**, so its own release assets are anonymously
readable and no `UPDATE_REPO` override is needed. The release workflows still
warn
(non-blocking) if the release repository is ever private again.

If the source repository must become private in the future, use a public
releases-only repository instead. Create one, for example
`benruub1/Knightmare-releases`, and set the repository variable:

  ```sh
  gh variable set UPDATE_REPO --body benruub1/Knightmare-releases
  ```

  The workflows then use that repository in both the generated manifest URLs
  and the embedded updater endpoints. Publishing to a different repository
  requires a token with `contents: write` there:

  ```sh
  gh secret set RELEASES_TOKEN
  ```

  `RELEASES_TOKEN` is a fine-grained personal access token (or GitHub App
  token) with `Contents: Read and write` on the releases repository.

When using the releases-only option, set `UPDATE_REPO` **before the first
release**. The endpoint is compiled into each build; changing it later only
affects newly built versions. Existing installations keep the old endpoint
and must be updated through that endpoint or reinstalled manually.

## Secrets

Generate separate key pairs outside the repository. Never commit private keys.

```sh
pnpm tauri signer generate -w /secure/path/knightmare-dev.key
pnpm tauri signer generate -w /secure/path/knightmare-prod.key
```

The command prints the public key and prompts for a password. The public key
belongs in the configuration; the private key and password belong in a
password manager and in GitHub Actions secrets.

New Stable and Dev key pairs were generated on 2026-12-06 and are embedded in
the two Tauri configs. The matching private keys are **not** in the repository.
They live under `~/.tauri/knightmare-keys/`; see [`RELEASING.md`](../RELEASING.md)
for the exact files, passwords and fingerprints. All four secrets are
configured on the repository, so CI can sign without a local copy. Keep a
password-manager backup of both key pairs and their passwords: GitHub secrets
are write-only, so a lost private key can only be replaced through the
key-rotation procedure below.

Set the four required GitHub secrets. These are the existing, already
configured names; they are deliberately not renamed. The Stable workflow maps
`TAURI_SIGNING_PRIVATE_KEY_PROD` onto the standard
`TAURI_SIGNING_PRIVATE_KEY` name that Tauri reads, and the Dev workflow does
the same for `TAURI_SIGNING_PRIVATE_KEY_DEV`. The mapping happens only inside
the respective signed build step. The local build scripts perform the same
mapping only when `--sign` is passed explicitly.

If your organisation uses the `STABLE_SIGNING_PRIVATE_KEY` /
`DEV_SIGNING_PRIVATE_KEY` naming convention, treat those as documentation
labels only: the repository's workflows read the `TAURI_SIGNING_*_PROD` and
`TAURI_SIGNING_*_DEV` secrets above. Renaming the GitHub secrets would require
changing both workflows and would not improve isolation.

```sh
gh secret set TAURI_SIGNING_PRIVATE_KEY_DEV \
  < ~/.tauri/knightmare-keys/dev.key
gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD_DEV \
  < ~/.tauri/knightmare-keys/dev.password
gh secret set TAURI_SIGNING_PRIVATE_KEY_PROD \
  < ~/.tauri/knightmare-keys/stable.key
gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD_PROD \
  < ~/.tauri/knightmare-keys/stable.password
```

Verify:

```sh
gh secret list
gh variable list
```

The Dev and production keys must remain different. `pnpm check:distribution`
fails if the embedded public keys or endpoints are identical.

## Identifying a signing key

Every minisign/rsign key pair has an 8-byte key ID. The embedded public keys
print it in their `untrusted comment` line:

| Channel | Embedded public key ID |
| --- | --- |
| Stable | `55A212F1CF4C9648` |
| Dev | `4518C74CBBFF6519` |

These fingerprints are pinned in `scripts/signing-identities.mjs`. The release
verifier and `pnpm check:distribution` fail if a Tauri config no longer matches
them.

The key ID is **not** readable from an rsign/minisign private-key header: rsign
XOR-masks the stored key number until the key is decrypted with its password.
Identify a key from its public key file instead: the `untrusted comment` shows
the ID, and the same 8 bytes appear at bytes 2–10 of the decoded second line.
If only the private key is available, decrypt it, sign a throwaway file with
the Tauri signer, read the key ID from the signature, and discard the
signature. Do this only on a trusted local machine; never print the private
key or password and never run it in CI logs.

The local `C:\Users\benru\.tauri\Knightmare.key` is an **rsign** secret key
whose stored key number is masked; its identity cannot be established without
its password. Its sibling `Knightmare.pub` is a different minisign key
(`990EB27F58A83028`), so the two files are not a matching pair. It is retained
only for history; do not upload it and do not use it to sign a release.

## Key rotation

Existing installations verify updates with the public key embedded in the
**running** build. A new build signed with a new key is rejected by an old
installation.

The pipeline pins one key per channel. `scripts/verify-signatures.mjs` checks
each artifact against the public key embedded in that same build, and
`scripts/signing-identities.mjs` pins the expected fingerprint. A classic
"new public key signed by the old private key" transition build therefore does
not pass the default verification pipeline.

The supported rotation procedure is a hard cutover:

1. Generate the new key pair and keep the old key available for reference.
2. Update the channel Tauri config, `scripts/signing-identities.mjs`, the
   matching GitHub secret, `RELEASING.md` and this document together.
3. Publish the next release signed with the new key.
4. Uninstall and reinstall existing installations; they embed the old public
   key and cannot update in place.

The 2026-12-06 replacement used this hard cutover. If an in-place transition is
ever required, treat it as a one-off, manually reviewed change: temporarily
point the verifier at the old key for the transition build, document the
reason, and restore the pinned identity immediately afterwards. Never weaken
the default verification path permanently. Losing a private key or its
password without a backup also requires a manual reinstall of a build
containing the new public key.

## Startup update flow

The frontend runs `checkForUpdatesOnStartup()` before `redraw()` and before
`engine.init()`:

1. Skip the check outside the Tauri runtime, on non-Windows platforms, and in
   local development bundles produced by `pnpm tauri dev`. A development
   binary has no installer identity to update and its channel manifest may not
   exist yet.
2. Show a small overlay and call the updater with a 5 second check timeout.
3. If no update exists, hide the overlay and continue normal startup.
4. If an update exists, show the new version and offer **Install and restart**
   or **Later**. Updates are never installed without this confirmation.
5. On **Install and restart**, download and install with a 10 minute download
   timeout, showing progress; the installer then restarts the application.
6. On **Later** (or Escape), hide the overlay and continue with the installed
   version. The prompt is shown again on the next launch.
7. Offline, server, signature, download and install errors are caught. The
   error is logged and the installed version starts normally. A missing
   channel manifest (for example before the first Stable release exists) is
   recorded as an informational "no update available" event, not an error.

A failed install cannot create an endless restart loop. Before downloading,
the updater records the attempted version and timestamp in
`localStorage["knightmare.update.lastAttempt"]`. The same version is skipped
for 10 minutes on the next launch. After the window expires it is retried.

Diagnostics are appended to `localStorage["knightmare.update.log"]` (the last
20 entries) and also written to the webview console. In a development build
the console is available through the usual webview devtools. In a packaged
build, the local-storage entry is the durable record.

## Windows update testing

Windows behaviour must be verified on real Windows hardware or Windows CI;
a Linux build cannot prove it.

### Basic update (Dev channel)

The Stable channel has no `latest.json` until the first stable release is
published, so use **Knightmare Dev** to test the update pipeline before then.
`pnpm tauri dev` is a local development binary; it intentionally skips the
updater and cannot install updates.

1. Install an older signed Knightmare Dev build.
2. Publish a newer build with the Dev workflow.
3. Launch the application.
4. Confirm the update prompt appears with **Install and restart** and
   **Later**. Choose **Install and restart**.
5. Confirm the download progress completes, the passive installer runs, and
   the application restarts at the new version.
6. Confirm the Analysis pawn in the top navigation now matches the current
   artwork (large head, thin collar, wide stepped base). This is the visual
   marker that the new frontend bundle actually loaded.
7. Confirm the database still opens and the library is intact.

### Postpone

1. With an update available, launch the application and choose **Later**.
2. Confirm the app starts normally at the old version and no download starts.
3. Relaunch and confirm the prompt appears again.

### Failure handling

- **Offline:** disconnect the network and launch. The app must start normally
  after the check timeout.
- **Missing manifest:** temporarily point a test build at a URL that returns
  404. The app must start normally.
- **Bad signature:** publish a test manifest whose signature does not match
  the asset. The app must reject the update and start normally.
- **Interrupted download:** disconnect during the download. The app must
  recover on the next launch and retry after the retry window.
- **No update:** launch the current version. The app must start without
  waiting for a download.

### Simultaneous execution

1. Install both `Knightmare` and `Knightmare Dev`.
2. Launch both.
3. Confirm two windows, two processes and two independent databases.
4. Save a position in one application and confirm it does not appear in the
   other.
5. Change a preference in one application and confirm the other is unchanged.
6. Trigger a Dev update and confirm the stable application does not update.

### Data-directory verification

| Platform | Stable database | Dev database |
| --- | --- | --- |
| Windows | `%LOCALAPPDATA%\com.github.benruub1.knightmare\chess.db` | `%LOCALAPPDATA%\com.github.benruub1.knightmare.dev\chess.db` |
| Linux | `~/.local/share/com.github.benruub1.knightmare/chess.db` | `~/.local/share/com.github.benruub1.knightmare.dev/chess.db` |
| macOS | `~/Library/Application Support/com.github.benruub1.knightmare/chess.db` | `~/Library/Application Support/com.github.benruub1.knightmare.dev/chess.db` |

On Windows the previous build stored the database under
`%APPDATA%\com.github.benruub1.knightmare\chess.db`. On first launch the
application copies that file into `%LOCALAPPDATA%` with SQLite's online backup
API, writes a temporary file in the destination and atomically renames it. The
old file is never modified or deleted. If the local directory already has a
`chess.db`, the old file is ignored, so an existing local database is never
overwritten. A `.legacy-db-imported` marker records a completed import; deleting
the current database afterwards does not re-import the old one. An interrupted
import leaves only the temporary file, which the next launch replaces.

Take a hash of the stable database before and after installing or updating
Dev; it must not change. The stable database must never be copied or migrated
into the Dev directory.

## Troubleshooting

### The app starts but never finds an update

- Check that the release manifest URL is reachable without authentication:

  ```sh
  curl -L https://github.com/<owner>/<repo>/releases/latest/download/latest.json
  curl -L https://github.com/<owner>/<repo>/releases/download/dev/latest.json
  ```

- A 404 on the Stable URL before the first stable release is expected. The
  startup log records it as "no update manifest is published for this channel
  yet", not as a failure. Test the update pipeline with Knightmare Dev.
- `pnpm tauri dev` skips the updater by design; use an installed build to test
  updates.
- Confirm the repository is public, or that `UPDATE_REPO` points at a public
  releases repository.
- Confirm the manifest `version` is greater than the running version. SemVer
  prereleases sort below the corresponding stable version, and a local Dev
  build uses `-dev.0.<minute>` so published CI builds remain newer.
- Confirm the manifest has an entry for the installed bundle type:
  `windows-x86_64-nsis` for NSIS, `windows-x86_64-msi` for MSI, and the
  `windows-x86_64` fallback.
- Confirm the asset URL in the manifest returns the installer, not an HTML
  login page.

### "Signature verification failed"

- The asset was signed with a different key than the public key embedded in
  the running application.
- The password secret is wrong or the private key secret contains extra
  whitespace.
- `latest.json` points at an old asset, or the `.sig` file does not match the
  installer. Regenerate both from the same build.
- A key rotation was attempted without a transition build.

### The installer runs but the app does not restart

- Check Windows installer logs and antivirus/EDR quarantine.
- Confirm `plugins.updater.windows.installMode` is `passive`.
- The updater exits the application after launching the installer. If the
  installer is blocked, relaunch manually; the retry guard prevents an
  immediate loop.

### The app keeps trying the same update

The guard expires after 10 minutes. If you need to retry immediately in a
development build, clear `localStorage["knightmare.update.lastAttempt"]` in
the webview devtools. Do not delete the database to clear an update guard.

### A Dev build was published as Stable

- The production workflow rejects tags that are not stable SemVer and tags
  whose commit is not reachable from `main`. If a release still looks wrong,
  delete the release and tag, then publish a corrected higher version; never
  reuse the tag.
- Check the release's assets: a Stable release must not contain
  `knightmare-dev-*` assets, and its `latest.json` must use the Stable URLs.
- Check the installed app's identifier: Stable is
  `com.github.benruub1.knightmare`; Dev adds `.dev`.

### Installing Dev replaced Stable (or vice versa)

This must not happen. Verify that the installed product names differ
(`Knightmare` vs `Knightmare Dev`), that the WiX upgrade codes in
`tauri.conf.json` and `tauri.dev.conf.json` are the fixed, distinct values,
and that `pnpm check:distribution` passes. Reinstall the affected app if an
old build with the wrong identity was installed.

### A bad release was published

- For Dev, replace `latest.json` on the rolling `dev` release with a manifest
  for a known-good build (`gh release upload dev latest.json --clobber`), or
  delete the bad versioned prerelease.
- For stable, you cannot "unpublish" an update that users already installed.
  Publish a higher version with a fix. GitHub may cache release assets for a
  short time; a new tag avoids the cache.
- Never reuse a version number for different bits.

## Rollback and recovery

- The updater only moves forward. Rolling back requires a manual reinstall of
  an older installer, and database migrations may not be backward compatible.
  Back up `chess.db` before manual rollback.
- If an update fails, the installed version continues to work. Fix the
  manifest or publish a new build; the retry window prevents a tight loop.
- If the stable channel is broken, keep the stable endpoint untouched and
  publish a corrected higher version. Do not point the stable endpoint at a
  Dev prerelease.
- If the signing key is lost, existing installations cannot verify new
  updates. Recover by shipping a manual installer whose embedded public key
  matches the new private key.

## Not verified from Linux

The following require Windows CI and real Windows hardware:

- NSIS and MSI installer behaviour for both channels, including upgrade,
  passive install, restart and side-by-side installation.
- WebView2 update prompt and progress rendering.
- Signature verification and download progress in the packaged Windows app.
- The two MSI upgrade codes producing independent upgrades.
- Simultaneous stable/Dev installation and Start Menu shortcuts.
- Data-directory separation under `%LOCALAPPDATA%`.
- First-launch import of a database from the old `%APPDATA%` location,
  including an interrupted import and a pre-existing local database.

Linux builds verify the frontend bundle, the channel define, the Dev overlay,
the binary/package names and the embedded identifier/endpoint/public key. They
do not verify Windows runtime behaviour.
