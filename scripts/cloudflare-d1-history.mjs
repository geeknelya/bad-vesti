// Administrative D1 adapter. Importing the module performs no network calls.
// Never invoke against production without owner approval and drained writers.
import { prepareSnapshot } from './history-snapshot.mjs';

const requireThat=(ok,message)=>{if(!ok) throw Error(message);};
const validHash=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const PAGE=100;

export function createD1HistoryClient({accountId,databaseId,token,fetchImpl=globalThis.fetch}) {
  requireThat(typeof accountId==='string'&&/^[a-f0-9]{32}$/i.test(accountId)&&typeof databaseId==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(databaseId),'Invalid D1 resource ID');
  requireThat(typeof token==='string'&&token.trim()&&typeof fetchImpl==='function','D1 credential and fetch required');
  const url='https://api.cloudflare.com/client/v4/accounts/'+accountId+'/d1/database/'+databaseId+'/query';
  async function request(body,count) {
    let payload;
    try {
      const response=await fetchImpl(url,{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(25000)});
      if(!response.ok) throw Error('HTTP '+response.status);
      payload=await response.json();
    } catch {throw Error('Cloudflare D1 request failed; outcome may be unknown');}
    requireThat(payload.success===true&&Array.isArray(payload.result)&&payload.result.length===count,'Invalid D1 response');
    return payload.result.map(result=>{
      requireThat(result.success===true&&Array.isArray(result.results)&&Number.isSafeInteger(result.meta?.changes)&&result.meta.changes>=0,'D1 query failed');
      return {rows:result.results,changes:result.meta.changes};
    });
  }
  return {
    async query(sql,params=[]){return (await request({sql,params:params.map(String)},1))[0];},
    async batch(statements){requireThat(Array.isArray(statements)&&statements.length>0,'Empty D1 batch');return request({batch:statements.map(({sql,params=[]})=>({sql,params:params.map(String)}))},statements.length);}
  };
}

async function control(client) {
  const {rows}=await client.query('SELECT snapshot_id,ready,generation FROM group_history_control WHERE singleton=1');
  requireThat(rows.length<=1,'Invalid D1 cutover state');
  const row=rows[0];
  if(row) requireThat(validHash(row.snapshot_id)&&(row.ready===0||row.ready===1)&&Number.isSafeInteger(row.generation)&&row.generation>=0,'Invalid D1 cutover state');
  return row??null;
}

const validGeneration=value=>Number.isSafeInteger(value)&&value>=0;
const sameControl=(a,b)=>JSON.stringify(a)===JSON.stringify(b);

async function operationCounts(client) {
  const {rows}=await client.query('SELECT count(*) AS pending, COALESCE(sum(uncertain),0) AS uncertain FROM group_history_operations');
  const row=rows[0];
  requireThat(rows.length===1&&Number.isSafeInteger(row?.pending)&&row.pending>=0&&Number.isSafeInteger(row.uncertain)&&row.uncertain>=0&&row.uncertain<=row.pending,'Invalid operation journal');
  return row;
}

async function requireDrained(client) {
  const counts=await operationCounts(client);
  requireThat(counts.pending===0,'Unfinished or uncertain operations; migration blocked');
}

// Read-only status; no message text or identifiers are returned.
export async function getCutoverStatus(client) {
  const state=await control(client);
  const counts=await operationCounts(client);
  const after=await control(client);
  requireThat(sameControl(state,after),'Cutover state changed; retry status');
  return {state,...counts,drained:state?.ready===0&&counts.pending===0};
}

