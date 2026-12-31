// Handover regression suite, newly created. All service calls are mocked.
// Does not use real credentials, production chat history, or network.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { makeLocalD1 } from './local-d1.mjs';
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const source = fs.readFileSync(path.join(root,'worker.js'),'utf8');
const {sql,db:D1,failBatchAt} = makeLocalD1();
// Synthetic empty snapshot: only the test database is enabled.
sql.prepare('INSERT INTO group_history_control(singleton,snapshot_id,ready) VALUES (1,?,1)').run('a'.repeat(64));
const records = new Map(), sent = [], metrics = [], calls = [], errors = [], events=[];
let aiError=false, aiText='Тестовый ответ.', metadataError=false, telegramError=false, sendError=false, webhook='https://bad-vesti.gudkovm393.workers.dev', random=0.05;
const ok = result => ({ok:true,status:200,json:async()=>({ok:true,result})});
const fail = (status,message) => ({ok:false,status,json:async()=>({ok:false,error:{message}})});
const fakeFetch = async (url, opts={}) => {
  calls.push({url,opts});
  if(url.includes('/analytics_engine/sql')) return {ok:true,status:200,json:async()=>({data:[{event:'incoming_text',n:12},{event:'telegram_sent',n:5},{event:'gemini_request',n:5},{event:'gemini_success',n:4,ms:6000},{event:'gemini_error',n:1,ms:100}]})};
  if(url.includes(':generateContent')) return aiError?fail(429,'synthetic quota'): {ok:true,status:200,json:async()=>({candidates:[{content:{parts:[{text:aiText}]}}]})};
  if(url.includes('generativelanguage.googleapis.com')) return metadataError?fail(404,'synthetic missing model'):{ok:true,status:200,json:async()=>({name:'models/synthetic'})};
  const method=url.split('/').at(-1);
  if(method==='getMe') return telegramError?fail(401,'synthetic auth'):ok({id:99,username:'Test_bot'});
  if(method==='getWebhookInfo') return ok({url:webhook,pending_update_count:0});
  if(method==='setWebhook'){webhook=JSON.parse(opts.body).url;return ok(true);}
  if(method==='sendMessage'){if(sendError)return fail(500,'synthetic send');sent.push(JSON.parse(opts.body));return ok({message_id:sent.length});}
  if(method==='sendChatAction'||method==='answerCallbackQuery')return ok(true);
  throw Error('Unexpected mocked fetch method: '+method);
};
const KV={
  async get(k,type){const v=records.get(k)?.value??null;return type==='json'&&v!==null?JSON.parse(v):v;},
  async put(k,v,options={}){records.set(k,{value:String(v),options});},
  async delete(k){records.delete(k);},
  async list({prefix}){return{keys:[...records.keys()].filter(k=>k.startsWith(prefix)).map(name=>({name})),list_complete:true};}
};
const math=Object.create(Math); math.random=()=>random;
const mockConsole={log(...a){events.push(a);},warn(...a){events.push(a);},error(...a){errors.push(a.map(String).join(' '));}};
class MockResponse {constructor(body,opts={}){this.body=body;this.status=opts.status||200;}}
// Exact production file is not edited; only the entry declaration is replaced in the test runtime.
const compiled=new Function('fetch','console','AbortSignal','Response','Math',source.replace('export default {','const worker = {')+'\nreturn {worker,checkHealth,runHealth,generateWithGemini,sendTelegram,statisticsText,getStatistics,getMoscowDayKey,cleanPrediction,readD1Health,d1HealthText,reportDailyVestiHealth,initiativeCandidate,initiativeSensitive,maybeJoinConversation};');
const mod=compiled(fakeFetch,mockConsole,{timeout(){}},MockResponse,math);
const env={BOT_TOKEN:'test-token',GEMINI_API_KEY:'test-key',WEBHOOK_SECRET:'test-secret',BAD_VESTI_DB:D1,CHAT_HISTORY:KV,AUTO_CHAT_IDS:'-5497814989',ADMIN_USER_ID:'123',CF_ACCOUNT_ID:'0123456789abcdef0123456789abcdef',ANALYTICS_READ_TOKEN:'test-read',VESTI_METRICS:{writeDataPoint(x){metrics.push(x);}}};
let idCounter=0,updateCounter=0,passed=0;
function check(label,condition){assert.ok(condition,label);console.log('PASS '+label);passed++;}
async function req(update,secret='test-secret') {return mod.worker.fetch({method:'POST',headers:{get:()=>secret},json:async()=>({update_id:++updateCounter,...update})},env);}
async function msg(text,{id=-5497814989,user=7,type='group',reply,fromBot=false}={}){return req({message:{chat:{id,type,title:'Synthetic group'},from:{id:user,first_name:'Тест',is_bot:fromBot},message_id:++idCounter,date:Math.floor(Date.now()/1000),text,...(reply?{reply_to_message:{from:{id:99},text:reply}}:{})}});}
const cb=(id,data,chatId=id,type='private',secret='test-secret')=>req({callback_query:{id:'cb',from:{id},message:{chat:{id:chatId,type}},data}},secret);
async function cron(cron){const jobs=[];await mod.worker.scheduled({cron},env,{waitUntil(p){jobs.push(p);}});await Promise.all(jobs);return jobs.length;}
const countCalls = part=>calls.filter(x=>x.url.includes(part)).length;

