// Read-only Cloudflare KV collector. No requests are made on module import.
// Run only after separately approved writer freeze and drainage.
// Never send captured histories to CI, logs, GitHub or Codex.
import { prepareSnapshot } from './history-snapshot.mjs';

const PREFIX='chat_messages:';
const requireThat=(ok,message)=>{if(!ok) throw Error(message);};
const validResource=id=>typeof id==='string'&&/^[a-f0-9]{32}$/i.test(id);

export function createKVHistoryReader({accountId,namespaceId,token,fetchImpl=globalThis.fetch}) {
  requireThat(validResource(accountId)&&validResource(namespaceId),'Invalid Cloudflare resource ID');
  requireThat(typeof token==='string'&&token.trim()&&typeof fetchImpl==='function','Read-only credential and fetch required');
  const base='https://api.cloudflare.com/client/v4/accounts/'+accountId+'/storage/kv/namespaces/'+namespaceId;
  async function get(path) {
    // Refuse redirects, never include response bodies or credentials in errors.
    let response;
    try { response=await fetchImpl(base+path,{method:'GET',headers:{Authorization:'Bearer '+token},redirect:'error',cache:'no-store',signal:AbortSignal.timeout(20000)}); }
    catch { throw Error('Cloudflare KV request failed'); }
    requireThat(response.ok,'Cloudflare KV HTTP '+response.status);
    return response;
  }
  async function inventory() {
    const found=new Map(), cursors=new Set();
    let cursor='';
    do {
      const query=new URLSearchParams({prefix:PREFIX,limit:'1000'});
      if(cursor) query.set('cursor',cursor);
      const response=await get('/keys?'+query);
      const payload=await response.json();
      requireThat(payload.success===true&&Array.isArray(payload.result),'Invalid KV list response');
      for(const row of payload.result) {
        requireThat(typeof row.name==='string'&&/^chat_messages:-[1-9]\d*$/.test(row.name),'Unexpected history key');
        requireThat(!found.has(row.name),'Duplicate key during pagination');
        requireThat(Number.isSafeInteger(row.expiration)&&row.expiration>0&&Number.isSafeInteger(row.expiration*1000),'Missing or invalid absolute KV expiry');
        found.set(row.name,row.expiration);
      }
      // The API cursor is optional on the terminal page. Still reject malformed metadata.
      requireThat(payload.result_info&&typeof payload.result_info==='object'&&!Array.isArray(payload.result_info),'Invalid KV pagination metadata');
      const next=payload.result_info.cursor;
      requireThat(next===undefined||next===null||typeof next==='string','Invalid pagination cursor');
      cursor=next||'';
      if(cursor){requireThat(!cursors.has(cursor),'Repeated KV cursor');cursors.add(cursor);}
    } while(cursor);
    return found;
  }
  async function snapshotOnce() {
    const before=await inventory();
    const groups=[];
    for(const [key,expiry] of before) {
      const response=await get('/values/'+encodeURIComponent(key));
      const header=response.headers.get('expiration');
      requireThat(header!==null&&/^\d+$/.test(header)&&Number(header)===expiry,'KV expiry changed or missing during capture');
      let history;
      try {history=await response.json();} catch {throw Error('Invalid KV history JSON');}
      groups.push({chatId:key.slice(PREFIX.length),expiresAt:expiry*1000,history});
    }
    const after=await inventory();
    requireThat(before.size===after.size&&[...before].every(([k,v])=>after.get(k)===v),'KV inventory changed during capture');
    return prepareSnapshot({inventory:[...before.keys()].map(k=>k.slice(PREFIX.length)),groups});
  }
  return {snapshotOnce};
}

// The independently supplied inventory must have been checked by the
// operator while writers are stopped. Two matching reads are necessary
// but not sufficient evidence of a complete, globally consistent snapshot.
export async function collectStableHistory(reader,{expectedInventory,confirmFrozen=false}={}) {
  requireThat(confirmFrozen===true&&Array.isArray(expectedInventory),'Frozen writers and reviewed inventory required');
  const expected=[...expectedInventory].sort();
  requireThat(expected.every(id=>typeof id==='string'&&/^-[1-9]\d*$/.test(id)&&Number.isSafeInteger(Number(id)))&&new Set(expected).size===expected.length,'Invalid reviewed inventory');
  const first=await reader.snapshotOnce();
  requireThat(JSON.stringify(first.inventory)===JSON.stringify(expected),'Captured inventory differs from reviewed inventory');
  const second=await reader.snapshotOnce();
  requireThat(first.snapshotId===second.snapshotId,'KV snapshots differ; do not proceed');
  return first;
}