// Closing admission is atomic, but does NOT wait for running operations.
export async function pauseD1History(client,{confirmPause=false,expectedGeneration,expectedSnapshotId}={}) {
  requireThat(confirmPause===true&&validGeneration(expectedGeneration)&&validHash(expectedSnapshotId),'Explicit pause approval and expected state required');
  const state=await control(client);
  requireThat(state&&state.generation===expectedGeneration&&state.snapshot_id===expectedSnapshotId,'D1 control changed');
  if(state.ready===1) {
    const result=await client.query('UPDATE group_history_control SET ready=0 WHERE singleton=1 AND ready=1 AND generation=? AND snapshot_id=?',[expectedGeneration,expectedSnapshotId]);
    requireThat(result.changes===1,'D1 pause CAS failed');
  }
  const status=await getCutoverStatus(client);
  requireThat(status.state?.ready===0&&status.state.generation===expectedGeneration&&status.state.snapshot_id===expectedSnapshotId,'D1 pause not confirmed');
  return status;
}

// Exactly one exclusive operator; never use concurrent admin imports.
// External/legacy writers must be independently stopped and drained.
// Reverify actual content, then atomically compare state and empty journal.
export async function activateD1History(client,{confirmFrozen=false,confirmExclusive=false,confirmActivation=false,expectedGeneration,expectedSnapshotId,approvedSnapshotId}={}) {
  requireThat(confirmFrozen===true&&confirmExclusive===true&&confirmActivation===true&&validGeneration(expectedGeneration)&&expectedGeneration<Number.MAX_SAFE_INTEGER&&validHash(expectedSnapshotId)&&validHash(approvedSnapshotId),'Explicit activation approvals and expected state required');
  const before=await control(client);
  requireThat(before?.ready===0&&before.generation===expectedGeneration&&before.snapshot_id===expectedSnapshotId,'D1 control changed or not paused');
  const snapshot=await exportD1History(client,{confirmFrozen:true});
  requireThat(snapshot.snapshotId===approvedSnapshotId,'Actual D1 snapshot differs from approval');
  const result=await client.query('UPDATE group_history_control SET ready=1,generation=generation+1,snapshot_id=? WHERE singleton=1 AND ready=0 AND generation=? AND snapshot_id=? AND NOT EXISTS (SELECT 1 FROM group_history_operations)',[approvedSnapshotId,expectedGeneration,expectedSnapshotId]);
  requireThat(result.changes===1,'D1 activation CAS failed; inspect state before retrying');
  const state=await control(client);
  requireThat(state?.ready===1&&state.generation===expectedGeneration+1&&state.snapshot_id===approvedSnapshotId,'Activation not confirmed; inspect state');
  return {ready:true,generation:state.generation,snapshotId:state.snapshot_id};
}

// A read is only meaningful with ALL writers stopped and drained.
// Control state is checked before and after the paginated export.
export async function exportD1History(client,{confirmFrozen=false}={}) {
  requireThat(confirmFrozen===true,'Frozen and drained writers required');
  const before=await control(client);
  requireThat(before?.ready!==1,'D1 history is active');
  await requireDrained(client);
  const groups=[];
  let cursor='';
  while(true) {
    const {rows}=await client.query('SELECT chat_id,expires_at FROM group_history_state WHERE chat_id>? ORDER BY chat_id LIMIT ?', [cursor,PAGE]);
    requireThat(rows.length<=PAGE,'Invalid D1 inventory page');
    for(const row of rows) {
      requireThat(typeof row.chat_id==='string'&&row.chat_id>cursor,'Invalid D1 inventory order');
      cursor=row.chat_id;
      const history=(await client.query('SELECT name,text,date,timestamp FROM group_history WHERE chat_id=? ORDER BY id LIMIT 201',[cursor])).rows;
      groups.push({chatId:cursor,expiresAt:row.expires_at,history});
    }
    if(rows.length<PAGE) break;
  }
  const orphan=await client.query('SELECT 1 FROM group_history h LEFT JOIN group_history_state s ON s.chat_id=h.chat_id WHERE s.chat_id IS NULL LIMIT 1');
  requireThat(orphan.rows.length===0,'Orphan D1 history rows');
  await requireDrained(client);
  const after=await control(client);
  requireThat(sameControl(before,after),'D1 cutover state changed during export');
  return prepareSnapshot({inventory:groups.map(g=>g.chatId),groups});
}

