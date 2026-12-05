# Distribution channels

Knightmare ships as two independent, simultaneously installable desktop
applications:

| | Knightmare (stable) | Knightmare Dev |
| --- | --- | --- |
| Identifier | `com.github.benruub1.knightmare` | `com.knightmare.dev` |
| Product name | `Knightmare` | `Knightmare Dev` |
| Executable | `knightmare` / `knightmare.exe` | `knightmare-dev` / `knightmare-dev.exe` |
| Tauri config | `src-tauri/tauri.conf.json` | base + `src-tauri/tauri.dev.conf.json` |
| Update endpoint | `/releases/latest/download/latest.json` | `/releases/download/dev/latest.json` |
| Signing key | `TAURI_SIGNING_PRIVATE_KEY_PROD` | `TAURI_SIGNING_PRIVATE_KEY_DEV` |
| Version shape | `1.2.3` | `1.2.3-dev.<run>.<attempt>` |
| Data directory | `<app data>/com.github.benruub1.knightmare` | `<app data>/com.knightmare.dev` |

The stable application keeps its production identifier, product name, data
directory and versioning. The Dev application uses a different identifier,
binary name, data directory, updater endpoint and signing key, so neither
application can read or overwrite the other's database, preferences, webview
storage or update channel.

## Isolation guarantees

- **Database:** both applications call `app_data_dir()`, which Tauri scopes to
  the bundle identifier. The stable database is never copied, migrated or
  opened by the Dev application.
- **Preferences:** the frontend stores preferences in the webview's
  `localStorage`, which is also scoped to the identifier.
- **Engine settings:** engine profiles live in the per-application database.
  The optional `KNIGHTMARE_STOCKFISH` environment variable is an explicit
  process-level override and is not application state.
- **Updater:** each application embeds its own endpoint and public key. A Dev
  manifest is never served by the stable endpoint, and a stable release is
  never published as a Dev update.
- **Installers:** the Windows installer product names and shortcuts differ;
  the Linux package and binary are `knightmare-dev`. Both applications can be
  installed and launched at the same time.

## Versioning

- The stable base version is the `version` in `src-tauri/tauri.conf.json`. It
  must also match `package.json` and `src-tauri/Cargo.toml`.
- Dev versions are derived from the stable base:
  `<base>-dev.<GITHUB_RUN_NUMBER>.<GITHUB_RUN_ATTEMPT>`. The suffix is a valid
  SemVer prerelease and increases monotonically for each workflow run.
- Production tags are `v<stable SemVer>`, for example `v1.0.1`. The production
  workflow rejects tags with a prerelease suffix and rejects a version that is
  not newer than the latest stable GitHub release.
- `node scripts/set-version.mjs <version>` updates `package.json`,
  `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json` and (for prerelease
  versions) `src-tauri/tauri.dev.conf.json` together.

