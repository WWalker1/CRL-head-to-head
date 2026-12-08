// Separate Railway cron. Only the database may nominate unreferenced objects.
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const keyPattern = new RegExp('^history-v1/(' + uuid + ')/' + uuid + '/' + uuid + '\\.json\\.gz$');
async function collect(db, store, report, maxBatches = 15) {
  let deleted = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const {data, error} = await db.rpc('r2_history_gc_claim');
    if (error || !Array.isArray(data) || data.length > 200) throw Error('claim');
    if (!data.length) break;
    for (const row of data) {
      const match = keyPattern.exec(row.object_key);
      if (!match || match[1] !== row.user_id || row.status !== 'deleting' ||
          !(Date.parse(row.delete_claimed_at) - Date.parse(row.created_at) >= 72*3600000))
        throw Error('invalid claim');
    }
    for (let i = 0; i < data.length; i += 20) {
      const keys = data.slice(i,i+20).map(row => row.object_key);
      // A failed chunk stays claimed for retry. Repeated R2 deletes are idempotent.
      const results = await Promise.allSettled(keys.map(key => store.delete(key)));
      if (results.some(r => r.status === 'rejected')) throw Error('storage');
      const ack = await db.from('r2_history_objects').delete({count:'exact'})
        .eq('status','deleting').in('object_key',keys);
      if (ack.error || ack.count !== keys.length) throw Error('ack');
      deleted += keys.length;
    }
    report({event:'history_gc_batch', deleted});
    if (data.length < 200) break;
  }
  return deleted;
}
module.exports = {collect};
if (require.main === module) {
  const report = value => console.log(JSON.stringify(value));
  const timeout = setTimeout(() => {report({event:'history_gc_timeout'}); process.exit(1);}, 15*60*1000);
  (async () => {
    const {createClient} = require('@supabase/supabase-js');
    const {createR2Store} = require('./dist/lib/r2-objects.js');
    const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY,
      {auth:{persistSession:false,autoRefreshToken:false},global:{fetch:(url,opts)=>fetch(url,{...opts,signal:AbortSignal.timeout(30000)})}});
    const deleted = await collect(db,createR2Store(),report);
    report({event:'history_gc_complete',deleted});
  })().catch(err => {
    report({event:'history_gc_failed',stage:['claim','invalid claim','storage','ack'].includes(err.message)?err.message:'setup'});
    process.exitCode=1;
  }).finally(()=>clearTimeout(timeout));
}