check('GET liveness text', (await mod.worker.fetch({method:'GET'},env)).body==='Bad Vesti is alive 😈');
check('missing configuration returns 500',(await mod.worker.fetch({method:'POST'},{})).status===500);
check('malformed JSON returns 400',(await mod.worker.fetch({method:'POST',headers:{get:()=>env.WEBHOOK_SECRET},json:async()=>{throw Error('bad json');}},env)).status===400);
const securitySnapshot=()=>JSON.stringify([records.size,sent.length,metrics.length,calls.length,sql.prepare('SELECT count(*) AS n FROM telegram_updates').get().n]);
const beforeSecurity=securitySnapshot();
let jsonReads=0;
const blockedRequest=(secret)=>({method:'POST',headers:{get:()=>secret},json:async()=>{jsonReads++;return {message:{chat:{id:123,type:'private'},from:{id:123,first_name:'Test'},message_id:1,text:'/admin'}};}});
for(const [label,value] of [['missing',undefined],['empty',''],['whitespace','   ']]){
  check(label+' configured webhook secret rejects POST',(await mod.worker.fetch(blockedRequest('test-secret'),{...env,WEBHOOK_SECRET:value})).status===500);
}
check('admin fail-closed without secret',sent.length===0);
check('missing webhook header denied',(await mod.worker.fetch(blockedRequest(null),env)).status===403);
check('empty webhook header denied',(await mod.worker.fetch(blockedRequest(''),env)).status===403);
check('incorrect webhook header denied before JSON',(await mod.worker.fetch(blockedRequest('wrong'),env)).status===403);
check('rejected POSTs have no body reads or service side effects',jsonReads===0&&securitySnapshot()===beforeSecurity);
check('GET liveness without configured secret',(await mod.worker.fetch({method:'GET'},{...env,WEBHOOK_SECRET:undefined})).body==='Bad Vesti is alive 😈');
check('correct webhook secret accepts POST',(await req({})).status===200);
await msg('Бэд, запомни пиццу');check('name reply and isolated dialogue memory',records.has('dialogue:-5497814989:7'));
await msg('Бэд, что запомнил?');check('name reply uses stored dialogue',sent.length===2&&JSON.parse(calls.filter(x=>x.url.includes(':generateContent')).at(-1).opts.body).contents[0].parts[0].text.includes('пиццу'));
check('dialogue TTL 86400',records.get('dialogue:-5497814989:7').options.expirationTtl===86400);
await msg('@Test_bot привет');await msg('Продолжай',{reply:'ответ'});check('mention and reply routing',sent.length===4);
await msg('/zodiac 05.05');check('zodiac stored',await KV.get('zodiac:7')==='Телец');
let genBefore=countCalls(':generateContent');await msg('/goroskop');check('horoscope cooldown stored',records.has('cooldown:goroskop:7'));
await msg('/goroskop');check('repeat horoscope no generation',countCalls(':generateContent')===genBefore+1);
await msg('/predskazanie');await msg('/predskazanie');check('prediction history and no daily limit',JSON.parse(await KV.get('predictions:7')).length===2);
check('prediction cleaner limits 30 words',mod.cleanPrediction(Array.from({length:40},()=> 'слово').join(' ')).split(/\s+/).length===30);
check('prediction history TTL',records.get('predictions:7').options.expirationTtl===2592000);
const groupSnapshot=()=>JSON.stringify(sql.prepare('SELECT * FROM group_history ORDER BY id').all());
const historyBefore=groupSnapshot();await msg('/vesti коротко');check('manual Vesti keeps history and no auto sent flag',groupSnapshot()===historyBefore&&JSON.parse(calls.filter(x=>x.url.includes(':generateContent')).at(-1).opts.body).contents[0].parts[0].text.includes('пиццу')&&![...records.keys()].some(k=>k.startsWith('auto_vesti_sent:')));
genBefore=countCalls(':generateContent');await msg('/chatid');check('chatid no generation',sent.at(-1).text.includes('-5497814989')&&countCalls(':generateContent')===genBefore);
await msg('Обычная смешная реплика');check('opt-in spontaneous reply',records.has('auto_chat_last:-5497814989'));
let before=sent.length;await msg('Продолжение беседы');check('cooldown prevents next spontaneous reply',sent.length===before);
await msg('Другая группа',{id:-999});check('unapproved group not joined',sent.length===before);
await msg('bot text',{fromBot:true});check('bot message ignored',sent.length===before);
sql.prepare("UPDATE generation_limits SET expires_at=? WHERE scope=?").run(Date.now()-1,"initiative:-5497814989");await KV.put('auto_chat_last:-5497814989',String(Date.now()-16*60000));aiText='SKIP';await msg('Другая смешная реплика');check('SKIP produces no chat reply',sent.length===before);aiText='Тестовый ответ.';

{
  const m={chat:{type:"supergroup"},from:{id:7}};
  const normal="Сегодня пицца снова победила силу воли";
  check("normal group message eligible",
    mod.initiativeCandidate(m,normal,false));
  check("private chat excluded",
    !mod.initiativeCandidate({...m,chat:{type:"private"}},normal,false));
  check("serious topic excluded",
    !mod.initiativeCandidate(m,"Сегодня случилась беда, человек в больнице",false));
  check("forward excluded",
    !mod.initiativeCandidate({...m,forward_origin:{}},normal,false));
  check("addressed message excluded",
    !mod.initiativeCandidate(m,"@someone посмотри на эту смешную историю",false));
  check("links excluded",
    !mod.initiativeCandidate(m,"Посмотрите https://example.com",false));
  check("direct reply excluded",
    !mod.initiativeCandidate({...m,reply_to_message:{}},normal,false));
  check("bot message excluded",
    !mod.initiativeCandidate({...m,from:{is_bot:true}},normal,false));
}

