import assert from 'node:assert/strict';
import { test } from 'node:test';
import { harnessRegistration } from '../../../plugins/nocturne/scripts/resource-lib.mjs';

test('Nocturne resource reports unknown when harness registration is absent', () => {
  assert.equal(harnessRegistration(undefined), '未知');
  assert.equal(harnessRegistration({}), '未知');
});

test('Nocturne resource renders harness registration read from the release data', () => {
  assert.equal(harnessRegistration({ antigravity: true, claude: false }), 'antigravity：已登记、claude：未登记');
});
