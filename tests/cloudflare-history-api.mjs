import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCutover, help } from '../scripts/history-cutover-cli.mjs';
import assert from 'node:assert/strict';
import { makeLocalD1 } from './local-d1.mjs';
import { prepareSnapshot } from '../scripts/history-snapshot.mjs';
import { createKVHistoryReader, collectStableHistory } from '../scripts/cloudflare-history-reader.mjs';
import { createD1HistoryClient, importD1History, exportD1History, replaceD1History, getCutoverStatus, pauseD1History, activateD1History } from '../scripts/cloudflare-d1-history.mjs';
import { createKVHistoryRestorer, restoreKVHistory } from '../scripts/cloudflare-kv-restore.mjs';

// Real SQLite + synthetic HTTP responses. Never call a remote endpoint.
globalThis.fetch=async()=>{throw Error('Network disabled in test');};
let {sql}=makeLocalD1();
const accountId='a'.repeat(32),namespaceId='b'.repeat(32),databaseId='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',token='synthetic';
const now=Date.now(),expiry=Math.floor(now/1000)+3600;
const message=text=>({name:'Тест',text,date:'12.12.2026',timestamp:now});
const kvData=new Map([
 ['chat_messages:-10',{expiration:expiry,history:[message('первая'),message('вторая')]}],
 ['chat_messages:-20',{expiration:expiry,history:[message('другая группа')]}],
 ['unrelated',{expiration:expiry,history:[message('not history')]}]
]);
const calls=[];
let kvFault='',d1Fault='',checks=0,writes=0;
const ok=data=>Response.json({success:true,...data});
const check=(label,condition)=>{assert.ok(condition,label);checks++;console.log('PASS '+label);};
const rejects=async(label,fn,pattern)=>{await assert.rejects(fn,pattern,label);checks++;console.log('PASS '+label);};
const mockFetch=async(raw,options)=>{
 const url=new URL(raw);
 assert.equal(url.origin,'https://api.cloudflare.com');
 assert.equal(options.headers.Authorization,'Bearer synthetic');
 assert.equal(options.redirect,'error');
 calls.push({path:url.pathname,method:options.method});
 if(url.pathname.endsWith('/keys')){
   if(kvFault==='list-error') return Response.json({success:false},{status:500});
   assert.equal(url.searchParams.get('prefix'),'chat_messages:');
   const keys=[...kvData].filter(([key])=>key.startsWith('chat_messages:')).sort(([a],[b])=>a<b?-1:1);
   const offset=Number(url.searchParams.get('cursor')||0);
   const page=keys.slice(offset,offset+1).map(([name,value])=>({name,expiration:value.expiration}));
   const cursor=kvFault==='cursor-loop'?'1':offset+1<keys.length?String(offset+1):'';
   if(kvFault==='missing-info')return ok({result:page});
   if(kvFault==='invalid-cursor')return ok({result:page,result_info:{cursor:123}});
   if(!cursor&&kvFault==='terminal-omitted')return ok({result:page,result_info:{count:page.length}});
   if(!cursor&&kvFault==='terminal-null')return ok({result:page,result_info:{cursor:null}});
   if(kvFault==='early-terminal')return ok({result:page,result_info:{count:page.length}});
   return ok({result:page,result_info:{cursor}});
 }
 if(url.pathname.includes('/values/')){
   const key=decodeURIComponent(url.pathname.split('/values/')[1]);
   assert.match(key,/^chat_messages:-[1-9]\d*$/);
   const entry=kvData.get(key);
   if(options.method==='GET'){
     if(kvFault==='read-error'||!entry)return new Response('private body',{status:404});
     return new Response(kvFault==='bad-json'?'!':JSON.stringify(entry.history),{headers:{expiration:String(kvFault==='expiry-mismatch'?entry.expiration+1:entry.expiration)}});
   }
   if(kvFault==='write-error')return new Response('private body',{status:503});
   writes++;
   if(options.method==='PUT'){
     assert.equal(options.headers['Content-Type'],'application/octet-stream');
     kvData.set(key,{expiration:Number(url.searchParams.get('expiration')),history:JSON.parse(options.body)});
   }else if(options.method==='DELETE'){kvData.delete(key);}
   else throw Error('Unexpected KV method');
   return ok({result:null});
 }
 if(url.pathname.endsWith('/query')){
   assert.equal(options.method,'POST');
   const body=JSON.parse(options.body);
   if(body.batch){
     assert.ok(Array.isArray(body.batch)&&body.batch.length===3);
     sql.exec('BEGIN');
     try {
       const result=body.batch.map(({sql:query,params},i)=>{
         if(d1Fault==='replacement-fault'&&i===1)throw Error('synthetic batch failure');
         return {success:true,results:[],meta:{changes:Number(sql.prepare(query).run(...params).changes)}};
       });
       sql.exec('COMMIT');
       return ok({result});
     }catch(e){sql.exec('ROLLBACK');throw e;}
   }
   const {sql:query,params}=body;
   if(d1Fault==='bad-response')return ok({result:[]});
   if(d1Fault==='before-insert'&&query.startsWith('INSERT INTO group_history('))throw Error('synthetic network fault');
   if(d1Fault==='activation-race'&&query.startsWith('UPDATE group_history_control SET ready=1,generation=')){
     sql.prepare('INSERT INTO group_history_operations(operation_id,generation,kind,started_at) VALUES (?,?,?,?)').run('racing-op',0,'cron',now);
     d1Fault='';
   }
   const statement=sql.prepare(query);
   let rows=[],changes=0;
   if(query.startsWith('SELECT'))rows=statement.all(...params);
   else changes=Number(statement.run(...params).changes);
   if(d1Fault==='lost-ack'&&query.startsWith('INSERT INTO group_history(')){d1Fault='';throw Error('synthetic lost ack');}
   return ok({result:[{success:true,results:rows,meta:{changes}}]});
 }
 throw Error('Unexpected endpoint');
};
const config={accountId,namespaceId,token,fetchImpl:mockFetch};
const reader=createKVHistoryReader(config),kv=createKVHistoryRestorer(config);
const d1=createD1HistoryClient({accountId,databaseId,token,fetchImpl:mockFetch});
const capture=()=>collectStableHistory(reader,{expectedInventory:['-20','-10'],confirmFrozen:true});
await rejects('capture requires explicit freeze',()=>collectStableHistory(reader,{expectedInventory:['-10']}),/Frozen/);
check('no remote requests before approval',calls.length===0);
const snap=await capture();
check('pagination captures both history groups',snap.groups.length===2);
check('KV reads preserve text and absolute expiry',snap.groups[0].history[1].text==='вторая'&&snap.groups[0].expiresAt===expiry*1000);
check('collector performs GET only',calls.every(x=>x.method==='GET'));
await rejects('reviewed inventory mismatch stops capture',()=>collectStableHistory(reader,{expectedInventory:['-10'],confirmFrozen:true}),/differs/);
for(const [fault,pattern] of [['list-error',/HTTP 500/],['cursor-loop',/Repeated KV cursor|Duplicate key/],['read-error',/HTTP 404/],['bad-json',/Invalid KV history JSON/],['expiry-mismatch',/expiry changed/]]){
 kvFault=fault;
 await rejects('capture rejects '+fault,capture,pattern);
}
for(const variant of ['terminal-omitted','terminal-null']){
 kvFault=variant;
 check('valid KV pagination '+variant,(await capture()).snapshotId===snap.snapshotId);
}
for(const [fault,pattern] of [['missing-info',/Invalid KV pagination metadata/],['invalid-cursor',/Invalid pagination cursor/],['early-terminal',/differs/]]){
 kvFault=fault;
 await rejects('capture rejects '+fault,capture,pattern);
}
kvFault='';
let n=0;
await rejects('different successive snapshots rejected',()=>collectStableHistory({async snapshotOnce(){return ++n===1?snap:prepareSnapshot({...snap,groups:snap.groups.map(g=>({...g,history:[message('changed')]}))});}},{expectedInventory:snap.inventory,confirmFrozen:true}),/snapshots differ/);
const opts={confirmFrozen:true,approvedSnapshotId:snap.snapshotId,now};
sql.prepare('INSERT INTO telegram_updates VALUES (?,?)').run(42,now);
await rejects('D1 import requires approval',()=>importD1History(d1,snap,{confirmFrozen:true}),/approval/);
await rejects('tampered D1 snapshot rejected',()=>importD1History(d1,{...snap,snapshotId:'0'.repeat(64)},opts),/checksum/);
d1Fault='before-insert';
await rejects('interrupted D1 import rejected',()=>importD1History(d1,snap,opts),/outcome may be unknown/);
check('partial import remains paused',sql.prepare('SELECT ready FROM group_history_control').get().ready===0);
check('partial import has no message rows',sql.prepare('SELECT count(*) n FROM group_history').get().n===0);
d1Fault='lost-ack';
await rejects('lost commit acknowledgment rejected',()=>importD1History(d1,snap,opts),/outcome may be unknown/);
check('lost ack actually committed first group',sql.prepare('SELECT count(*) n FROM group_history').get().n===2);
const result=await importD1History(d1,snap,opts);
check('retry verifies complete D1 snapshot',result.snapshotId===snap.snapshotId&&result.groups===2&&result.rows===3&&!result.ready);
check('repeated import has no duplicate messages',(await importD1History(d1,snap,opts)).rows===3);
check('dedup claims survive import',!!sql.prepare('SELECT 1 FROM telegram_updates WHERE update_id=42').get());
sql.exec('UPDATE group_history_control SET ready=1');
await rejects('active D1 refuses import',()=>importD1History(d1,snap,opts),/active/);
await rejects('active D1 refuses export',()=>exportD1History(d1,{confirmFrozen:true}),/active/);
sql.exec('UPDATE group_history_control SET ready=0');
d1Fault='bad-response';
await rejects('invalid D1 API response fails closed',()=>exportD1History(d1,{confirmFrozen:true}),/Invalid D1 response/);
d1Fault='';
// Simulate a later D1 history and an expired group.
sql.prepare('INSERT INTO group_history(chat_id,entry_key,name,text,date,timestamp) VALUES (?,?,?,?,?,?)').run('-10','message:7','Тест','new','date',now);
sql.prepare('UPDATE group_history_state SET expires_at=? WHERE chat_id=?').run(now-1000,'-20');
const source=await exportD1History(d1,{confirmFrozen:true});
const preimage=await reader.snapshotOnce();
const restoreOpts={confirmFrozen:true,approvedSnapshotId:source.snapshotId,approvedKVSnapshotId:preimage.snapshotId,clock:()=>now};
await rejects('rollback rejects unapproved preimage',()=>restoreKVHistory(kv,d1,{...restoreOpts,approvedKVSnapshotId:'0'.repeat(64)}),/preimage changed/);
check('unapproved restore has no writes',writes===0);
await rejects('non-history mutation rejected',()=>kv.remove('unrelated'),/non-history/);
kvFault='write-error';
await rejects('rollback stops on failed KV write',()=>restoreKVHistory(kv,d1,restoreOpts),/outcome may be unknown/);
kvFault='';
const restored=await restoreKVHistory(kv,d1,restoreOpts);
check('rollback restores changed group and deletes expired group',restored.puts===1&&restored.deletes===1&&restored.verifiedAPI&&!restored.globalVisibilityVerified&&!restored.ready);
check('restored value includes new D1 message',kvData.get('chat_messages:-10').history.at(-1).text==='new');
check('absolute KV expiry preserved',kvData.get('chat_messages:-10').expiration===expiry);
check('expired key removed, unrelated key unchanged',!kvData.has('chat_messages:-20')&&kvData.get('unrelated').history[0].text==='not history');
const after=await reader.snapshotOnce();
const repeat=await restoreKVHistory(kv,d1,{...restoreOpts,approvedKVSnapshotId:after.snapshotId});
check('verified rollback rerun skips unchanged keys',repeat.puts===0&&repeat.deletes===0);
check('D1 source unchanged by rollback',(await exportD1History(d1,{confirmFrozen:true})).snapshotId===source.snapshotId);
// The old KV writer receives another message after rollback.
kvData.get('chat_messages:-10').history.push(message('after rollback'));
const resumed=await collectStableHistory(reader,{expectedInventory:['-10'],confirmFrozen:true});
const replaceOpts={confirmFrozen:true,approvedSnapshotId:resumed.snapshotId,approvedD1SnapshotId:source.snapshotId,now};
await rejects('replacement requires both approved hashes',()=>replaceD1History(d1,resumed,{...replaceOpts,approvedD1SnapshotId:'0'.repeat(64)}),/preimage changed/);
const empty=prepareSnapshot({inventory:[],groups:[]});
await rejects('replacement cannot omit active group',()=>replaceD1History(d1,empty,{...replaceOpts,approvedSnapshotId:empty.snapshotId}),/Missing previously active group/);
d1Fault='replacement-fault';
await rejects('replacement stops on batch failure',()=>replaceD1History(d1,resumed,replaceOpts),/outcome may be unknown/);
check('failed synthetic REST batch preserves original D1', (await exportD1History(d1,{confirmFrozen:true})).snapshotId===source.snapshotId);
d1Fault='';
const replacement=await replaceD1History(d1,resumed,replaceOpts);
const reexport=await exportD1History(d1,{confirmFrozen:true});
check('replacement verifies final hash',replacement.snapshotId===reexport.snapshotId);
check('replacement retains new KV message',reexport.groups.find(g=>g.chatId==='-10').history.at(-1).text==='after rollback');
check('replacement retains expired marker without content',reexport.groups.find(g=>g.chatId==='-20').history.length===0);
check('replacement preserves claims and remains paused',!!sql.prepare('SELECT 1 FROM telegram_updates WHERE update_id=42').get()&&sql.prepare('SELECT ready FROM group_history_control').get().ready===0);
// Administrative state transitions and journal checks; SQLite-backed REST mock only.
const paused=await getCutoverStatus(d1);
check('paused verified target reports drained',paused.drained&&paused.pending===0&&paused.uncertain===0);
const activation={confirmFrozen:true,confirmExclusive:true,confirmActivation:true,expectedGeneration:paused.state.generation,expectedSnapshotId:paused.state.snapshot_id,approvedSnapshotId:reexport.snapshotId};
await rejects('activation needs explicit approval',()=>activateD1History(d1,{...activation,confirmActivation:false}),/approval/);
await rejects('activation needs exclusive operator confirmation',()=>activateD1History(d1,{...activation,confirmExclusive:false}),/approval/);
await rejects('activation rejects wrong generation',()=>activateD1History(d1,{...activation,expectedGeneration:activation.expectedGeneration+1}),/changed/);
await rejects('activation rejects unverified contents',()=>activateD1History(d1,{...activation,approvedSnapshotId:'0'.repeat(64)}),/differs/);
const insertOp=sql.prepare('INSERT INTO group_history_operations(operation_id,generation,kind,started_at,uncertain) VALUES (?,?,?,?,?)');
insertOp.run('active-op',paused.state.generation,'webhook',now,0);
insertOp.run('uncertain-op',paused.state.generation,'cron',now,1);
const blocked=await getCutoverStatus(d1);
check('journal counts running and uncertain records',!blocked.drained&&blocked.pending===2&&blocked.uncertain===1);
await rejects('unfinished operations block export',()=>exportD1History(d1,{confirmFrozen:true}),/operations/);
await rejects('unfinished operations block replacement',()=>replaceD1History(d1,resumed,{...replaceOpts,approvedD1SnapshotId:reexport.snapshotId}),/operations/);
await rejects('unfinished operations block activation',()=>activateD1History(d1,activation),/operations/);
sql.exec("DELETE FROM group_history_operations WHERE operation_id='active-op'");
check('uncertain record alone still blocks drain',!(await getCutoverStatus(d1)).drained);
await rejects('uncertain operation blocks activation',()=>activateD1History(d1,activation),/operations/);
// Only the synthetic fixture simulates reconciliation by deleting records.
sql.exec('DELETE FROM group_history_operations');
d1Fault='activation-race';
await rejects('activation CAS rejects journal row appearing after verification',()=>activateD1History(d1,activation),/CAS failed/);
check('failed activation does not open admission',(await getCutoverStatus(d1)).state.ready===0);
sql.exec('DELETE FROM group_history_operations');
const activated=await activateD1History(d1,activation);
check('activation increments generation and confirms verified hash',activated.ready&&activated.generation===paused.state.generation+1&&activated.snapshotId===reexport.snapshotId);
await rejects('stale activation cannot be replayed',()=>activateD1History(d1,activation),/changed/);
const pause={confirmPause:true,expectedGeneration:activated.generation,expectedSnapshotId:activated.snapshotId};
await rejects('pause requires explicit approval',()=>pauseD1History(d1,{...pause,confirmPause:false}),/approval/);
await rejects('pause rejects stale generation',()=>pauseD1History(d1,{...pause,expectedGeneration:paused.state.generation}),/changed/);
insertOp.run('in-flight',activated.generation,'webhook',now,0);
const closed=await pauseD1History(d1,pause);
check('pause closes admission but does not claim drain',closed.state.ready===0&&!closed.drained&&closed.pending===1);
check('pause is idempotent for same generation',(await pauseD1History(d1,pause)).pending===1);
sql.exec('DELETE FROM group_history_operations');
check('paused journal becomes drained after completion',(await getCutoverStatus(d1)).drained);
check('activation and pause preserve claims and history',!!sql.prepare('SELECT 1 FROM telegram_updates WHERE update_id=42').get()&&(await exportD1History(d1,{confirmFrozen:true})).snapshotId===reexport.snapshotId);
// Operator CLI: real private temporary files, synthetic HTTP, no live credentials.
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bad-vesti-cli-'));
fs.chmodSync(dir,0o700);
const cliEnv={CF_ACCOUNT_ID:accountId,CF_KV_NAMESPACE_ID:namespaceId,CF_D1_DATABASE_ID:databaseId,CF_KV_READ_TOKEN:token,CF_D1_TOKEN:token};
const cli=args=>runCutover(args,cliEnv,mockFetch);
const local=(name,data)=>fs.writeFileSync(path.join(dir,name),JSON.stringify(data),{mode:0o600,flag:'wx'});
const plan=name=>['plan','--dir',dir,'--snapshot',name];
const captureArgs=['capture','--dir',dir,'--inventory','inventory.json','--out','kv.json','--frozen','--exclusive'];
const backupArgs=['backup','--dir',dir,'--out','d1.json','--frozen','--exclusive'];
try {
 local('inventory.json',['-10']);
 local('valid.json',reexport);
 local('tampered.json',{...reexport,snapshotId:'0'.repeat(64)});
 local('public.json',reexport);fs.chmodSync(path.join(dir,'public.json'),0o644);
 fs.symlinkSync('valid.json',path.join(dir,'symlink.json'));
 fs.linkSync(path.join(dir,'valid.json'),path.join(dir,'hardlink.json'));
 check('CLI help lists all eight commands',['status','pause','capture','plan','apply','verify','backup','activate'].every(cmd=>help().includes(cmd)));
 let beforeCLI=calls.length;
 await rejects('CLI unknown command rejected',()=>cli(['deploy']),/Unknown command/);
 await rejects('CLI rejects repeated option',()=>cli([...plan('valid.json'),'--snapshot','valid.json']),/repeated/);
 await rejects('CLI rejects path traversal',()=>cli(plan('../valid.json')),/filename/);
 await rejects('CLI rejects unsafe file permissions',()=>cli(plan('public.json')),/private regular file/);
 await rejects('CLI refuses symbolic links',()=>cli(plan('symlink.json')),/ELOOP/);
 await rejects('CLI refuses hard links',()=>cli(plan('hardlink.json')),/private regular file/);
 fs.unlinkSync(path.join(dir,'hardlink.json'));
 await rejects('CLI detects tampered snapshot',()=>cli(plan('tampered.json')),/checksum/);
 fs.chmodSync(dir,0o755);
 await rejects('CLI refuses public snapshot directory',()=>cli(plan('valid.json')),/private and owned/);
 fs.chmodSync(dir,0o700);
 await rejects('CLI refuses repository as snapshot directory',()=>cli(['plan','--dir',new URL('../',import.meta.url).pathname,'--snapshot','valid.json']),/outside repository/);
 const planned=await runCutover(plan('valid.json'),{},async()=>{throw Error('offline plan must not fetch');});
 check('CLI plan works offline and emits only summary',planned.offline&&planned.snapshotId===reexport.snapshotId&&planned.rows===reexport.groups.reduce((n,g)=>n+g.history.length,0)&&!Object.hasOwn(planned,'history'));
 await rejects('CLI missing freeze prevents capture',()=>cli(captureArgs.filter(x=>x!=='--frozen')),/Missing required/);
 await rejects('CLI missing credentials prevents access',()=>runCutover(['status'],{},mockFetch),/Explicit account/);
 await rejects('CLI invalid explicit database rejected',()=>runCutover(['status'],{...cliEnv,CF_D1_DATABASE_ID:'bad'},mockFetch),/Explicit database/);
 check('CLI rejects invalid inputs before any HTTP request',calls.length===beforeCLI);
 const captured=await cli(captureArgs);
 check('CLI capture preserves reviewed inventory without claiming global completeness',captured.groups===1&&captured.globallyCompleteVerified===false&&JSON.parse(fs.readFileSync(path.join(dir,'kv.json'),'utf8')).snapshotId===captured.snapshotId);
 check('CLI capture output is private',(fs.statSync(path.join(dir,'kv.json')).mode&0o777)===0o600);
 beforeCLI=calls.length;
 await rejects('CLI refuses overwrite before network',()=>cli(captureArgs),/already exists/);
 check('CLI rejected overwrite made no HTTP request',calls.length===beforeCLI);
 const backed=await cli(backupArgs);
 check('CLI D1 backup is content-only and matches verified hash',backed.contentOnly&&backed.snapshotId===reexport.snapshotId&&(fs.statSync(path.join(dir,'d1.json')).mode&0o777)===0o600);
 const apply=['apply','--dir',dir,'--snapshot','d1.json','--approved',backed.snapshotId,'--frozen','--exclusive','--approve-apply'];
 beforeCLI=calls.length;
 await rejects('CLI apply requires explicit approval',()=>cli(apply.filter(x=>x!=='--approve-apply')),/Missing required/);
 await rejects('CLI apply rejects wrong approved hash',()=>cli(apply.map(x=>x===backed.snapshotId?'0'.repeat(64):x)),/approval mismatch/);
 check('CLI rejected imports made no HTTP request',calls.length===beforeCLI);
 check('CLI repeats approved staged import without duplicate rows',(await cli(apply)).snapshotId===backed.snapshotId);
 check('CLI verify matches actual D1 content',(await cli(['verify','--approved',backed.snapshotId,'--frozen','--exclusive'])).verified===true);
 const status=await cli(['status']);
 check('CLI status reports paused and drained',status.drained&&status.pending===0);
 const activate=['activate','--generation',String(status.state.generation),'--expected',status.state.snapshot_id,'--approved',backed.snapshotId,'--frozen','--exclusive','--approve-activate'];
 await rejects('CLI activate refuses missing approval',()=>cli(activate.filter(x=>x!=='--approve-activate')),/Missing required/);
 const open=await cli(activate);
 check('CLI activation opens next generation',open.ready&&open.generation===status.state.generation+1);
 const pause=['pause','--generation',String(open.generation),'--expected',open.snapshotId,'--approve-pause'];
 check('CLI pause closes admission and preserves history',(await cli(pause)).drained&&(await exportD1History(d1,{confirmFrozen:true})).snapshotId===backed.snapshotId);
 check('CLI summaries expose no message bodies or credentials',![planned,captured,backed,status,open].some(v=>JSON.stringify(v).includes('after rollback')||JSON.stringify(v).includes(token)));
}finally{fs.rmSync(dir,{recursive:true,force:true});}
sql.close();
// Owner-approved fresh start: do not copy, read or delete legacy KV.
// Use a new synthetic database with an existing deduplication claim.
({sql}=makeLocalD1());
sql.prepare('INSERT INTO telegram_updates VALUES (?,?)').run(42,now);
kvData.set('zodiac:7',{value:'Телец'});
kvData.set('dialogue:-10:7',{value:[{user:'synthetic question',bot:'synthetic answer'}]});
kvData.set('predictions:7',{value:['synthetic prediction']});
kvData.set('cooldown:goroskop:7',{value:now+3600000});
const kvBefore=JSON.stringify([...kvData]);
const callStart=calls.length;
const fresh=prepareSnapshot({inventory:[],groups:[]});
try {
 const staged=await importD1History(d1,fresh,{confirmFrozen:true,approvedSnapshotId:fresh.snapshotId});
 check('fresh start stages an empty verified snapshot without opening admission',staged.groups===0&&staged.rows===0&&staged.ready===false&&staged.snapshotId===fresh.snapshotId);
 const freshStatus=await getCutoverStatus(d1);
 check('fresh start is paused and drained',freshStatus.drained&&freshStatus.state.generation===0&&freshStatus.state.snapshot_id===fresh.snapshotId);
 check('fresh start preserves pre-existing Telegram claim',!!sql.prepare('SELECT 1 FROM telegram_updates WHERE update_id=42').get());
 const opened=await activateD1History(d1,{confirmFrozen:true,confirmExclusive:true,confirmActivation:true,expectedGeneration:0,expectedSnapshotId:fresh.snapshotId,approvedSnapshotId:fresh.snapshotId});
 check('fresh start opens only on explicit verified activation',opened.ready&&opened.generation===1);
 await rejects('fresh import cannot reset active D1',()=>importD1History(d1,fresh,{confirmFrozen:true,approvedSnapshotId:fresh.snapshotId}),/active/);
 await pauseD1History(d1,{confirmPause:true,expectedGeneration:1,expectedSnapshotId:fresh.snapshotId});
 sql.prepare('INSERT INTO group_history_state VALUES (?,?)').run('-10',now+3600000);
 sql.prepare('INSERT INTO group_history(chat_id,entry_key,name,text,date,timestamp) VALUES (?,?,?,?,?,?)').run('-10','message:99','Test','new history','date',now);
 await rejects('fresh import refuses to erase populated paused D1',()=>importD1History(d1,fresh,{confirmFrozen:true,approvedSnapshotId:fresh.snapshotId}),/unexpected group/);
 check('refused fresh restart leaves new history and claims intact',sql.prepare('SELECT text FROM group_history').get().text==='new history'&&!!sql.prepare('SELECT 1 FROM telegram_updates WHERE update_id=42').get());
 check('fresh start makes only D1 requests and leaves all legacy and personal KV untouched',calls.slice(callStart).every(c=>c.path.endsWith('/query'))&&JSON.stringify([...kvData])===kvBefore);
}finally{sql.close();}
console.log(checks+'/'+checks+' mocked Cloudflare history API checks passed.');
