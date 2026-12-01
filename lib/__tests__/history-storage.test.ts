import { getPlayerBattleLog } from '../clashRoyaleApi';
import { captureUserHistory, persistHistory } from '../history-storage';
import * as r2 from '../r2-history';

jest.mock('../clashRoyaleApi', () => ({ getPlayerBattleLog: jest.fn() }));
jest.mock('../r2-history', () => ({ __esModule: true, ...jest.requireActual('../r2-history') }));

const mockedGetPlayerBattleLog = jest.mocked(getPlayerBattleLog);
const apiCards = Array.from({ length: 8 }, (_, index) => ({
  id: String(index + 1),
  rarity: 'common',
  level: 16,
}));

function battle(friendTag: string, opponentTag = '#OPPONENT') {
  return {
    type: 'pathOfLegend',
    battleTime: '20260921T000000.000Z',
    gameMode: { id: 72000464, name: 'Path of Legend' },
    deckSelection: 'collection',
    isLadderTournament: false,
    isHostedMatch: false,
    team: [{
      tag: friendTag,
      name: friendTag,
      crowns: 1,
      cards: apiCards,
      supportCards: [{ id: 159000000, rarity: 'common', level: 16 }],
    }],
    opponent: [{
      tag: opponentTag,
      name: opponentTag,
      crowns: 0,
      cards: apiCards,
      supportCards: [{ id: 159000000, rarity: 'common', level: 16 }],
    }],
  };
}

function challengeBattle(friendTag: string, challengeType: 'classic' | 'grand', battleTime: string) {
  return {
    ...battle(friendTag), type: 'trail', challengeType, battleTime,
    gameMode: { id: 72000474, name: 'Challenge_AllCards_EventDeck_NoSet' },
    deckSelection: 'eventDeck', eventTag: `challenge-${challengeType}`,
  };
}

function makeClient(error: unknown = null) {
  const upsert = jest.fn().mockResolvedValue({ error });
  const from = jest.fn((_table: string) => ({ upsert }));
  return { client: { from }, from, upsert };
}