// Initial import only. No replacement/deletion, no activation, no changes
// to telegram_updates. Partial batches are safe to retry for the same hash.
// A different snapshot requires an independently reviewed recovery procedure.
export async function importD1History(client,input,{confirmFrozen=false,approvedSnapshotId,now=Date.now()}={}) {
  requireThat(confirmFrozen===true&&validHash(approvedSnapshotId),'Explicit frozen snapshot approval required');
  const source=prepareSnapshot(input);
  requireThat(source.snapshotId===approvedSnapshotId&&input.snapshotId===source.snapshotId,'Snapshot checksum or approval mismatch');
  requireThat(Number.isSafeInteger(now)&&now>0,'Invalid clock');
  // Do not change the approved hash during retry. Expiry is enforced by
  // Worker reads, and cleanup can remove expired rows after activation.
  const snapshot=source;
  for(const g of snapshot.groups) {
    requireThat(Buffer.byteLength(JSON.stringify(g.history),'utf8')<1800000,'History JSON exceeds safe D1 parameter size');
  }
  const state=await control(client);
  requireThat(state?.ready!==1,'D1 history is active');
  const existing=await exportD1History(client,{confirmFrozen:true});
  if(!state) {
    requireThat(existing.inventory.length===0,'Nonempty D1 target requires separate replacement procedure');
    await client.query('INSERT INTO group_history_control(singleton,snapshot_id,ready) VALUES (1,?,0) ON CONFLICT(singleton) DO NOTHING',[snapshot.snapshotId]);
  }
  const stage=await control(client);
  requireThat(stage?.ready===0&&stage.snapshot_id===snapshot.snapshotId,'Different D1 staging snapshot; refuse import');
  requireThat(existing.inventory.every(id=>snapshot.inventory.includes(id)),'D1 contains unexpected group');
  // A retry never overwrites rows. Reject any conflicting state or history
  // before making more changes; the previous partial export is a prefix.
  for(const group of existing.groups) {
    const expected=snapshot.groups.find(g=>g.chatId===group.chatId);
    requireThat(group.expiresAt===expected.expiresAt&&group.history.length<=expected.history.length&&JSON.stringify(group.history)===JSON.stringify(expected.history.slice(0,group.history.length)),'Staged history conflicts with approved snapshot');
  }
  const guard='EXISTS (SELECT 1 FROM group_history_control WHERE singleton=1 AND ready=0 AND snapshot_id=? AND generation=?) AND NOT EXISTS (SELECT 1 FROM group_history_operations)';
  for(const group of snapshot.groups) {
    await client.query('INSERT INTO group_history_state(chat_id,expires_at) SELECT ?,? WHERE '+guard+' ON CONFLICT(chat_id) DO NOTHING',[group.chatId,group.expiresAt,snapshot.snapshotId,stage.generation]);
    if(group.history.length) {
      await client.query("INSERT INTO group_history(chat_id,entry_key,name,text,date,timestamp) SELECT ?, 'legacy:'||j.key, json_extract(j.value,'$.name'), json_extract(j.value,'$.text'), json_extract(j.value,'$.date'), json_extract(j.value,'$.timestamp') FROM json_each(?) j WHERE "+guard+" AND EXISTS (SELECT 1 FROM group_history_state WHERE chat_id=?) ORDER BY CAST(j.key AS INTEGER) ON CONFLICT(chat_id,entry_key) DO NOTHING",[group.chatId,JSON.stringify(group.history),snapshot.snapshotId,stage.generation,group.chatId]);
    }
  }
  const verified=await exportD1History(client,{confirmFrozen:true});
  const final=await control(client);
  requireThat(final?.ready===0&&final.generation===stage.generation&&final.snapshot_id===snapshot.snapshotId&&verified.snapshotId===snapshot.snapshotId,'D1 verification failed; leave processing disabled');
  return {snapshotId:verified.snapshotId,groups:verified.groups.length,rows:verified.groups.reduce((n,g)=>n+g.history.length,0),ready:false};
}

