(() => {
  'use strict';
  const $=id=>document.getElementById(id),panel=$('weatherResearch');
  if(!panel)return;
  const units={high:'°F',low:'°F',temperature:'°F',rain:'in',snow:'in',ice:'in',wind:'mph',gust:'mph',precipitation_probability:'%'};
  const compare={gte:(a,b)=>a>=b,gt:(a,b)=>a>b,lte:(a,b)=>a<=b,lt:(a,b)=>a<b};
  let data=null,controller,sequence=0,expiryTimer;
  const now=()=>typeof window.tkNow==='function'?window.tkNow():Date.now();
  function el(tag,text){const n=document.createElement(tag);if(text!==undefined)n.textContent=text;return n;}
  function clear(){data=null;clearTimeout(expiryTimer);$('weatherIntervals').replaceChildren();$('weatherObservation').textContent='';$('weatherAlerts').replaceChildren();}
  function validTime(s){return typeof s==='string'&&Number.isFinite(Date.parse(s));}
  function expired(){return !data||now()>=Date.parse(data.expires_at);}
  function time(value){return new Date(value).toLocaleString(undefined,{timeZone:data.location.timezone,timeZoneName:'short'});}
  function expire(){clear();$('weatherStatus').textContent='Weather snapshot expired. Refresh weather for current data.';}
  function render(){
    if(!data)return;
    if(expired()){expire();return;}
    const metric=$('weatherMetric').value,forecast=data.forecast,unit=units[metric];
    $('weatherUnit').textContent=unit;
    const input=$('weatherThreshold'),raw=input.value.trim(),threshold=raw===''?null:Number(raw);
    const invalid=input.validity?.badInput||threshold!==null&&(!Number.isFinite(threshold)||Math.abs(threshold)>10000||unit!=='°F'&&threshold<0||unit==='%'&&threshold>100);
    input.setAttribute('aria-invalid',invalid?'true':'false');
    $('weatherIntervals').replaceChildren();
    if(invalid){$('weatherIntervals').append(el('p','Enter a valid threshold in the displayed units.'));return;}
    const sourceMetric=forecast?.metrics?.[metric];
    const intervals=sourceMetric?.intervals?.filter(r=>Date.parse(r.ends_at)>now()).slice(0,12)||[];
    if(!forecast||now()>Date.parse(forecast.valid_until)||!intervals.length){$('weatherIntervals').append(el('p','This forecast measure is unavailable or stale. No indicator has been inferred.'));return;}
    const wrapper=el('div');wrapper.className='weather-table-wrap';
    const table=el('table');table.className='weather-table';
    const caption=el('caption',sourceMetric.label+' · '+data.location.name+' · next '+intervals.length+' published intervals');table.append(caption);
    const head=el('thead'),headRow=el('tr');
    for(const label of ['Starts','Ends','Forecast','Threshold indicator']){const th=el('th',label);th.scope='col';headRow.append(th);}head.append(headRow);table.append(head);
    const body=el('tbody');
    for(const r of intervals){
      const tr=el('tr'),signal=threshold===null?'Set a threshold':compare[$('weatherOperator').value](r.value,threshold)?'Meets comparison':'Does not meet comparison';
      for(const value of [time(r.starts_at),time(r.ends_at),new Intl.NumberFormat(undefined,{maximumFractionDigits:3}).format(r.value)+' '+unit,signal])tr.append(el('td',value));body.append(tr);
    }
    table.append(body);wrapper.append(table);$('weatherIntervals').append(wrapper);
  }
  function validate(d,id){
    if(!d||d.schema_version!==1||d.status!=='ok'||d.source!=='NOAA / National Weather Service'||d.location?.id!==id||d.execution_enabled!==false||d.settlement_mapping_verified!==false||typeof d.partial!=='boolean'||!validTime(d.snapshot_fetched_at)||!validTime(d.expires_at))throw Error('invalid_weather');
    const age=now()-Date.parse(d.snapshot_fetched_at),remaining=Date.parse(d.expires_at)-now();
    if(age < -30000||age>60000||remaining<=0||remaining>90000)throw Error('stale_weather');
    new Intl.DateTimeFormat(undefined,{timeZone:d.location.timezone});
    if(d.forecast){
      if(!validTime(d.forecast.issued_at)||!validTime(d.forecast.valid_until)||Date.parse(d.forecast.issued_at)>now()+300000||Date.parse(d.forecast.valid_until)>Date.parse(d.forecast.issued_at)+12*3600000)throw Error('invalid_forecast');
      for(const [id,unit] of Object.entries(units)){
        const metric=d.forecast.metrics?.[id];
        if(!metric||metric.unit!==unit||!Array.isArray(metric.intervals)||metric.intervals.length>500||metric.intervals.some(r=>!validTime(r?.starts_at)||!validTime(r?.ends_at)||Date.parse(r.ends_at)<=Date.parse(r.starts_at)||typeof r.value!=='number'||!Number.isFinite(r.value)||unit!=='°F'&&r.value<0||unit==='%'&&r.value>100))throw Error('invalid_metric');
      }
    }
    if(d.observation&&(!validTime(d.observation.observed_at)||d.observation.unit!=='°F'||d.observation.temperature!==null&&(typeof d.observation.temperature!=='number'||!Number.isFinite(d.observation.temperature))))throw Error('invalid_observation');
    if(d.alerts!==null&&(!Array.isArray(d.alerts)||d.alerts.length>100||d.alerts.some(a=>!validTime(a?.expires_at))))throw Error('invalid_alerts');
  }
  async function load(){
    const current=++sequence,id=$('weatherLocation').value;controller?.abort();controller=new AbortController();clear();
    if($('category').value!=='weather'){$('weatherRefresh').disabled=false;return;}
    const active=controller,timeout=setTimeout(()=>active.abort(),13000);
    $('weatherStatus').textContent='Checking NOAA / NWS forecasts, observations and alerts…';$('weatherRefresh').disabled=true;$('weatherIntervals').setAttribute('aria-busy','true');
    try{
      const response=await fetch('/api/weather-signals?location='+encodeURIComponent(id),{signal:active.signal,cache:'no-store'});
      if(!response.ok)throw Error('unavailable');const result=await response.json();
      if(current!==sequence)return;validate(result,id);data=result;
      $('weatherStatus').textContent=(data.partial?'Partial weather coverage · ':'')+'Fetched '+time(data.snapshot_fetched_at)+(data.forecast?' · forecast updated '+time(data.forecast.issued_at):' · forecast unavailable');
      const observation=data.observation,observedAge=observation?now()-Date.parse(observation.observed_at):Infinity;
      $('weatherObservation').textContent=observation&&observedAge<=2*3600000&&observedAge>=-300000?'Station '+data.location.station+' · '+(observation.temperature===null?'Temperature unavailable':new Intl.NumberFormat(undefined,{maximumFractionDigits:1}).format(observation.temperature)+' °F')+' · '+observation.description+' · observed '+time(observation.observed_at)+' (latest observation, not the day’s high/low).':'Station observation unavailable or stale.';
      const alertBox=$('weatherAlerts');alertBox.append(el('h3','Active weather alerts'));
      if(data.alerts===null)alertBox.append(el('p','Alerts unavailable. This does not mean there are no active alerts.'));
      else if(!data.alerts.length)alertBox.append(el('p','No active alerts returned for this location at fetch time.'));
      else for(const a of data.alerts.filter(a=>Date.parse(a.expires_at)>now()))alertBox.append(el('p',a.event+' · '+a.severity+' · '+a.headline+' · expires '+time(a.expires_at)));
      render();expiryTimer=setTimeout(expire,Math.max(1,Date.parse(data.expires_at)-now()));
    }catch{
      if(current!==sequence)return;clear();$('weatherStatus').textContent='Weather data is unavailable. Refresh weather to try again; no indicators are displayed.';
    }finally{clearTimeout(timeout);if(current===sequence){$('weatherRefresh').disabled=false;$('weatherIntervals').setAttribute('aria-busy','false');}}
  }
  function categoryChange(){panel.hidden=$('category').value!=='weather';load();}
  $('category').addEventListener('change',categoryChange);$('weatherLocation').addEventListener('change',load);$('weatherRefresh').addEventListener('click',load);
  $('resetView')?.addEventListener('click',categoryChange);
  for(const id of ['weatherMetric','weatherOperator','weatherThreshold'])$(id).addEventListener(id==='weatherThreshold'?'input':'change',()=>{if(id==='weatherMetric'){$('weatherThreshold').value='';$('weatherUnit').textContent=units[$('weatherMetric').value];}render();});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden&&data){if(expired())expire();else render();}});
  categoryChange();
})();
