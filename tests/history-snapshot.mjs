import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeLocalD1 } from './local-d1.mjs';
import { prepareSnapshot, importLocalHistory, exportLocalHistory, buildRollbackPlan } from '../scripts/history-snapshot.mjs';

let passed=0;
const check=(label,condition)=>{assert.ok(condition,label);passed++;console.log('PASS '+label);};
const rejects=(label,fn,pattern)=>{assert.throws(fn,pattern,label);passed++;console.log('PASS '+label);};
const now=Date.now();
const ttl=7*86400000;
const future=Math.floor(now/1000)*1000+3600000;
const item=(text,n=0)=>({name:'Тест',text,date:'12.12.2026',timestamp:now+n});
const original={inventory:['-10','-20','-30'],groups:[
  {chatId:'-10',expiresAt:future,history:[item('первое'),item('второе',1),item('второе',1)]},
  {chatId:'-20',expiresAt:now-1000,history:[item('expired')]},
  {chatId:'-30',expiresAt:now+30000,history:[item('near expiry')]}
]};
const canonical=prepareSnapshot(original);
check('snapshot has deterministic SHA-256',/^[a-f0-9]{64}$/.test(canonical.snapshotId)&&canonical.snapshotId===prepareSnapshot({...original,inventory:[...original.inventory].reverse(),groups:[...original.groups].reverse()}).snapshotId);
rejects('missing group rejected',()=>prepareSnapshot({...original,groups:original.groups.slice(1)}),/Incomplete/);
rejects('duplicate inventory rejected',()=>prepareSnapshot({...original,inventory:[...original.inventory,'-10']}),/repeated/);
rejects('duplicate group rejected',()=>prepareSnapshot({...original,groups:[...original.groups,original.groups[0]]}),/Incomplete/);
rejects('invalid history rejected',()=>prepareSnapshot({inventory:['-10'],groups:[{chatId:'-10',expiresAt:future,history:['bad']}]}),/Invalid history item/);
rejects('positive chat ID rejected',()=>prepareSnapshot({inventory:['10'],groups:[]}),/Invalid/);
rejects('oversized history rejected',()=>prepareSnapshot({inventory:['-10'],groups:[{chatId:'-10',expiresAt:future,history:Array.from({length:201},()=>item('x'))}]}),/Invalid history size/);

const {sql,db}=makeLocalD1();
sql.prepare('INSERT INTO telegram_updates VALUES (?,?)').run(1,now);
rejects('tampered checksum rejected',()=>importLocalHistory(sql,{...canonical,snapshotId:'0'.repeat(64)},{now}),/checksum/);
check('failed verification leaves target empty',exportLocalHistory(sql).groups.length===0);
const effective=importLocalHistory(sql,canonical,{now});
check('import verified by canonical hash',exportLocalHistory(sql).snapshotId===effective.snapshotId);
check('expired content discarded but marker preserved',effective.groups.find(g=>g.chatId==='-20').history.length===0);
check('duplicate identical legacy messages preserved',effective.groups.find(g=>g.chatId==='-10').history.length===3);
check('absolute expiry preserved',effective.groups.find(g=>g.chatId==='-10').expiresAt===future);
check('import never activates worker',sql.prepare('SELECT ready FROM group_history_control').get().ready===0);
check('import preserves deduplication claims',!!sql.prepare('SELECT 1 FROM telegram_updates WHERE update_id=1').get());
check('idempotent import',importLocalHistory(sql,canonical,{now}).snapshotId===effective.snapshotId);
const plan=buildRollbackPlan(effective,now);
check('active key has exact absolute seconds',plan.find(p=>p.key==='chat_messages:-10').expiration===future/1000);
check('expired key deleted in plan',plan.find(p=>p.key==='chat_messages:-20').action==='delete');
check('near-expiry key waits rather than extending TTL',plan.find(p=>p.key==='chat_messages:-30').action==='wait');
rejects('changed snapshot requires explicit replacement',()=>importLocalHistory(sql,{...original,groups:original.groups.map(g=>g.chatId==='-10'?{...g,history:[item('changed')]}:g)},{now}),/explicit replacement/);