{
  const {sql:db,db:binding}=makeLocalD1();
  const id="-9876543210", now=Date.now();
  db.prepare("INSERT INTO group_history_control(singleton,snapshot_id,ready) VALUES(1,?,1)").run("b".repeat(64));
  const storage=new Map();
  const e={...env,AUTO_CHAT_IDS:id,BAD_VESTI_DB:binding,CHAT_HISTORY:{
    async get(k){return storage.get(k)??null;},
    async put(k,v){storage.set(k,v);}
  }};
  const m={chat:{id:Number(id),type:"supergroup"},from:{id:7},message_id:1};
  const text="Сегодня пицца снова победила силу воли";
  db.prepare("INSERT INTO group_history_state(chat_id,expires_at) VALUES(?,?)").run(id,now+86400000);
  const insert=db.prepare("INSERT INTO group_history(chat_id,entry_key,name,text,date,timestamp) VALUES(?,?,?,?,?,?)");
  for(let i=0;i<3;i++)insert.run(id,String(i),"test",i===2?"Человек в больнице":text,"test",now);

  const oldRandom=random,oldAI=aiText;
  random=0.01;
  try {
    let n=countCalls(':generateContent');
    await mod.maybeJoinConversation(e,m,text);
    check("sensitive history prevents AI call",
      countCalls(':generateContent')===n&&storage.size===0);

    db.prepare("UPDATE group_history SET text=?").run(text);
    storage.set("auto_chat_last:"+id,"invalid");
    await mod.maybeJoinConversation(e,m,text);
    check("invalid cooldown prevents AI call",countCalls(':generateContent')===n);

    storage.clear();
    aiText="SKIP.";
    let messages=sent.length;
    await mod.maybeJoinConversation(e,m,text);
    check("SKIP with punctuation is not sent",
      countCalls(':generateContent')===n+1&&sent.length===messages);
  } finally {
    random=oldRandom;
    aiText=oldAI;
    db.close();
  }
}
check('evening cron dispatches daily Vesti',await cron('0 18 * * *')===1&&sent.some(x=>x.text.startsWith('🌙 ВЕЧЕРНИЕ ВЕСТИ')));
before=sent.length;await cron('0 18 * * *');check('evening sent markers prevent immediate repeat',sent.length===before);
check('health cron writes status',await cron('*/15 * * * *')===1&&JSON.parse(await KV.get('diagnostics:last')).kv==='ok');
check('unknown cron does not run',await cron('unknown')===0);
env.WEBHOOK_SECRET='test-secret';before=sent.length;
check('wrong webhook secret denied',(await req({},'wrong')).status===403);
await msg('/admin',{id:123,user:123,type:'private'});check('authorized admin menu includes memory',sent.at(-1).reply_markup.inline_keyboard.length===4&&sent.at(-1).reply_markup.inline_keyboard.flat().some(b=>b.callback_data==='admin:memory'));
await msg('/admin',{id:456,user:456,type:'private'});await msg('/admin',{user:123});await cb(456,'admin:stats');await cb(123,'admin:stats',-99,'group');check('non-owner and group admin access denied',sent.length===before+1);
await msg('/status',{id:123,user:123,type:'private'});check('standalone status hidden even for owner',sent.length===before+1);
await cb(123,'admin:status');check('authorized diagnostics callback',sent.at(-1).text.includes('диагностика')&&sent.at(-1).text.includes('KV: ok'));
// Owner-only D1 diagnostics use synthetic data and never generate AI.
check('owner report includes D1 snapshot',sent.at(-1).text.includes('D1: чтение OK')&&sent.at(-1).text.includes('BAD COMPANY — память: 0/200'));
const diagBefore=countCalls(':generateContent');
const emptyDiag=await mod.readD1Health(env);
check('empty family history is explicit',emptyDiag.status==='read_ok'&&emptyDiag.count===0&&emptyDiag.latest===null&&emptyDiag.daily==='no_attempt');
check('missing D1 is not healthy',(await mod.readD1Health({...env,BAD_VESTI_DB:undefined})).status==='error');
check('diagnostic failure text is explicit',mod.d1HealthText({status:'error'}).includes('недоступны'));
check('initiative opt-in is exact',(await mod.readD1Health({...env,AUTO_CHAT_IDS:'-1002290448910'})).initiative===true&&emptyDiag.initiative===false);
check('diagnostics do not generate AI',countCalls(':generateContent')===diagBefore);
check('current admin operation excluded',sent.at(-1).text.includes('0 без отметки неопределённости / 0 неопределённых'));
let deniedBefore=sent.length;
await cb(456,'admin:status');await cb(123,'admin:refresh',-99,'group');
check('D1 report unavailable to non-owner and group callbacks',sent.length===deniedBefore);
// Isolated fixture: synthetic records never affect the main suite or production.
const {sql:diagSql,db:diagDb}=makeLocalD1();
const family='-1002290448910', other='-9876543210', fixtureNow=Date.now();
const diagnosticEnv={...env,BAD_VESTI_DB:diagDb,AUTO_CHAT_IDS:' -123 , '+family+' '};
diagSql.prepare('INSERT INTO group_history_control(singleton,snapshot_id,ready) VALUES(1,?,1)').run('b'.repeat(64));
const putState=diagSql.prepare('INSERT INTO group_history_state(chat_id,expires_at) VALUES(?,?)');
putState.run(family,fixtureNow+86400000);putState.run(other,fixtureNow+86400000);
const putMessage=diagSql.prepare('INSERT INTO group_history(chat_id,entry_key,name,text,date,timestamp) VALUES(?,?,?,?,?,?)');
putMessage.run(family,'first','synthetic-name','synthetic-private-text','test',fixtureNow-2000);
putMessage.run(family,'second','synthetic-name','synthetic-private-text','test',fixtureNow-1000);
putMessage.run(other,'third','synthetic-name','other-private-text','test',fixtureNow);
const putOperation=diagSql.prepare("INSERT INTO group_history_operations(operation_id,generation,kind,started_at,uncertain) VALUES(?,0,'webhook',?,?)");
putOperation.run('synthetic-operation-a',fixtureNow-5000,0);
putOperation.run('synthetic-operation-b',fixtureNow-5000,1);
const day=mod.getMoscowDayKey();
const putDaily=diagSql.prepare('INSERT INTO daily_vesti_attempts(day,chat_id,attempted_at,status) VALUES(?,?,?,?)');
putDaily.run(day,other,fixtureNow,'sent');
putDaily.run('2000-01-01',family,fixtureNow,'sent');
const diagDump=()=>JSON.stringify(['group_history_control','group_history_state','group_history','group_history_operations','daily_vesti_attempts','telegram_updates'].map(table=>diagSql.prepare('SELECT * FROM '+table).all()));
const fixtureBefore=diagDump();
const diagCallsBefore=calls.length;
const populated=await mod.readD1Health(diagnosticEnv);
check('family count and latest timestamp exclude other groups',populated.count===2&&populated.latest===fixtureNow-1000);
check('journal records and uncertainty counted',populated.active===1&&populated.uncertain===1&&populated.gate==='ready');
check('daily attempt isolated by group and Moscow day',populated.daily==='no_attempt'&&populated.day===day);
check('diagnostic exact opt-in allows trimmed ID but rejects substring',populated.initiative===true&&(await mod.readD1Health({...diagnosticEnv,AUTO_CHAT_IDS:family+'0'})).initiative===false);
const populatedText=mod.d1HealthText(populated);
check('diagnostics do not disclose chat ID, messages, names or operation identifiers',![family,other,'synthetic-name','private-text','synthetic-operation'].some(x=>JSON.stringify(populated).includes(x)||populatedText.includes(x)));
check('diagnostic snapshot does not write D1 or call external APIs',diagDump()===fixtureBefore&&calls.length===diagCallsBefore);
const dailyLabels={claimed:'итог ещё не подтверждён',sent:'подтверждена API Telegram',failed:'неподтверждённая отправка',skipped:'прежний маркер'};
for(const [status,label] of Object.entries(dailyLabels)){
  diagSql.prepare('DELETE FROM daily_vesti_attempts WHERE day=? AND chat_id=?').run(day,family);
  putDaily.run(day,family,fixtureNow,status);
  const result=await mod.readD1Health(diagnosticEnv);
  check('daily diagnostic reflects '+status,result.daily===status&&mod.d1HealthText(result).includes(label));
}
diagSql.prepare('UPDATE group_history_state SET expires_at=? WHERE chat_id=?').run(fixtureNow-1000,family);
const expired=await mod.readD1Health(diagnosticEnv);
check('expired family history excluded without deletion',expired.count===0&&expired.latest===null&&diagSql.prepare('SELECT COUNT(*) AS n FROM group_history WHERE chat_id=?').get(family).n===2);
diagSql.exec('UPDATE group_history_control SET ready=0');
const paused=await mod.readD1Health(diagnosticEnv);
check('closed gate not reported as open',paused.status==='read_ok'&&paused.gate==='not_ready'&&mod.d1HealthText(paused).includes('закрыт'));
for(const target of ['group_history_control','group_history_operations','JOIN group_history_state','daily_vesti_attempts']){
  const brokenDb={prepare(query){if(query.includes(target))throw Error('synthetic diagnostic read failure');return diagDb.prepare(query);}};
  const result=await mod.readD1Health({...diagnosticEnv,BAD_VESTI_DB:brokenDb});
  check('diagnostic safely reports read failure: '+target,result.status==='error'&&mod.d1HealthText(result).includes('недоступны'));
}
diagSql.close();
await cb(123,'admin:stats');check('analytics weighted aggregation',sent.at(-1).text.includes('80.0%')&&sent.at(-1).text.includes('1.50 сек.'));
let queries=countCalls('/analytics_engine/sql');await cb(123,'admin:stats');check('stats cache avoids immediate SQL request',countCalls('/analytics_engine/sql')===queries);
check('missing analytics settings handled',await mod.getStatistics({})===null);
check('empty stats report safe',mod.statisticsText({day:'synthetic',rows:[]}).includes('нет данных'));
webhook='';let r=await mod.checkHealth(env,true);check('auto repair off by default',r.webhook==='missing'&&!r.repaired);
env.AUTO_REPAIR_WEBHOOK='true';webhook='https://other.invalid';r=await mod.checkHealth(env,true);check('repair never overwrites nonempty webhook',r.webhook==='mismatch'&&!r.repaired);
webhook='';r=await mod.checkHealth(env,false);check('manual health never repairs',r.webhook==='missing'&&!r.repaired);
r=await mod.checkHealth(env,true);check('opt-in repair of missing webhook',r.repaired&&r.webhook==='ok');
check('repair preserves pending updates',JSON.parse(calls.filter(x=>x.url.endsWith('/setWebhook')).at(-1).opts.body).drop_pending_updates===false);
env.HEALTH_ALERT_CHAT_ID='123';metadataError=true;await mod.runHealth(env);check('health change sends mock alert',sent.at(-1).text.includes('Изменение состояния систем'));
before=sent.length;await mod.runHealth(env);check('unchanged unhealthy state does not repeat alert in mock',sent.length===before);
metadataError=false;await mod.runHealth(env);check('health recovery sends mock alert',sent.at(-1).text.includes('Системы восстановлены'));

