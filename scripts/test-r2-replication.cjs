// Real PostgreSQL functions/triggers + in-memory objects. Cloud credentials are
// unnecessary; the final real-bucket probe remains a separate acceptance gate.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { rollbackArchive, promoteArchive, updateArchive, readArchive, initializeArchive, archiveDeckKey } = require('../workers/nightly-sync/dist/lib/history-archive.js');
const { createTestDatabase } = require('./test-r2-database.cjs');
const { runHistoryReplication } = require('../workers/nightly-sync/dist/lib/r2-replication.js');
const { mirrorHistoryToR2, historyManifest, persistR2History, readR2Payloads, hydrateHistory, verifyHistoryReplica } = require('../workers/nightly-sync/dist/lib/r2-history.js');

function postgresClient(db) {
  return { rpc: async (name, args = {}) => {
    assert.match(name, /^r2_history_[a-z_]+$/);
    const keys = Object.keys(args);
    const values = keys.map(key => (key === 'p_rows' || key === 'p_decks' || (key === 'p_expected_source' && args[key] !== null)) ? JSON.stringify(args[key]) :
      key === 'p_source_ids' ? '{' + args[key].join(',') + '}' : args[key]);
    const argumentsSql = keys.map((key, index) => { assert.match(key, /^p_[a-z_]+$/); return key + ' => $' + (index + 1); }).join(',');
    try {
      const tableResult = ['r2_history_subjects', 'r2_history_gc_claim'].includes(name);
      const result = await db.query('select ' + (tableResult ? '* from public.' : 'public.') + name + '(' + argumentsSql + ')' + (tableResult ? '' : ' as data'), values);
      return { data: tableResult ? result.rows : result.rows[0]?.data, error: null };
    } catch (error) { return { data: null, error }; }
  } };
}
async function main() {
  const db = await createTestDatabase();
  try {
    const userId = '11111111-1111-1111-1111-111111111111';
    const subject = { userId, playerTag: '#OWNER' };
    const scope = { p_user_id: userId, p_subject_type: 'player', p_subject_id: '#OWNER' };
    const client = postgresClient(db);
    const objects = new Map(); let writes = 0;
    const store = { get: async key => { assert(objects.has(key), 'missing object'); return objects.get(key); },
      put: async (key, bytes) => { objects.set(key, bytes); writes++; }, delete: async key => { objects.delete(key); } };
    const deck = { cards: Array.from({ length: 8 }, (_, n) => ({ id: String(26000000 + n), name: 'Known card ' + n, form: '0', level: 15 })), tower: '159000000', towerLevel: 15 };
    const makeRow = n => ({ user_id: userId, player_tag: '#OWNER',
      physical_match_id: createHash('sha256').update('match-' + n).digest('hex'),
      battle_time: new Date(Date.UTC(2026, 10, 1, 0, n)).toISOString(), mode: 'ladder', result: 'win',
      player_deck: deck, opponent_deck: deck });
    const insertSql = async row => db.query(
      'insert into public.player_match_history(user_id,player_tag,physical_match_id,battle_time,mode,result,player_deck,opponent_deck) values($1,$2,$3,$4,$5,$6,$7,$8)',
      [userId, '#OWNER', row.physical_match_id, row.battle_time, row.mode, row.result, JSON.stringify(deck), JSON.stringify(deck)]);
    const readSql = async () => ({ data: (await db.query('select * from public.player_match_history where user_id=$1 and player_tag=$2 order by battle_time desc,id desc limit 50', [userId, '#OWNER'])).rows, error: null });
    const count = async () => Number((await db.query('select public.history_match_count($1,\'player\',\'#OWNER\') as n', [userId])).rows[0].n);
    const mustRpc = async (name, args) => { const result = await client.rpc(name, args); if (result.error) throw result.error; return result.data; };
    await db.query('insert into auth.users(id) values($1)', [userId]);
    for (let n = 1; n <= 60; n++) await insertSql(makeRow(n));
    assert.equal((await readSql()).data.length, 50);
    assert.equal(await count(), 60);
    const copied = await runHistoryReplication(client, store, 'replicate', 200);
    assert.equal(copied.verified, 1); assert.equal(copied.complete, true);
    assert.equal((await historyManifest(client, subject)).backend, 'shadow');
    assert.equal(await count(), 60);
    const firstWrites = writes;
    await runHistoryReplication(client, store, 'replicate', 200);
    assert.equal(writes, firstWrites, 'unchanged replication uploaded again');
    await insertSql(makeRow(61));
    await assert.rejects(() => runHistoryReplication(client, store, 'verify', 200), /differ|missing/);
    await runHistoryReplication(client, store, 'replicate', 200);
    assert.equal(writes, firstWrites + 1);
    await mirrorHistoryToR2(client, subject, true, store);
    assert((await readSql()).data.every(r => r.player_deck), 'activation cleared the SQL mirror');
    const capture = rows => persistR2History(client, subject, rows, rows.map(r => r.physical_match_id),
      createHash('sha256').update(JSON.stringify(rows)).digest('hex'), readSql, store);
    assert.equal(await capture([makeRow(61), makeRow(62), makeRow(62)]), 1);
    for (let n = 0; n < 20; n++) assert.equal(await capture([makeRow(61), makeRow(62)]), 0);
    assert.equal(await count(), 62);
    assert((await verifyHistoryReplica(client, subject, store)).verified, 'new named API cards differ from trigger-normalized SQL');
    assert((await readSql()).data.every(r => r.player_deck.cards.every(card => !Object.hasOwn(card, 'name'))));
    assert((await readSql()).data.every(r => r.player_deck), 'SQL mirror not maintained');
    const priorCount = await count();
    await assert.rejects(() => capture([makeRow(0)]), /reviewed replay/);
    assert.equal(await count(), priorCount);
    let state = await historyManifest(client, subject);
    const early = await client.rpc('r2_history_compact', { ...scope, p_revision: state.revision });
    assert(early.error, 'compaction ignored mirror window');
    await db.query('update public.r2_history_manifests set activated_at=now()-interval \'73 hours\' where user_id=$1', [userId]);
    await mustRpc('r2_history_compact', { ...scope, p_revision: state.revision });
    assert((await readSql()).data.every(r => r.player_deck === null));
    assert.equal(await capture([makeRow(62), makeRow(63)]), 1);
    assert.equal(await count(), 63);
    state = await historyManifest(client, subject);
    const full = hydrateHistory((await readSql()).data, await readR2Payloads(store, state, subject));
    assert.equal(full.length, 50);
    assert(full.every(r => r.player_deck.cards.length === 8));
    const writesBeforeScore = writes;
    await mustRpc('r2_history_patch_predictions', { ...scope, p_rows: [{
      physical_match_id: makeRow(63).physical_match_id, expected_win_probability: 0.73,
      prediction_model_version: 'test-model', prediction_training_cutoff: '2026-01-01T00:00:00Z',
      prediction_eligible: true, prediction_scored_at: '2026-11-15T00:00:00Z',
    }] });
    assert.equal(writes, writesBeforeScore);
    const scored = hydrateHistory((await readSql()).data, await readR2Payloads(store, state, subject));
    assert.equal(scored.find(r => r.physical_match_id === makeRow(63).physical_match_id).expected_win_probability, 0.73);
    // Unreferenced writes are reclaimable; current and prior objects are protected.
    await db.query('update public.r2_history_objects set created_at=now()-interval \'4 days\'');
    const garbage = await mustRpc('r2_history_gc_claim', {});
    assert(!garbage.some(o => [state.object_key, state.previous_key].includes(o.object_key)));
    for (const object of garbage) { await store.delete(object.object_key); await db.query('delete from public.r2_history_objects where object_key=$1', [object.object_key]); }
    await mustRpc('r2_history_restore', { ...scope, p_revision: state.revision, p_rows: scored });
    assert.equal(await count(), 63, 'restore replayed aggregate triggers');
    assert((await readSql()).data.every(r => r.player_deck && r.opponent_deck));
    assert.equal((await historyManifest(client, subject)).backend, 'shadow');
    // The same game tag followed by two accounts stays isolated.
    const otherUser = '22222222-2222-2222-2222-222222222222';
    const firstFriend = '33333333-3333-3333-3333-333333333333';
    const otherFriend = '44444444-4444-4444-4444-444444444444';
    await db.query('insert into auth.users(id) values($1)', [otherUser]);
    for (const [owner, friend] of [[userId, firstFriend], [otherUser, otherFriend]]) {
      await db.query('insert into public.tracked_friends(id,user_id,friend_player_tag,friend_name) values($1,$2,$3,$4)', [friend, owner, '#SAMEFRIEND', 'Fixture']);
      await db.query('insert into public.friend_match_history(user_id,tracked_friend_id,player_tag,physical_match_id,battle_time,mode,friend_result,friend_deck,opponent_deck) values($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [owner, friend, '#SAMEFRIEND', makeRow(1).physical_match_id, makeRow(1).battle_time, 'ladder', 'win', JSON.stringify(deck), JSON.stringify(deck)]);
    }
    await runHistoryReplication(client, store, 'replicate', 200);
    const friendSubject = { userId, playerTag: '#SAMEFRIEND', friendId: firstFriend };
    await mirrorHistoryToR2(client, friendSubject, true, store);
    const readFriend = async () => ({ data: (await db.query('select * from public.friend_match_history where user_id=$1 and tracked_friend_id=$2 order by battle_time desc,id desc limit 50', [userId, firstFriend])).rows, error: null });
    const makeFriend = n => { const { result, player_deck, ...base } = makeRow(n); return { ...base, player_tag: '#SAMEFRIEND', tracked_friend_id: firstFriend, friend_result: result, friend_deck: player_deck }; };
    assert.equal(await persistR2History(client, friendSubject, [makeFriend(1), makeFriend(2)], [makeRow(1).physical_match_id, makeRow(2).physical_match_id], 'a'.repeat(64), readFriend, store), 1);
    const firstCount = await db.query('select public.history_match_count($1,\'friend\',$2) as n', [userId, firstFriend]);
    const otherCount = await db.query('select public.history_match_count($1,\'friend\',$2) as n', [otherUser, otherFriend]);
    assert.equal(Number(firstCount.rows[0].n), 2);
    assert.equal(Number(otherCount.rows[0].n), 1);
    assert((await client.rpc('r2_history_state', { p_user_id: otherUser, p_subject_type: 'friend', p_subject_id: firstFriend })).error);
    const archiveFor = async sub => readArchive(store, await historyManifest(client,sub), sub);
    const sqlKey = (await db.query('select public.history_deck_key($1::jsonb) k',[JSON.stringify(deck)])).rows[0].k;
    assert.equal(archiveDeckKey(deck), sqlKey);
    await promoteArchive(client,friendSubject,store);
    assert.equal((await archiveFor(friendSubject)).total,2);
    assert.equal(await updateArchive(client,friendSubject,{incoming:[makeFriend(3)],sourceIds:[makeRow(3).physical_match_id],digest:'a'.repeat(64)},store),1);
    assert.equal(await updateArchive(client,friendSubject,{incoming:[makeFriend(3)],sourceIds:[makeRow(3).physical_match_id],digest:'a'.repeat(64)},store),0);
    const archivedFriend=await archiveFor(friendSubject);
    assert.equal(archivedFriend.total,3);
    assert.equal(archivedFriend.decks[0].match_count,3);
    assert.equal(archivedFriend.rows.length,3);
    assert.equal((await readFriend()).data.length,2,'v2 sync wrote legacy detail rows');
    await updateArchive(client,friendSubject,{predictions:[{physical_match_id:makeRow(3).physical_match_id,
      prediction_scored_at:'2026-12-01T00:00:00Z',expected_win_probability:0.65,prediction_model_version:'score',
      prediction_training_cutoff:null,prediction_eligible:true}]},store);
    assert.equal((await archiveFor(friendSubject)).rows[0].expected_win_probability,0.65);
    await rollbackArchive(client,friendSubject,store);
    assert.equal((await readFriend()).data[0].expected_win_probability,0.65);
    await promoteArchive(client,friendSubject,store);
    const fresh={userId:otherUser,playerTag:'#FRESH'};
    await initializeArchive(client,fresh,store);
    assert.equal((await archiveFor(fresh)).total,0);
    assert.equal((await archiveFor(friendSubject)).total,3);
    await db.query('delete from public.tracked_friends where id=$1', [firstFriend]);
    assert.equal((await db.query('select * from public.r2_history_manifests where subject_id=$1', [firstFriend])).rows.length, 0);
    assert((await db.query('select * from public.r2_history_objects where subject_id=$1', [firstFriend])).rows.length > 0, 'deletion lost object cleanup records');
    assert.equal(await count(), 63, 'friend ingestion modified owner aggregates');
    console.log('PASS: real PostgreSQL + object replication, parity, 20 retries, compacted ingestion, score updates, GC, rollback and friend isolation');
  } finally { await db.close(); }
}
module.exports = { postgresClient };
if (require.main === module) main().catch(error => { console.error(error.message); if (error.where) console.error(error.where); process.exitCode = 1; });
