// Offline snapshot preparation and SQLite rehearsal only.
// No Cloudflare, Telegram, network, credentials, or Worker endpoints.
import { createHash } from 'node:crypto';

const MAX_HISTORY = 200;
const sha256 = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const requireThat = (ok, reason) => { if (!ok) throw Error(reason); };
const validId = id => typeof id === 'string' && /^-[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id));

export function prepareSnapshot(input) {
  requireThat(input && Array.isArray(input.inventory) && Array.isArray(input.groups), 'Snapshot inventory and groups required');
  const inventory = [...input.inventory].sort();
  requireThat(inventory.every(validId) && new Set(inventory).size === inventory.length, 'Invalid or repeated inventory ID');
  const groups = input.groups.map(group => {
    requireThat(group && validId(group.chatId), 'Invalid group ID');
    requireThat(Number.isSafeInteger(group.expiresAt) && group.expiresAt > 0, 'Invalid absolute expiry');
    requireThat(Array.isArray(group.history) && group.history.length <= MAX_HISTORY, 'Invalid history size');
    const history = group.history.map(item => {
      requireThat(item && typeof item === 'object' && !Array.isArray(item), 'Invalid history item');
      requireThat(['name','text','date'].every(key => typeof item[key] === 'string') &&
        item.text.length <= 1500 && Number.isSafeInteger(item.timestamp) && item.timestamp >= 0, 'Invalid history fields');
      return {name:item.name,text:item.text,date:item.date,timestamp:item.timestamp};
    });
    return {chatId:group.chatId,expiresAt:group.expiresAt,history};
  }).sort((a,b) => a.chatId < b.chatId ? -1 : a.chatId > b.chatId ? 1 : 0);
  requireThat(JSON.stringify(inventory) === JSON.stringify(groups.map(g=>g.chatId)), 'Incomplete or duplicate group snapshot');
  return {inventory,groups,snapshotId:sha256({inventory,groups})};
}

// Export is deterministic and includes inactive/expired groups so that
// old KV keys can be explicitly removed during a rollback.
export function exportLocalHistory(sql) {
  const groups=sql.prepare('SELECT chat_id,expires_at FROM group_history_state ORDER BY chat_id').all().map(row=>({
    chatId:row.chat_id,expiresAt:row.expires_at,
    history:sql.prepare('SELECT name,text,date,timestamp FROM group_history WHERE chat_id=? ORDER BY id').all(row.chat_id)
  }));
  const orphan=sql.prepare('SELECT 1 FROM group_history h LEFT JOIN group_history_state s ON s.chat_id=h.chat_id WHERE s.chat_id IS NULL LIMIT 1').get();
  requireThat(!orphan,'Orphan history rows');
  return prepareSnapshot({inventory:groups.map(g=>g.chatId),groups});
}

// Rehearsal against a LOCAL DatabaseSync instance. The operator still has to
// prove the inventory came from a complete frozen source, not a cached KV read.
// This function never enables readiness; activation requires explicit review.
export function importLocalHistory(sql,input,{replace=false,now=Date.now()}={}) {
  const snapshot=prepareSnapshot(input);
  if(input.snapshotId!==undefined) requireThat(input.snapshotId===snapshot.snapshotId,'Snapshot checksum mismatch');
  requireThat(Number.isSafeInteger(now),'Invalid clock');
  const effective=prepareSnapshot({inventory:snapshot.inventory,groups:snapshot.groups.map(g=>({...g,history:g.expiresAt<=now?[]:g.history}))});
  sql.exec('BEGIN IMMEDIATE');
  try {
    const control=sql.prepare('SELECT ready FROM group_history_control WHERE singleton=1').get();
    requireThat(control?.ready!==1,'History is active; refuse import');
    const old=exportLocalHistory(sql);
    if(old.groups.length && !replace) requireThat(old.snapshotId===effective.snapshotId,'Nonempty target requires explicit replacement');
    if(replace) requireThat(old.inventory.every(id=>effective.inventory.includes(id)),'Replacement omits previously known chat');
    sql.exec('DELETE FROM group_history; DELETE FROM group_history_state;');
    const state=sql.prepare('INSERT INTO group_history_state(chat_id,expires_at) VALUES (?,?)');
    const row=sql.prepare('INSERT INTO group_history(chat_id,entry_key,name,text,date,timestamp) VALUES (?,?,?,?,?,?)');
    for(const group of effective.groups) {
      state.run(group.chatId,group.expiresAt);
      group.history.forEach((item,i)=>row.run(group.chatId,'legacy:'+i,item.name,item.text,item.date,item.timestamp));
    }
    requireThat(exportLocalHistory(sql).snapshotId===effective.snapshotId,'Imported history verification failed');
    sql.prepare('INSERT INTO group_history_control(singleton,snapshot_id,ready) VALUES (1,?,0) ON CONFLICT(singleton) DO UPDATE SET snapshot_id=excluded.snapshot_id,ready=0').run(effective.snapshotId);
    sql.exec('COMMIT');
    return effective;
  } catch(error) { sql.exec('ROLLBACK'); throw error; }
}

// Produces a reviewable plan, not an actual KV write. KV expiration is
// absolute seconds; never round up and never silently shorten a live key.
export function buildRollbackPlan(input,now=Date.now()) {
  const snapshot=prepareSnapshot(input);
  if(input.snapshotId!==undefined) requireThat(input.snapshotId===snapshot.snapshotId,'Snapshot checksum mismatch');
  requireThat(Number.isSafeInteger(now),'Invalid clock');
  return snapshot.groups.map(group=>{
    const key='chat_messages:'+group.chatId;
    if(group.expiresAt<=now) return {key,action:'delete'};
    const expiration=Math.floor(group.expiresAt/1000);
    if(expiration*1000-now<60000) return {key,action:'wait',expiresAt:group.expiresAt};
    return {key,action:'put',expiration,value:JSON.stringify(group.history),sha256:sha256(group.history)};
  });
}
