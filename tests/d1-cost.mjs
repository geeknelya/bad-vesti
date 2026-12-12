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
  for(const file of ['0001_telegram_updates.sql','0002_group_history.sql']){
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
  console.log('Local D1 metering complete; emulator metadata is not production billing evidence.');
} finally {await mf.dispose();}
