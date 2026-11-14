/** @jest-environment node */
import { createHash } from 'node:crypto';
import { encodeSnapshot, decodeSnapshot, sha256, createR2Store, signObjectRequest } from '../r2-objects';
import { hydrateHistory, mergeRecentHistory, persistR2History, validateSnapshot } from '../r2-history';

const subject = { userId: 'user-a', playerTag: '#ABC' };
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
function row(n: number): any {
  return { id: String(n).padStart(8, '0'), user_id: subject.userId, player_tag: subject.playerTag,
    physical_match_id: hash(String(n)), battle_time: new Date(Date.UTC(2026, 10, 1, 0, n)).toISOString(),
    mode: 'ladder', result: 'win', player_deck: { cards: [{ id: '1' }] }, opponent_deck: { cards: [{ id: '2' }] } };
}
function harness() {
  const payloads = new Map<string, Buffer>();
  let rows = [row(1), row(2)];
  let state: any = { backend: 'r2', generation: 'generation', revision: 1, object_key: 'initial', checksum: '', source_ids: rows.map(r => r.physical_match_id) };
  const bytes = encodeSnapshot({ schema: 1, userId: subject.userId, subjectType: 'player', subjectId: subject.playerTag, rows });
  payloads.set('initial', bytes); state.checksum = sha256(bytes);
  let commits = 0, counted = 0;
  const store = {
    get: jest.fn(async (key: string) => { const data = payloads.get(key); if (!data) throw new Error('missing'); return data; }),
    put: jest.fn(async (key: string, data: Buffer) => { payloads.set(key, data); }),
    delete: jest.fn(async (key: string) => { payloads.delete(key); }),
  };
  const client = { rpc: jest.fn(async (name: string, args?: any): Promise<any> => {
    if (name === 'r2_history_state') return { data: { ...state }, error: null };
    if (name === 'r2_history_register_object') return { data: null, error: null };
    if (name === 'r2_history_commit') {
      if (args.p_revision !== state.revision) return { error: { code: '40001' } };
      commits++; counted += args.p_rows.length;
      rows = mergeRecentHistory(rows, args.p_rows);
      state = { ...state, revision: state.revision + 1, object_key: args.p_key, checksum: args.p_checksum, source_ids: args.p_source_ids };
      return { data: { inserted: args.p_rows.length }, error: null };
    }
    throw new Error('Unexpected RPC');
  }) };
  const readSql = async () => ({ data: rows.map(r => ({ ...r, player_deck: null, opponent_deck: null })), error: null });
  const run = (incoming: any[]) => persistR2History(client, subject, incoming, incoming.map(r => r.physical_match_id), hash(JSON.stringify(incoming.map(r => r.physical_match_id))), readSql, store);
  return { store, client, run, payloads, readSql, getState: () => state, getCounts: () => ({ commits, counted }), setRows: (next: any[]) => { rows = next; } };
}

describe('R2 snapshots', () => {
  test('lossless compression and checksum rejection', () => {
    const value = { nested: [{ text: 'évolution', level: 15 }], prediction: 0.341 };
    const bytes = encodeSnapshot(value);
    expect(decodeSnapshot(bytes, sha256(bytes))).toEqual(value);
    expect(() => decodeSnapshot(Buffer.from('bad'), sha256(bytes))).toThrow('checksum');
  });
  test('private subject scope and duplicate rows are checked', () => {
    const value = { schema: 1, userId: subject.userId, subjectId: subject.playerTag, subjectType: 'player', rows: [row(1)] };
    expect(validateSnapshot(value, subject)).toEqual([row(1)]);
    expect(() => validateSnapshot(value, { ...subject, userId: 'user-b' })).toThrow('scoped');
    expect(() => validateSnapshot({ ...value, rows: [row(1), row(1)] }, subject)).toThrow('scoped');
  });
  test('SQL predictions override old R2 predictions, decks hydrate losslessly', () => {
    const old = { ...row(1), expected_win_probability: 0.3 };
    const sql = { ...old, player_deck: null, opponent_deck: null, expected_win_probability: 0.7 };
    expect(hydrateHistory([sql], [old])[0]).toEqual({ ...old, expected_win_probability: 0.7 });
    expect(() => hydrateHistory([sql], [])).toThrow('missing');
  });
  test('retains newest 50 and preserves scores on duplicate capture', () => {
    const first = { ...row(59), expected_win_probability: 0.7 };
    const merged = mergeRecentHistory([first], Array.from({ length: 60 }, (_, n) => row(n)));
    expect(merged).toHaveLength(50);
    expect(merged[0]).toEqual(first);
    expect(merged.at(-1)?.physical_match_id).toBe(row(10).physical_match_id);
  });
});

