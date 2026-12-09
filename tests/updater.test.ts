// The startup updater distinguishes "this channel has no manifest yet" from a
// genuine failure. A 404 before the first Stable release must not be reported
// as a broken updater.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isMissingUpdateManifestError } from '../src/updater';

test('a missing channel manifest is treated as no update, not an error', () => {
  assert.equal(
    isMissingUpdateManifestError(
      new Error('Could not fetch a valid release JSON from the remote'),
    ),
    true,
  );
  assert.equal(
    isMissingUpdateManifestError(
      new Error('could not fetch a valid release JSON from the remote'),
    ),
    true,
    'the plugin message is matched case-insensitively',
  );
  assert.equal(
    isMissingUpdateManifestError(new Error('error sending request for url')),
    false,
    'network failures remain real errors',
  );
  assert.equal(isMissingUpdateManifestError('not an error'), false);
  assert.equal(isMissingUpdateManifestError(undefined), false);
});