describe('history storage', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each(['0', '1'])('enrolls new subjects only after SQL capture and the explicit rollout flag (%s)', async autoEnroll => {
    const saved = { enabled: process.env.R2_HISTORY_ENABLED, shadow: process.env.R2_HISTORY_SHADOW_WRITE, auto: process.env.R2_HISTORY_AUTO_ENROLL };
    process.env.R2_HISTORY_ENABLED = '1';
    process.env.R2_HISTORY_SHADOW_WRITE = '1';
    process.env.R2_HISTORY_AUTO_ENROLL = autoEnroll;
    const state = jest.spyOn(r2, 'historyManifest').mockResolvedValue(null);
    const mirror = jest.spyOn(r2, 'mirrorHistoryToR2').mockResolvedValue({} as any);
    try {
      const { client, upsert } = makeClient();
      const subject = { userId: 'owner', playerTag: '#PLAYER' };
      await persistHistory(client, subject, [battle('#PLAYER')]);
      expect(mirror).toHaveBeenCalledWith(client, subject, autoEnroll === '1');
      expect(upsert.mock.invocationCallOrder[0]).toBeLessThan(mirror.mock.invocationCallOrder[0]);
      mirror.mockClear();
      await expect(persistHistory(makeClient(new Error('offline')).client, subject, [battle('#PLAYER')])).rejects.toThrow('Could not store');
      expect(mirror).not.toHaveBeenCalled();
    } finally {
      state.mockRestore(); mirror.mockRestore();
      for (const [key, value] of Object.entries({ R2_HISTORY_ENABLED: saved.enabled, R2_HISTORY_SHADOW_WRITE: saved.shadow, R2_HISTORY_AUTO_ENROLL: saved.auto })) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });

  it('skips unchanged snapshots only after publishing a successful history write', async () => {
    const upsert = jest.fn().mockResolvedValue({ error: null });
    const state: any = { eq: () => state, then: (resolve: any) => Promise.resolve({ error: null }).then(resolve) };
    const update = jest.fn(() => state);
    const client = { from: (table: string) => table === 'history_subject_totals' ? { update } : { upsert } };
    const snapshot = { digests: {} as Record<string, string>, onSkip: jest.fn() };
    const subject = { userId: 'owner', playerTag: '#PLAYER' };
    await persistHistory(client, subject, [battle('#PLAYER')], snapshot);
    expect(snapshot.digests['player:#PLAYER']).toMatch(/^[0-9a-f]{64}$/);
    expect(upsert.mock.invocationCallOrder[0]).toBeLessThan(update.mock.invocationCallOrder[0]);
    await persistHistory(client, subject, [battle('#PLAYER'), battle('#PLAYER')], snapshot);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
    expect(snapshot.onSkip).toHaveBeenCalledTimes(1);
    await persistHistory(client, subject, [{ ...battle('#PLAYER'), battleTime: '20260922T000000.000Z' }], snapshot);
    expect(upsert).toHaveBeenCalledTimes(2);
  });
  it('never caches a fingerprint when history persistence fails', async () => {
    const { client } = makeClient(new Error('storage unavailable'));
    const snapshot = { digests: {} as Record<string, string> };
    await expect(persistHistory(client, { userId: 'owner', playerTag: '#PLAYER' }, [battle('#PLAYER')], snapshot)).rejects.toThrow('Could not store');
    expect(snapshot.digests).toEqual({});
  });

  it('stores player history under user and player ownership keys', async () => {
    const { client, from, upsert } = makeClient();
    expect(await persistHistory(client, { userId: 'user-1', playerTag: '#PLAYER' }, [battle('#PLAYER')])).toBe(1);
    expect(from).toHaveBeenCalledWith('player_match_history');
    const [rows, options] = upsert.mock.calls[0];
    expect(rows[0]).toMatchObject({ user_id: 'user-1', player_tag: '#PLAYER', result: 'win', player_deck: { cards: expect.any(Array) } });
    expect(rows[0]).not.toHaveProperty('friend_result');
    expect(options).toEqual({ onConflict: 'user_id,player_tag,physical_match_id', ignoreDuplicates: true });
  });

  it('stores tracked friend history under the user and tracked friend keys', async () => {
    const { client, from, upsert } = makeClient();
    await persistHistory(client, { userId: 'user-1', playerTag: '#FRIEND', friendId: 'friend-7' }, [battle('#FRIEND')]);
    expect(from).toHaveBeenCalledWith('friend_match_history');
    const [rows, options] = upsert.mock.calls[0];
    expect(rows[0]).toMatchObject({ user_id: 'user-1', tracked_friend_id: 'friend-7', friend_result: 'win', friend_deck: { cards: expect.any(Array) } });
    expect(options).toEqual({ onConflict: 'tracked_friend_id,physical_match_id', ignoreDuplicates: true });
  });

  it('uses duplicate-safe upsert so repeated physical matches are harmless', async () => {
    const { client, upsert } = makeClient();
    const repeated = battle('#PLAYER');
    await persistHistory(client, { userId: 'user-1', playerTag: '#PLAYER' }, [repeated, repeated]);
    expect(upsert.mock.calls[0][0]).toHaveLength(1);
    expect(upsert.mock.calls[0][1]).toMatchObject({ onConflict: 'user_id,player_tag,physical_match_id', ignoreDuplicates: true });

    const friendReplay = battle('#FRIEND');
    await persistHistory(client, { userId: 'user-1', playerTag: '#FRIEND', friendId: 'friend-7' }, [friendReplay, friendReplay]);
    expect(upsert.mock.calls[1][0]).toHaveLength(1);
    expect(upsert.mock.calls[1][0][0]).toMatchObject({ tracked_friend_id: 'friend-7', mode: 'ranked' });
    expect(upsert.mock.calls[1][1]).toMatchObject({ onConflict: 'tracked_friend_id,physical_match_id', ignoreDuplicates: true });
  });

  it('stores constructed Classic and Grand challenge battles for the owner and tracked friends', async () => {
    const { client, from, upsert } = makeClient();
    const ownerGames = [challengeBattle('#PLAYER', 'classic', '20260921T000000.000Z'), challengeBattle('#PLAYER', 'grand', '20260922T000000.000Z')];
    const friendGames = ownerGames.map(game => ({
      ...game,
      team: [{ ...game.team[0], tag: '#FRIEND' }],
    }));
    mockedGetPlayerBattleLog.mockResolvedValue(friendGames as any);

    const errors = await captureUserHistory(client, 'user-1', '#PLAYER', ownerGames, [
      { id: 'friend-7', friend_player_tag: '#FRIEND' },
    ]);

    expect(errors).toEqual([]);
    expect(from.mock.calls.map(call => call[0])).toEqual(['player_match_history', 'friend_match_history']);
    expect(upsert).toHaveBeenCalledTimes(2);
    const ownerRows = upsert.mock.calls[0][0];
    const friendRows = upsert.mock.calls[1][0];
    expect(ownerRows).toHaveLength(2);
    expect(ownerRows.map((row: any) => row.mode)).toEqual(['challenge', 'challenge']);
    expect(friendRows).toHaveLength(2);
    expect(friendRows).toEqual(expect.arrayContaining([
      expect.objectContaining({ user_id: 'user-1', tracked_friend_id: 'friend-7', mode: 'challenge', friend_deck: { cards: expect.any(Array), tower: '159000000', towerLevel: 16 } }),
    ]));
  });

  it('raises when the database upsert fails', async () => {
    const { client } = makeClient(new Error('database unavailable'));
    await expect(persistHistory(client, { userId: 'user-1', playerTag: '#PLAYER' }, [battle('#PLAYER')]))
      .rejects.toThrow('Could not store match history. Check migration 009.');
  });

  it('persists the player record when there are no tracked friends', async () => {
    const { client, from } = makeClient();
    const errors = await captureUserHistory(client, 'user-1', '#PLAYER', [battle('#PLAYER')], []);
    expect(errors).toEqual([]);
    expect(from).toHaveBeenCalledTimes(1);
    expect(from).toHaveBeenCalledWith('player_match_history');
  });

  it('keeps successful history writes and reports individual friend fetch failures', async () => {
    const { client, from, upsert } = makeClient();
    mockedGetPlayerBattleLog.mockImplementation(async (tag: string) => {
      if (tag === '#BROKEN') throw new Error('API unavailable');
      return [battle(tag)];
    });
    const errors = await captureUserHistory(client, 'user-1', '#PLAYER', [battle('#PLAYER')], [
      { id: 'friend-ok', friend_player_tag: '#OK' },
      { id: 'friend-broken', friend_player_tag: '#BROKEN' },
    ]);
    expect(errors).toEqual(['History unavailable for tracked friend friend-broken.']);
    expect(from.mock.calls.map(call => call[0])).toEqual(['player_match_history', 'friend_match_history']);
    expect(upsert).toHaveBeenCalledTimes(2);
    expect(upsert.mock.calls[1][0][0]).toMatchObject({ user_id: 'user-1', tracked_friend_id: 'friend-ok' });
  });
});
