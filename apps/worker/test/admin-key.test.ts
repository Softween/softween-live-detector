import assert from 'node:assert/strict';
import { it } from 'node:test';
import { isAdminKey } from '../src/lib/admin-key.ts';

it('lets in only the right key in the Authorization header, and nobody while the secret is unset', () => {
  assert.equal(isAdminKey('Bearer right-key', 'right-key'), true);
  for (const header of [undefined, '', 'Bearer ', 'Bearer wrong-key', 'right-key']) {
    assert.equal(isAdminKey(header, 'right-key'), false);
  }
  assert.equal(isAdminKey('Bearer undefined', undefined), false);
  assert.equal(isAdminKey('Bearer ', ''), false);
});
