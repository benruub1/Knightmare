# Releasing Knightmare

This is the operational guide for signing and publishing Knightmare Stable and
Knightmare Dev. For the full channel design and Windows testing checklist, see
[`docs/distribution.md`](docs/distribution.md).

## Signing architecture

GitHub Actions is the **only release-signing environment**.

- `pnpm build:stable` and `pnpm build:dev` produce unsigned local installers.
  Local development never needs a private key or password.
- The release workflows pass `--sign` to `scripts/build-channel.mjs` and map
  the channel secret onto Tauri's standard `TAURI_SIGNING_PRIVATE_KEY` and
  `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` variables for that build step only.
- The Stable workflow reads only the Stable secrets; the Dev workflow reads
  only the Dev secrets. The main build workflow uses only the Stable secrets
  (it builds the stable application identity) and never publishes a release.
  The verifier rejects a build signed by the other channel's key.
- The workflows do not run on `pull_request`, so fork pull requests cannot
  access signing secrets. The main build workflow runs on pushes to `main`, the
  Dev workflow runs only on manual `workflow_dispatch`, and the Stable workflow
  runs on Stable version tags.
- Private keys are never written to the workspace, committed, or uploaded as
  release assets. The verifier fails if the release directory contains
  anything other than the two installers, their `.sig` files and
  `latest.json`.

