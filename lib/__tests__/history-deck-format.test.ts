/** @jest-environment node */
import { compactHistoryDeck, compactHistoryRow } from '../history-deck-format';
import { readR2Payloads } from '../r2-history';
import { encodeSnapshot, sha256 } from '../r2-objects';

const deck = { cards: [
  { id: '26000000', name: 'Knight', form: '0', level: 15 },
  { id: '29999999', name: 'Future card fallback', form: '1', level: 14 },
], tower: '159000000', towerLevel: 15 };

test('matches SQL name compaction without losing unknown-card fallbacks or deck fields', () => {
  const result = compactHistoryDeck(deck);
  expect(result.cards[0]).toEqual({ id: '26000000', form: '0', level: 15 });
  expect(result.cards[1]).toEqual(deck.cards[1]);
  expect(result.tower).toBe(deck.tower);
  expect(result.towerLevel).toBe(15);
  expect(deck.cards[0].name).toBe('Knight');
  expect(compactHistoryDeck(null)).toBeNull();
});

test('keeps friend/player row shapes and predictions intact', () => {
  const row = { friend_deck: deck, opponent_deck: deck, expected_win_probability: .7 };
  const result = compactHistoryRow(row);
  expect(Object.keys(result)).toEqual(Object.keys(row));
  expect(result.expected_win_probability).toBe(.7);
  expect(result.friend_deck).toEqual(compactHistoryDeck(deck));
});

test('reads earlier R2 objects with names using the same shape as SQL mirrors', async () => {
  const subject = { userId: 'owner', playerTag: '#OWNER' };
  const row = { user_id: subject.userId, player_tag: subject.playerTag,
    physical_match_id: 'a'.repeat(64), player_deck: deck, opponent_deck: deck };
  const bytes = encodeSnapshot({ schema: 1, userId: subject.userId, subjectType: 'player', subjectId: subject.playerTag, rows: [row] });
  const store = { get: async () => bytes, put: async () => {}, delete: async () => {} };
  const rows = await readR2Payloads(store, { backend: 'r2', generation: 'g', revision: 1, object_key: 'k', checksum: sha256(bytes), source_ids: [], sql_fingerprint: null }, subject);
  expect(rows).toEqual([compactHistoryRow(row)]);
});