// Re-cutover after KV has been authoritative. The operator must retain
// both snapshots privately and explicitly approve both hashes. On a
// partial or ambiguous failure recapture the D1 preimage and approve it
// again; never enable readiness from this function.
export async function replaceD1History(client,input,{confirmFrozen=false,approvedSnapshotId,approvedD1SnapshotId,now=Date.now()}={}) {
  requireThat(confirmFrozen===true&&validHash(approvedSnapshotId)&&validHash(approvedD1SnapshotId),'Frozen writers and both approved snapshots required');
  requireThat(Number.isSafeInteger(now)&&now>0,'Invalid clock');
  const source=prepareSnapshot(input);
  requireThat(input.snapshotId===source.snapshotId&&approvedSnapshotId===source.snapshotId,'Snapshot checksum or approval mismatch');
  requireThat(source.groups.every(g=>Buffer.byteLength(JSON.stringify(g.history),'utf8')<1800000),'History JSON exceeds safe D1 parameter size');
  const state=await control(client);
  requireThat(state?.ready===0,'D1 must be initialized and paused');
  const old=await exportD1History(client,{confirmFrozen:true});
  requireThat(old.snapshotId===approvedD1SnapshotId,'D1 preimage changed');
  const groups=[...source.groups];
  for(const previous of old.groups) {
    if(source.inventory.includes(previous.chatId)) continue;
    // A missing active key is not proof of expiry. Require independent
    // confirmation of absence via the reviewed inventory, plus old expiry.
    requireThat(previous.expiresAt<=now,'Missing previously active group; refuse replacement');
    groups.push({chatId:previous.chatId,expiresAt:previous.expiresAt,history:[]});
  }
  const expected=prepareSnapshot({inventory:groups.map(g=>g.chatId),groups});
  const guard='EXISTS (SELECT 1 FROM group_history_control WHERE singleton=1 AND ready=0 AND snapshot_id=? AND generation=?) AND NOT EXISTS (SELECT 1 FROM group_history_operations)';
  for(const g of expected.groups) {
    const current=await control(client);
    requireThat(current?.ready===0&&current.generation===state.generation&&current.snapshot_id===state.snapshot_id,'D1 control changed; keep writers paused');
    const statements=[
      {sql:'DELETE FROM group_history WHERE chat_id=? AND '+guard,params:[g.chatId,state.snapshot_id,state.generation]},
      {sql:'INSERT INTO group_history_state(chat_id,expires_at) SELECT ?,? WHERE '+guard+' ON CONFLICT(chat_id) DO UPDATE SET expires_at=excluded.expires_at',params:[g.chatId,g.expiresAt,state.snapshot_id,state.generation]},
      {sql:"INSERT INTO group_history(chat_id,entry_key,name,text,date,timestamp) SELECT ?, 'legacy:'||j.key, json_extract(j.value,'$.name'), json_extract(j.value,'$.text'), json_extract(j.value,'$.date'), json_extract(j.value,'$.timestamp') FROM json_each(?) j WHERE "+guard+" ORDER BY CAST(j.key AS INTEGER)",params:[g.chatId,JSON.stringify(g.history),state.snapshot_id,state.generation]}
    ];
    await client.batch(statements);
  }
  const verified=await exportD1History(client,{confirmFrozen:true});
  requireThat(verified.snapshotId===expected.snapshotId,'D1 replacement verification failed');
  const changed=await client.query('UPDATE group_history_control SET snapshot_id=? WHERE singleton=1 AND ready=0 AND snapshot_id=? AND generation=? AND NOT EXISTS (SELECT 1 FROM group_history_operations)',[expected.snapshotId,state.snapshot_id,state.generation]);
  requireThat(changed.changes===1,'D1 control changed; keep writers paused');
  const final=await control(client);
  requireThat(final?.ready===0&&final.generation===state.generation&&final.snapshot_id===expected.snapshotId,'D1 final verification failed');
  return {snapshotId:expected.snapshotId,groups:expected.groups.length,rows:expected.groups.reduce((n,g)=>n+g.history.length,0),ready:false};
}
