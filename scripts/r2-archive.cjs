const {createClient} = require('@supabase/supabase-js');
const {historyManifest, mirrorHistoryToR2} = require('../workers/nightly-sync/dist/lib/r2-history.js');
const {createR2Store} = require('../workers/nightly-sync/dist/lib/r2-objects.js');
const {stageHistoryArchive, promoteArchive, rollbackArchive, readArchive} = require('../workers/nightly-sync/dist/lib/history-archive.js');

async function main() {
  const [action, rawLimit, type] = process.argv.slice(2);
  const limit = Number(rawLimit);
  if (!['stage','promote','verify','rollback'].includes(action) || !Number.isInteger(limit) || limit<1 || limit>100000 || (type && !['player','friend'].includes(type))) throw Error('Expected action, positive subject limit, and optional player or friend');
  const client = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY,{auth:{persistSession:false,autoRefreshToken:false}});
  const store = createR2Store();
  let after, processed=0, verified=0;
  while(processed<limit) {
    const page=await client.rpc('r2_history_subjects',{p_after_user:after?.user_id??null,p_after_type:after?.subject_type??null,p_after_id:after?.subject_id??null,p_limit:100});
    if(page.error) throw Error('Enumeration failed: '+page.error.message);
    if(!page.data.length) break;
    for(const row of page.data) {
      after=row;
      if(type && row.subject_type!==type) continue;
      const subject={userId:row.user_id,playerTag:row.player_tag,...(row.subject_type==='friend'?{friendId:row.subject_id}:{})};
      let manifest=await historyManifest(client,subject);
      if(action==='rollback') {
        if(manifest?.archive_version!==2) continue;
        await rollbackArchive(client,subject,store);
      } else if(action==='verify') {
        if(manifest?.archive_version!==2) throw Error('Unmigrated subject');
        await readArchive(store,manifest,subject);
        verified++;
      } else {
        if(manifest?.archive_version===2) continue;
        if(manifest?.backend!=='r2') {
          if(action==='stage') throw Error('Legacy subject requires initial replication');
          await mirrorHistoryToR2(client,subject,true,store);
        }
        if(action==='stage') await stageHistoryArchive(client,subject,store);
        else {
          await promoteArchive(client,subject,store);
          manifest=await historyManifest(client,subject);
          await readArchive(store,manifest,subject);
        }
        verified++;
      }
      processed++;
      if(processed%100===0) console.log(JSON.stringify({action,processed,verified}));
      if(processed===limit) break;
    }
  }
  console.log(JSON.stringify({action,processed,verified}));
}
module.exports={main};
if(require.main===module) main().catch(e=>{console.error(e.message);process.exitCode=1;});
