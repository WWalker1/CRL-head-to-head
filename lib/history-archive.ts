import { isDeepStrictEqual } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { validateSnapshot, historyManifest, mergeRecentHistory, hydrateHistory, readR2Payloads, type HistoryManifest } from './r2-history';
import { decodeSnapshot, encodeSnapshot, sha256, type ObjectStore } from './r2-objects';
import { compactHistoryRow } from './history-deck-format';
import type { HistorySubject } from './history-storage';

export interface ArchiveDeck {
  deck_key: string;
  deck: Record<string, unknown>;
  match_count: number;
  first_seen: string;
  last_seen: string;
}

interface ArchiveSource {
  manifest: HistoryManifest;
  rows: any[];
  decks: ArchiveDeck[];
  total: number;
}

export async function readArchiveSource(client: any, subject: HistorySubject): Promise<ArchiveSource> {
  const result = await client.rpc('r2_history_archive_source', {
    p_user_id: subject.userId, p_subject_type: subject.friendId ? 'friend' : 'player',
    p_subject_id: subject.friendId || subject.playerTag,
  });
  if (result.error || !result.data) throw new Error('Complete history source unavailable');
  return result.data;
}

export async function buildHistoryArchive(source: ArchiveSource, subject: HistorySubject, store: ObjectStore) {
  const payloads = await readR2Payloads(store, source.manifest, subject);
  const { rows, decks, total } = source;
  if (rows.length !== payloads.length || new Set(rows.map(r => r.physical_match_id)).size !== rows.length)
    throw new Error('SQL and R2 match IDs differ');
  const full = hydrateHistory(rows, payloads);
  for (let i = 0; i < rows.length; i++) {
    for (const key of [subject.friendId ? 'friend_deck' : 'player_deck', 'opponent_deck']) {
      if (rows[i][key] != null && !isDeepStrictEqual(rows[i][key], full[i][key]))
        throw new Error('SQL and R2 decks differ');
    }
  }
  if (!Number.isSafeInteger(total) || total < rows.length || decks.length > 1000 ||
      new Set(decks.map(d => d.deck_key)).size !== decks.length ||
      decks.some(d => !d.deck || !Number.isSafeInteger(d.match_count) || d.match_count <= 0) ||
      decks.reduce((sum,d) => sum + d.match_count,0) > total)
    throw new Error('Invalid lifetime deck totals');
  return { schema: 2 as const, userId: subject.userId, subjectType: subject.friendId ? 'friend' : 'player',
    subjectId: subject.friendId || subject.playerTag, generation: source.manifest.generation,
    rows: full, decks, total };
}

/** Stage an immutable candidate. Staged objects remain subject to journal GC. */
export async function stageHistoryArchive(client: any, subject: HistorySubject, store: ObjectStore) {
  const source = await readArchiveSource(client, subject);
  const archive = await buildHistoryArchive(source, subject, store);
  const written = await writeArchiveObject(client, archive, store);
  const current = await readArchiveSource(client, subject);
  if (!isDeepStrictEqual(source, current)) throw new Error('History changed during archive verification');
  return { ...written, source, archive };
}

type Archive = Awaited<ReturnType<typeof buildHistoryArchive>>;

async function writeArchiveObject(client: any, archive: Archive, store: ObjectStore, legacy = false) {
  const key = 'history-v1/' + archive.userId + '/' + archive.generation + '/' + randomUUID() + '.json.gz';
  const payload = { schema:1, userId:archive.userId, subjectType:archive.subjectType, subjectId:archive.subjectId, rows:archive.rows };
  validateSnapshot(payload, {userId:archive.userId,playerTag:archive.subjectId,...(archive.subjectType==='friend'?{friendId:archive.subjectId}:{})});
  const value = legacy ? payload : archive;
  const bytes = encodeSnapshot(value);
  const checksum = sha256(bytes);
  const registration = await client.rpc('r2_history_register_object', {
    p_user_id: archive.userId, p_subject_type: archive.subjectType, p_subject_id: archive.subjectId,
    p_key: key, p_checksum: checksum, p_bytes: bytes.length,
  });
  if (registration.error) throw new Error('Archive registration failed');
  await store.put(key, bytes);
  if (!isDeepStrictEqual(value, decodeSnapshot(await store.get(key), checksum)))
    throw new Error('Archive round trip changed data');
  return { key, checksum, bytes: bytes.length };
}