const source=fs.readFileSync(new URL('../worker.js',import.meta.url),'utf8');
let network=0,kvCalls=0,metrics=0;
const mockFetch=async()=>{network++;throw Error('network must not be used');};
const api=new Function('fetch','console',source.replace('export default {','const worker = {')+'\nreturn {worker,saveChatMessage,groupHistoryReady,claimTelegramUpdate,cleanupTelegramUpdates,cleanupGroupHistory};')(mockFetch,{log(){},warn(){},error(){}});
const env={BOT_TOKEN:'test',GEMINI_API_KEY:'test',WEBHOOK_SECRET:'test',BAD_VESTI_DB:db,CHAT_HISTORY:{async get(){kvCalls++;return null;},async put(){kvCalls++;}},VESTI_METRICS:{writeDataPoint(){metrics++;}}};
const message={chat:{id:-10,type:'group',title:'Synthetic'},from:{first_name:'Test'},message_id:7,date:Math.floor(now/1000),text:'new'};
const request=()=>new Request('https://example.invalid/',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':'test'},body:JSON.stringify({update_id:77,message})});
check('disabled cutover rejects webhook', (await api.worker.fetch(request(),env)).status===503);
check('disabled cutover creates no claim or external side effect',!sql.prepare('SELECT 1 FROM telegram_updates WHERE update_id=77').get()&&network===0&&kvCalls===0&&metrics===0);
let scheduled=0;
await api.worker.scheduled({cron:'0 18 * * *'},env,{waitUntil(){scheduled++;}});
check('disabled cutover suppresses evening cron',scheduled===0);
await api.worker.scheduled({cron:'*/15 * * * *'},env,{waitUntil(){scheduled++;}});
check('disabled cutover suppresses health cron',scheduled===0);
await api.worker.scheduled({cron:'*/15 * * * *'},
  {...env,ADMIN_USER_ID:'123',HEALTH_ALERT_CHAT_ID:'123'},
  {waitUntil(){scheduled++;}});
check('planned pause suppresses configured owner alerts',
  scheduled===0&&network===0&&kvCalls===0);

sql.prepare('UPDATE group_history_control SET ready=1,snapshot_id=?').run('bad');
check('invalid snapshot hash rejects webhook',(await api.worker.fetch(request(),env)).status===503);
sql.prepare('UPDATE group_history_control SET snapshot_id=?').run(effective.snapshotId);
check('valid activated snapshot accepted by gate',await api.groupHistoryReady(env));
rejects('active target cannot be overwritten',()=>importLocalHistory(sql,canonical,{replace:true,now}),/active/);
check('new message recorded in active D1',await api.saveChatMessage(env,message,77));
const before=exportLocalHistory(sql);
check('new history retains old messages',before.groups.find(g=>g.chatId==='-10').history.map(i=>i.text).join('|')==='первое|второе|второе|new');
check('new write renews group expiry',before.groups.find(g=>g.chatId==='-10').expiresAt>=now+ttl);
sql.prepare('UPDATE group_history_control SET ready=0').run();
check('paused gate rejects next request',(await api.worker.fetch(new Request('https://example.invalid/',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':'test'},body:JSON.stringify({update_id:78,message})}),env)).status===503);
const rollback=buildRollbackPlan(before,now);
const kv=new Map();
for(const op of rollback){if(op.action==='put')kv.set(op.key,{expiration:op.expiration,value:op.value});else if(op.action==='delete')kv.delete(op.key);}
const old=kv.get('chat_messages:-10');
check('rollback plan carries current D1 history',JSON.stringify(JSON.parse(old.value))===JSON.stringify(before.groups.find(g=>g.chatId==='-10').history));
// Simulate messages received by the old KV writer after rollback.
const resumed=before.groups.map(g=>g.chatId==='-10'?{...g,expiresAt:old.expiration*1000,history:[...JSON.parse(old.value),item('written during rollback')]}:g);
rejects('replacement cannot omit known chat',()=>importLocalHistory(sql,{inventory:['-10'],groups:[resumed.find(g=>g.chatId==='-10')]},{replace:true,now}),/omits/);
const migrated=importLocalHistory(sql,{inventory:before.inventory,groups:resumed},{replace:true,now});
check('re-cutover snapshot includes rollback-period messages',migrated.groups.find(g=>g.chatId==='-10').history.at(-1).text==='written during rollback');
check('re-cutover remains disabled pending review',sql.prepare('SELECT ready FROM group_history_control').get().ready===0);
check('re-cutover preserves prior update claims',!!sql.prepare('SELECT 1 FROM telegram_updates WHERE update_id=77').get());
check('re-cutover verifies full snapshot hash',exportLocalHistory(sql).snapshotId===migrated.snapshotId);
// Race: capture the gate, then close it before any write.
sql.exec('UPDATE group_history_control SET ready=1,generation=generation+1');
const stale=await api.groupHistoryReady(env);
sql.exec('UPDATE group_history_control SET ready=0');
const oldClaim=999001;
sql.prepare('INSERT INTO telegram_updates VALUES (?,?)').run(oldClaim,now-4*86400000);
const rowsBefore=JSON.stringify(sql.prepare('SELECT * FROM group_history ORDER BY id').all());
const statesBefore=JSON.stringify(sql.prepare('SELECT * FROM group_history_state ORDER BY chat_id').all());
await assert.rejects(api.saveChatMessage(env,message,999002,stale),/paused or generation/);
check('late group batch cannot write after pause',!sql.prepare('SELECT 1 FROM telegram_updates WHERE update_id=999002').get()&&JSON.stringify(sql.prepare('SELECT * FROM group_history ORDER BY id').all())===rowsBefore&&JSON.stringify(sql.prepare('SELECT * FROM group_history_state ORDER BY chat_id').all())===statesBefore);
await assert.rejects(api.claimTelegramUpdate(env,999003,stale),/paused or generation/);
check('late ordinary claim rejected after pause',!sql.prepare('SELECT 1 FROM telegram_updates WHERE update_id=999003').get());
await api.cleanupTelegramUpdates(env,stale);
await api.cleanupGroupHistory(env,stale);
check('late cleanup preserves claims and history',!!sql.prepare('SELECT 1 FROM telegram_updates WHERE update_id=?').get(oldClaim)&&JSON.stringify(sql.prepare('SELECT * FROM group_history ORDER BY id').all())===rowsBefore);
sql.exec('UPDATE group_history_control SET ready=1,generation=generation+1');
await assert.rejects(api.saveChatMessage(env,message,999004,stale),/paused or generation/);
await assert.rejects(api.claimTelegramUpdate(env,999005,stale),/paused or generation/);
check('previous generation cannot write after reopening same snapshot',!sql.prepare('SELECT 1 FROM telegram_updates WHERE update_id IN (999004,999005)').get());
check('current generation accepts ordinary claim',await api.claimTelegramUpdate(env,999005));
// Simulate pause exactly after the webhook reads its active gate.
const originalPrepare=db.prepare;
let armed=true;
db.prepare=function(query){
  const stmt=originalPrepare.call(this,query);
  if(!query.includes('SELECT ready,snapshot_id,generation'))return stmt;
  return {bind(...args){const bound=stmt.bind(...args);return {...bound,async first(){const row=await bound.first();if(armed){armed=false;sql.exec('UPDATE group_history_control SET ready=0');}return row;}};}};
};
const raceUpdate={update_id:999006,message:{...message,message_id:99}};
const raceRequest=new Request('https://example.invalid/',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':'test'},body:JSON.stringify(raceUpdate)});
const beforeEffects=[network,kvCalls,metrics];
check('webhook paused between gate and transaction returns 503',(await api.worker.fetch(raceRequest,env)).status===503);
check('racing webhook leaves no claim or external side effect',!sql.prepare('SELECT 1 FROM telegram_updates WHERE update_id=999006').get()&&JSON.stringify(beforeEffects)===JSON.stringify([network,kvCalls,metrics]));
db.prepare=originalPrepare;
sql.close();
console.log(passed+'/'+passed+' offline history migration and rollback checks passed.');
