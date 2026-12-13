// Administrative rollback: no network on import; no automatic Worker switch.
// Use only with separately approved, frozen and drained writers.
import { createKVHistoryReader } from './cloudflare-history-reader.mjs';
import { exportD1History } from './cloudflare-d1-history.mjs';
import { prepareSnapshot, buildRollbackPlan } from './history-snapshot.mjs';

const requireThat=(ok,message)=>{if(!ok) throw Error(message);};
const validHash=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);

export function createKVHistoryRestorer({accountId,namespaceId,token,fetchImpl=globalThis.fetch}) {
  const reader=createKVHistoryReader({accountId,namespaceId,token,fetchImpl});
  const base='https://api.cloudflare.com/client/v4/accounts/'+accountId+'/storage/kv/namespaces/'+namespaceId+'/values/';
  async function mutate(method,key,expiration,value) {
    requireThat(/^chat_messages:-[1-9]\d*$/.test(key),'Refuse non-history key');
    const url=base+encodeURIComponent(key)+(method==='PUT'?'?expiration='+expiration:'');
    let payload;
    try {
      const response=await fetchImpl(url,{method,headers:{Authorization:'Bearer '+token,...(method==='PUT'?{'Content-Type':'application/octet-stream'}:{})},...(method==='PUT'?{body:value}:{}),redirect:'error',signal:AbortSignal.timeout(20000)});
      if(!response.ok) throw Error('HTTP '+response.status);
      payload=await response.json();
    } catch {throw Error('KV write failed; outcome may be unknown; keep writers paused');}
    requireThat(payload.success===true,'KV write not confirmed; keep writers paused');
  }
  return {...reader,
    async put(key,value,expiration) {
      requireThat(Number.isSafeInteger(expiration)&&expiration*1000-Date.now()>=60000,'KV expiry too close');
      await mutate('PUT',key,expiration,value);
    },
    async remove(key){await mutate('DELETE',key);}
  };
}

// The approved preimage must be saved privately by the operator before
// writes. A partially completed restore requires renewed preimage approval.
// Neither a successful API response nor matching reads prove global visibility.
export async function restoreKVHistory(kv,d1,{approvedSnapshotId,approvedKVSnapshotId,confirmFrozen=false,clock=Date.now}={}) {
  requireThat(confirmFrozen===true&&validHash(approvedSnapshotId)&&validHash(approvedKVSnapshotId),'Frozen writers and both approved snapshots required');
  const source=await exportD1History(d1,{confirmFrozen:true});
  requireThat(source.snapshotId===approvedSnapshotId,'D1 snapshot changed');
  const current=await kv.snapshotOnce();
  requireThat(current.snapshotId===approvedKVSnapshotId,'KV preimage changed');
  const second=await kv.snapshotOnce();
  requireThat(second.snapshotId===current.snapshotId,'KV preimage unstable');
  requireThat(current.inventory.every(id=>source.inventory.includes(id)),'Unexpected KV history key; refuse restore');
  const now=clock();
  const plan=buildRollbackPlan(source,now);
  requireThat(!plan.some(op=>op.action==='wait'),'Near-expiry history; wait for natural expiry before restoring');
  const currentById=new Map(current.groups.map(g=>[g.chatId,g]));
  let puts=0,deletes=0;
  for(const op of plan) {
    const id=op.key.slice('chat_messages:'.length);
    const previous=currentById.get(id);
    if(op.action==='delete') {
      if(previous){await kv.remove(op.key);deletes++;}
      continue;
    }
    requireThat(op.expiration*1000-clock()>=60000,'KV expiry too close; keep writers paused');
    if(previous&&previous.expiresAt===op.expiration*1000&&JSON.stringify(previous.history)===op.value) continue;
    await kv.put(op.key,op.value,op.expiration);
    puts++;
  }
  const expectedGroups=plan.filter(op=>op.action==='put').map(op=>({chatId:op.key.slice('chat_messages:'.length),expiresAt:op.expiration*1000,history:JSON.parse(op.value)}));
  const expected=prepareSnapshot({inventory:expectedGroups.map(g=>g.chatId),groups:expectedGroups});
  const verified=await kv.snapshotOnce();
  const confirmed=await kv.snapshotOnce();
  requireThat(verified.snapshotId===expected.snapshotId&&confirmed.snapshotId===expected.snapshotId,'KV verification failed; keep writers paused');
  const finalSource=await exportD1History(d1,{confirmFrozen:true});
  requireThat(finalSource.snapshotId===source.snapshotId,'D1 changed during restore; keep writers paused');
  return {snapshotId:expected.snapshotId,puts,deletes,verifiedAPI:true,globalVisibilityVerified:false,ready:false};
}
