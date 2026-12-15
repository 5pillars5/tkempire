"""Offline owner assertion ceremony, synthetic enrolled ES256 credential only.

No listener, registration or real enrollment. A result is fixture evidence,
not a bearer token, live MFA proof or session. In-memory counter and challenge
state must not be used for production restart/recovery.
"""
import secrets
import threading
import re
from fido2.server import Fido2Server,reject_cross_origin
from fido2.cose import ES256
from fido2.webauthn import PublicKeyCredentialRpEntity,UserVerificationRequirement,AuthenticationResponse,AttestedCredentialData
from access_jwt import AccessJWTVerifier,b64decode,unique_json

HEX=re.compile(r"[0-9a-f]{64}")

class OwnerCeremony:
    def __init__(self,verifier,credential,*,rp_id="vault.example.test",clock):
        if (type(verifier) is not AccessJWTVerifier or rp_id!="vault.example.test"
                or not isinstance(credential,AttestedCredentialData)
                or type(credential.public_key) is not ES256
                or not 1<=len(credential.credential_id)<=1024):
            raise ValueError("synthetic owner ES256 ceremony only")
        self.verifier,self.credential,self.clock=verifier,credential,clock
        self.origin="https://"+rp_id
        self.server=Fido2Server(PublicKeyCredentialRpEntity(id=rp_id,name="Synthetic Vault"),
            verify_origin=lambda value:value==self.origin,verify_top_origin=reject_cross_origin,
            allowed_algorithms=[-7],timeout=60000)
        self.pending={};self.counter=0;self.lock=threading.Lock();self.highwater=0
    def _now(self):
        now=int(self.clock())
        if now<self.highwater:
            self.pending.clear();raise ValueError("clock rollback")
        self.highwater=now
        self.pending={k:v for k,v in self.pending.items() if v[2]>now}
        return now
    def begin(self,headers,intent):
        token=self.verifier.verify(headers)
        if not isinstance(intent,str) or HEX.fullmatch(intent) is None:
            raise ValueError("session intent")
        with self.lock:
            now=self._now()
            if len(self.pending)>=8 or token.expires_at<=now:raise ValueError("challenge capacity or expiry")
            challenge=secrets.token_bytes(32)
            options,state=self.server.authenticate_begin([self.credential],
                user_verification=UserVerificationRequirement.REQUIRED,challenge=challenge)
            handle=secrets.token_hex(32)
            self.pending[handle]=(token.token_sha256,intent,min(now+60,token.expires_at),state)
            return handle,options
    def finish(self,headers,handle,intent,response):
        with self.lock:
            now=self._now()
            if not isinstance(handle,str) or HEX.fullmatch(handle) is None:raise ValueError("invalid challenge handle")
            pending=self.pending.pop(handle,None)
            if pending is None:raise ValueError("challenge expired or consumed")
            token=self.verifier.verify(headers)
            if pending[:2]!=(token.token_sha256,intent):raise ValueError("token or session intent changed")
            self.counter=self.verify_assertion(pending[3],response,self.counter)
            return {"mode":"SYNTHETIC_ONLY","owner":token.subject,"token_sha256":token.token_sha256,
                    "intent":intent,"verified_at":now,"expires_at":min(now+60,token.expires_at)}

    def verify_assertion(self,state,response,counter):
        """Verify assertion against caller-owned, already consumed challenge state."""
        try:
            # Strict bounded browser-shaped input; do not accept typed
            # objects or parser-ambiguous JSON from the client.
            if not isinstance(response,dict) or set(response)!={"id","rawId","type","response"} or response["type"]!="public-key":
                raise ValueError("assertion envelope")
            inner=response["response"]
            if not isinstance(inner,dict) or set(inner)!={"clientDataJSON","authenticatorData","signature"}:
                raise ValueError("assertion fields")
            for value in (response["id"],response["rawId"],*inner.values()):
                if not isinstance(value,str) or not 1<=len(value)<=8192:
                    raise ValueError("assertion bounds")
            if response["id"]!=response["rawId"] or b64decode(response["rawId"])!=self.credential.credential_id:
                raise ValueError("credential identity")
            client=unique_json(b64decode(inner["clientDataJSON"]))
            if (not isinstance(client,dict) or set(client)!={"type","challenge","origin","crossOrigin"}
                    or client["type"]!="webauthn.get" or client["origin"]!=self.origin or client["crossOrigin"] is not False):
                raise ValueError("client data scope")
            b64decode(client["challenge"])
            if len(b64decode(inner["authenticatorData"]))!=37:raise ValueError("authenticator data bounds")
            b64decode(inner["signature"])
            assertion=AuthenticationResponse.from_dict(response)
            auth=assertion.response.authenticator_data
            if int(auth.flags)!=5 or auth.counter<=counter:
                raise ValueError("user presence/verification or counter denied")
            self.server.authenticate_complete(state,[self.credential],assertion)
        except Exception as exc:
            raise ValueError("owner assertion denied") from exc
        return auth.counter
