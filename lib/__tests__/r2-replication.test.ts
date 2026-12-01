/** @jest-environment node */
import { createHash } from 'node:crypto';
import { mirrorHistoryToR2, verifyHistoryReplica } from '../r2-history';
import { runHistoryReplication, initialReplicationProgress } from '../r2-replication';

const hash = (value: any) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function replicaHarness() {
  const objects = new Map<string, Buffer>();
  const subjects = ['a', 'b', 'c'].map(id => ({ user_id: 'owner-' + id, subject_type: 'player', subject_id: '#P' + id, player_tag: '#P' + id }));
  const rows = new Map(subjects.map(s => [s.user_id, [{
    id: 'row-' + s.user_id, user_id: s.user_id, player_tag: s.player_tag, physical_match_id: hash(s.user_id),
    battle_time: '2026-11-01T00:00:00.000Z', result: 'win', mode: 'ladder',
    player_deck: { cards: [{ id: '1' }] }, opponent_deck: { cards: [{ id: '2' }] },
  }]]));
  const states = new Map<string, any>();
  const store = {
    get: jest.fn(async (key: string) => { const bytes = objects.get(key); if (!bytes) throw new Error('missing'); return bytes; }),
    put: jest.fn(async (key: string, bytes: Buffer) => { objects.set(key, bytes); }),
    delete: jest.fn(async (key: string) => { objects.delete(key); }),
  };
  const key = (r: any) => [r.user_id, r.subject_type, r.subject_id].join('|');
  const client = { rpc: jest.fn(async (name: string, args?: any): Promise<any> => {
    const data = rows.get(args?.p_user_id);
    if (name === 'r2_history_export') return { data: { rows: data, fingerprint: hash(data), backend: states.get(args.p_user_id)?.backend || 'sql' } };
    if (name === 'r2_history_state') return { data: states.get(args.p_user_id) || null };
    if (name === 'r2_history_register_object') return { data: null };
    if (name === 'r2_history_publish') {
      if (args.p_fingerprint !== hash(data)) return { error: { code: '40001' } };
      const state = { backend: args.p_activate ? 'r2' : 'shadow', generation: 'generation', revision: (states.get(args.p_user_id)?.revision || 0) + 1,
        object_key: args.p_key, checksum: args.p_checksum, sql_fingerprint: args.p_fingerprint, source_ids: [], compacted: false };
      states.set(args.p_user_id, state); return { data: state };
    }
    if (name === 'r2_history_subjects') {
      const after = args.p_after_user ? [args.p_after_user, args.p_after_type, args.p_after_id].join('|') : '';
      return { data: subjects.filter(s => key(s) > after).slice(0, args.p_limit).map(s => ({ ...s, backend: states.get(s.user_id)?.backend || 'sql' })) };
    }
    throw new Error('Unexpected RPC: ' + name);
  }) };
  const subject = { userId: subjects[0].user_id, playerTag: subjects[0].player_tag };
  return { client, store, rows, states, subject };
}

test('shadow replication verifies data and never activates or compacts', async () => {
  const h = replicaHarness();
  const result = await runHistoryReplication(h.client, h.store, 'replicate', 100);
  expect(result).toMatchObject({ complete: true, replicated: 3, verified: 3, processed: 3 });
  expect([...h.states.values()].every(s => s.backend === 'shadow')).toBe(true);
  expect(h.client.rpc.mock.calls.filter(([name]) => name === 'r2_history_publish').every(([, args]) => args.p_activate === false)).toBe(true);
  expect(h.client.rpc.mock.calls.some(([name]) => ['r2_history_compact', 'r2_history_commit'].includes(name))).toBe(false);
});

test('verified repeat backfill does not upload unchanged subjects', async () => {
  const h = replicaHarness();
  await runHistoryReplication(h.client, h.store, 'replicate', 100);
  expect(h.store.put).toHaveBeenCalledTimes(3);
  const second = await runHistoryReplication(h.client, h.store, 'replicate', 100);
  expect(second.unchanged).toBe(3);
  expect(h.store.put).toHaveBeenCalledTimes(3);
});

test('partial replication resumes after its last verified subject', async () => {
  const h = replicaHarness(); const saved: any[] = [];
  const partial = await runHistoryReplication(h.client, h.store, 'replicate', 1, initialReplicationProgress(), async state => { saved.push(state); });
  expect(partial).toMatchObject({ complete: false, processed: 1 });
  const done = await runHistoryReplication(h.client, h.store, 'replicate', 100, saved.at(-1));
  expect(done).toMatchObject({ complete: true, processed: 3, replicated: 3 });
  expect(h.store.put).toHaveBeenCalledTimes(3);
});

test('failed subject does not advance its checkpoint or skip on resume', async () => {
  const h = replicaHarness(); const put = h.store.put.getMockImplementation()!; const saved: any[] = [];
  h.store.put.mockImplementation(async (key, bytes) => {
    if (key.includes('owner-b')) throw new Error('upload failed');
    await put(key, bytes);
  });
  await expect(runHistoryReplication(h.client, h.store, 'replicate', 100, initialReplicationProgress(), async state => { saved.push(state); })).rejects.toThrow('upload failed');
  expect(saved.at(-1)).toMatchObject({ processed: 1, cursor: { userId: 'owner-a' } });
  h.store.put.mockImplementation(put);
  const done = await runHistoryReplication(h.client, h.store, 'replicate', 100, saved.at(-1));
  expect(done.processed).toBe(3);
});

test('verification detects SQL payload drift even if the R2 checksum is valid', async () => {
  const h = replicaHarness();
  await mirrorHistoryToR2(h.client, h.subject, false, h.store);
  h.rows.get(h.subject.userId)![0].player_deck.cards[0].id = 'changed';
  await expect(verifyHistoryReplica(h.client, h.subject, h.store)).rejects.toThrow('differ from SQL');
});

test('verify-only pass performs no uploads or publishing', async () => {
  const h = replicaHarness();
  await runHistoryReplication(h.client, h.store, 'replicate', 100);
  h.store.put.mockClear(); h.client.rpc.mockClear();
  const result = await runHistoryReplication(h.client, h.store, 'verify', 100);
  expect(result.verified).toBe(3);
  expect(h.store.put).not.toHaveBeenCalled();
  expect(h.client.rpc.mock.calls.some(([name]) => name === 'r2_history_publish')).toBe(false);
});
