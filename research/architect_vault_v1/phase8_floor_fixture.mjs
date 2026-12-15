// Local Node SQLite adapter for exercising the exact portable floor core.
// Never deploy or invoke with real credentials. No external network.
import fs from "node:fs";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import {initialize,handle,audit} from "./phase8_floor.mjs";
const x=JSON.parse(fs.readFileSync(0,"utf8"));
const dir=path.dirname(x.db);
if(path.resolve(x.db)!==x.db||fs.realpathSync(dir)!==dir||(fs.statSync(dir).mode&0o777)!==0o700)throw Error("private fixture directory");
if(x.action==="create"){fs.closeSync(fs.openSync(x.db,"wx",0o600))}
const s=fs.lstatSync(x.db);
if(!s.isFile()||s.nlink!==1||(s.mode&0o777)!==0o600)throw Error("private fixture database");
const db=new DatabaseSync(x.db);
db.exec("PRAGMA synchronous=FULL; PRAGMA journal_mode=DELETE;");
const storage={
  sql:{exec(q,...args){const st=db.prepare(q);const data=/^SELECT\b/i.test(q)?st.all(...args):(st.run(...args),[]);return {toArray:()=>data}}},
  transactionSync(fn){db.exec("BEGIN IMMEDIATE");try{const v=fn();db.exec("COMMIT");return v}catch(e){db.exec("ROLLBACK");throw e}},
  async sync(){}
};
try{
  if(x.action==="create"){initialize(storage,x.config);console.log(JSON.stringify({ok:true}))}
  else if(x.action==="audit"){console.log(JSON.stringify({ok:true,report:await audit(storage,x.config)}))}
  else if(x.action==="request"){
    const raw=Uint8Array.from(x.floor_private.match(/../g).map(v=>parseInt(v,16)));
    const key=await crypto.subtle.importKey("pkcs8",raw,{name:"Ed25519"},false,["sign"]);
    console.log(JSON.stringify({ok:true,response:await handle(storage,x.config,key,x.request,x.now)}));
  }else throw Error("fixture action");
}catch(e){console.log(JSON.stringify({ok:false,error:String(e.message).slice(0,120)}))}
finally{db.close()}