`pnpm check:distribution` verifies the stable identifier, the Dev identifier,
the separate endpoints and public keys, the updater permissions, and the
version agreement between `package.json`, `Cargo.toml` and the Tauri config.
Run it before every release.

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
node scripts/build-channel.mjs dev --version 1.0.0-dev.local.1
```

Signed local Dev build (produces updater signatures):

```sh
export TAURI_SIGNING_PRIVATE_KEY=/secure/path/dev.key
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD='...'
node scripts/build-channel.mjs dev --version 1.0.0-dev.local.1 --sign
```

The script temporarily sets the version in all version-bearing files, merges
`src-tauri/tauri.dev.conf.json`, builds with `KNIGHTMARE_CHANNEL=dev`, and
restores the tracked files afterwards. Pass `--no-restore` only in CI or when
you deliberately want the version changes left in the working tree.

### Production build

Unsigned local production build (normal installers, no updater signatures):

```sh
node scripts/build-channel.mjs prod
```

Signed local production build:

```sh
export TAURI_SIGNING_PRIVATE_KEY=/secure/path/prod.key
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD='...'
node scripts/build-channel.mjs prod --version 1.0.1 --sign
```

`pnpm build:dev` and `pnpm build:prod` are convenience aliases for the
unsigned forms.

> `src-tauri/tauri.conf.json` sets `createUpdaterArtifacts: true` so a
> configured production build always produces signed updater artifacts. A
> direct `pnpm tauri build` without a signing key therefore fails with
> "A public key has been found, but no private key". Use `build:prod` for
> unsigned local installers, or set the signing key environment variables.

### Artefacts

Tauri writes bundles under `src-tauri/target/release/bundle/`:

- Windows: `nsis/*-setup.exe` and, for stable builds, `msi/*.msi`, with
  `.sig` files when signed.
- Linux: `deb/*.deb` and `appimage/*.AppImage`.
- The signed update manifest is generated separately by
  `scripts/release-manifest.mjs` in CI.

Linux builds skip the startup updater check on purpose. The published
updater artefacts are Windows-only; a Linux build must not fail startup
because the manifest has no Linux entry.

## CI publishing

Both workflows run on `windows-latest` and use the official Tauri updater
signing flow.

### Dev workflow

`.github/workflows/dev-release.yml` runs on every push to the `dev` branch
and on manual `workflow_dispatch`.

1. Preflight checks the Dev signing secrets and the optional releases token.
2. Runs `pnpm typecheck`, `pnpm test`, `pnpm check:distribution`,
   `cargo check --all-targets` and `cargo test`.
3. Computes `VERSION=<base>-dev.<run>.<attempt>`.
4. Builds and signs Knightmare Dev with `TAURI_SIGNING_PRIVATE_KEY_DEV`.
5. Generates `release/latest.json`.
6. Publishes a prerelease tagged `dev-<version>` containing the NSIS
   installer and the manifest.
7. Creates the rolling `dev` release if needed and uploads the newest
   `latest.json` to it with `--clobber`.

The Dev application endpoint is
`https://github.com/<owner>/<repo>/releases/download/dev/latest.json`.
Because it is a fixed URL, the newest Dev build is always served from the
rolling `dev` release. The versioned prerelease keeps the history and the
installer.

Dev ships NSIS only. WiX/MSI rejects non-numeric prerelease identifiers such
as `dev`, so the Dev version format cannot be used for an MSI bundle. The
stable channel ships both NSIS and MSI.

### Production workflow

`.github/workflows/prod-release.yml` runs on tags matching `v*`.

1. Preflight checks the production signing secrets.
2. Rejects tags that are not stable SemVer (`v1.0.1` is accepted,
   `v1.0.1-dev.1` is not).
3. Rejects a version that is not newer than the latest stable GitHub release.
4. Runs the same TypeScript, Rust and distribution checks.
5. Builds and signs Knightmare with `TAURI_SIGNING_PRIVATE_KEY_PROD`.
6. Generates `release/latest.json`.
7. Publishes the stable release `v<version>` with the installers and
   `latest.json`.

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
readable and no `UPDATE_REPO` override is needed. Both workflows still warn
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

The public keys currently embedded in the repository were generated for this
setup. The matching private keys are **not** in the repository. All four
secrets are already configured on the repository, so CI can sign without a
local copy. Keep a local backup of both key pairs and their passwords in a
password manager anyway: GitHub secrets are write-only, so a lost private key
can only be replaced through the key-rotation procedure below.

Set the four required secrets:

```sh
gh secret set TAURI_SIGNING_PRIVATE_KEY_DEV < /secure/path/knightmare-dev.key
gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD_DEV < /secure/path/knightmare-dev.password
gh secret set TAURI_SIGNING_PRIVATE_KEY_PROD < /secure/path/knightmare-prod.key
gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD_PROD < /secure/path/knightmare-prod.password
```

Verify:

```sh
gh secret list
gh variable list
```

The Dev and production keys must remain different. `pnpm check:distribution`
fails if the embedded public keys or endpoints are identical.

## Key rotation

Existing installations verify updates with the public key embedded in the
**running** build. A new build signed with a new key is rejected by an old
installation, so rotation needs a transition release:

1. Generate the new key pair and keep the old key available.
2. Publish a transition build that is signed with the **old** key but embeds
   the **new** public key in its configuration.
3. Install that transition build on the test machines.
4. Switch the CI secret to the new private key and publish the next release
   signed with the new key. The transition build trusts it.
5. Keep the old key until you are sure every supported installation has
   passed through the transition.

For the Dev channel, a manual reinstall is usually acceptable if a rotation
goes wrong. For the stable channel, always test the transition on a Windows
machine first. Losing a private key or its password means existing
installations cannot verify new updates; recovery is a manual reinstall of a
build containing the new public key.

## Startup update flow

The frontend runs `checkForUpdatesOnStartup()` before `redraw()` and before
`engine.init()`:

1. Skip the check outside the Tauri runtime, and on non-Windows platforms.
2. Show a small overlay and call the updater with a 5 second check timeout.
3. If no update exists, hide the overlay and continue normal startup.
4. If an update exists, download and install it with a 10 minute download
   timeout, showing progress.
5. On Windows the installer exits the application and restarts it. On other
   platforms the app would relaunch explicitly; those platforms are not part
   of the published update channel.
6. Offline, server, signature, download and install errors are caught. The
   error is logged and the installed version starts normally.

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

### Basic update

1. Install an older signed build, for example stable `1.0.0`.
2. Publish a newer build through the relevant workflow.
3. Launch the application.
4. Confirm the update overlay appears, the download completes, the passive
   installer runs, and the application restarts at the new version.
5. Confirm the database still opens and the library is intact.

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
| Windows | `%APPDATA%\com.github.benruub1.knightmare\chess.db` | `%APPDATA%\com.knightmare.dev\chess.db` |
| Linux | `~/.local/share/com.github.benruub1.knightmare/chess.db` | `~/.local/share/com.knightmare.dev/chess.db` |
| macOS | `~/Library/Application Support/com.github.benruub1.knightmare/chess.db` | `~/Library/Application Support/com.knightmare.dev/chess.db` |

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

- Confirm the repository is public, or that `UPDATE_REPO` points at a public
  releases repository.
- Confirm the manifest `version` is greater than the running version. SemVer
  prereleases sort below the corresponding stable version.
- Confirm the manifest has an entry for the installed bundle type:
  `windows-x86_64-nsis` for NSIS, `windows-x86_64-msi` for stable MSI, and
  the `windows-x86_64` fallback.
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

- NSIS (both channels) and MSI (stable) installer behaviour, including
  passive install and restart.
- WebView2 update overlay rendering.
- Signature verification and download progress in the packaged Windows app.
- Simultaneous stable/Dev installation and start-menu shortcuts.
- Data-directory separation under `%APPDATA%`.

Linux builds verify the frontend bundle, the channel define, the Dev overlay,
the binary/package names and the embedded identifier/endpoint/public key. They
do not verify Windows runtime behaviour.
