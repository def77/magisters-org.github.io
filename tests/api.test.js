import test from 'node:test';
import assert from 'node:assert/strict';
import { DuelApi } from '../js/api.js';

test('a removed Duel event does not prevent refreshing the other matches', async () => {
  const api = new DuelApi('fixture');
  api.event = async id => {
    if (id === 'gone') throw Object.assign(new Error('gone'), { status: 404 });
    return { id };
  };
  assert.deepEqual(await api.oddsFor('sport', ['gone', 'ok'], []), [{ id: 'ok' }]);
});

test('Duel rejects a response for a different match and keeps the remaining matches', async () => {
  const api = new DuelApi('fixture');
  api.event = async id => id === 'missing' ? [{ id: 'other' }] : [{ id }];
  assert.deepEqual(await api.oddsFor('sport', ['missing', 'ok'], []), [{ id: 'ok' }]);
});

test('an authorization error still propagates', async () => {
  const api = new DuelApi('fixture');
  api.event = async () => { throw Object.assign(new Error('unauthorized'), { status: 401 }); };
  await assert.rejects(api.oddsFor('sport', ['a'], []), { status: 401 });
});
