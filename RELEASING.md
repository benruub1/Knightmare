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
  only the Dev secrets. The verifier rejects a build signed by the other
  channel's key.
- The workflows do not run on `pull_request`, so fork pull requests cannot
  access signing secrets. They run on pushes to this repository (`dev`) and on
  Stable version tags.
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
`TAURI_SIGNING_PRIVATE_KEY_DEV`. The passwords are passed as
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. This happens only in the signed build
step, so a workflow never sees the other channel's key.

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

Both workflows run this after generating `release/latest.json` and before
publishing:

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
4. Commit and push `main`.
5. Create and push an annotated tag `v<version>` on a commit reachable from
   `main`:
   ```sh
   git tag -a v1.0.1 -m "Knightmare 1.0.1"
   git push origin v1.0.1
   ```
6. The production workflow rejects tags that are not stable SemVer, are not
   reachable from `main`, or are not newer than the latest stable release. It
   builds, signs with the Stable key, verifies the signatures, and publishes a
   non-prerelease with `latest.json`.

Never reuse or move a published tag.

## Dev release procedure

Dev releases are automatic and prerelease-only.

1. Push to `dev` (or run the Dev workflow manually with `workflow_dispatch`).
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
```

No signing key or password is required. The artifacts are under
`src-tauri/target/release/bundle/`. They are for local testing only and are not
updater-signed.

To opt into a local signed build for debugging, pass `--sign` and provide the
channel key:

```sh
export TAURI_SIGNING_PRIVATE_KEY_DEV=/secure/path/dev.key
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD_DEV='...'
node scripts/build-channel.mjs dev --sign
```

The script maps the `_DEV` / `_PROD` variable onto Tauri's standard name. It
never prints the key or password. Release signing still belongs in CI; do not
upload locally signed artifacts as a release unless you have deliberately
verified them with `scripts/verify-signatures.mjs`.

## Identifying which key belongs to each channel

The embedded public keys have these key IDs (shown in their minisign
`untrusted comment`):

| Channel | Key ID |
| --- | --- |
| Stable | `7D8D79184AD3756B` |
| Dev | `5D54BE09EECB484F` |

To identify a private key without decrypting it, read the key ID from the
non-secret header:

- Tauri v2 / minisign secret key: bytes 4–12 of the base64-decoded second
  line.
- Tauri v1 / rsign secret key: bytes 54–62 of the base64-decoded second line.

Compare the result with the table above. Do not print the private key or
password.

The local `C:\Users\benru\.tauri\Knightmare.key` is an rsign key with key ID
`E21D0BA02379A82A`. It matches **neither** channel. Its sibling
`Knightmare.pub` is a different minisign key (`990EB27F58A83028`), so the two
files are not a pair. Do not upload that key, do not use it to sign a release,
and do not replace either embedded public key because of it.

If the header is inconclusive, sign a throwaway file locally with
`pnpm tauri signer sign`, inspect the key ID in the signature, then discard the
signature. Never do this in CI logs.

## Private key backup and recovery

- Keep both private keys and passwords in a password manager, outside the
  repository and outside GitHub.
- GitHub secrets are write-only. Once a key is lost locally, the GitHub secret
  is the only remaining copy.
- The embedded public keys must not be changed unless you are performing a
  deliberate rotation with a transition release.
- If a private key is lost and no backup exists, existing installations cannot
  verify new updates until they pass through a build containing a new public
  key. Plan a manual reinstall/transition; do not silently replace the key.

## Key rotation and transition releases

Existing installations verify updates with the public key embedded in the
**running** build. A build signed with a new key is rejected by an old
installation, so rotation requires a transition:

1. Generate the new key pair and keep the old key available.
2. Publish a transition build signed with the **old** key that embeds the
   **new** public key.
3. Install the transition build on test machines.
4. Switch the CI secret to the new private key and publish the next release
   signed with the new key.
5. Keep the old key until every supported installation has passed through the
   transition.

For Dev, a manual reinstall is usually acceptable. For Stable, test the
transition on real Windows hardware first.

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
- A Stable build cannot be published as Dev: the Dev workflow only runs from
  `dev` and only reads the Dev secrets.
- A wrong-channel signature fails verification and stops publication.
- A tampered artifact fails verification and stops publication.
- A Dev build installed from before the identifier change
  (`com.knightmare.dev`) will not upgrade in place to the new
  `com.github.benruub1.knightmare.dev` identity. Uninstall the old Dev app
  manually if it is present.

See `docs/distribution.md` for rollback, Windows testing and troubleshooting.
