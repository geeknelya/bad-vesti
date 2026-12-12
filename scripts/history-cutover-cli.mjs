// Local operator CLI. Never run against production without separate approval.
// Linux/macOS, Node 22+. No deployment, webhook, cron, schema or KV writes.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createKVHistoryReader, collectStableHistory } from './cloudflare-history-reader.mjs';
import { createD1HistoryClient, getCutoverStatus, pauseD1History, importD1History, exportD1History, activateD1History } from './cloudflare-d1-history.mjs';
import { prepareSnapshot } from './history-snapshot.mjs';

const repo=fs.realpathSync(fileURLToPath(new URL('../',import.meta.url)));
const need=(ok,message)=>{if(!ok)throw Error(message);};
const hash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const account=x=>typeof x==='string'&&/^[a-f0-9]{32}$/i.test(x);
const database=x=>typeof x==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(x);
const summary=s=>({snapshotId:s.snapshotId,groups:s.groups.length,rows:s.groups.reduce((n,g)=>n+g.history.length,0)});
const specs={
 status:[],
 pause:['--generation','--expected','--approve-pause'],
 capture:['--dir','--inventory','--out','--frozen','--exclusive'],
 plan:['--dir','--snapshot'],
 apply:['--dir','--snapshot','--approved','--frozen','--exclusive','--approve-apply'],
 verify:['--approved','--frozen','--exclusive'],
 backup:['--dir','--out','--frozen','--exclusive'],
 activate:['--generation','--expected','--approved','--frozen','--exclusive','--approve-activate']
};
const switches=new Set(['--frozen','--exclusive','--approve-pause','--approve-apply','--approve-activate']);
function parse(args) {
 const [command,...rest]=args;
 need(Object.hasOwn(specs,command),'Unknown command; use --help');
 const options={};
 for(let i=0;i<rest.length;i++){
   const k=rest[i];
   need(specs[command].includes(k)&&!Object.hasOwn(options,k),'Unexpected or repeated option');
   if(switches.has(k))options[k]=true;
   else {const v=rest[++i];need(typeof v==='string'&&v.length&&!v.startsWith('--'),'Missing option value');options[k]=v;}
 }
 need(specs[command].every(k=>Object.hasOwn(options,k)),'Missing required option or explicit approval');
 for(const k of ['--approved','--expected'])if(k in options)need(hash(options[k]),'Invalid SHA-256');
 if('--generation' in options){const v=options['--generation'];need(/^\d+$/.test(v)&&Number.isSafeInteger(Number(v)),'Invalid generation');options['--generation']=Number(v);}
 return {command,o:options};
}
function privateDir(input) {
 need(typeof process.getuid==='function'&&typeof fs.constants.O_NOFOLLOW==='number','POSIX private directory required');
 const dir=fs.realpathSync(input), stat=fs.statSync(dir);
 const rel=path.relative(repo,dir);
 need(rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel),'Snapshot directory must be outside repository');
 need(stat.isDirectory()&&stat.uid===process.getuid()&&(stat.mode&0o077)===0,'Snapshot directory must be private and owned by operator (0700)');
 return dir;
}
function filename(dir,name) {
 need(typeof name==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}\.json$/.test(name),'Use a simple JSON filename inside private directory');
 return path.join(dir,name);
}
function readJSON(dir,name){
 const fd=fs.openSync(filename(dir,name),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
 try{
   const st=fs.fstatSync(fd);
   need(st.isFile()&&st.uid===process.getuid()&&st.nlink===1&&(st.mode&0o077)===0,'Input must be an operator-owned private regular file (0600)');
   need(st.size<=128*1024*1024,'Input exceeds local safety limit');
   return JSON.parse(fs.readFileSync(fd,'utf8'));
 }finally{fs.closeSync(fd);}
}
function writeJSON(dir,name,value){
 const fd=fs.openSync(filename(dir,name),fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
 try{fs.writeFileSync(fd,JSON.stringify(value));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
function readSnapshot(dir,name){
 const raw=readJSON(dir,name), snapshot=prepareSnapshot(raw);
 need(raw.snapshotId===snapshot.snapshotId,'Snapshot checksum mismatch');
 return snapshot;
}
export async function runCutover(args,env=process.env,fetchImpl=globalThis.fetch){
 const {command,o}=parse(args);
 const dir=o['--dir']?privateDir(o['--dir']):null;
 if(o['--out']){const target=filename(dir,o['--out']);need(!fs.existsSync(target),'Output already exists; choose a fresh name');}
 const source=o['--snapshot']?readSnapshot(dir,o['--snapshot']):null;
 if(command==='plan')return {...summary(source),offline:true,ready:false};
 // Credentials never passed as flags; bind each request to an explicitly
 // supplied resource ID. No implicit production defaults.
 need(account(env.CF_ACCOUNT_ID),'Explicit account ID required');
 if(command==='capture'){
   need(account(env.CF_KV_NAMESPACE_ID),'Explicit namespace ID required');
   const expectedInventory=readJSON(dir,o['--inventory']);
   const reader=createKVHistoryReader({accountId:env.CF_ACCOUNT_ID,namespaceId:env.CF_KV_NAMESPACE_ID,token:env.CF_KV_READ_TOKEN,fetchImpl});
   const snapshot=await collectStableHistory(reader,{expectedInventory,confirmFrozen:true});
   writeJSON(dir,o['--out'],snapshot);
   return {...summary(snapshot),source:'KV',globallyCompleteVerified:false};
 }
 need(database(env.CF_D1_DATABASE_ID),'Explicit database ID required');
 const client=createD1HistoryClient({accountId:env.CF_ACCOUNT_ID,databaseId:env.CF_D1_DATABASE_ID,token:env.CF_D1_TOKEN,fetchImpl});
 if(command==='status')return getCutoverStatus(client);
 if(command==='pause')return pauseD1History(client,{confirmPause:true,expectedGeneration:o['--generation'],expectedSnapshotId:o['--expected']});
 if(command==='apply'){
   need(source.snapshotId===o['--approved'],'Snapshot approval mismatch');
   return importD1History(client,source,{confirmFrozen:true,approvedSnapshotId:o['--approved']});
 }
 if(command==='activate')return activateD1History(client,{confirmFrozen:true,confirmExclusive:true,confirmActivation:true,expectedGeneration:o['--generation'],expectedSnapshotId:o['--expected'],approvedSnapshotId:o['--approved']});
 const snapshot=await exportD1History(client,{confirmFrozen:true});
 if(command==='backup'){writeJSON(dir,o['--out'],snapshot);return {...summary(snapshot),source:'D1',contentOnly:true};}
 need(snapshot.snapshotId===o['--approved'],'D1 verification mismatch');
 return {...summary(snapshot),verified:true,ready:false};
}
export function help(){
 return 'Local cutover CLI (not a release approval). Required flags:\n'+Object.entries(specs).map(([k,v])=>k+' '+v.join(' ')).join('\n')+'\nUse environment variables for explicit resource IDs and credentials. Frozen/exclusive are operator attestations, not proof of legacy writer drainage.';
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 if(process.argv.slice(2).join(' ')==='--help')console.log(help());
 else try{console.log(JSON.stringify(await runCutover(process.argv.slice(2))));}
 catch{console.error('Cutover stopped. Inspect status and local inputs; a remote outcome may be unknown. Do not retry writes blindly.');process.exitCode=1;}
}
