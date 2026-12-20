// Local Miniflare D1 metering using the same pinned Wrangler as CI.
// Synthetic data only; no real endpoints, credentials or deployment.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const manifest=(process.env.PATH||'').split(path.delimiter)
  .map(dir=>path.resolve(dir,'..','wrangler','package.json'))
  .find(file=>fs.existsSync(file));
assert.ok(manifest,'Run through npm exec --package=wrangler@4.173.1 -- node tests/d1-cost.mjs');
const require=createRequire(manifest);
const {Miniflare,convertV4MiniflareOptions}=require('miniflare');
const options={modules:true,script:'export default {fetch(){return new Response("local");}}',compatibilityDate:'2025-01-01',d1Databases:{DB:'synthetic-history-cost'}};
// Wrangler's bundled Miniflare v5 requires the new workers config shape.
const mf=new Miniflare(typeof convertV4MiniflareOptions==='function'?convertV4MiniflareOptions(options):options);
try {
  const db=await mf.getD1Database('DB');
  for(const file of ['0001_telegram_updates.sql','0002_group_history.sql','0003_generation_limits.sql','0004_memory.sql']){
    const ddl=fs.readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8').replace(/^\s*--.*$/gm,'');
    for(const stmt of ddl.split(';').map(s=>s.trim()).filter(Boolean)) await db.prepare(stmt).run();
  }
  await db.prepare('INSERT INTO group_history_control(singleton,snapshot_id,ready) VALUES (1,?,1)').bind('a'.repeat(64)).run();
  const now=Date.now();
  const group='-10';
  await db.prepare('INSERT INTO group_history_state VALUES (?,?)').bind(group,now+3600000).run();
  await db.prepare("WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<200) INSERT INTO group_history(chat_id,entry_key,name,text,date,timestamp) SELECT ?, 'message:'||n,'Test','synthetic','date',? FROM seq").bind(group,now).run();
  let batches=[];
  const measured={prepare:q=>db.prepare(q),async batch(statements){const results=await db.batch(statements);batches.push(results);return results;}};
  const source=fs.readFileSync(new URL('../worker.js',import.meta.url),'utf8');
  const api=new Function('console',source.replace('export default {','const worker = {')+'\nreturn {saveChatMessage,cleanupGroupHistory,getRegisteredGroups};')({log(){},warn(){},error(){}});
  const env={BAD_VESTI_DB:measured,CHAT_HISTORY:{async get(){return {title:'Test'};},async put(){}}};
  const message=id=>({chat:{id:-10,type:'group',title:'Test'},from:{first_name:'Test'},message_id:id,date:Math.floor(now/1000),text:'synthetic'});
  const summarize=(scenario)=>{
    assert.equal(batches.length,1);
    const perStatement=batches[0].map(({meta})=>{
      assert.ok(Number.isSafeInteger(meta.rows_read)&&meta.rows_read>=0,'missing rows_read');
      assert.ok(Number.isSafeInteger(meta.rows_written)&&meta.rows_written>=0,'missing rows_written');
      return {read:meta.rows_read,write:meta.rows_written};
    });
    const total=perStatement.reduce((a,s)=>({read:a.read+s.read,write:a.write+s.write}),{read:0,write:0});
    console.log('D1_COST '+JSON.stringify({scenario,perStatement,total}));
    batches=[];
    return total;
  };
  assert.equal(await api.saveChatMessage(env,message(201),201),true);
  const normal=summarize('full-group-write');
  assert.equal((await db.prepare('SELECT count(*) n FROM group_history WHERE chat_id=?').bind(group).first()).n,200);
  assert.equal(await api.saveChatMessage(env,message(201),201),false);
  const duplicate=summarize('duplicate-update');
  assert.equal(duplicate.write,0);
  assert.ok(duplicate.read<=20,'duplicate must not scan full history');
  assert.ok(normal.read<=250,'full-group write must avoid redundant history scan');
  await db.prepare('UPDATE group_history_state SET expires_at=? WHERE chat_id=?').bind(now-1,group).run();
  assert.equal(await api.saveChatMessage(env,message(202),202),true);
  const expired=summarize('expired-group-renewal');
  assert.equal((await db.prepare('SELECT count(*) n FROM group_history WHERE chat_id=?').bind(group).first()).n,1);
  console.log('D1_COST_ESTIMATE '+JSON.stringify({scenario:'normal writes only, excludes readiness, cleanup, other bot and account traffic',readBound:normal.read?Math.floor(5000000/normal.read):null,writeBound:normal.write?Math.floor(100000/normal.write):null}));
  // Empty expired markers were the audit's worst case. Measure the actual
  // Worker queries, not a separately rewritten approximation.
  await db.prepare("WITH RECURSIVE seq(n) AS (SELECT 1000 UNION ALL SELECT n+1 FROM seq WHERE n<1999) INSERT INTO group_history_state(chat_id,expires_at) SELECT '-'||n,? FROM seq").bind(now-1000).run();
  const metrics=[];
  const measuredMaintenance={prepare(query){return {bind(...args){
    const bound=db.prepare(query).bind(...args);
    return {first:()=>bound.first(),async run(){const r=await bound.run();metrics.push(r.meta);return r;},async all(){const r=await bound.all();metrics.push(r.meta);return r;}};
  }};}};
  const maintenanceEnv={...env,BAD_VESTI_DB:measuredMaintenance};
  await api.cleanupGroupHistory(maintenanceEnv);
  assert.equal(metrics.length,1);
  const cleanup=metrics.pop();
  assert.ok(Number.isSafeInteger(cleanup.rows_read)&&cleanup.rows_read<100,'empty markers must not dominate cleanup reads');
  assert.equal(cleanup.rows_written,0);
  assert.deepEqual(await api.getRegisteredGroups(maintenanceEnv),[{chatId:-10}]);
  assert.equal(metrics.length,1);
  const inventory=metrics.pop();
  assert.ok(Number.isSafeInteger(inventory.rows_read)&&inventory.rows_read<100,'inventory must use expiry index');
  assert.equal((await db.prepare('SELECT count(*) n FROM group_history_state').first()).n,1001);
  console.log('D1_MAINTENANCE '+JSON.stringify({emptyMarkers:1000,cleanup:{read:cleanup.rows_read,write:cleanup.rows_written},inventory:{read:inventory.rows_read,write:inventory.rows_written}}));
  // Opt-in group with 500 retained rows; metrics are emulator observations.
  const expandedId='-9001';
  await db.prepare('INSERT INTO group_history_state VALUES (?,?)').bind(expandedId,now+3600000).run();
  await db.prepare("WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<500) INSERT INTO group_history(chat_id,entry_key,name,text,date,timestamp) SELECT ?, 'message:'||n,'Test','synthetic','date',? FROM seq").bind(expandedId,now).run();
  const expandedEnv={...env,MEMORY_CHAT_IDS:expandedId};
  const expandedMessage={...message(501),chat:{id:Number(expandedId),type:'group',title:'Test'}};
  assert.equal(await api.saveChatMessage(expandedEnv,expandedMessage,91001),true);
  const expanded=summarize('expanded-500-group-write');
  assert.equal((await db.prepare('SELECT count(*) n FROM group_history WHERE chat_id=?').bind(expandedId).first()).n,500);
  assert.ok(expanded.read<=600,'500-row history must avoid redundant scans');
  assert.equal(await api.saveChatMessage(expandedEnv,expandedMessage,91001),false);
  const expandedReplay=summarize('expanded-500-duplicate-update');
  assert.equal(expandedReplay.write,0);
  assert.ok(expandedReplay.read<=20);
  // End-to-end accounting for the actual family-bot paths, including
  // admission, readiness, claims, journal completion and cron.
  let clock=Date.parse('2026-12-12T18:00:00Z');
  class MeterDate extends Date {
    constructor(...args){super(...(args.length?args:[clock]));}
    static now(){return clock;}
  }
  await db.prepare('DELETE FROM group_history').run();
  await db.prepare('DELETE FROM group_history_state').run();
  await db.prepare('DELETE FROM telegram_updates').run();
  for(const id of ['-10','-20']){
    await db.prepare('INSERT INTO group_history_state VALUES (?,?)').bind(id,clock+7*86400000).run();
    await db.prepare("WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<200) INSERT INTO group_history(chat_id,entry_key,name,text,date,timestamp) SELECT ?, 'message:'||n,'Test','synthetic','date',? FROM seq").bind(id,clock-1000).run();
  }
  let totals;
  const reset=()=>{totals={read:0,write:0,sqlStatements:0,d1Calls:0,kvReads:0,kvWrites:0,telegram:0,gemini:0};};
  reset();
  function count(result){
    const m=result.meta;
    assert.equal(result.success,true);
    assert.ok(Number.isSafeInteger(m.rows_read)&&m.rows_read>=0);
    assert.ok(Number.isSafeInteger(m.rows_written)&&m.rows_written>=0);
    totals.read+=m.rows_read;totals.write+=m.rows_written;totals.sqlStatements++;
    return result;
  }
  const meteredDB={prepare(q){return {bind(...args){
    const b=db.prepare(q).bind(...args);
    return {
      // These first() queries select at most one row; all() exposes meta.
      async first(){totals.d1Calls++;return count(await b.all()).results[0]??null;},
      async all(){totals.d1Calls++;return count(await b.all());},
      async run(){totals.d1Calls++;return count(await b.run());},
      rawStatement:b
    };
  }};},async batch(statements){totals.d1Calls++;return (await db.batch(statements.map(x=>x.rawStatement))).map(count);}};
  const kv=new Map();
  for(const id of ['-10','-20'])kv.set('registered_group:'+id,JSON.stringify({chatId:Number(id),title:'Test'}));
  const ok=result=>({ok:true,status:200,json:async()=>({ok:true,result})});
  const mockFetch=async(url,opts={})=>{
    if(url.includes('generativelanguage.googleapis.com')){
      totals.gemini++;
      return {ok:true,status:200,json:async()=>url.includes(':generateContent')?{candidates:[{content:{parts:[{text:'Synthetic reply'}]}}]}:{name:'models/synthetic'}};
    }
    totals.telegram++;
    if(url.endsWith('/getMe'))return ok({id:99,username:'Test_bot'});
    if(url.endsWith('/getWebhookInfo'))return ok({url:'https://example.invalid/',pending_update_count:0});
    if(url.endsWith('/sendMessage'))return ok({message_id:1});
    if(url.endsWith('/sendChatAction'))return ok(true);
    throw Error('Unexpected mocked endpoint');
  };
  const bot=new Function('fetch','console','Date',source.replace('export default {','const worker = {')+'\nreturn worker;')(mockFetch,{log(){},warn(){},error(){}},MeterDate);
  const familyEnv={BAD_VESTI_DB:meteredDB,BOT_TOKEN:'synthetic',GEMINI_API_KEY:'synthetic',WEBHOOK_SECRET:'synthetic',AUTO_CHAT_IDS:'',CHAT_HISTORY:{
    async get(k,type){totals.kvReads++;const v=kv.get(k)??null;return type==='json'&&v!==null?JSON.parse(v):v;},
    async put(k,v){totals.kvWrites++;kv.set(k,v);}
  }};
  const request=(id,text,chat=-10)=>bot.fetch(new Request('https://example.invalid/',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':'synthetic'},body:JSON.stringify({update_id:id,message:{message_id:id,date:Math.floor(clock/1000),chat:{id:chat,type:chat>0?'private':'group',title:'Test'},from:{id:7,first_name:'Test'},text}})}),familyEnv);
  const tick=async cron=>{const jobs=[];await bot.scheduled({cron,scheduledTime:clock},familyEnv,{waitUntil(p){jobs.push(p);}});await Promise.all(jobs);};
  const report=scenario=>{const result={...totals};console.log('D1_FULL_PATH '+JSON.stringify({scenario,...result}));reset();return result;};
  assert.equal((await request(10001,'synthetic ordinary group text')).status,200);
  assert.equal((await db.prepare("SELECT count(*) n FROM group_history WHERE chat_id='-10' AND entry_key='message:10001'").first()).n,1);
  const ordinary=report('ordinary-group-cold');
  assert.equal((await request(10002,'synthetic ordinary group text')).status,200);
  const warm=report('ordinary-group-warm');
  assert.equal((await request(10002,'synthetic ordinary group text')).status,200);
  const replay=report('duplicate-webhook');
  assert.equal(replay.telegram+replay.gemini+replay.kvWrites,0);
  assert.equal((await request(10003,'/vesti')).status,200);
  const manual=report('manual-vesti');
  assert.equal(manual.gemini,1);
  assert.equal((await request(10004,'synthetic private question',7)).status,200);
  const privateReply=report('private-reply');
  assert.equal(privateReply.gemini,1);
  clock-=3600000;
  await tick('*/15 * * * *');
  const health=report('health-cron');
  clock+=3600000;
  await tick('0 18 * * *');
  const evening=report('evening-two-full-groups');
  assert.equal(evening.gemini,2);
  assert.equal((await db.prepare("SELECT count(*) n FROM daily_vesti_attempts WHERE status='sent'").first()).n,2);
  await tick('*/15 * * * *');
  const continuation=report('health-cron-after-evening');
  assert.equal(continuation.gemini,1); // health metadata only
  assert.equal((await db.prepare('SELECT count(*) n FROM group_history_operations').first()).n,0);
  // Illustrative workload, not measured production traffic. 96 health
  // ticks/day include 12 evening-window ticks; one cold group invocation.
  for(const messages of [100,500,1000]){
    const workload=[[ordinary,1],[warm,messages-1],[replay,Math.ceil(messages*.05)],[manual,5],[privateReply,20],[health,84],[continuation,12],[evening,1]];
    const estimate=Object.fromEntries(Object.keys(totals).map(k=>[k,workload.reduce((n,[v,count])=>n+v[k]*count,0)]));
    console.log('D1_FAMILY_ESTIMATE '+JSON.stringify({groupMessages:messages,duplicateWebhooks:Math.ceil(messages*.05),manualVesti:5,privateReplies:20,healthTicks:96,eveningGroups:2,...estimate}));
  }
  // Measure the opt-in automatic lookup after existing estimates. The
  // request includes a recognised topic and multiple matching keywords.
  familyEnv.MEMORY_CHAT_IDS='-10';
  await db.prepare("DELETE FROM group_history WHERE chat_id='-10'").run();
  await db.prepare("WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<500) INSERT INTO group_history(chat_id,entry_key,name,text,date,timestamp) SELECT '-10','memory:'||n,'Test','играем в бинго веселая команда','date',? FROM seq").bind(clock-1000).run();
  assert.equal((await request(11000,'Бэд играем в бинго веселая команда')).status,200);
  const related=report('expanded-automatic-memory-dialogue');
  assert.equal(related.gemini,1,'memory must reuse the regular dialogue generation');
  assert.ok(related.read<=1300,'expanded memory reads remain bounded');
  console.log('Local D1 metering complete; emulator metadata is not production billing evidence.');
} finally {await mf.dispose();}
