// Synthetic, portable Durable Objects SQLite protocol core.
// No Worker route, deployment manifest, provider credentials or activation.
// The caller supplies ctx.storage and independently pinned public keys.
// Per-object budgets are conservative admission estimates, NOT account billing.
const enc=new TextEncoder();
const ZERO="0".repeat(64), MAX_MESSAGE=8192, WINDOW=5;
const PROJECTION="vault-third-floor-projection-v1\0";
const REQUEST="vault-third-floor-request-v1\0";
const RESPONSE="vault-third-floor-response-v1\0";
export const DEFAULT_LIMITS=Object.freeze({requests:10000,writes:40000,reads:1000000,history_bytes:64*1024*1024,nonces:1024});
function fail(message){throw new Error(message)}
function object(x,keys){if(!x||typeof x!=="object"||Array.isArray(x)||Object.keys(x).sort().join(",")!==keys.slice().sort().join(","))fail("schema");return x}
function integer(x,min=0,max=Number.MAX_SAFE_INTEGER){if(!Number.isSafeInteger(x)||x<min||x>max)fail("integer");return x}
function hex(x,n=64){if(typeof x!=="string"||x.length!==n||!/^[0-9a-f]+$/.test(x))fail("hex");return x}
function bytes(x){return Uint8Array.from(hex(x,x.length).match(/../g).map(v=>parseInt(v,16)))}
function tohex(b){return Array.from(new Uint8Array(b),v=>v.toString(16).padStart(2,"0")).join("")}
export function canonical(x){
  if(x===null||typeof x==="boolean"||typeof x==="string")return JSON.stringify(x);
  if(typeof x==="number"){integer(x);return JSON.stringify(x)}
  if(Array.isArray(x))return "["+x.map(canonical).join(",")+"]";
  if(!x||typeof x!=="object")fail("canonical");
  return "{"+Object.keys(x).sort().map(k=>JSON.stringify(k)+":"+canonical(x[k])).join(",")+"}";
}
function parse(raw){if(typeof raw!=="string"||enc.encode(raw).length>MAX_MESSAGE||!raw.length)fail("message bounds");const x=JSON.parse(raw);if(canonical(x)!==raw)fail("noncanonical JSON");return x}
export async function digest(raw){return tohex(await crypto.subtle.digest("SHA-256",typeof raw==="string"?enc.encode(raw):raw))}
async function pub(raw){return crypto.subtle.importKey("raw",bytes(hex(raw)),{name:"Ed25519"},false,["verify"])}
async function verify(domain,envelope,rawKey){
  object(envelope,["body","signature"]);hex(envelope.signature,128);
  if(!await crypto.subtle.verify("Ed25519",await pub(rawKey),bytes(envelope.signature),enc.encode(domain+canonical(envelope.body))))fail("signature");
  return envelope.body;
}
async function sign(domain,body,key){
  return canonical({body,signature:tohex(await crypto.subtle.sign("Ed25519",key,enc.encode(domain+canonical(body))))});
}
function configCheck(config){
  object(config,["scope","role","projection_public","publisher_public","reader_public","floor_public","limits"]);
  hex(config.scope);if(!["auth","intelligence"].includes(config.role))fail("role");
  const keys=["projection_public","publisher_public","reader_public","floor_public"].map(k=>hex(config[k]));
  if(new Set(keys).size!==keys.length)fail("distinct keys");
  object(config.limits,Object.keys(DEFAULT_LIMITS));
  for(const k of Object.keys(DEFAULT_LIMITS))integer(config.limits[k],1,DEFAULT_LIMITS[k]);
  return config;
}
const PKEYS=["version","scope","role","sequence","previous","receipt_sha256","state_sha256","counter","revision","revoked","highwater","committed_at","projector"];
function projectionBody(b,cfg){
  object(b,PKEYS);if(b.version!==1||b.scope!==cfg.scope||b.role!==cfg.role)fail("projection scope");
  integer(b.sequence,1);integer(b.committed_at);hex(b.previous);hex(b.receipt_sha256);hex(b.state_sha256);hex(b.projector);
  if((b.sequence===1)!==(b.previous===ZERO))fail("projection genesis");
  if(cfg.role==="auth"){
    integer(b.counter,0,4294967295);integer(b.revision,1,2);integer(b.revoked,0,1);integer(b.highwater,0,b.committed_at);
    if(b.revision!==b.revoked+1)fail("credential revision");
    if(b.sequence===1&&(b.counter!==0||b.revoked!==0||b.highwater!==0))fail("auth genesis");
  }else if([b.counter,b.revision,b.revoked,b.highwater].some(x=>x!==null))fail("intelligence metadata");
  return b;
}
async function projection(envelope,cfg){
  const b=projectionBody(await verify(PROJECTION,envelope,cfg.projection_public),cfg);
  if(b.projector!==await digest(bytes(cfg.projection_public)))fail("projector");
  return b;
}
function successor(old,b){
  if(!old){if(b.sequence!==1)fail("explicit genesis required");return}
  if(b.sequence!==old.sequence+1||b.previous!==old.receipt_sha256||b.committed_at<old.committed_at)fail("checkpoint CAS");
  if(b.role==="auth"&&(b.counter<old.counter||b.revision<old.revision||b.revoked<old.revoked||b.highwater<old.highwater||(old.revoked===1&&b.counter!==old.counter)))fail("authentication rollback");
}
function rows(storage,q,...args){return storage.sql.exec(q,...args).toArray()}
function one(storage,q,...args){const v=rows(storage,q,...args);if(v.length!==1)fail("missing or duplicate storage state");return v[0]}
const TABLES=["vf_meta","vf_entries","vf_nonces"];
export function initialize(storage,config){
  const c=configCheck(config);
  // Only explicit operator bootstrap; normal request path never creates tables.
  storage.transactionSync(()=>{
    for(const name of TABLES){if(rows(storage,"SELECT name FROM sqlite_master WHERE name=?",name).length)fail("floor already initialized")}
    rows(storage,"CREATE TABLE vf_meta(id INTEGER PRIMARY KEY CHECK(id=1), config TEXT NOT NULL, clock INTEGER NOT NULL, day INTEGER NOT NULL, requests INTEGER NOT NULL, writes INTEGER NOT NULL, reads INTEGER NOT NULL, history_bytes INTEGER NOT NULL, sequence INTEGER NOT NULL, tip TEXT NOT NULL)");
    rows(storage,"CREATE TABLE vf_entries(seq INTEGER PRIMARY KEY, projection TEXT NOT NULL)");
    rows(storage,"CREATE TABLE vf_nonces(nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL)");
    rows(storage,"CREATE INDEX vf_nonce_expiry ON vf_nonces(expires)");
    rows(storage,"INSERT INTO vf_meta VALUES(1,?,0,0,0,0,0,0,0,?)",canonical(c),ZERO);
  });
}
function snapshot(storage,cfg){
  const m=one(storage,"SELECT * FROM vf_meta WHERE id=1");
  if(m.config!==canonical(cfg))fail("floor configuration");
  for(const k of ["clock","day","requests","writes","reads","history_bytes","sequence"])integer(m[k]);
  hex(m.tip);
  const r=rows(storage,"SELECT seq,projection FROM vf_entries ORDER BY seq DESC LIMIT 1");
  if(!r.length){if(m.sequence!==0||m.tip!==ZERO||m.history_bytes!==0)fail("missing floor tip");return {m,raw:null}}
  const tip=r[0], b=projectionBody(parse(tip.projection).body,cfg);
  if(tip.seq!==m.sequence||b.sequence!==m.sequence||b.receipt_sha256!==m.tip)fail("floor tip mismatch");
  return {m,raw:tip.projection};
}
export async function handle(storage,config,floorKey,raw,now){
  const cfg=configCheck(config);integer(now);
  const proof=enc.encode('vault-floor-key-check-v1\0'+cfg.scope+cfg.role);
  if(!await crypto.subtle.verify('Ed25519',await pub(cfg.floor_public),await crypto.subtle.sign('Ed25519',floorKey,proof),proof))fail('floor signer mismatch');
  const request=parse(raw);const rb=object(request.body,["version","scope","role","action","nonce","issued_at","projection","key_id"]);
  if(rb.version!==1||rb.scope!==cfg.scope||rb.role!==cfg.role||!["latest","retain"].includes(rb.action))fail("request scope");
  hex(rb.nonce);integer(rb.issued_at);
  if(now<rb.issued_at||now-rb.issued_at>WINDOW)fail("request freshness");
  const actor=rb.action==="retain"?cfg.publisher_public:cfg.reader_public;
  if(rb.key_id!==await digest(bytes(actor)))fail("actor key");
  await verify(REQUEST,request,actor);
  const candidate=rb.action==="retain"?await projection(rb.projection,cfg):null;
  if(rb.action==="latest"&&rb.projection!==null)fail("unexpected candidate");
  if(candidate&&candidate.committed_at>now)fail("future checkpoint");
  // Verify signed stored tip before transaction. Re-read exactly inside CAS.
  const before=snapshot(storage,cfg);
  const old=before.raw===null?null:await projection(parse(before.raw),cfg);
  const nextRaw=candidate?canonical(rb.projection):before.raw;
  if(nextRaw===null)fail("floor uninitialized");
  const idempotent=candidate&&before.raw===nextRaw;
  if(candidate&&!idempotent)successor(old,candidate);
  const next=candidate||old;
  const result=storage.transactionSync(()=>{
    const current=snapshot(storage,cfg),m=current.m;
    if(current.raw!==before.raw)fail("floor changed; retry with new nonce");
    if(now<m.clock)fail("floor clock rollback");
    const day=Math.floor(now/86400);
    if(day<m.day)fail("floor quota clock rollback");
    const same=day===m.day, limits=cfg.limits;
    const expired=rows(storage,"SELECT nonce FROM vf_nonces WHERE expires<? ORDER BY expires LIMIT 128",now);
    if(rows(storage,"SELECT nonce FROM vf_nonces WHERE nonce=?",rb.nonce).length)fail("request replay");
    const pending=one(storage,"SELECT count(*) AS n FROM vf_nonces").n-expired.length;
    if(pending>=limits.nonces)fail("nonce quota HOLD");
    const add=candidate&&!idempotent?enc.encode(nextRaw).length+256:0;
    const requests=(same?m.requests:0)+1;
    // Count nonce insert/index, meta update, possible entry and expiry/index deletes.
    const writes=(same?m.writes:0)+4+2*expired.length+(add?2:0);
    // Conservative index/scan allowance, not a substitute for provider metering.
    const reads=(same?m.reads:0)+32+pending+expired.length;
    const history=m.history_bytes+add;
    if(requests>limits.requests||writes>limits.writes||reads>limits.reads||history>limits.history_bytes)fail("provider quota HOLD");
    for(const x of expired)rows(storage,"DELETE FROM vf_nonces WHERE nonce=?",x.nonce);
    rows(storage,"INSERT INTO vf_nonces VALUES(?,?)",rb.nonce,rb.issued_at+WINDOW);
    if(add)rows(storage,"INSERT INTO vf_entries VALUES(?,?)",candidate.sequence,nextRaw);
    rows(storage,"UPDATE vf_meta SET clock=?,day=?,requests=?,writes=?,reads=?,history_bytes=?,sequence=?,tip=? WHERE id=1",now,day,requests,writes,reads,history,next.sequence,next.receipt_sha256);
    const saved=snapshot(storage,cfg);
    if(saved.raw!==nextRaw)fail("floor write readback");
    return {projection:parse(saved.raw),usage:{day,requests,writes,reads,history_bytes:history}};
  });
  await storage.sync();
  return sign(RESPONSE,{version:1,scope:cfg.scope,role:cfg.role,action:rb.action,nonce:rb.nonce,issued_at:now,
    request_sha256:await digest(raw),projection:result.projection,usage:result.usage,key_id:await digest(bytes(cfg.floor_public))},floorKey);
}
export async function audit(storage,config){
  const cfg=configCheck(config),snap=snapshot(storage,cfg);
  let old=null,total=0,last=null;
  // Explicit offline audit, never used as the normal read path.
  for(const row of rows(storage,"SELECT seq,projection FROM vf_entries ORDER BY seq")){
    const b=await projection(parse(row.projection),cfg);
    if(row.seq!==b.sequence)fail("floor row sequence");
    successor(old,b);old=b;last=row.projection;total+=enc.encode(last).length+256;
  }
  if(last!==snap.raw||total!==snap.m.history_bytes)fail("floor history integrity");
  return {sequence:snap.m.sequence,tip:snap.m.tip,history_bytes:total};
}
