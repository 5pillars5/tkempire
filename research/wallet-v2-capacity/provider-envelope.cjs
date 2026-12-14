'use strict';
// Research-only REST body guard. No network client, credentials or production wiring.
// Use a 9,000,000 byte local ceiling below provider's documented 10 MB request limit.
const MAX_WIRE_BODY=9000000;
function encodeCommand(args){
 if(!Array.isArray(args)||args.length<5||args[0]!=='EVAL')throw Error('INVALID_RESEARCH_COMMAND');
 const body=JSON.stringify(args);
 const bytes=Buffer.byteLength(body);
 if(bytes>MAX_WIRE_BODY)throw Error('REST_BODY_LIMIT');
 return {body,bytes};
}
function measure(args,result){const request=encodeCommand(args),response=Buffer.byteLength(JSON.stringify({result}));return {requestBytes:request.bytes,responseBytes:response,bodyBytes:request.bytes+response}}
function guardedTransport(send,onMeasurement=()=>{}){
 if(typeof send!=='function')throw Error('INVALID_TRANSPORT');
 return async args=>{const req=encodeCommand(args);const result=await send(req.body);onMeasurement({requestBytes:req.bytes,responseBytes:Buffer.byteLength(JSON.stringify({result}))});return result};
}
module.exports={MAX_WIRE_BODY,encodeCommand,measure,guardedTransport};
