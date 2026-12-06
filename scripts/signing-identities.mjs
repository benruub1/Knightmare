// Expected minisign public-key identities for each release channel.
//
// The public keys themselves live in the Tauri configs. These fingerprints
// pin the expected identity so that a swapped config, a reverted key or a
// stale build fails verification before anything is published.
//
// Rotating a channel key requires updating all of the following together:
//   - the channel Tauri config (`plugins.updater.pubkey`),
//   - this file,
//   - the corresponding GitHub Actions signing secret,
//   - `RELEASING.md` and `docs/distribution.md`.
export const expectedKeyIds = Object.freeze({
  prod: '55A212F1CF4C9648',
  dev: '4518C74CBBFF6519',
});

// Minisign stores the key ID little-endian; the human-readable comment and
// the Tauri CLI print it big-endian.
export const formatKeyId = keyId =>
  Buffer.from(keyId).reverse().toString('hex').toUpperCase();

export const parsePublicKey = value => {
  const text = Buffer.from(String(value).trim(), 'base64').toString('utf8');
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2) {
    throw new Error('public key is not a minisign public key');
  }
  const bin = Buffer.from(lines[1], 'base64');
  if (bin.length !== 42) {
    throw new Error(`invalid minisign public key length: ${bin.length}`);
  }
  const alg = bin.subarray(0, 2).toString();
  if (alg !== 'Ed' && alg !== 'ED') {
    throw new Error(`unsupported public key algorithm: ${alg}`);
  }
  return {
    keyId: bin.subarray(2, 10),
    key: bin.subarray(10, 42),
  };
};