// Independent owner-only admission alerts.
{
  const originalDb = env.BAD_VESTI_DB;
  const originalKV = env.CHAT_HISTORY;
  const brokenDb = {
    prepare() { throw Error("synthetic D1 outage"); }
  };

  env.BAD_VESTI_DB = brokenDb;

  let alertBefore = sent.length;
  env.HEALTH_ALERT_CHAT_ID = '456';
  await cron('*/15 * * * *');
  check('unapproved alert destination blocked',
    sent.length === alertBefore);

  env.HEALTH_ALERT_CHAT_ID = '123';
  env.CHAT_HISTORY = {
    async get() { throw Error("synthetic KV outage"); }
  };
  await cron('*/15 * * * *');
  check('unavailable KV prevents uncontrolled alerts',
    sent.length === alertBefore);
  env.CHAT_HISTORY = originalKV;

  const aiBefore = countCalls(':generateContent');
  await cron('*/15 * * * *');
  check('D1 failure alerts owner independently',
    sent.length === alertBefore + 1 &&
    String(sent.at(-1).chat_id) === '123' &&
    sent.at(-1).text.includes('D1: допуск не подтверждён'));

  await cron('*/15 * * * *');
  await cron('0 18 * * *');
  check('D1 incident does not repeat alerts',
    sent.length === alertBefore + 1);
  check('D1 outage alert never generates AI',
    countCalls(':generateContent') === aiBefore);

  env.BAD_VESTI_DB = originalDb;
  await cron('*/15 * * * *');
  check('D1 recovery notifies owner',
    sent.slice(alertBefore).some(x =>
      x.text.includes('D1: допуск восстановлен')));
}


{
  const {sql:db,db:binding}=makeLocalD1();
  const day="2026-12-16", family="-1002290448910";
  const now=Date.parse(day+"T21:45:00+03:00");
  const storage=new Map();
  const e={...env,BAD_VESTI_DB:binding,CHAT_HISTORY:{
    async get(k){return storage.get(k)??null;},
    async put(k,v){storage.set(k,v);}
  }};

  let n=sent.length;
  await mod.reportDailyVestiHealth(e,day,now);
  check("no daily alert without messages",sent.length===n);

  db.prepare("INSERT INTO group_history_state(chat_id,expires_at) VALUES(?,?)").run(family,now+86400000);
  db.prepare("INSERT INTO group_history(chat_id,entry_key,name,text,date,timestamp) VALUES(?,?,?,?,?,?)").run(family,"test","test","test",day,now-3600000);

  await mod.reportDailyVestiHealth(e,day,now-3600000);
  check("no alert before 21:30",sent.length===n);

  await mod.reportDailyVestiHealth(e,day,now);
  await mod.reportDailyVestiHealth(e,day,now);
  check("missing evening attempt alerts once",sent.length===n+1);

  for(const status of ["sent","skipped","failed","claimed"]){
    storage.clear();
    db.prepare("DELETE FROM daily_vesti_attempts").run();
    db.prepare("INSERT INTO daily_vesti_attempts(day,chat_id,attempted_at,status) VALUES(?,?,?,?)").run(day,family,now,status);
    n=sent.length;
    await mod.reportDailyVestiHealth(e,day,now);
    check("daily alert status "+status,
      sent.length===n+(["failed","claimed"].includes(status)?1:0));
  }
  db.close();
}

