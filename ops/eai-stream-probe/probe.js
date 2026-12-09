'use strict';
/* Smoke test of Hyperliquid's public WebSocket contract used by the EAI Live Deck.
 * Connects, subscribes like the page does, and checks real messages parse with eai-stream.js.
 * Read-only. Used on pull requests that touch the stream code. */
const E=require('../../assets/js/eai-stream.js');
const need={mainMid:false,xyzMid:false,btcCandle:false,goldCandle:false};
const ws=new WebSocket(E.URL_WS);
const done=(ok,why)=>{console.log((ok?'EAI_STREAM_PROBE=PASS ':'EAI_STREAM_PROBE=FAIL ')+JSON.stringify({...need,why}));try{ws.close();}catch{}process.exit(ok?0:1);};
setTimeout(()=>done(false,'timeout'),25000);
ws.onopen=()=>{
  for(const sub of [{type:'allMids'},{type:'allMids',dex:'xyz'},{type:'candle',coin:'BTC',interval:'1m'},{type:'candle',coin:'xyz:GOLD',interval:'1m'}])
    ws.send(JSON.stringify({method:'subscribe',subscription:sub}));
};
ws.onmessage=ev=>{
  let m;try{m=JSON.parse(ev.data);}catch{return;}
  const mids=E.parseMids(m);
  if(mids){if(mids.BTC>0)need.mainMid=true;if(mids['xyz:GOLD']>0&&mids['xyz:EUR']>0&&mids['xyz:JPY']>0)need.xyzMid=true;}
  if(E.parseCandle(m,'BTC','1m'))need.btcCandle=true;
  if(E.parseCandle(m,'xyz:GOLD','1m'))need.goldCandle=true;
  if(Object.values(need).every(Boolean))done(true,'all message types parsed');
};
ws.onerror=()=>done(false,'socket error');
