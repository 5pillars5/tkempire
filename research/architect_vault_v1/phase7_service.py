"""Offline composed service, not an installed listener or real ingress authority."""
import hmac
import io
import secrets
import threading
from dataclasses import dataclass
from access_jwt import AccessJWTVerifier
from phase7_credentials import DurableCeremony
from phase7_witness import Reader,kid
from phase6_archive import ArchiveProjection,require_phase6
from signed_archive import verify_current
from ingress import IngressBoundVault,VerifiedIngress
from private_spool import canonical
from vault import AUDIENCE,b64,get_cookie

class DualArchive:
    """Exact digest selection; no local pointer, cached data or single-authority fallback."""
    def __init__(self,reader,witness,floor,load):
        if type(reader) is not Reader or not all(callable(x) for x in (witness,floor,load)):
            raise ValueError("dual reader required")
        ids=[kid(reader.writer),kid(reader.floor),kid(reader.trust.owner)]+[kid(k) for _,k,_ in reader.trust.keys]
        if len(ids)!=len(set(ids)):raise ValueError("distinct trust keys required")
        self.reader,self.witness,self.floor,self.load=reader,witness,floor,load
        self.lock=threading.Lock()
    def current(self):
        with self.lock:
            try:
                a=self.reader.checkpoint(self.witness,self.floor)
                raw=self.load(a.bundle_sha256)
                g=verify_current(raw,self.reader.writer,a)
                require_phase6(raw)
                return a,g
            except Exception as exc:
                raise ValueError("private checkpoint unavailable") from exc

@dataclass(frozen=True)
class FixturePolicy:
    """Pinned synthetic transport configuration, NOT actual Cloudflare policy proof."""
    policy_digest:str
    origin:str

