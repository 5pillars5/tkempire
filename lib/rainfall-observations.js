'use strict';
const core=require('../assets/js/weather-contract-core');
const cache=new Map(),AGE=6*3600000;
const months=['JANUARY','FEBRUARY','MARCH','APRIL','MAY','JUNE','JULY','AUGUST','SEPTEMBER','OCTOBER','NOVEMBER','DECEMBER'];
function normalize(raw,location,now){
 const text=raw?.productText,issued=Date.parse(raw?.issuanceTime),code=location.report_code;
 if(raw?.productCode!=='CLI'||typeof text!=='string'||text.length>100000||!Number.isFinite(issued)||issued>now+300000||now-issued>AGE||!new RegExp('^'+code+'\\s*$','m').test(text))throw Error('Invalid or stale station climate report.');
 const dates=[...text.matchAll(/CLIMATE SUMMARY FOR\s+([A-Z]+)\s+(\d{1,2})\s+(\d{4})\.\.\./g)];
 if(dates.length!==1)throw Error('Ambiguous climate report date.');
 const [,mon,day,year]=dates[0],month=months.indexOf(mon)+1,date=year+'-'+String(month).padStart(2,'0')+'-'+day.padStart(2,'0');
 if(!month||new Date(date+'T00:00:00Z').toISOString().slice(0,10)!==date||date!==core.localDate(now,location.timezone))throw Error('No current-day climate report.');
 const times=[...text.matchAll(/VALID TODAY AS OF (\d{2})(\d{2}) (AM|PM) LOCAL TIME\./g)],sections=text.split(/PRECIPITATION \(IN\)\s*\n/);
 if(times.length!==1||sections.length!==2)throw Error('Unverified observation window.');
 const [,h,m,ap]=times[0],hour=Number(h),minute=Number(m);
 if(hour<1||hour>12||minute>59)throw Error('Invalid observation time.');
 const start=core.midnight(date,location.timezone),end=start+((hour%12+(ap==='PM'?12:0))*60+minute)*60000;
 // CLI uses local standard time. Do not silently join its totals to daylight-time calendar windows.
 const standard=Math.max(core.midnight(year+'-01-15',location.timezone)-Date.parse(year+'-01-15T00:00:00Z'),core.midnight(year+'-07-15',location.timezone)-Date.parse(year+'-07-15T00:00:00Z'));
 if(start-Date.parse(date+'T00:00:00Z')!==standard||end>now||now-end>AGE||issued<end||issued-end>3*3600000)throw Error('Observation timing is stale or incompatible with the local day.');
 const row=/^\s*TODAY\s+(\d+\.\d{2}R?|T|MM)(?:\s|$)/m.exec(sections[1]);
 if(!row||row[1]==='MM')throw Error('Daily precipitation is missing.');
 const sourceUrl=typeof raw.id==='string'&&/^[0-9a-f-]{36}$/.test(raw.id)?'https://api.weather.gov/products/'+raw.id:raw['@id']||raw.id;
 return {status:'ok',source:'NWS daily climate report',location_id:location.id,station:location.station,report_code:code,report_date:date,unit:'in',value:row[1]==='T'?0:Number(row[1].replace(/R$/,'')),trace:row[1]==='T',record:row[1].endsWith('R'),starts_at:new Date(start).toISOString(),ends_at:new Date(end).toISOString(),issued_at:new Date(issued).toISOString(),valid_until:new Date(Math.min(issued+AGE,end+AGE)).toISOString(),source_url:typeof sourceUrl==='string'&&/^https:\/\/api\.weather\.gov\/products\/[0-9a-f-]{36}$/.test(sourceUrl)?sourceUrl:null};
}
async function read(location,readJson,signal){
 const code=location.report_code,key=location.id,now=Date.now(),cached=cache.get(key);
 if(cached&&now-cached.at<300000)return cached.data;
 try{
  const catalog=await readJson('https://api.weather.gov/products/types/CLI/locations/'+code.slice(3),signal);
  const rows=catalog?.['@graph'];if(!Array.isArray(rows)||!rows.length||rows.length>100)throw Error('No station climate report.');
  const latest=[...rows].sort((a,b)=>Date.parse(b.issuanceTime)-Date.parse(a.issuanceTime))[0],url=latest?.['@id'];
  if(typeof url!=='string'||!/^https:\/\/api\.weather\.gov\/products\/[0-9a-f-]{36}$/.test(url))throw Error('Invalid climate product link.');
  const data=normalize(await readJson(url,signal),location,Date.now());cache.set(key,{at:now,data});return data;
 }catch{return {status:'unavailable',reason:'A fresh current-day station precipitation report is unavailable; no observed total was inferred.'};}
}
module.exports={read,normalize,_test:{clearCache:()=>cache.clear()}};