aiError=true;await msg('Бэд, пожалуйста, без шуток. Мне сейчас тяжело.');
check('Gemini error metric and neutral dialogue fallback',metrics.some(x=>x.blobs[0]==='gemini_error')&&sent.at(-1).text==='Сейчас не получилось ответить. Попробуй ещё раз чуть позже.');
aiError=false;sendError=true;try{await mod.sendTelegram(env,123,'synthetic');assert.fail('expected error');}catch(e){if(e.code==='ERR_ASSERTION')throw e;}sendError=false;check('Telegram failure metric',metrics.some(x=>x.blobs[0]==='telegram_error'));
check('metric schema carries no user ID/text',metrics.every(x=>x.blobs.length===1&&x.indexes.length===1&&x.indexes[0]==='bad-vesti'&&x.doubles.length===1));
check('metrics optional when binding absent',await mod.generateWithGemini({...env,VESTI_METRICS:undefined},'test')==='Тестовый ответ.');
// Targeted storage failure tests; no actual service calls.
const originalPrepare=D1.prepare;
let failedRead='';
D1.prepare=function(query){
  if(failedRead==='history'&&query.startsWith('SELECT h.name,h.text,h.date,h.timestamp'))throw Error('synthetic history read failure');
  if(failedRead==='inventory'&&query.startsWith('SELECT chat_id FROM group_history_state'))throw Error('synthetic inventory failure');
  return originalPrepare.call(this,query);
};
failedRead='history';
genBefore=countCalls(':generateContent');
check('manual Vesti reports D1 read failure',(await msg('/vesti')).status===200&&sent.at(-1).text.includes('История переписки временно недоступна'));
check('manual Vesti does not call Gemini on missing history',countCalls(':generateContent')===genBefore);
failedRead='inventory';
before=sent.length;
await cron('0 18 * * *');
check('failed group inventory does not send evening Vesti',sent.length===before&&countCalls(':generateContent')===genBefore);
failedRead='';
const oldPut=KV.put;
KV.put=async function(k,v,o){if(k.startsWith('registered_group:'))throw Error('synthetic registry write failure');return oldPut.call(this,k,v,o);};
random=1;
await msg('Сообщение без регистрации в KV',{id:-9876});
check('history survives KV registry failure',!records.has('registered_group:-9876')&&sql.prepare('SELECT count(*) n FROM group_history WHERE chat_id=?').get('-9876').n===1);
await cron('0 18 * * *');
check('evening Vesti discovers group even without KV registry',sent.some(x=>Number(x.chat_id)===-9876&&x.text.startsWith('🌙 ВЕЧЕРНИЕ ВЕСТИ')));
KV.put=oldPut;
const fixed={update_id:900000,message:{chat:{id:-9877,type:'group',title:'Synthetic'},from:{id:7,first_name:'Test'},message_id:1,date:Math.floor(Date.now()/1000),text:'synthetic group text'}};
const snapshotBefore=securitySnapshot();
failBatchAt(3);
check('failed group batch returns HTTP 503',(await req(fixed)).status===503);
check('failed group batch has no claim, history or external side effects',securitySnapshot()===snapshotBefore&&sql.prepare('SELECT count(*) n FROM group_history WHERE chat_id=?').get('-9877').n===0);
failBatchAt(-1);
check('retry after failed group batch stores one message',(await req(fixed)).status===200&&sql.prepare('SELECT count(*) n FROM group_history WHERE chat_id=?').get('-9877').n===1);
const retrySnapshot=securitySnapshot();
check('duplicate group webhook has no additional effects',(await req(fixed)).status===200&&securitySnapshot()===retrySnapshot&&sql.prepare('SELECT count(*) n FROM group_history WHERE chat_id=?').get('-9877').n===1);
D1.prepare=originalPrepare;
// Rehearse a behaviour rollback with two independent Worker instances and
// one authoritative D1. Never restore or read legacy group history from KV.
const {sql:rollbackSql,db:rollbackDB}=makeLocalD1();
rollbackSql.prepare('INSERT INTO group_history_control(singleton,snapshot_id,ready,generation) VALUES (1,?,1,1)').run('b'.repeat(64));
const rollbackEnv={...env,BAD_VESTI_DB:rollbackDB,AUTO_CHAT_IDS:''};
const fallback=compiled(fakeFetch,mockConsole,{timeout(){}},MockResponse,math);
const legacyKey='chat_messages:-9900';
await KV.put(legacyKey,JSON.stringify([{name:'Synthetic',text:'stale KV only',date:'date',timestamp:Date.now()}]));
const legacyBefore=records.get(legacyKey).value;
let legacyReads=0,legacyWrites=0;
rollbackEnv.CHAT_HISTORY={
 async get(k,...args){if(k===legacyKey)legacyReads++;return KV.get(k,...args);},
 async put(k,...args){if(k===legacyKey)legacyWrites++;return KV.put(k,...args);}
};
const versionReq=(instance,id,text)=>instance.worker.fetch({method:'POST',headers:{get:()=>env.WEBHOOK_SECRET},json:async()=>({update_id:id,message:{chat:{id:-9900,type:'group',title:'Rollback rehearsal'},from:{id:7,first_name:'Test'},message_id:id,date:Math.floor(Date.now()/1000),text}})},rollbackEnv);
const rollbackRows=()=>rollbackSql.prepare('SELECT entry_key,text FROM group_history WHERE chat_id=? ORDER BY id').all('-9900');
const rollbackClaims=()=>rollbackSql.prepare('SELECT update_id FROM telegram_updates ORDER BY update_id').all().map(row=>row.update_id);
const pendingOps=()=>rollbackSql.prepare('SELECT count(*) n FROM group_history_operations').get().n;
check('first D1-compatible version writes message',(await versionReq(mod,910001,'before rollback')).status===200&&rollbackRows().length===1);
rollbackSql.exec('UPDATE group_history_control SET ready=0');
check('paused versions reject new updates without claiming',(await versionReq(mod,910002,'during pause')).status===503&&(await versionReq(fallback,910002,'during pause')).status===503&&rollbackClaims().join(',')==='910001');
check('completed version leaves empty journal',pendingOps()===0);
// Local fixture simulates separately approved activation; no production API.
rollbackSql.exec('UPDATE group_history_control SET ready=1,generation=generation+1');
check('compatible fallback consumes retried update',(await versionReq(fallback,910002,'during pause')).status===200&&rollbackRows().length===2);
const burst=await Promise.all([versionReq(fallback,910003,'during rollback A'),versionReq(fallback,910004,'during rollback B'),versionReq(fallback,910003,'during rollback A')]);
check('fallback preserves distinct concurrent messages and deduplicates replay',burst.every(r=>r.status===200)&&rollbackRows().length===4&&rollbackClaims().length===4);
rollbackSql.exec('UPDATE group_history_control SET ready=0');
check('fallback drained before forward switch',pendingOps()===0);
rollbackSql.exec('UPDATE group_history_control SET ready=1,generation=generation+1');
check('forward switch retains all rollback-period messages',(await versionReq(mod,910005,'after rollback')).status===200&&rollbackRows().map(r=>r.text).sort().join('|')===['after rollback','before rollback','during pause','during rollback A','during rollback B'].sort().join('|'));
check('claims survive both switches and suppress old replay',(await versionReq(mod,910002,'during pause')).status===200&&rollbackRows().length===5&&rollbackClaims().length===5);
check('legacy KV history never read or overwritten',legacyReads===0&&legacyWrites===0&&records.get(legacyKey).value===legacyBefore);
check('both versions leave journal empty after successful processing',pendingOps()===0);
rollbackSql.close();

