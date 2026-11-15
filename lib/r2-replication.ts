import { mirrorHistoryToR2, verifyHistoryReplica } from './r2-history';
import type { ObjectStore } from './r2-objects';
import type { HistorySubject } from './history-storage';

export type ReplicationCursor = { userId: string; subjectType: string; subjectId: string };
export type ReplicationProgress = {
  schema: 1; cursor: ReplicationCursor | null; processed: number; verified: number;
  replicated: number; unchanged: number; alreadyActive: number; complete: boolean;
};
export const initialReplicationProgress = (): ReplicationProgress => ({
  schema: 1, cursor: null, processed: 0, verified: 0, replicated: 0, unchanged: 0, alreadyActive: 0, complete: false,
});

/** Sequential bounded export; checkpoints advance only after a verified subject.
 * A failure stops the run so resume cannot silently skip a failed subject.
 * This function has no activation/compaction code path.
 */
export async function runHistoryReplication(
  client: any, store: ObjectStore, mode: 'replicate' | 'verify', limit = 200,
  progress = initialReplicationProgress(),
  checkpoint: (state: ReplicationProgress) => Promise<void> = async () => {},
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100000) throw new Error('Invalid replication limit');
  if (progress.schema !== 1 || progress.complete) throw new Error('Start a fresh replication checkpoint');
  let remaining = limit;
  while (remaining) {
    const after = progress.cursor;
    const result = await client.rpc('r2_history_subjects', {
      p_after_user: after?.userId || null, p_after_type: after?.subjectType || null,
      p_after_id: after?.subjectId || null, p_limit: Math.min(100, remaining),
    });
    if (result.error || !Array.isArray(result.data)) throw new Error('Could not enumerate history subjects');
    if (!result.data.length) { progress = { ...progress, complete: true }; await checkpoint(progress); break; }
    for (const row of result.data) {
      const subject: HistorySubject = { userId: row.user_id, playerTag: row.player_tag,
        ...(row.subject_type === 'friend' ? { friendId: row.subject_id } : {}) };
      let unchanged = 0, replicated = 0, alreadyActive = 0;
      if (mode === 'replicate') {
        if (row.backend === 'r2') { alreadyActive = 1; }
        else {
          const mirrored = await mirrorHistoryToR2(client, subject, false, store);
          unchanged = mirrored.unchanged ? 1 : 0;
          replicated = unchanged ? 0 : 1;
        }
      }
      await verifyHistoryReplica(client, subject, store);
      const cursor = { userId: row.user_id, subjectType: row.subject_type, subjectId: row.subject_id };
      if (JSON.stringify(cursor) === JSON.stringify(progress.cursor)) throw new Error('History pagination made no progress');
      progress = { ...progress, cursor, processed: progress.processed + 1, verified: progress.verified + 1,
        replicated: progress.replicated + replicated, unchanged: progress.unchanged + unchanged,
        alreadyActive: progress.alreadyActive + alreadyActive };
      await checkpoint(progress);
      remaining--;
    }
  }
  return progress;
}