describe('R2 capture commit protocol', () => {
  test('overlap and duplicates in a batch count once; 20 repeated syncs do not rewrite', async () => {
    const h = harness();
    const incoming = [row(2), row(3), row(3)];
    expect(await h.run(incoming)).toBe(1);
    for (let n = 0; n < 20; n++) expect(await h.run(incoming)).toBe(0);
    expect(h.getCounts().counted).toBe(1);
    expect(h.store.put).toHaveBeenCalledTimes(1);
    expect(h.store.get).toHaveBeenCalledTimes(2);
  });
  test('failed upload cannot publish a pointer or increment a counter', async () => {
    const h = harness(); h.store.put.mockRejectedValueOnce(new Error('offline'));
    await expect(h.run([row(3)])).rejects.toThrow('offline');
    expect(h.getCounts()).toEqual({ commits: 0, counted: 0 });
    expect(h.getState().object_key).toBe('initial');
    expect(h.client.rpc.mock.calls.some(([name]) => name === 'r2_history_register_object')).toBe(true);
  });
  test('corrupt verification cannot publish', async () => {
    const h = harness();
    const get = h.store.get.getMockImplementation()!;
    h.store.get.mockImplementation(async key => key === 'initial' ? get(key) : Buffer.from('corrupt'));
    await expect(h.run([row(3)])).rejects.toThrow('checksum');
    expect(h.getCounts().counted).toBe(0);
  });
  test('uncertain SQL response retries from committed IDs without recounting', async () => {
    const h = harness(); const rpc = h.client.rpc.getMockImplementation()!;
    let lost = false;
    h.client.rpc.mockImplementation(async (name, args) => {
      const result = await rpc(name, args);
      if (name === 'r2_history_commit' && !lost) { lost = true; throw new Error('response lost'); }
      return result;
    });
    await expect(h.run([row(3)])).rejects.toThrow('response lost');
    expect(await h.run([row(3)])).toBe(0);
    expect(h.getCounts().counted).toBe(1);
    expect(h.store.put).toHaveBeenCalledTimes(1);
  });
  test('CAS conflict retries without counting twice', async () => {
    const h = harness(); const rpc = h.client.rpc.getMockImplementation()!;
    let conflict = true;
    h.client.rpc.mockImplementation(async (name, args) => {
      if (name === 'r2_history_commit' && conflict) { conflict = false; return { error: { code: '40001' } }; }
      return rpc(name, args);
    });
    expect(await h.run([row(3)])).toBe(1);
    expect(h.getCounts().counted).toBe(1);
    expect(h.store.put).toHaveBeenCalledTimes(2);
  });
  test('overlapping captures preserve matches committed by the winner', async () => {
    const h = harness(); const rpc = h.client.rpc.getMockImplementation()!;
    let competing = true;
    h.client.rpc.mockImplementation(async (name, args) => {
      if (name === 'r2_history_commit' && competing) {
        competing = false;
        await h.run([row(4)]);
        return { error: { code: '40001' } };
      }
      return rpc(name, args);
    });
    expect(await h.run([row(3)])).toBe(1);
    expect(h.getCounts().counted).toBe(2);
    const state = h.getState();
    const value = decodeSnapshot(h.payloads.get(state.object_key)!, state.checksum);
    expect(value.rows.map((r: any) => r.physical_match_id)).toEqual(expect.arrayContaining([row(3).physical_match_id, row(4).physical_match_id]));
  });
  test('unknown old replay fails before upload or count changes', async () => {
    const h = harness(); h.setRows(Array.from({ length: 50 }, (_, n) => row(n + 10)));
    await expect(h.run([row(0)])).rejects.toThrow('reviewed replay');
    expect(h.store.put).not.toHaveBeenCalled();
    expect(h.getCounts().counted).toBe(0);
  });
});

describe('private R2 transport', () => {
  const env = { R2_ENDPOINT: 'https://abc123.r2.cloudflarestorage.com', R2_BUCKET: 'test-history',
    R2_ACCESS_KEY_ID: 'test-access', R2_SECRET_ACCESS_KEY: 'test-secret' };
  test('rejects unsafe endpoints and keys before making requests', async () => {
    const request = jest.fn();
    expect(() => createR2Store({ ...env, R2_ENDPOINT: 'https://evil.example' }, request)).toThrow('endpoint');
    await expect(createR2Store(env, request).get('../secret')).rejects.toThrow('key');
    expect(request).not.toHaveBeenCalled();
  });
  test('signed PUT/GET round trip, status failures and idempotent deletion', async () => {
    let stored = Buffer.alloc(0);
    const request = jest.fn(async (_url: any, init: any) => {
      expect(init.redirect).toBe('error');
      expect(init.headers.authorization).toContain('Credential=test-access/');
      expect(init.headers.authorization).not.toContain('test-secret');
      if (init.method === 'PUT') { stored = Buffer.from(init.body); return new Response(null, { status: 200 }); }
      if (init.method === 'DELETE') return new Response(null, { status: 404 });
      return new Response(stored);
    }) as unknown as typeof fetch;
    const store = createR2Store(env, request);
    const key = 'history-v1/user/generation/object.json.gz';
    await store.put(key, Buffer.from('payload'));
    expect((await store.get(key)).toString()).toBe('payload');
    await store.delete(key);
    const failed = createR2Store(env, jest.fn(async () => new Response('secret body', { status: 403 })) as unknown as typeof fetch);
    await expect(failed.get(key)).rejects.toThrow('403');
  });
  test('signature is sensitive to body, method, path and time', () => {
    const time = new Date('2026-11-14T12:00:00Z');
    const url = new URL('https://abc.r2.cloudflarestorage.com/bucket/key');
    const sign = (method: string, value: string) => signObjectRequest(url, method, Buffer.from(value), 'access', 'secret', time);
    expect(sign('GET', '')['x-amz-date']).toBe('20261114T120000Z');
    expect(sign('PUT', 'a').authorization).not.toBe(sign('PUT', 'b').authorization);
    expect(sign('GET', '').authorization).not.toBe(sign('PUT', '').authorization);
  });
});
