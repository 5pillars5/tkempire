(function(root,factory){
  'use strict';
  if(typeof module==='object'&&module.exports)module.exports=factory();
  else root.TKWeatherContracts=factory();
})(typeof window!=='undefined'?window:this,function(){
  'use strict';
  // Rule identifiers verified against Kalshi's live public weather rules, 2026-11-30.
  // These identify a research proxy, not an equivalent settlement feed.
  const places={
    nyc:{city:'New York City',code:'CLINYC',station:'KNYC',zone:'America/New_York',series:'KXHIGHNY'},
    chicago:{city:'Chicago',code:'CLIMDW',station:'KMDW',zone:'America/Chicago',series:'KXHIGHCHI'},
    austin:{city:'Austin',code:'CLIAUS',station:'KAUS',zone:'America/Chicago',series:'KXHIGHAUS'},
    denver:{city:'Denver',code:'CLIDEN',station:'KDEN',zone:'America/Denver',series:'KXHIGHDEN'},
    miami:{city:'Miami',code:'CLIMIA',station:'KMIA',zone:'America/New_York',series:'KXHIGHMIA'},
    la:{city:'Los Angeles',code:'CLILAX',station:'KLAX',zone:'America/Los_Angeles',series:'KXHIGHLAX'},
    philadelphia:{city:'Philadelphia',code:'CLIPHL',station:'KPHL',zone:'America/New_York',series:'KXHIGHPHIL'},
    chicago_ohare:{city:'Chicago',code:'CLIORD',station:'KORD',zone:'America/Chicago',series:null},
    sf:{city:'San Francisco',code:'CLISFO',station:'KSFO',zone:'America/Los_Angeles',series:null},
    boston:{city:'Boston',code:'CLIBOS',station:'KBOS',zone:'America/New_York',series:null},
    dc:{city:'Washington DC',code:'CLIDCA',station:'KDCA',zone:'America/New_York',series:null}
  };
  const months=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const unavailable=reason=>({status:'unavailable',side:null,confidence:'unavailable',reason,probability:null});
  function ruleDate(mon,day,year){
    const month=months.findIndex(m=>m.toLowerCase()===mon.toLowerCase())+1;
    const d=`${year}-${String(month).padStart(2,'0')}-${String(day).padStart(2,'0')}`;
    const ms=Date.parse(d+'T00:00:00Z');return month&&Number.isFinite(ms)&&new Date(ms).toISOString().slice(0,10)===d?d:null;
  }
  function match(raw,series){
    const fail=()=>({status:'unsupported',reason:'Station, date, threshold or settlement rules are not verified for this contract.'});
    if(!raw||typeof raw.rules_primary!=='string'||raw.rules_primary.length>2000||typeof raw.rules_secondary!=='string'||raw.rules_secondary.length>6000)return fail();
    const number='(-?\\d+(?:\\.\\d+)?)';
    const temp=new RegExp('^If the (maximum|minimum) temperature recorded at ([A-Za-z ]+) \\((CLI[A-Z]+)\\) for ([A-Za-z]{3}) (\\d{1,2}), (\\d{4}), is (greater than|less than|between) '+number+'(?:-'+number+')?° fahrenheit according to The Weather Company, then the market resolves to Yes\\.$','i').exec(raw.rules_primary);
    const rain=/^If the total precipitation at (CLI[A-Z]+) in ([A-Za-z ]+) in ([A-Za-z]{3}) (\d{1,2}), (\d{4}) is strictly greater than (\d+(?:\.\d+)?) inches, then the market resolves to Yes\.$/.exec(raw.rules_primary);
    let entry,metric,date,operator,lower=null,upper=null;
    if(temp){
      entry=Object.entries(places).find(([,p])=>p.city===temp[2]&&p.code===temp[3]);
      if(!entry)return fail();metric=temp[1].toLowerCase()==='maximum'?'high':'low';
      if(series!==(metric==='high'?entry[1].series:entry[0]==='chicago'?'KXLOWTCHI':null))return fail();
      date=ruleDate(temp[4],temp[5],temp[6]);operator=({'greater than':'greater','less than':'less',between:'between'})[temp[7].toLowerCase()];
      if(operator==='less')upper=Number(temp[8]);else lower=Number(temp[8]);
      if(operator==='between'){if(temp[9]===undefined)return fail();upper=Number(temp[9]);}
      else if(temp[9]!==undefined)return fail();
    }else if(rain&&series==='KXRAIN'&&/as reported by the Weather Company\./.test(raw.rules_secondary)){
      entry=Object.entries(places).find(([,p])=>p.code===rain[1]&&p.city===rain[2]);
      if(!entry)return fail();metric='rain';date=ruleDate(rain[3],rain[4],rain[5]);operator='greater';lower=Number(rain[6]);
    }else return fail();
    if(!date||raw.strike_type!==operator||lower!==null&&(typeof raw.floor_strike!=='number'||raw.floor_strike!==lower)||upper!==null&&(typeof raw.cap_strike!=='number'||raw.cap_strike!==upper)||operator==='between'&&lower>upper)return fail();
    if(lower===null&&raw.floor_strike!=null||upper===null&&raw.cap_strike!=null)return fail();
    const eventDate=date.slice(2,4)+months[Number(date.slice(5,7))-1].toUpperCase()+date.slice(8);
    if(raw.event_ticker!==series+'-'+eventDate||typeof raw.ticker!=='string'||!raw.ticker.startsWith(raw.event_ticker+'-'))return fail();
    if(raw.custom_strike?.City!==undefined&&raw.custom_strike.City!==entry[1].city)return fail();
    return {status:'matched',location_id:entry[0],station:entry[1].station,report_code:entry[1].code,timezone:entry[1].zone,
      date,metric,operator,lower,upper,unit:metric==='rain'?'in':'°F',settlement_source:'The Weather Company',
      settlement_url:'https://weather.com/kalshi',proxy_source:'NOAA / National Weather Service'};
  }
  function localDate(ms,zone){
    const parts=new Intl.DateTimeFormat('en-US',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(ms));
    const p=Object.fromEntries(parts.map(x=>[x.type,x.value]));return p.year+'-'+p.month+'-'+p.day;
  }
  function midnight(date,zone){
    const target=Date.parse(date+'T00:00:00Z');let guess=target;
    for(let i=0;i<3;i++){
      const parts=new Intl.DateTimeFormat('en-US',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(new Date(guess));
      const p=Object.fromEntries(parts.map(x=>[x.type,x.value]));
      guess+=target-Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`);
    }return guess;
  }
  function compare(c,value){return c.operator==='greater'?value>c.lower:c.operator==='less'?value<c.upper:value>=c.lower&&value<=c.upper;}
  function evaluate(c,w,now){
    if(c?.status!=='matched')return unavailable(c?.reason||'No verified contract match.');
    const place=places[c.location_id];
    if(!place||c.station!==place.station||c.report_code!==place.code||c.timezone!==place.zone||!['high','low','rain'].includes(c.metric)||!['greater','less','between'].includes(c.operator))return unavailable('Invalid contract mapping.');
    const dateStamp=typeof c.date==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(c.date)?Date.parse(c.date+'T00:00:00Z'):NaN;
    if(!Number.isFinite(dateStamp)||new Date(dateStamp).toISOString().slice(0,10)!==c.date||c.unit!==(c.metric==='rain'?'in':'°F')||c.operator!=='less'&&(typeof c.lower!=='number'||!Number.isFinite(c.lower))||c.operator!=='greater'&&(typeof c.upper!=='number'||!Number.isFinite(c.upper))||c.operator==='between'&&c.lower>c.upper)return unavailable('Invalid contract threshold or date.');
    if(!w||w.status!=='ok'||w.schema_version!==1||w.source!=='NOAA / National Weather Service'||w.location?.id!==c.location_id||w.location.station!==c.station||w.location.timezone!==c.timezone||w.execution_enabled!==false)return unavailable('Matching station forecast is unavailable.');
    const issued=Date.parse(w.forecast?.issued_at),valid=Date.parse(w.forecast?.valid_until),fetched=Date.parse(w.snapshot_fetched_at),expires=Date.parse(w.expires_at);
    if(![issued,valid,fetched,expires].every(Number.isFinite)||now-issued>12*3600000||issued>now+300000||now>=valid||valid>issued+12*3600000||now-fetched>60000||fetched>now+30000||now>=expires||expires>fetched+60000)return unavailable('Matching forecast is stale or expired. Refresh market data.');
    const inProgress=c.date===localDate(now,c.timezone);
    if(c.date<localDate(now,c.timezone))return unavailable('The reporting day has ended. A complete daily observation record is required.');
    if(inProgress&&c.metric==='rain')return unavailable('The precipitation reporting day has started; a complete daily observation record is required.');
    const metric=w.forecast.metrics?.[c.metric];
    if(!metric||metric.unit!==c.unit||!Array.isArray(metric.intervals)||metric.intervals.length>500)return unavailable('Required weather measure is unavailable.');
    const next=new Date(Date.parse(c.date+'T00:00:00Z')+86400000).toISOString().slice(0,10),start=midnight(c.date,c.timezone),end=midnight(next,c.timezone);
    const rows=metric.intervals.filter(r=>Date.parse(r?.starts_at)<end&&Date.parse(r?.ends_at)>start).sort((a,b)=>a.starts_at.localeCompare(b.starts_at));
    if(!rows.length||rows.some(r=>typeof r.value!=='number'||!Number.isFinite(r.value)||!Number.isFinite(Date.parse(r.starts_at))||!Number.isFinite(Date.parse(r.ends_at))||Date.parse(r.ends_at)<=Date.parse(r.starts_at)))return unavailable('Forecast does not cover the contract date.');
    let value,coverage;
    if(c.metric==='rain'){
      let cursor=start,total=0;
      for(const r of rows){if(Date.parse(r.starts_at)!==cursor||Date.parse(r.ends_at)>end||r.value<0)return unavailable('Precipitation intervals do not cover the full local day without gaps or overlaps.');cursor=Date.parse(r.ends_at);total+=r.value;}
      if(cursor!==end)return unavailable('Precipitation forecast is missing part of the local day.');
      if(total>0&&total<.01)return unavailable('Trace-sized precipitation forecast cannot distinguish a reportable total.');
      value=total;coverage='Full local calendar day of forecast precipitation; reporting-cycle differences remain possible.';
    }else{
      if(rows.length!==1||Date.parse(rows[0].starts_at)<start||Date.parse(rows[0].ends_at)>end||Date.parse(rows[0].ends_at)<=now)return unavailable('Temperature forecast interval does not fit the contract date or has ended.');
      value=rows[0].value;coverage='Published NWS '+(c.metric==='high'?'daytime maximum':'minimum')+' interval; not a full-day station extreme.';
    }
    return {status:'indicative',side:compare(c,value)?'YES':'NO',confidence:inProgress?'very_low':'low',probability:null,value,unit:c.unit,
      issued_at:w.forecast.issued_at,expires_at:w.expires_at,coverage,
      reason:(inProgress?'Very low confidence: the reporting day is in progress and earlier station extremes have not been incorporated. ':'Low confidence: ')+
        'Uncalibrated NWS grid forecast differs from The Weather Company settlement report. No win probability or trading edge has been calculated.'};
  }
  return {match,evaluate,localDate,midnight};
});
