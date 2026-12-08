const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {collect} = require('./gc.cjs');
function setup(n=1) {
  const user_id = randomUUID();
  const data = Array.from({length:n},()=>({user_id,object_key:'history-v1/'+user_id+'/'+randomUUID()+'/'+randomUUID()+'.json.gz',
    status:'deleting',created_at:'2026-01-01T00:00:00Z',delete_claimed_at:'2026-01-04T00:00:01Z'}));
  const removed=[], acknowledged=[];
  const db={rpc:async name=>{assert.equal(name,'r2_history_gc_claim');return {data:data.splice(0,200)}},
    from(name){assert.equal(name,'r2_history_objects');return this},delete(){return this},
    eq(k,v){assert.deepEqual([k,v],['status','deleting']);return this},
    in(k,keys){assert.equal(k,'object_key');acknowledged.push(...keys);return {count:keys.length}}};
  const store={delete:async key=>removed.push(key)};
  return {data,db,store,removed,acknowledged,run:limit=>collect(db,store,()=>{},limit)};
}
test('bounds work, resumes and stops on empty',async()=>{
  const h=setup(201);
  assert.equal(await h.run(1),200);assert.equal(await h.run(),1);assert.equal(await h.run(),0);
  assert.deepEqual(h.removed,h.acknowledged);
});
test('rejects malformed, young, foreign or unclaimed objects before any delete',async()=>{
  for(const bad of [{status:'committed'},{user_id:randomUUID()},{object_key:'other'},{created_at:'2026-01-03'},{delete_claimed_at:null}]){
    const h=setup(2);Object.assign(h.data[1],bad);await assert.rejects(h.run(),/invalid claim/);assert.equal(h.removed.length,0);
  }
});
test('keeps metadata when storage fails',async()=>{
  const h=setup();h.store.delete=async()=>{throw Error()};await assert.rejects(h.run(),/storage/);assert.equal(h.acknowledged.length,0);
});
test('fails closed on claim errors and missing acknowledgements',async()=>{
  const h=setup();h.db.rpc=async()=>({error:true});await assert.rejects(h.run(),/claim/);
  const j=setup();j.db.in=()=>({count:0});await assert.rejects(j.run(),/ack/);
});