Tauri updater signing is **minisign**. It is not Windows Authenticode signing;
see [Updater signatures vs Authenticode](#updater-signatures-vs-authenticode).

## Required GitHub Secrets

The repository uses these existing secrets. They are deliberately **not**
renamed, because the current Dev pipeline was verified with them:

| Channel | Secret | Purpose |
| --- | --- | --- |
| Stable | `TAURI_SIGNING_PRIVATE_KEY_PROD` | Stable minisign private key |
| Stable | `TAURI_SIGNING_PRIVATE_KEY_PASSWORD_PROD` | Stable key password |
| Dev | `TAURI_SIGNING_PRIVATE_KEY_DEV` | Dev minisign private key |
| Dev | `TAURI_SIGNING_PRIVATE_KEY_PASSWORD_DEV` | Dev key password |

The Stable workflow passes `TAURI_SIGNING_PRIVATE_KEY_PROD` to the build step
as `TAURI_SIGNING_PRIVATE_KEY`; the Dev workflow does the same with
`TAURI_SIGNING_PRIVATE_KEY_DEV`. The main build workflow also uses the Stable
key because its installers carry the stable application identity. The
passwords are passed as `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. This happens only
in the signed build step, so a workflow never sees the other channel's key.

The names `STABLE_SIGNING_PRIVATE_KEY` / `DEV_SIGNING_PRIVATE_KEY` are not used
by this repository. If you prefer those labels, treat them as documentation
aliases; do not create duplicate secrets unless you also update both
workflows.

Check the configured names (values are write-only and cannot be read):

```sh
gh secret list
```

Required repository visibility: the Tauri updater downloads release assets
anonymously, so `benruub1/Knightmare` must stay public (or `UPDATE_REPO` must
point at a public releases repository). See `docs/distribution.md`.

## Signature verification before publication

The release workflows run this after generating `release/latest.json` and before
publishing. The main build workflow runs it against its test-only manifest:

```sh
node scripts/verify-signatures.mjs \
  --channel dev \
  --version "$VERSION" \
  --release-dir release
```

Use `--channel prod` for Stable. The verifier:

1. Reads the channel's embedded public key from the Tauri config.
2. Requires `windows-x86_64-nsis`, `windows-x86_64-msi` and the
   `windows-x86_64` fallback in the manifest.
3. Checks that each entry points at the channel's own asset
   (`knightmare-dev-*` for Dev, `knightmare-*` for Stable).
4. Verifies the minisign artifact signature and the trusted-comment
   signature against the channel public key.
5. Confirms the `.sig` file matches the signature in `latest.json`.
6. Confirms the **other** channel's public key rejects the signature.
7. Flips a byte in a copy of each installer and confirms the signature is
   rejected.
8. Fails if the release directory contains an unexpected file.

Any failure stops the workflow before the release is created or updated.

## Main branch test builds

`.github/workflows/main-build.yml` runs on every push to `main` and on manual
dispatch. It builds the stable application identity, produces NSIS and MSI
installers, and signs the updater artifacts with the Stable key.

- The application version is
  `<stable base>-main.<GITHUB_RUN_NUMBER>.<GITHUB_RUN_ATTEMPT>`, for example
  `1.1.1-main.42.1`. It is a SemVer prerelease, so it sorts below the current
  stable version and can never be served as a Stable update.
- The workflow uploads separate NSIS, MSI and updater artifacts, retained for
  30 days. Artifact names include the version, short commit SHA and installer
  type.
- It generates a test `latest.json` whose URLs point at a `main-<version>` tag
  that is never published. The manifest and signatures are verified, but the
  workflow has `contents: read` and contains no `gh release` command. Ordinary
  main pushes therefore cannot create a release or overwrite the Stable
  `latest.json` at `/releases/latest/download/latest.json`.
- The main build artifact is not an automatic update channel. Installing one
  manually is useful for testing signatures and installer behaviour; existing
  stable installations continue to follow only published Stable releases.

## Stable release procedure

Stable releases are tag-driven and must be reachable from `main`.

1. Merge the approved changes into `main`. Do not merge `dev` automatically.
2. Update the version in `package.json`, `src-tauri/Cargo.toml` and
   `src-tauri/tauri.conf.json` (use `node scripts/set-version.mjs <version>`).
3. Run the local checks:
   ```sh
   pnpm check:distribution
   pnpm typecheck
   pnpm test
   cargo check --manifest-path src-tauri/Cargo.toml --all-targets
   cargo test --manifest-path src-tauri/Cargo.toml
   ```
4. Commit and push `main`. This triggers the Main branch test build and produces
   downloadable installers without publishing a release.
5. Create and push an annotated tag `v<version>` on a commit reachable from
   `main`:
   ```sh
   git tag -a v1.0.1 -m "Knightmare 1.0.1"
   git push origin v1.0.1
   ```
6. The production workflow rejects tags that are not stable SemVer, are not
   reachable from `main`, do not match the versions in `package.json`,
   `src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json`, or are not newer than
   the latest stable release. It builds, signs with the Stable key, verifies
   the signatures, and publishes a non-prerelease with `latest.json`.

Never reuse or move a published tag.

## Dev release procedure

Dev releases are manual and prerelease-only. Pushes to `dev` do not build or
publish releases.

1. Run the Dev workflow manually with `workflow_dispatch`, for example:
   ```sh
   gh workflow run dev-release.yml --ref dev
   ```
2. The workflow computes `<base>-dev.<GITHUB_RUN_NUMBER>.<GITHUB_RUN_ATTEMPT>`,
   builds MSI and NSIS, signs with the Dev key, verifies the signatures, and
   publishes a prerelease tagged `dev-<version>`.
3. It updates the rolling `dev` release's `latest.json`, which is the Dev
   updater endpoint:
   `https://github.com/benruub1/Knightmare/releases/download/dev/latest.json`.

Dev releases never touch the Stable `latest.json` and never use the Stable
key.

## Local unsigned builds

```sh
pnpm install
pnpm build:stable   # unsigned Stable MSI + NSIS
pnpm build:dev      # unsigned Dev MSI + NSIS
pnpm build:main     # unsigned main-test MSI + NSIS
```

No signing key or password is required. The artifacts are under
`src-tauri/target/release/bundle/`. They are for local testing only and are not
updater-signed.

To opt into a local signed build for debugging, pass `--sign` and provide the
channel key:

```sh
export TAURI_SIGNING_PRIVATE_KEY_DEV="$HOME/.tauri/knightmare-keys/dev.key"
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD_DEV="$(cat "$HOME/.tauri/knightmare-keys/dev.password")"
node scripts/build-channel.mjs dev --sign
```

The script detects that the key value is a file path, reads it, and passes its
content as `TAURI_SIGNING_PRIVATE_KEY` — the same variable CI uses. A value
that is already key content is passed through unchanged. It never prints the
key or password. Updater signatures are emitted for the Windows MSI/NSIS
targets; a Linux build can finish without `.sig` files even with `--sign`.
Release signing still belongs in CI; do not upload locally signed artifacts as
a release unless you have deliberately verified them with
`scripts/verify-signatures.mjs`.

## Current signing keys

Both channels use independent, password-protected key pairs generated on
2026-12-06. They live outside the repository:

| Channel | Private key | Public key | Password file | Public key ID |
| --- | --- | --- | --- | --- |
| Stable | `~/.tauri/knightmare-keys/stable.key` | `~/.tauri/knightmare-keys/stable.key.pub` | `~/.tauri/knightmare-keys/stable.password` | `55A212F1CF4C9648` |
| Dev | `~/.tauri/knightmare-keys/dev.key` | `~/.tauri/knightmare-keys/dev.key.pub` | `~/.tauri/knightmare-keys/dev.password` | `4518C74CBBFF6519` |

The paths above are in the Linux/WSL home used to generate the keys. From
Windows they are reachable through
`\\wsl.localhost\<distro>\home\benru\.tauri\knightmare-keys`; copy them into
your password manager rather than into the repository.

The fingerprints are pinned in `scripts/signing-identities.mjs`. Both the
distribution check and the release verifier fail if a Tauri config no longer
matches them, so a key rotation must update the configs, that file, the
matching GitHub secret, and this document together.

The old `C:\Users\benru\.tauri\Knightmare.key` and `Knightmare.pub` were left in
place, untouched. They are not used by either channel.

## Identifying which key belongs to each channel

The embedded public keys have these key IDs (shown in their minisign
`untrusted comment`):

| Channel | Key ID |
| --- | --- |
| Stable | `55A212F1CF4C9648` |
| Dev | `4518C74CBBFF6519` |

The key ID is **not** readable from an rsign/minisign private-key header:
rsign XOR-masks the stored key number until the key is decrypted with its
password. Identify a key in one of these ways:

- Prefer the public key file. Its `untrusted comment` line shows the key ID:
  `stable.key.pub` is `55A212F1CF4C9648` and `dev.key.pub` is
  `4518C74CBBFF6519`.
- If only the private key is available, decrypt it and sign a throwaway file
  with `pnpm tauri signer sign`, then read the key ID from the signature. Never
  print the private key or password and never run this in CI logs.

The legacy `C:\Users\benru\.tauri\Knightmare.key` is an rsign key whose stored
key number is masked; its identity cannot be established without its password.
Its sibling `Knightmare.pub` is a different minisign key
(`990EB27F58A83028`), so the two files are not a matching pair. It is retained
only for history and is not used to sign releases.

## Private key backup and recovery

- Back up all three files per channel (private key, public key, password
  file; six files total) to a password manager. Do not rely on this machine as
  the only copy.
- The public key file can also be reconstructed from the Tauri config; the
  private key and password cannot.
- GitHub secrets are write-only. You cannot download a secret to recover a
  lost key, so the password-manager backup is the recovery source.
- Restore a backup by copying the files back with owner-only permissions
  (`chmod 600` for the private key and password, `chmod 644` for the public
  key) and re-uploading the secrets:

  ```sh
  gh secret set TAURI_SIGNING_PRIVATE_KEY_PROD \
    < ~/.tauri/knightmare-keys/stable.key
  gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD_PROD \
    < ~/.tauri/knightmare-keys/stable.password
  gh secret set TAURI_SIGNING_PRIVATE_KEY_DEV \
    < ~/.tauri/knightmare-keys/dev.key
  gh secret set TAURI_SIGNING_PRIVATE_KEY_PASSWORD_DEV \
    < ~/.tauri/knightmare-keys/dev.password
  ```

  `gh secret set` reads the value from stdin, so the key and password never
  appear in the command line, shell history or CI logs.
- If a private key is lost and no backup exists, that channel cannot sign
  updates that existing installations will accept. Generate a new pair,
  update the config and `scripts/signing-identities.mjs`, upload the new
  secret, and publish a transition build signed with the still-available old
  key that embeds the new public key. If the old key is also gone, every
  installation must be reinstalled manually.

## Key rotation and transition releases

Existing installations verify updates with the public key embedded in the
**running** build. A build signed with a new key is rejected by an old
installation.

This repository pins exactly one key per channel: the release verifier checks
each artifact against the public key embedded in that same build, so a classic
"new public key signed by the old private key" transition build does not pass
the default pipeline. The supported rotation procedure is therefore:

1. Generate the new key pair and keep the old key available for reference.
2. Update the channel Tauri config, `scripts/signing-identities.mjs`, the
   matching GitHub secret, `RELEASING.md` and `docs/distribution.md` together.
3. Publish the next release signed with the new key.
4. Existing installations that still embed the old public key must be
   uninstalled and reinstalled manually. There is no in-place update path.

The 2026-12-06 replacement followed this hard-cutover procedure; reinstall was
explicitly accepted. If an in-place transition is ever required, treat it as a
one-off, manually reviewed change: temporarily point the verifier at the old
key for the transition build, document why, and restore the pinned identity
immediately afterwards. Do not weaken the default verification path
permanently.

## Updater signatures vs Authenticode

- **Tauri updater signature (minisign):** protects the update artifact that
  the app downloads. The app verifies it with the public key embedded in the
  running build. This is what `scripts/verify-signatures.mjs` checks.
- **Windows Authenticode:** signs the `.exe`/`.msi` with a Windows code-signing
  certificate so Windows SmartScreen and enterprise policy trust the
  publisher. It is configured separately under
  `bundle.windows.certificateThumbprint` / `signCommand` and is not part of the
  updater key pair.

A release can have a valid updater signature and no Authenticode signature, or
vice versa. Do not treat one as proof of the other.

## Safeguards and recovery

- A Dev build cannot be published as Stable: the Stable workflow requires a
  stable SemVer tag reachable from `main` and only reads the Stable secrets.
- A Stable build cannot be published as Dev: the Dev workflow only runs on
  manual `workflow_dispatch` and only reads the Dev secrets.
- A wrong-channel signature fails verification and stops publication.
- A tampered artifact fails verification and stops publication.
- Builds installed before the 2026-12-06 key replacement embed the previous
  public keys. They reject new updates and must be uninstalled and reinstalled.
- A Dev build installed from before the identifier change
  (`com.knightmare.dev`) will not upgrade in place to the new
  `com.github.benruub1.knightmare.dev` identity. Uninstall the old Dev app
  manually if it is present.

See `docs/distribution.md` for rollback, Windows testing and troubleshooting.
