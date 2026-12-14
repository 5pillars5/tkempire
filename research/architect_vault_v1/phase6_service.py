"""In-process synthetic transport composition, NOT an installed gateway."""
import hashlib
import hmac
import io
import json
import re
import threading
from dataclasses import asdict
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from access_jwt import AccessJWTVerifier
from cloudflare_adapter import PolicyEvidence
from ingress import IngressBoundVault
from vault import AUDIENCE,b64,get_cookie
from private_spool import canonical,strict_json

DOMAIN=b"vault-phase6-fixture-request\x00"

def request_digest(method,path,headers,body):
    return hashlib.sha256(canonical([method,path,headers,hashlib.sha256(body).hexdigest()])).hexdigest()

class FixtureService:
    """Explicit synthetic request proof, verified before protected WSGI dispatch.

    Proof travels out of band from a trusted fixture authority. No production
    MFA producer, network listener or HTTP route for issuing proof.
    """
    def __init__(self,vault,verifier,proof_key):
        if type(vault) is not IngressBoundVault or type(verifier) is not AccessJWTVerifier or not isinstance(proof_key,Ed25519PublicKey):
            raise ValueError("explicit fixture composition")
        self.vault,self.verifier,self.proof_key=vault,verifier,proof_key
        self.lock=threading.Lock()
        self.bindings={}
        self.used_proofs={}
    def request(self,method,path,headers,body=b"",*,proof=None,signature=None):
        with self.lock:
            result={}
            def start(status,values):result.update(status=status,headers=dict(values))
            def deny():
                result["body"]=b"".join(self.vault.response(start,"403 Forbidden",b"Denied"))
                return result
            try:
                if (method not in ("GET","POST") or not isinstance(path,str) or len(path)>100
                        or not isinstance(body,bytes) or len(body)>128 or not isinstance(headers,list) or len(headers)>16):
                    return deny()
                h={}
                allowed={"host","origin","cookie","content-type","cf-access-jwt-assertion"}
                for k,v in headers:
                    if (not isinstance(k,str) or not isinstance(v,str) or k.lower() not in allowed
                            or k.lower() in h or len(v)>16384 or any(ord(c)<32 or ord(c)==127 for c in v)):
                        return deny()
                    h[k.lower()]=v
                if h.get("host")!=self.vault.host:return deny()
                token=self.verifier.verify(headers)
                now=int(self.vault.clock())
                if not isinstance(proof,bytes) or len(proof)>4096 or not isinstance(signature,bytes) or len(signature)!=64:
                    return deny()
                self.proof_key.verify(signature,DOMAIN+proof)
                obj=strict_json(proof)
                if canonical(obj)!=proof or set(obj)!={"mode","request_sha256","nonce","policy"} or obj["mode"]!="SYNTHETIC_ONLY":
                    return deny()
                if obj["request_sha256"]!=request_digest(method,path,headers,body):return deny()
                nonce=obj["nonce"]
                if not isinstance(nonce,str) or re.fullmatch(r"[A-Za-z0-9_-]{24,128}",nonce) is None:return deny()
                policy=PolicyEvidence(**obj["policy"])
                peer=self.verifier.adapter.qualify(token,policy,now)
                self.used_proofs={k:v for k,v in self.used_proofs.items() if v>now}
                if nonce in self.used_proofs or len(self.used_proofs)>=4096:return deny()
                self.used_proofs[nonce]=policy.expires_at
                cookie=get_cookie(h.get("cookie",""))
                # Bind local session to the exact verified upstream token and
                # pinned policy. Rotation requires a new session in this fixture.
                self.bindings={k:v for k,v in self.bindings.items() if v[2]>now}
                if path!="/session/exchange" and self.bindings.get(cookie,())[:2]!=(token.token_sha256,policy.policy_digest):
                    return deny()
                env={"HTTP_HOST":h["host"],"wsgi.url_scheme":"https","PATH_INFO":path,
                     "QUERY_STRING":"","REQUEST_METHOD":method,"HTTP_ORIGIN":h.get("origin",""),
                     "HTTP_COOKIE":h.get("cookie",""),"CONTENT_TYPE":h.get("content-type",""),
                     "CONTENT_LENGTH":str(len(body)),"wsgi.input":io.BytesIO(body),"vault.verified_ingress":peer}
                if path=="/session/exchange":
                    if cookie is not None:return deny()
                    # Deterministic assertion ID from upstream token, not request
                    # nonce, prevents repeated exchange of the same Access JWT.
                    claims={"iss":self.vault.issuer,"aud":AUDIENCE,"sub":self.vault.owner,
                            "iat":now,"exp":min(now+60,peer.expires_at),"auth_time":policy.checked_at,
                            "jti":token.token_sha256,"amr":["mfa"]}
                    encoded=b64(canonical(claims))
                    env["HTTP_X_VAULT_ASSERTION"]=encoded+"."+b64(hmac.digest(self.vault.key,("vault-assertion-v1."+encoded).encode(),"sha256"))
                result["body"]=b"".join(self.vault(env,start))
                if result["status"]=="303 See Other":
                    if path=="/session/exchange":
                        new=get_cookie(result["headers"]["Set-Cookie"].split(";")[0])
                        if new is None:return deny()
                        self.bindings[new]=(token.token_sha256,policy.policy_digest,token.expires_at)
                    elif path=="/session/logout":
                        self.bindings.pop(cookie,None)
                return result
            except Exception:
                return deny()