export async function readArchive(store: ObjectStore, manifest: HistoryManifest, subject: HistorySubject): Promise<Archive> {
  const archive = decodeSnapshot(await store.get(manifest.object_key), manifest.checksum);
  const type = subject.friendId ? 'friend' : 'player';
  if (manifest.archive_version !== 2 || archive.schema !== 2 || archive.userId !== subject.userId ||
      archive.subjectType !== type || archive.subjectId !== (subject.friendId || subject.playerTag) ||
      archive.generation !== manifest.generation || !Array.isArray(archive.rows) || archive.rows.length > 50 ||
      !Array.isArray(archive.decks) || archive.decks.length > 1000 || !Number.isSafeInteger(archive.total) ||
      archive.rows.some((r: any) => r.user_id !== subject.userId ||
        (subject.friendId ? r.tracked_friend_id !== subject.friendId : r.player_tag !== subject.playerTag)))
    throw new Error('Invalid subject archive');
  return archive;
}

async function publish(client: any, manifest: HistoryManifest, archive: Archive, object: {key:string;checksum:string},
  ids: string[], digest: string | null, source: ArchiveSource | null) {
  return client.rpc('r2_history_archive_publish', { p_user_id: archive.userId,p_subject_type: archive.subjectType,
    p_subject_id: archive.subjectId,p_generation: manifest.generation,p_revision: manifest.revision,
    p_key: object.key,p_checksum: object.checksum,p_source_ids: ids,p_digest: digest,p_total: archive.total,p_expected_source: source });
}

export async function promoteArchive(client: any, subject: HistorySubject, store: ObjectStore) {
  const staged = await stageHistoryArchive(client,subject,store);
  const state = staged.source.manifest;
  const result = await publish(client,state,staged.archive,staged,state.source_ids,null,staged.source);
  if (result.error) throw new Error('Archive promotion refused: ' + result.error.code);
}

