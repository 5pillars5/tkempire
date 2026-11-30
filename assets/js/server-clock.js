// TK Empire server clock. Freshness checks compare feed timestamps with the
// server's clock (HTTP Date header of our own /api/ responses), so a visitor
// whose device clock is a few minutes off still sees live data.
// Read-only: it observes response headers and never changes requests or bodies.
(function(){
  'use strict';
  var offset=0, nativeFetch=window.fetch;
  window.tkNow=function(){return Date.now()+offset;};
  if(typeof nativeFetch!=='function')return;
  window.fetch=function(){
    var sent=Date.now();
    return nativeFetch.apply(this,arguments).then(function(r){
      try{
        var u=new URL(r.url,location.href);
        if(u.origin===location.origin&&u.pathname.indexOf('/api/')===0){
          var server=Date.parse(r.headers.get('Date')||'');
          // Midpoint of the round trip approximates when the server stamped the header.
          if(Number.isFinite(server))offset=server-(sent+Date.now())/2;
        }
      }catch(e){}
      return r;
    });
  };
})();
