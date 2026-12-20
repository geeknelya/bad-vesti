import fs from 'node:fs';
import assert from 'node:assert/strict';
import {makeLocalD1} from './local-d1.mjs';
const source=fs.readFileSync(new URL('../worker.js',import.meta.url),'utf8');
const {sql,db}=makeLocalD1();
sql.prepare("INSERT INTO group_history_control(singleton,snapshot_id,ready) VALUES(1,?,1)").run("b".repeat(64));
let passed=0;
const check=(label,condition)=>{assert.ok(condition,label);console.log('PASS '+label);passed++;};
let calls=[],metrics=[],mode=[],responses=[],sent=[];
let kv=new Map();
const env={BOT_TOKEN:'mock',GEMINI_API_KEY:'mock',ADMIN_USER_ID:'123',HEALTH_ALERT_CHAT_ID:'123',AUTO_CHAT_IDS:'-123',BAD_VESTI_DB:db,CHAT_HISTORY:{async get(k){return kv.get(k)??null;},async put(k,v){kv.set(k,String(v));}},VESTI_METRICS:{writeDataPoint(x){metrics.push(x);}},ANALYTICS_READ_TOKEN:'mock',CF_ACCOUNT_ID:'a'.repeat(32)};
const response=(status,body)=>({ok:status===200,status,json:async()=>body});
const mockFetch=async(url,opts={})=>{
  calls.push({url,opts});
  if(url.includes(':generateContent')){
    const next=mode.shift()??200;if(next==='timeout')throw Error('timeout');
    if(next!==200)return response(next,{error:{code:next,message:'upstream detail'}});
    return response(200,{candidates:[{content:{parts:[{text:'Тестовый ответ'}]}}],usageMetadata:{promptTokenCount:11,candidatesTokenCount:4,totalTokenCount:15}});
  }
  if(url.includes('analytics_engine'))return response(200,{data:[]});
  if(url.endsWith('/sendMessage')){
    const next=responses.shift()??200;if(next==='timeout')throw Error('timeout');
    if(next!==200)return response(next,{ok:false,error_code:next});
    sent.push(JSON.parse(opts.body));return response(200,{ok:true,result:{message_id:sent.length}});
  }
  throw Error('unexpected network in test');
};
const math=Object.create(Math);math.random=()=>0;
const compile=()=>new Function('fetch','console','Math','setTimeout',source.replace('export default {','const worker={')+'\nreturn {generateWithGemini,reserveGeneration,allowUserGeneration,completeHoroscopeLimit,maybeJoinConversation,reportAdmissionHealth,reportDailyVestiHealth,getStatistics,statisticsText,getMoscowDateFromTimestamp};')(mockFetch,{log(){},warn(){},error(){}},math,fn=>fn());
const a=compile(),b=compile();
let n=()=>calls.filter(x=>x.url.includes(':generateContent')).length;
mode=[503,200];let prior=n();check('503 retry returns answer',await a.generateWithGemini(env,'synthetic')==='Тестовый ответ'&&n()-prior===2);
check('retries and tokens metered',metrics.some(x=>x.blobs[0]==='gemini_retry')&&metrics.some(x=>x.blobs[0]==='gemini_total_tokens'&&x.doubles[0]===15));
for(const [label,list,expected] of [['persistent 503',[503,503],2],['quota 429',[429],1],['ambiguous timeout',['timeout'],1]]) {
  mode=list;prior=n();await assert.rejects(a.generateWithGemini(env,'synthetic'));check(label+' bounded',n()-prior===expected);
}
mode=[];
const id='-123',now=Date.now();
sql.prepare("INSERT INTO group_history_state(chat_id,expires_at) VALUES(?,?)").run(id,now+86400000);
for(let i=0;i<3;i++)sql.prepare("INSERT INTO group_history(chat_id,entry_key,name,text,date,timestamp) VALUES(?,?,?,?,?,?)").run(id,String(i),'Test','Сегодня пицца снова победила силу воли','test',now);
const message={chat:{id:-123,type:'group'},from:{id:7},message_id:1};
prior=n();let old=sent.length;
await Promise.all([a.maybeJoinConversation(env,message,'Сегодня пицца снова победила силу воли'),b.maybeJoinConversation(env,message,'Сегодня пицца снова победила силу воли')]);
check('two independent isolates reserve one initiative',n()-prior===1&&sent.length-old===1);
kv.clear(); await b.maybeJoinConversation(env,message,'Сегодня пицца снова победила силу воли');
check('D1 protects when KV is stale',n()-prior===1);
check('disabled group never generates',await a.maybeJoinConversation({...env,AUTO_CHAT_IDS:''},message,'Сегодня пицца снова победила силу воли')===undefined&&n()-prior===1);
const result=await Promise.all(Array.from({length:10},(_,i)=>(i%2?a:b).allowUserGeneration(env,message,'predskazanie')));
check('prediction rate limit atomic',result.filter(Boolean).length===6);
check('different user independent',await a.allowUserGeneration(env,{from:{id:8}},'predskazanie'));
check('fixed window boundary',await a.reserveGeneration(env,'test:window',1000,1,1000)&&!await b.reserveGeneration(env,'test:window',1000,1,1999)&&await b.reserveGeneration(env,'test:window',1000,1,2000));
check('horoscope in-flight protection',await a.allowUserGeneration(env,message,'goroskop')&&!await b.allowUserGeneration(env,message,'goroskop'));
await a.completeHoroscopeLimit(env,7,a.getMoscowDateFromTimestamp(now));
check('horoscope daily reservation',sql.prepare("SELECT expires_at FROM generation_limits WHERE scope='user:goroskop:7'").get().expires_at>=Date.parse(a.getMoscowDateFromTimestamp(now)+'T00:00:00+03:00')+86400000);
sql.exec('UPDATE group_history_control SET ready=0');
await assert.rejects(a.reserveGeneration(env,'test:closed',1000,1));check('closed gate fails closed',!sql.prepare("SELECT scope FROM generation_limits WHERE scope='test:closed'").get());sql.exec('UPDATE group_history_control SET ready=1');
kv.clear();responses=[429,200];old=sent.length;await a.reportAdmissionHealth(env,false);await b.reportAdmissionHealth(env,false);await a.reportAdmissionHealth(env,false);
check('confirmed admission rejection retried once',sent.length-old===1&&kv.get('diagnostics:admission')==='blocked');
kv.clear();responses=['timeout',200];const countSend=()=>calls.filter(x=>x.url.endsWith('/sendMessage')).length;prior=countSend();await a.reportAdmissionHealth(env,false);await b.reportAdmissionHealth(env,false);check('ambiguous admission send not retried',countSend()-prior===1);responses=[];
const day='2026-12-20',at=Date.parse(day+'T21:40:00+03:00'),family='-1002290448910';
sql.prepare("INSERT INTO daily_vesti_attempts(day,chat_id,attempted_at,status) VALUES(?,?,?,'failed')").run(day,family,at);
kv.clear();responses=[429,200];old=sent.length;await a.reportDailyVestiHealth(env,day,at);await b.reportDailyVestiHealth(env,day,at+60000);await a.reportDailyVestiHealth(env,day,at+120000);check('confirmed daily alert rejection retried',sent.length-old===1);
kv.clear();responses=['timeout',200];prior=countSend();await a.reportDailyVestiHealth(env,day,at);await b.reportDailyVestiHealth(env,day,at+60000);check('ambiguous daily send not retried',countSend()-prior===1);responses=[];
for(const days of [1,7,30]){const result=await a.getStatistics(env,days);const expected=a.getMoscowDateFromTimestamp(Date.now()-(days-1)*86400000);check('statistics period '+days,result.days===days&&result.startDay===expected&&calls.at(-1).opts.body.includes('timestamp <'));}
await assert.rejects(a.getStatistics(env,999));check('unknown period rejected',true);
check('statistics anomaly labelled',a.statisticsText({day,rows:[{event:'gemini_request',n:1},{event:'gemini_success',n:2,ms:100}]}).includes('Завершений больше запусков'));
check('Moscow midnight boundary',a.getMoscowDateFromTimestamp(Date.parse('2026-12-20T20:59:59Z'))==='2026-12-20'&&a.getMoscowDateFromTimestamp(Date.parse('2026-12-20T21:00:00Z'))==='2026-12-21');
sql.close();
console.log(passed+'/'+passed+' stability checks passed. No network or production changes.');
