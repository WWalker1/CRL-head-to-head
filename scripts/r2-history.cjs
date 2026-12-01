// Operator tool; never scheduled by the web app or the nightly sync.
// Compile first: node workers/nightly-sync/build.cjs
const { createClient } = require('@supabase/supabase-js');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { runHistoryReplication, initialReplicationProgress } = require('../workers/nightly-sync/dist/lib/r2-replication.js');
const { createR2Store, encodeSnapshot, sha256, decodeSnapshot } = require('../workers/nightly-sync/dist/lib/r2-objects.js');
const { mirrorHistoryToR2, historyManifest, readR2Payloads, hydrateHistory, verifyHistoryReplica } = require('../workers/nightly-sync/dist/lib/r2-history.js');

async function main() {
  const args = process.argv.slice(2);
  const option = name => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1]; };
  const positional = args.filter((value, index) => value !== '--execute' && value !== '--restart' && !['--limit', '--checkpoint'].includes(value) && !['--limit', '--checkpoint'].includes(args[index - 1]));
  const [action, userId, playerTag, friendId] = positional;
  const execute = process.argv.includes('--execute');
  if (!['inspect', 'mirror', 'activate', 'compact', 'restore', 'gc', 'smoke', 'verify', 'replicate-all', 'verify-all'].includes(action)) {
    throw new Error('Usage: r2-history.cjs inspect|mirror|activate|compact|restore USER_ID PLAYER_TAG [FRIEND_ID] [--execute], or gc|smoke [--execute]');
  }
  if (!['inspect', 'verify', 'verify-all'].includes(action) && !execute) { console.log(JSON.stringify({ action, dryRun: true, message: 'No change made. Add --execute in the intended test/production environment.' })); return; }
  const store = createR2Store();
  if (action === 'smoke') {
    const key = 'history-v1/probe/' + randomUUID() + '/' + randomUUID() + '.json.gz';
    const bytes = encodeSnapshot({ probe: true });
    let failure;
    try {
      await store.put(key, bytes);
      if (!decodeSnapshot(await store.get(key), sha256(bytes)).probe) throw new Error('Probe verification failed');
    } catch (error) { failure = error; throw error; }
    finally {
      // Cleanup must not hide the original upload/read failure.
      try { await store.delete(key); } catch (error) { if (!failure) throw error; }
    }
    console.log(JSON.stringify({ action, success: true })); return;
  }
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) throw new Error('Missing database server configuration');
  const client = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30000) }) },
  });
  if (['replicate-all', 'verify-all'].includes(action)) {
    const file = path.resolve(option('--checkpoint') || '.local/r2-' + action + '.json');
    const scopeHash = sha256(JSON.stringify([process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.R2_ENDPOINT, process.env.R2_BUCKET, action]));
    let progress = initialReplicationProgress();
    if (!args.includes('--restart')) {
      try {
        const saved = JSON.parse(await fs.readFile(file, 'utf8'));
        if (saved.scopeHash !== scopeHash) throw new Error('Checkpoint belongs to a different database, bucket or action');
        progress = saved.progress;
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const checkpoint = async state => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const temporary = file + '.' + randomUUID() + '.tmp';
      await fs.writeFile(temporary, JSON.stringify({ scopeHash, progress: state }), { mode: 0o600 });
      await fs.rename(temporary, file);
    };
    const result = await runHistoryReplication(client, store, action === 'replicate-all' ? 'replicate' : 'verify', Number(option('--limit') || 200), progress, checkpoint);
    // Checkpoints contain owner IDs, but logs contain aggregate counts only.
    const { cursor, ...counts } = result;
    console.log(JSON.stringify({ action, ...counts })); return;
  }
  if (action === 'gc') {
    const claimed = await client.rpc('r2_history_gc_claim');
    if (claimed.error) throw new Error('Garbage collection claim failed');
    let deleted = 0;
    for (const object of claimed.data || []) {
      await store.delete(object.object_key);
      const result = await client.from('r2_history_objects').delete().eq('object_key', object.object_key).eq('status', 'deleting');
      if (result.error) throw new Error('Garbage collection acknowledgement failed');
      deleted++;
    }
    console.log(JSON.stringify({ action, deleted, morePossible: deleted === 200 })); return;
  }
  if (!userId || !playerTag) throw new Error('User ID and player tag required');
  const subject = { userId, playerTag, ...(friendId ? { friendId } : {}) };
  const scope = { p_user_id: userId, p_subject_type: friendId ? 'friend' : 'player', p_subject_id: friendId || playerTag };
  if (['mirror', 'activate'].includes(action)) {
    const state = await mirrorHistoryToR2(client, subject, action === 'activate', store);
    console.log(JSON.stringify({ action, backend: state.backend, revision: state.revision })); return;
  }
  if (action === 'verify') { console.log(JSON.stringify(await verifyHistoryReplica(client, subject, store))); return; }
  const exported = await client.rpc('r2_history_export', scope);
  if (exported.error) throw new Error('History index export failed');
  const state = await historyManifest(client, subject);
  if (!state || state.backend !== 'r2') throw new Error('Subject is not R2 backed');
  const payloads = action === 'restore' && exported.data.rows.every(row => row.opponent_deck && (row.player_deck || row.friend_deck))
    ? exported.data.rows : await readR2Payloads(store, state, subject);
  const full = hydrateHistory(exported.data.rows, payloads);
  if (action === 'inspect') {
    console.log(JSON.stringify({ action, backend: state.backend, revision: state.revision, matches: full.length, verified: true })); return;
  }
  const result = action === 'restore'
    ? await client.rpc('r2_history_restore', { ...scope, p_revision: state.revision, p_rows: full })
    : await client.rpc('r2_history_compact', { ...scope, p_revision: state.revision });
  if (result.error) throw new Error(action + ' refused; verify cohort revision and mirror window');
  console.log(JSON.stringify({ action, success: true }));
}
module.exports = { main };
if (require.main === module) main().catch(error => {
  // These messages deliberately omit secrets, object contents, and raw database errors.
  console.error(error instanceof Error ? error.message : 'History operation failed');
  process.exitCode = 1;
});