class IntegratedService:
    """Only begin/exchange/request are client-facing fixture entry points.

    The in-process WSGI object, verifier and callbacks are trusted server
    internals; no network listener, client-supplied verified evidence or
    arbitrary internal dispatch is exposed. Local sessions die on restart.
    """
    def __init__(self,*,vault,ceremony,policy):
        if type(vault) is not IngressBoundVault or type(ceremony) is not DurableCeremony or type(policy) is not FixturePolicy:
            raise ValueError("explicit synthetic composition")
        self.verifier=ceremony.verifier
        if (type(self.verifier) is not AccessJWTVerifier or vault.host!="vault.example.test" or vault.owner!=self.verifier.adapter.owner
                or vault.issuer!=self.verifier.adapter.gateway_issuer or vault.clock is not self.verifier.clock
                or policy.origin!=vault.origin or policy.policy_digest!=self.verifier.adapter.policy_digest
                or type(vault.store) is not ArchiveProjection or type(vault.store.archive) is not DualArchive
                or vault.store.clock is not vault.clock or vault.store.archive.reader.clock is not vault.clock):
            raise ValueError("strict fixture binding")
        self.vault,self.ceremony,self.policy=vault,ceremony,policy
        self.lock=threading.Lock()
        self.bindings={}
    def _headers(self,headers,method):
        if not isinstance(headers,list) or len(headers)>16:raise ValueError("header bounds")
        a=self.verifier.adapter;s=self.ceremony.state.scope
        if (a.issuer,a.audience,a.owner,a.email,a.gateway_issuer,a.policy_digest)!=(s["issuer"],s["audience"],s["owner"],s["email"],s["gateway"],s["policy"]):
            raise ValueError("pinned policy changed")
        h={}
        for k,v in headers:
            if not isinstance(k,str) or not isinstance(v,str) or k.lower() not in {"host","origin","cookie","content-type","cf-access-jwt-assertion"} or k.lower() in h or len(v)>16384 or any(ord(c)<32 or ord(c)==127 for c in v):
                raise ValueError("header boundary")
            h[k.lower()]=v
        if h.get("host")!=self.vault.host or (method=="POST" and h.get("origin")!=self.policy.origin):
            raise ValueError("origin boundary")
        return h
    def begin(self,headers):
        h=self._headers(headers,"POST")
        if "cookie" in h:raise ValueError("fresh exchange required")
        intent=secrets.token_hex(32)
        handle,options=self.ceremony.begin(headers,intent)
        return handle,intent,options
    def _response(self,status):
        out={}
        def start(s,h):out.update(status=s,headers=dict(h))
        out["body"]=b"".join(self.vault.response(start,status,b"Denied"))
        return out
    def _dispatch(self,method,path,h,body,token,evidence,now):
        if now>=evidence["expires_at"] or token.token_sha256!=evidence["token_sha256"] or token.subject!=evidence["owner"]:
            return self._response("403 Forbidden")
        # MFA evidence originates solely in a locally verified, consumed
        # durable WebAuthn ceremony. The origin assurance is fixture-only.
        env={"HTTP_HOST":h["host"],"wsgi.url_scheme":"https","PATH_INFO":path,"QUERY_STRING":"",
             "REQUEST_METHOD":method,"HTTP_ORIGIN":h.get("origin",""),"HTTP_COOKIE":h.get("cookie",""),
             "CONTENT_TYPE":h.get("content-type",""),"CONTENT_LENGTH":str(len(body)),"wsgi.input":io.BytesIO(body),
             "vault.verified_ingress":VerifiedIngress(self.vault.issuer,self.vault.owner,AUDIENCE,evidence["expires_at"],True)}
        if path=="/session/exchange":
            claims={"iss":self.vault.issuer,"aud":AUDIENCE,"sub":self.vault.owner,"iat":now,
                    "exp":min(now+60,evidence["expires_at"]),"auth_time":evidence["verified_at"],
                    "jti":evidence["jti"],"amr":["mfa"]}
            encoded=b64(canonical(claims))
            env["HTTP_X_VAULT_ASSERTION"]=encoded+"."+b64(hmac.digest(self.vault.key,("vault-assertion-v1."+encoded).encode(),"sha256"))
        result={}
        def start(s,h):result.update(status=s,headers=dict(h))
        result["body"]=b"".join(self.vault(env,start))
        return result
    def exchange(self,headers,handle,intent,assertion):
        with self.lock:
            try:
                h=self._headers(headers,"POST")
                if "cookie" in h:return self._response("403 Forbidden")
                evidence=self.ceremony.finish(headers,handle,intent,assertion)
                token=self.verifier.verify(headers)
                with self.ceremony.state.authorize(evidence["revision"]) as now:
                    self.bindings={k:v for k,v in self.bindings.items() if v["expires_at"]>now}
                    if len(self.bindings)>=8:return self._response("403 Forbidden")
                    r=self._dispatch("POST","/session/exchange",h,b"",token,evidence,now)
                    if r["status"]=="303 See Other":
                        c=get_cookie(r["headers"]["Set-Cookie"].split(";")[0])
                        if c is None:raise ValueError("session cookie")
                        self.bindings[c]=evidence
                    return r
            except Exception:return self._response("403 Forbidden")
    def request(self,method,path,headers,body=b""):
        with self.lock:
            try:
                if (method,path) not in {("GET","/"),("GET","/api/intelligence"),("POST","/session/logout")} or not isinstance(body,bytes) or len(body)>128 or (method=="GET" and body):
                    return self._response("403 Forbidden")
                h=self._headers(headers,method)
                token=self.verifier.verify(headers)
                c=get_cookie(h.get("cookie",""))
                evidence=self.bindings.get(c)
                if evidence is None:return self._response("403 Forbidden")
                with self.ceremony.state.authorize(evidence["revision"]) as now:
                    r=self._dispatch(method,path,h,body,token,evidence,now)
                    # Recheck local clock after data verification. A long
                    # fixture read must not outlive either auth credential.
                    end=int(self.vault.clock())
                    if not now<=end<min(token.expires_at,evidence["expires_at"]):
                        return self._response("403 Forbidden")
                    if path=="/session/logout" and r["status"]=="303 See Other":self.bindings.pop(c,None)
                    return r
            except Exception:return self._response("403 Forbidden")