// PostgreSQL jsonb::text uses a space after separators and puts shorter keys first.
// Match history_deck_key so counts seeded under the SQL key continue to accumulate.
export function archiveDeckKey(deck: any) {
  const cards = deck.cards.map((c: any) => ({id: String(c.id), form: c.form == null ? null : String(c.form)}))
    .sort((a: any,b: any) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const pairs = cards.map((c: any) => '{"id": ' + JSON.stringify(c.id) + ', "form": ' + JSON.stringify(c.form) + '}');
  return createHash('md5').update('{"cards": [' + pairs.join(', ') + '], "tower": ' +
    JSON.stringify(deck.tower == null ? null : String(deck.tower)) + '}').digest('hex');
}

function updateDeck(archive: Archive, row: any) {
  const deck = row.friend_deck ?? row.player_deck;
  const key = archiveDeckKey(deck);
  const entry = archive.decks.find(d => d.deck_key === key);
  const when = Date.parse(row.battle_time);
  if (entry) {
    entry.match_count++;
    if (when < Date.parse(entry.first_seen)) entry.first_seen = row.battle_time;
    if (when >= Date.parse(entry.last_seen)) { entry.last_seen = row.battle_time; entry.deck = deck; }
  } else {
    archive.decks.push({deck_key:key,deck,match_count:1,first_seen:row.battle_time,last_seen:row.battle_time});
    if (archive.decks.length > 1000) {
      const byCount = (a: ArchiveDeck,b: ArchiveDeck) => b.match_count-a.match_count;
      const byRecent = (a: ArchiveDeck,b: ArchiveDeck) => Date.parse(b.last_seen)-Date.parse(a.last_seen);
      const byKey = (a: ArchiveDeck,b: ArchiveDeck) => a.deck_key.localeCompare(b.deck_key);
      archive.decks.sort((a,b) => byCount(a,b)||byRecent(a,b)||byKey(a,b));
      const rest = archive.decks.splice(900).sort((a,b) => byRecent(a,b)||byCount(a,b)||byKey(a,b));
      archive.decks.push(...rest.slice(0,100));
    }
  }
}

type Change = {incoming:any[]; sourceIds:string[]; digest:string} | {predictions:any[]};
export async function updateArchive(client:any, subject:HistorySubject, change:Change, store:ObjectStore) {
  for (let attempt=0;attempt<4;attempt++) {
    const m=await historyManifest(client,subject);
    if (!m || m.archive_version!==2) throw new Error('Archive routing changed');
    const a=await readArchive(store,m,subject);
    let ids=m.source_ids, digest:string|null=null, added=0;
    if ('incoming' in change) {
      ids=change.sourceIds; digest=change.digest;
      const known=new Set([...m.source_ids,...a.rows.map(row=>row.physical_match_id)]);
      const oldest=a.rows.length===50?Math.min(...a.rows.map(r=>Date.parse(r.battle_time))):-Infinity;
      const fresh=[];
      for(const row of [...change.incoming].sort((x,y)=>Date.parse(x.battle_time)-Date.parse(y.battle_time)||x.physical_match_id.localeCompare(y.physical_match_id))) {
        if(known.has(row.physical_match_id)) continue;
        if(Date.parse(row.battle_time)<=oldest) throw new Error('Old history requires reviewed replay');
        known.add(row.physical_match_id);
        const now=new Date().toISOString();
        const full=compactHistoryRow({expected_win_probability:null,prediction_model_version:null,prediction_training_cutoff:null,
          prediction_eligible:null,prediction_scored_at:null,...row,id:randomUUID(),observed_at:now,...(subject.friendId?{created_at:now,source:'royale_api'}:{})});
        fresh.push(full); updateDeck(a,full);
      }
      added=fresh.length;
      a.rows=mergeRecentHistory(a.rows,fresh); a.total+=added;
    } else {
      let changed=false;
      for(const patch of change.predictions) {
        const row=a.rows.find(r=>r.physical_match_id===patch.physical_match_id);
        if(!row || Date.parse(row.prediction_scored_at)>Date.parse(patch.prediction_scored_at)) continue;
        for(const k of ['expected_win_probability','prediction_model_version','prediction_training_cutoff','prediction_eligible','prediction_scored_at']) row[k]=patch[k];
        changed=true;
      }
      if(!changed) return 0;
    }
    const object=await writeArchiveObject(client,a,store);
    const result=await publish(client,m,a,object,ids,digest,null);
    if(result.error?.code === 'PT409' || result.error?.code === 'PT409' || result.error?.code === '40001') continue;
    if(result.error) throw new Error('Archive write failed: '+result.error.code);
    return added;
  }
  throw new Error('Concurrent archive updates; retry');
}

export async function initializeArchive(client:any,subject:HistorySubject,store:ObjectStore) {
  const archive:Archive={schema:2,userId:subject.userId,subjectType:subject.friendId?'friend':'player',
    subjectId:subject.friendId||subject.playerTag,generation:randomUUID(),rows:[],decks:[],total:0};
  const obj=await writeArchiveObject(client,archive,store);
  const r=await client.rpc('r2_history_archive_initialize',{p_user_id:subject.userId,p_subject_type:archive.subjectType,
    p_subject_id:archive.subjectId,p_generation:archive.generation,p_key:obj.key,p_checksum:obj.checksum});
  if(r.error) throw new Error('Archive initialization failed: '+r.error.code);
}

export async function rollbackArchive(client:any, subject:HistorySubject, store:ObjectStore) {
  const manifest = await historyManifest(client,subject);
  if (!manifest || manifest.archive_version !== 2) throw new Error('Subject is not archived');
  const archive = await readArchive(store,manifest,subject);
  const object = await writeArchiveObject(client,archive,store,true);
  const r = await client.rpc('r2_history_archive_rollback',{
    p_user_id:subject.userId,p_subject_type:archive.subjectType,p_subject_id:archive.subjectId,
    p_generation:manifest.generation,p_revision:manifest.revision,p_key:object.key,p_checksum:object.checksum,
    p_rows:archive.rows,p_decks:archive.decks,p_total:archive.total,
  });
  if (r.error) throw new Error('Archive rollback failed: '+r.error.message);
}
