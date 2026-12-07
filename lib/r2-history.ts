import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createR2Store, decodeSnapshot, encodeSnapshot, sha256, type ObjectStore } from './r2-objects';
import { FRIEND_HISTORY_LIMIT } from './history-limits';
import { compactHistoryRow } from './history-deck-format';
import type { HistorySubject } from './history-storage';

export const r2HistoryEnabled = () => process.env.R2_HISTORY_ENABLED === '1';
export const r2ShadowEnabled = () => r2HistoryEnabled() && process.env.R2_HISTORY_SHADOW_WRITE === '1';
const identity = (s: HistorySubject) => ({ p_user_id: s.userId, p_subject_type: s.friendId ? 'friend' : 'player', p_subject_id: s.friendId || s.playerTag });
export interface HistoryManifest { backend: 'shadow' | 'r2'; generation: string; revision: number; object_key: string; checksum: string; source_ids: string[]; sql_fingerprint: string | null; compacted?: boolean; archive_version?: number; archive_enrollment?: boolean }
export async function historyManifest(client: any, subject: HistorySubject): Promise<HistoryManifest | null> {
  const result = await client.rpc('r2_history_state', identity(subject));
  if (result.error) throw new Error('History routing unavailable');
  return result.data;
}
export function validateSnapshot(value: any, subject: HistorySubject) {
  if (value?.schema !== 1 || value.userId !== subject.userId ||
      value.subjectId !== (subject.friendId || subject.playerTag) ||
      value.subjectType !== (subject.friendId ? 'friend' : 'player') ||
      !Array.isArray(value.rows) || value.rows.length > FRIEND_HISTORY_LIMIT ||
      new Set(value.rows.map((r: any) => r.physical_match_id)).size !== value.rows.length ||
      value.rows.some((r: any) => !/^[a-f0-9]{64}$/.test(r.physical_match_id) || r.user_id !== subject.userId ||
        (subject.friendId ? r.tracked_friend_id !== subject.friendId : r.player_tag !== subject.playerTag) ||
        !r.opponent_deck || !(r.friend_deck || r.player_deck))) throw new Error('Invalid scoped history snapshot');
  return value.rows as any[];
}
export async function readR2Payloads(store: ObjectStore, manifest: HistoryManifest, subject: HistorySubject) {
  return validateSnapshot(decodeSnapshot(await store.get(manifest.object_key), manifest.checksum), subject).map(compactHistoryRow);
}
export function hydrateHistory(skinny: any[], payloads: any[]) {
  const byId = new Map(payloads.map(row => [row.physical_match_id, row]));
  return skinny.map(row => {
    const payload = byId.get(row.physical_match_id);
    if (!payload) throw new Error('History payload missing a committed match');
    // SQL remains authoritative for IDs, order, outcomes, and latest predictions.
    return { ...payload, ...row, ...(Object.hasOwn(row, 'friend_deck') ? { friend_deck: payload.friend_deck } : { player_deck: payload.player_deck }), opponent_deck: payload.opponent_deck };
  });
}
export function mergeRecentHistory(existing: any[], incoming: any[]) {
  const rows = new Map(existing.map(row => [row.physical_match_id, row]));
  for (const row of incoming) if (!rows.has(row.physical_match_id)) rows.set(row.physical_match_id, row);
  return [...rows.values()].sort((a, b) => Date.parse(b.battle_time) - Date.parse(a.battle_time) || String(b.id || b.physical_match_id).localeCompare(String(a.id || a.physical_match_id))).slice(0, FRIEND_HISTORY_LIMIT);
}

async function uploadVerified(client: any, subject: HistorySubject, manifest: HistoryManifest | null, rows: any[], store: ObjectStore) {
  const id = randomUUID();
  const key = 'history-v1/' + subject.userId + '/' + (manifest?.generation || id) + '/' + id + '.json.gz';
  const bytes = encodeSnapshot({ schema: 1, userId: subject.userId, subjectType: subject.friendId ? 'friend' : 'player', subjectId: subject.friendId || subject.playerTag, rows: rows.map(compactHistoryRow) });
  const checksum = sha256(bytes);
  // Register BEFORE upload; abandoned or ambiguously completed uploads are discoverable.
  const registered = await client.rpc('r2_history_register_object', { ...identity(subject), p_key: key, p_checksum: checksum, p_bytes: bytes.length });
  if (registered.error) throw new Error('History upload registration failed');
  await store.put(key, bytes);
  validateSnapshot(decodeSnapshot(await store.get(key), checksum), subject);
  return { key, checksum, bytes: bytes.length };
}