// Real scheduled timestamps and independent SQLite fixtures. All external
// calls are mocked; no production IDs, tokens, or messages.
const eveningStart=Date.parse('2026-12-12T18:00:00Z');
let eveningClock=eveningStart;
class EveningDate extends Date {
 constructor(...args){super(...(args.length?args:[eveningClock]));}
 static now(){return eveningClock;}
}
function eveningFixture(n){
 const {sql:database,db:binding}=makeLocalD1();
 database.prepare('INSERT INTO group_history_control(singleton,snapshot_id,ready,generation) VALUES (1,?,1,1)').run('c'.repeat(64));
 const state=database.prepare('INSERT INTO group_history_state VALUES (?,?)');
 const row=database.prepare('INSERT INTO group_history(chat_id,entry_key,name,text,date,timestamp) VALUES (?,?,?,?,?,?)');
 const keys=new Map(),deliveries=[],prompts=[];
 let queries=0,external=0,failSend=false,failGenerate=false;
 for(let i=1;i<=n;i++){
  const id=String(-10000-i);
  state.run(id,eveningStart+7*86400000);
  row.run(id,'old','Test','OLD_'+i,'old',eveningStart-86400000);
  row.run(id,'current','Test','CURRENT_'+i+'_END','today',eveningStart-1000);
 }
 const counted={prepare(q){const stmt=binding.prepare(q);return {bind(...args){const bound=stmt.bind(...args);return {
  async first(){queries++;return bound.first();},
  async run(){queries++;return bound.run();},
  async all(){queries++;return bound.all();}
 };}};}};
 const fetchMock=async(url,opts={})=>{
  external++;
  if(url.includes(':generateContent')){
   const prompt=JSON.parse(opts.body).contents[0].parts[0].text;prompts.push(prompt);
   if(failGenerate){failGenerate=false;return fail(503,'synthetic generation failure');}
   return {ok:true,status:200,json:async()=>({candidates:[{content:{parts:[{text:'Synthetic evening'}]}}]})};
  }
  if(url.includes('generativelanguage.googleapis.com'))return {ok:true,status:200,json:async()=>({name:'models/synthetic'})};
  if(url.endsWith('/getMe'))return ok({id:99,username:'Test_bot'});
  if(url.endsWith('/getWebhookInfo'))return ok({url:'https://example.invalid/',pending_update_count:0});
  if(url.endsWith('/sendMessage')){
   const body=JSON.parse(opts.body);deliveries.push(body);
   if(failSend){failSend=false;throw Error('synthetic lost delivery acknowledgment');}
   return ok({message_id:deliveries.length});
  }
  throw Error('Unexpected mocked endpoint');
 };
 const makeWorker=()=>new Function('fetch','console','Date',source.replace('export default {','const worker = {')+'\nreturn worker;')(fetchMock,{log(){},warn(){},error(){}},EveningDate);
 const instance=makeWorker(),second=makeWorker();
 const fixtureEnv={BOT_TOKEN:'synthetic',GEMINI_API_KEY:'synthetic',WEBHOOK_SECRET:'synthetic',BAD_VESTI_DB:counted,CHAT_HISTORY:{
  async get(k,type){const v=keys.get(k)??null;return type==='json'&&v!==null?JSON.parse(v):v;},
  async put(k,v){keys.set(k,v);}
 }};
 const tick=async(cron,scheduledTime=eveningClock,worker=instance)=>{
  const jobs=[];await worker.scheduled({cron,scheduledTime},fixtureEnv,{waitUntil(p){jobs.push(p);}});await Promise.all(jobs);
 };
 return {database,keys,deliveries,prompts,instance,second,tick,counts:()=>({queries,external}),reset(){queries=external=0;},failSend(){failSend=true;},failGenerate(){failGenerate=true;}};
}
for(const n of [1,2,10,25,50,100]){
 eveningClock=eveningStart;
 const e=eveningFixture(n);
 try{
  await e.tick('0 18 * * *');
  check('evening first batch bounded for '+n+' groups',e.deliveries.length===Math.min(n,10)&&e.counts().queries<=50&&e.counts().external<=50);
  let bounded=true;
  for(let i=1;i<Math.ceil(n/10);i++){
   eveningClock=eveningStart+i*15*60000;e.reset();
   await e.tick('*/15 * * * *');
   bounded&&=e.counts().queries<=50&&e.counts().external<=50;
  }
  check('evening continuation completes '+n+' groups without duplicate delivery',bounded&&e.deliveries.length===n&&new Set(e.deliveries.map(d=>d.chat_id)).size===n);
  check('evening history isolated and filtered by Moscow date for '+n+' groups',e.prompts.length===n&&e.prompts.every(p=>!p.includes('OLD_')&&(p.match(/CURRENT_\d+_END/g)||[]).length===1)&&e.database.prepare("SELECT count(*) n FROM daily_vesti_attempts WHERE status='sent'").get().n===n);
 }finally{e.database.close();}
}
eveningClock=eveningStart;
const evening=eveningFixture(2);
try{
 await Promise.all([evening.tick('0 18 * * *'),evening.tick('*/15 * * * *',eveningClock,evening.second)]);
 check('simultaneous evening and health cron deduplicate per group',evening.deliveries.length===2&&new Set(evening.deliveries.map(d=>d.chat_id)).size===2);
 await evening.tick('0 18 * * *');
 check('evening repeat does not call Gemini again',evening.prompts.length===2);
}finally{evening.database.close();}
const faults=eveningFixture(2);
try{
 faults.failSend();await faults.tick('0 18 * * *');
 check('ambiguous delivery does not prevent other group',faults.deliveries.length===2&&faults.database.prepare("SELECT count(*) n FROM daily_vesti_attempts WHERE status='sent'").get().n===1);
 check('ambiguous send retains uncertain operation record',faults.database.prepare('SELECT count(*) n FROM group_history_operations WHERE uncertain=1').get().n===1);
 await faults.tick('*/15 * * * *');
 check('ambiguous send is not automatically repeated',faults.deliveries.length===2&&faults.prompts.length===2);
}finally{faults.database.close();}
const schedule=eveningFixture(2);
try{
 eveningClock=eveningStart-15*60000;await schedule.tick('*/15 * * * *');
 check('no evening generation before 21 Moscow',schedule.prompts.length===0);
 eveningClock=eveningStart+3*3600000;await schedule.tick('0 18 * * *',eveningStart);
 check('stale daily trigger cannot send after Moscow midnight',schedule.prompts.length===0);
 eveningClock=eveningStart;schedule.database.exec('UPDATE group_history_control SET ready=0');
 await schedule.tick('0 18 * * *');
 check('paused evening cron creates no claims or external sends',schedule.deliveries.length===0&&schedule.database.prepare('SELECT count(*) n FROM daily_vesti_attempts').get().n===0);
}finally{schedule.database.close();}
// Operation journal fault-injection. Deferred promises let the test pause
// precisely during an awaited external effect instead of relying on timers.
function deferred(){
 let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});
 return {promise,resolve,reject};
}
function journalFixture(){
 const {sql:database,db:binding}=makeLocalD1();
 database.prepare('INSERT INTO group_history_control(singleton,snapshot_id,ready,generation) VALUES (1,?,1,1)').run('d'.repeat(64));
 const pending=()=>database.prepare('SELECT kind,uncertain FROM group_history_operations ORDER BY operation_id').all();
 const claims=()=>database.prepare('SELECT count(*) n FROM telegram_updates').get().n;
 const pause=()=>database.exec('UPDATE group_history_control SET ready=0');
 let fault='',calls=0,sends=0,sendBarrier=null,healthBarrier=null;
 const journalLogs=[];
 const counted={prepare(q){
  const stmt=binding.prepare(q);
  return {bind(...args){const bound=stmt.bind(...args);return {...bound,async run(){
   if(fault==='finish-before'&&q.startsWith('DELETE FROM group_history_operations'))throw Error('synthetic completion failure');
   const result=await bound.run();
   if(fault==='admit-ack'&&q.startsWith('INSERT INTO group_history_operations'))throw Error('synthetic lost admission ack');
   if(fault==='finish-ack'&&q.startsWith('DELETE FROM group_history_operations'))throw Error('synthetic lost completion ack');
   return result;
  }};}};
 },batch:statements=>binding.batch(statements)};
 const net=async(url,opts={})=>{
  calls++;
  if(url.endsWith('/getMe'))return ok({id:99,username:'Test_bot'});
  if(url.endsWith('/getWebhookInfo')){
   if(healthBarrier){healthBarrier.entered.resolve();await healthBarrier.release.promise;}
   return ok({url:'https://example.invalid/',pending_update_count:0});
  }
  if(url.includes('generativelanguage.googleapis.com'))return {ok:true,json:async()=>({name:'models/synthetic'})};
  if(url.endsWith('/sendMessage')){
   sends++;
   if(sendBarrier){sendBarrier.entered.resolve();await sendBarrier.release.promise;}
   if(fault.startsWith('http-')){
     const status=Number(fault.slice(5));
     return {ok:false,status,json:async()=>({ok:false,error_code:status,description:'synthetic refusal'})};
   }
   if(fault==='bad-json')return {ok:false,status:403,json:async()=>{throw Error('invalid JSON');}};
   if(fault==='mismatch')return {ok:false,status:403,json:async()=>({ok:false,error_code:500})};
   if(fault==='timeout')throw Error('synthetic timeout');
   return ok({message_id:sends});
  }
  throw Error('Unexpected mocked endpoint');
 };
 const storage=new Map();
 const e={BOT_TOKEN:'synthetic',GEMINI_API_KEY:'synthetic',WEBHOOK_SECRET:'synthetic',ADMIN_USER_ID:'123',BAD_VESTI_DB:counted,CHAT_HISTORY:{
  async get(k,type){const v=storage.get(k)??null;return type==='json'&&v!==null?JSON.parse(v):v;},
  async put(k,v){storage.set(k,v);if(fault==='kv-ack')throw Error('synthetic lost KV acknowledgment');}
 }};
 const instance=new Function('fetch','console',source.replace('export default {','const worker = {')+'\nreturn worker;')(net,{log(label,value){if(label==='history_operation')journalLogs.push(JSON.parse(value));},warn(){},error(){}});
 const req=(id,text='/chatid')=>instance.fetch(new Request('https://example.invalid/',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':'synthetic'},body:JSON.stringify({update_id:id,message:{chat:{id:123,type:'private'},from:{id:123,first_name:'Test'},message_id:id,text}})}),e);
 const cron=async()=>{const jobs=[];await instance.scheduled({cron:'*/15 * * * *',scheduledTime:Date.parse('2026-12-12T12:00:00Z')},e,{waitUntil(p){jobs.push(p);}});await Promise.all(jobs);};
 return {database,pending,claims,pause,req,cron,storage,journalLogs,counts:()=>({calls,sends}),fault(v){fault=v;},holdSend(){return sendBarrier={entered:deferred(),release:deferred()};},holdHealth(){return healthBarrier={entered:deferred(),release:deferred()};}};
}
{
 const j=journalFixture(),barrier=j.holdSend();
 try{
  const running=j.req(1);await barrier.entered.promise;
  check('webhook remains registered throughout external send',j.pending().length===1&&j.pending()[0].kind==='webhook'&&j.claims()===1);
  j.pause();const before=j.counts();
  check('paused webhook cannot admit a second request',(await j.req(2)).status===503&&j.claims()===1&&JSON.stringify(j.counts())===JSON.stringify(before));
  check('paused webhook still has unfinished record until send completes',j.pending().length===1);
  barrier.release.resolve();
  check('completed admitted webhook removes its own journal record',(await running).status===200&&j.pending().length===0);
 }finally{barrier.release.resolve();j.database.close();}
}
{
 const j=journalFixture(),barrier=j.holdHealth();
 try{
  const running=j.cron();await barrier.entered.promise;
  j.pause();
  check('health cron remains registered while external branch is outstanding',j.pending().length===1&&j.pending()[0].kind==='cron');
  await j.cron();
  check('paused cron does not create another admission',j.pending().length===1);
  barrier.release.resolve();await running;
  check('cron removes record only after all branches finish',j.pending().length===0&&j.storage.has('diagnostics:last'));
 }finally{barrier.release.resolve();j.database.close();}
}
for(const mode of ['admit-ack','finish-before','finish-ack']){
 const j=journalFixture();
 try{
  j.fault(mode);
  const response=await j.req(1);
  if(mode==='admit-ack'){
   check('lost admission ack blocks webhook before claim or external effect',response.status===503&&j.claims()===0&&j.counts().calls===0&&j.pending().length===1);
  }else if(mode==='finish-before'){
   check('failed journal deletion leaves blocking record without releasing claim',response.status===200&&j.pending().length===1&&j.claims()===1&&j.counts().sends===1);
  }else{
   check('lost completion ack after committed deletion leaves no active record',response.status===200&&j.pending().length===0&&j.claims()===1&&j.counts().sends===1);
  }
  j.pause();j.fault('');
  check('paused fault scenario admits no new work: '+mode,(await j.req(2)).status===503);
 }finally{j.database.close();}
}
{
 const j=journalFixture();
 try{
  j.fault('kv-ack');await j.cron();
  check('lost KV write acknowledgment retains uncertain cron record',j.storage.has('diagnostics:last')&&j.pending().length===1&&j.pending()[0].uncertain===1);
  j.pause();j.fault('');await j.cron();
  check('uncertain journal record is not automatically deleted',j.pending().length===1&&j.pending()[0].uncertain===1);
 }finally{j.database.close();}
}
// A confirmed Bot API client rejection is not an unknown delivery.
// Exercise both normal /chatid and administrative sendMessage paths.
for(const command of ['/chatid','/admin']){
 for(const [mode,uncertain] of [['http-400',false],['http-403',false],['http-429',false],['http-500',true],['bad-json',true],['mismatch',true],['timeout',true]]){
  const j=journalFixture();
  try{
   j.fault(mode);
   const response=await j.req(1,command);
   j.pause();
   check(command+' '+mode+' classifies delivery without releasing claim',
     response.status===200&&j.claims()===1&&j.counts().sends===1&&j.pending().length===Number(uncertain)&&(!uncertain||j.pending()[0].uncertain===1));
   const last=j.journalLogs.at(-1),first=j.journalLogs[0];
   check(command+' '+mode+' has private operation correlation',
     first?.phase==='admission_started'&&last?.phase===(uncertain?'finished_uncertain':'finished')&&first.operation_id===last.operation_id&&Object.keys(last).sort().join(',')==='generation,kind,operation_id,phase'&&(!uncertain||j.database.prepare('SELECT operation_id FROM group_history_operations').get().operation_id===last.operation_id));
  }finally{j.database.close();}
 }
}
// Public help: static response, routing, isolation, replay and delivery errors.
{
 const beforeHistory=groupSnapshot(), beforeKV=JSON.stringify([...records]);
 const beforeAI=countCalls(':generateContent'), beforeTyping=countCalls('/sendChatAction');
 let helpText,privateHelpText;
 for(const [command,type] of [['/help','group'],['/помощь','group'],['/HELP@Test_bot','supergroup'],['/ПОМОЩЬ@TEST_BOT','private'],['/help','private'],['/помощь','private']]){
  const oldSent=sent.length, target=type==='private'?77:-5497814989;
  const response=await msg(command,{id:target,type,user:77});
  const delivery=sent.at(-1);
  check('help response and routing: '+command+' '+type,response.status===200&&sent.length===oldSent+1&&delivery.chat_id===target&&delivery.reply_to_message_id===idCounter);
  if(type==="private")privateHelpText??=delivery.text;else helpText??=delivery.text;
  check('same static help text: '+command+' '+type,delivery.text===(type==="private"?privateHelpText:helpText));
 }
 check('memory commands not in public menu and privacy command private only',!/(?:\/remember|\/memory|\/forget|\/admin_memory)/.test(helpText)&&privateHelpText.includes('/forget'));
 check('help lists public commands and aliases',['/vesti','/zodiac','/goroskop','/predskazanie','/chatid','/help','/помощь'].every(c=>helpText.includes(c))&&!/\/(?:admin|status)\b/i.test(helpText));
 for(const type of ['group','private']){
  const oldSent=sent.length;
  await msg('/help@Other_bot',{id:type==='private'?77:-5497814989,type,user:77});
  await msg('/помощь@Other_bot',{id:type==='private'?77:-5497814989,type,user:77});
  check('foreign help command ignored: '+type,sent.length===oldSent);
 }
 const fixedHelp={update_id:980001,message:{chat:{id:-5497814989,type:'group'},from:{id:77,first_name:'Test'},message_id:980001,text:'/help'}};
 const oldSent=sent.length;
 check('help duplicate sends once',(await req(fixedHelp)).status===200&&(await req(fixedHelp)).status===200&&sent.length===oldSent+1);
 check('help never calls AI or typing',countCalls(':generateContent')===beforeAI&&countCalls('/sendChatAction')===beforeTyping);
 check('help does not modify group history or KV',groupSnapshot()===beforeHistory&&JSON.stringify([...records])===beforeKV);
}
for(const [mode,uncertain] of [['http-403',false],['timeout',true]]){
 const j=journalFixture();
 try{
  j.fault(mode);
  check('help delivery preserves journal semantics: '+mode,(await j.req(1,'/help')).status===200&&j.claims()===1&&j.counts().sends===1&&j.pending().length===Number(uncertain)&&(!uncertain||j.pending()[0].uncertain===1));
 }finally{j.database.close();}
}
// Automatic memory management is owner-private only; old aliases are inert.
{
 const beforeAI=countCalls(':generateContent'), beforeSent=sent.length;
 env.MEMORY_CHAT_IDS='-1002290448910';
 await msg('/remember old public note',{id:-1002290448910,user:123});
 await msg('/memory',{id:77,user:77,type:'private'});
 await msg('/admin_remember spoof',{id:-1002290448910,user:123});
 await msg('/admin_remember spoof',{id:77,user:77,type:'private'});
 await cb(77,'admin:memory');await cb(123,'admin:memory',-99,'group');
 check('public and unauthorized memory controls inert',sent.length===beforeSent&&countCalls(':generateContent')===beforeAI);
 await msg('/admin_remember family synthetic note',{id:123,user:123,type:'private'});
 check('private owner can add shared note',sql.prepare("SELECT note FROM memory_notes WHERE chat_id=?").get('-1002290448910')?.note==='family synthetic note');
 await cb(123,'admin:memory');
 check('private owner memory callback returns status',sent.at(-1).text.includes('Автоматическая память: включена')&&sent.at(-1).text.includes('family synthetic note'));
 await msg('/admin_forget',{id:123,user:123,type:'private'});
 check('admin forget removes only note',!sql.prepare("SELECT note FROM memory_notes WHERE chat_id=?").get('-1002290448910'));
 check('admin memory commands never call AI',countCalls(':generateContent')===beforeAI);
 delete env.MEMORY_CHAT_IDS;
}
// Owner-only exact-text broadcast. No external calls: fakeFetch intercepts Telegram.
{
 const beforeAI=countCalls(':generateContent'), beforeSent=sent.length;
 const owner={id:123,user:123,type:'private'};
 await msg('/say unauthorized',{id:77,user:77,type:'private'});
 await msg('/say public',{id:-1002290448910,user:123});
 await msg('/say@Other_bot wrong target',owner);
 check('say rejected outside owner private chat and wrong bot',sent.length===beforeSent&&countCalls(':generateContent')===beforeAI);
 await msg('/say',owner);
 check('say empty returns private usage only',sent.length===beforeSent+1&&sent.at(-1).chat_id===123&&sent.at(-1).text.includes('/say'));
 await msg('/say '+ 'x'.repeat(4097),owner);
 check('say overlong returns private usage only',sent.length===beforeSent+2&&sent.at(-1).chat_id===123);
 const content='С Новым годом! 💜\nВторая строка.';
 const before=sent.length;
 await msg('/say '+content,owner);
 check('say sends exact multiline text to family and private confirmation',sent.length===before+2&&sent[before].chat_id==='-1002290448910'&&sent[before].text===content&&!('reply_to_message_id' in sent[before])&&sent[before+1].chat_id===123&&sent[before+1].text.startsWith('✅'));
 check('say never generates AI response',countCalls(':generateContent')===beforeAI);
}
// Replayed webhook cannot publish the same owner command twice.
{
 const j=journalFixture();
 try{
  const first=await j.req(301,'/say synthetic greeting'), again=await j.req(301,'/say synthetic greeting');
  check('say duplicate webhook sends one broadcast and one confirmation',first.status===200&&again.status===200&&j.counts().sends===2&&j.claims()===1);
 }finally{j.database.close();}
}
// Inspect the actual outbound prompt, not the model's canned mock answer.
{
  async function systemFor(label, text, options) {
    const offset = calls.length, sentBefore = sent.length;
    const response = await msg(text, options);
    const generated = calls.slice(offset).filter(call => call.url.includes(':generateContent'));
    check(label+' uses one generation and sends one reply',
      response.status === 200 && generated.length === 1 && sent.length === sentBefore + 1);
    return JSON.parse(generated[0].opts.body).systemInstruction.parts[0].text;
  }
  const group = {id:-70001, user:70001, type:'group'};
  const banter = await systemFor('addressed group', 'Бэд, опять кот занял моё кресло', group);
  const serious = await systemFor('private dialogue', 'Мне сегодня тяжело, давай без шуток.', {id:70002, user:70002, type:'private'});
  const news = await systemFor('/vesti', '/vesti', group);
  check('dialogue allows banter about the situation but honours serious requests',
    banter === serious && banter.includes('подкалывай ситуацию, а не человека') && serious.includes('«без шуток» отвечай без подколов'));
  check('dark humour stays available without a larger dialogue instruction', banter.includes('чёрный юмор') && Buffer.byteLength(banter) <= Buffer.byteLength(news));
  check('news keeps its separate editorial voice', news !== banter && news.includes('Чёрный юмор, сарказм, мат без стеснения.'));
}
console.log(`\n${passed}/${passed} local mock checks passed. Expected synthetic error logs: ${errors.length}. No network calls. No production changes.`);