/** Uses authoritative SQL export and a fingerprint checked again during promotion. */
export async function mirrorHistoryToR2(client: any, subject: HistorySubject, activate = false, store = createR2Store()) {
  const exported = await client.rpc('r2_history_export', identity(subject));
  if (exported.error || !exported.data) throw new Error('History export failed');
  if (exported.data.backend === 'r2') throw new Error('Subject already uses R2');
  const rows = exported.data.rows;
  const existing = await historyManifest(client, subject);
  if (!activate && existing?.backend === 'shadow' && existing.sql_fingerprint === exported.data.fingerprint) {
    // A successful PUT from a prior attempt is useful only if the replica can still be read.
    const payloads = await readR2Payloads(store, existing, subject);
    if (!isDeepStrictEqual(payloads, rows)) throw new Error('Existing history replica differs from SQL');
    return { ...existing, unchanged: true };
  }
  const uploaded = await uploadVerified(client, subject, existing, rows, store);
  const result = await client.rpc('r2_history_publish', {
    ...identity(subject), p_key: uploaded.key, p_checksum: uploaded.checksum,
    p_fingerprint: exported.data.fingerprint, p_activate: activate,
  });
  if (result.error) throw new Error('History changed during export; retry mirror');
  return result.data;
}

/** Verification never activates a subject or modifies SQL counters/payloads. */
export async function verifyHistoryReplica(client: any, subject: HistorySubject, store = createR2Store()) {
  const exported = await client.rpc('r2_history_export', identity(subject));
  if (exported.error || !exported.data) throw new Error('History export failed');
  const state = await historyManifest(client, subject);
  if (!state) throw new Error('History has no replica');
  const payloads = await readR2Payloads(store, state, subject);
  const current = await client.rpc('r2_history_export', identity(subject));
  const stable = await historyManifest(client, subject);
  if (current.error || current.data?.fingerprint !== exported.data.fingerprint ||
      !stable || stable.revision !== state.revision || stable.generation !== state.generation) {
    throw new Error('History changed during replica verification; retry');
  }
  const rows = exported.data.rows as any[];
  if (payloads.length !== rows.length ||
      !isDeepStrictEqual(hydrateHistory(rows, payloads), rows) && !state.compacted) {
    throw new Error('History replica payloads differ from SQL');
  }
  // hydrateHistory checks exact match-ID coverage even after payload compaction.
  hydrateHistory(rows, payloads);
  return { backend: state.backend, revision: state.revision, matches: rows.length,
    comparison: state.compacted ? 'checksum-and-index' : 'sql-payload-parity', verified: true };
}

/** SQL row inserts and existing aggregate triggers commit atomically with the pointer.
 * CAS conflicts retry from current state. Failed/lost responses never blindly increment.
 */
export async function persistR2History(client: any, subject: HistorySubject, incoming: any[], sourceIds: string[], digest: string, readSql: () => Promise<any>, store = createR2Store()) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const manifest = await historyManifest(client, subject);
    if (manifest?.backend !== 'r2') throw new Error('R2 subject routing changed');
    const current = await readSql();
    if (current.error) throw new Error('History index unavailable');
    // Re-read state when reading IDs, so a competing commit cannot be mistaken for our base.
    const stable = await historyManifest(client, subject);
    if (stable?.revision !== manifest.revision || stable.generation !== manifest.generation) continue;
    const known = new Set([...(current.data || []).map((r: any) => r.physical_match_id), ...manifest.source_ids]);
    const added = [...new Map(incoming.map(r => [r.physical_match_id, r])).values()].filter(r => !known.has(r.physical_match_id)).map(r => ({ ...r, id: randomUUID() }));
    if (sourceIds.length > 1000) throw new Error('Source history exceeds supported deduplication window');
    const oldest = current.data?.length >= FRIEND_HISTORY_LIMIT ? Math.min(...current.data.map((r: any) => Date.parse(r.battle_time))) : -Infinity;
    if (added.some(row => Date.parse(row.battle_time) <= oldest)) throw new Error('Old history requires reviewed replay; totals were not changed');
    const payloads = added.length ? await readR2Payloads(store, manifest, subject) : null;
    const merged = payloads ? mergeRecentHistory(hydrateHistory(current.data || [], payloads), added) : null;
    const uploaded = merged ? await uploadVerified(client, subject, manifest, merged, store) : null;
    const result = await client.rpc('r2_history_commit', {
      ...identity(subject), p_revision: manifest.revision, p_generation: manifest.generation,
      p_key: uploaded?.key || manifest.object_key, p_checksum: uploaded?.checksum || manifest.checksum,
      p_rows: added, p_source_ids: sourceIds, p_digest: digest,
    });
    if (result.error?.code === 'PT409' || result.error?.code === '40001') continue;
    if (result.error) throw new Error('History commit failed; retry from durable state');
    return Number(result.data?.inserted || 0);
  }
  throw new Error('History changed repeatedly; retry sync');
}
