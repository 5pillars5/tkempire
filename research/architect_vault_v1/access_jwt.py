"""Isolated Access JWT cryptographic verifier; synthetic key loader only.

No listener, outbound client, credential, identity enrollment or real MFA
attestation producer. A verified JWT is not evidence of independent MFA.
"""
import base64
import hashlib
import json
import re
import threading
import time

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa
from cloudflare_adapter import OwnerAdapter, VerifiedAccessToken

MAX_TOKEN=16384
MAX_JWKS=65536
REQUIRED=("iss","aud","sub","email","iat","nbf","exp","type")
KID=re.compile(r"[A-Za-z0-9_-]{1,128}")
ISSUER=re.compile(r"https://[a-z0-9-]+\.cloudflareaccess\.com")

def unique_json(raw):
    def pairs(items):
        out={}
        for k,v in items:
            if k in out:
                raise ValueError("duplicate JSON key")
            out[k]=v
        return out
    def bad_constant(_):
        raise ValueError("invalid JSON constant")
    return json.loads(raw,object_pairs_hook=pairs,parse_constant=bad_constant)

def b64decode(value):
    if not isinstance(value,str) or not re.fullmatch(r"[A-Za-z0-9_-]+",value):
        raise ValueError("invalid base64url")
    raw=base64.urlsafe_b64decode(value+"="*((-len(value))%4))
    if base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")!=value:
        raise ValueError("noncanonical base64url")
    return raw

def integer(value,limit):
    raw=b64decode(value)
    if not raw or len(raw)>limit or raw[0]==0:
        raise ValueError("invalid JWK integer")
    return int.from_bytes(raw,"big")

class KeyCache:
    """Bounded, fail-closed in-memory key rotation for a pinned issuer.

    loader(url) is a trusted server-side interface. In tests it returns only
    synthetic JSON bytes. A future real loader must enforce exact HTTPS URL,
    TLS, no redirects, response/time limits and no credentials. This class
    neither discovers URLs from JWTs nor performs network I/O.
    """
    def __init__(self,issuer,loader,*,ttl=300,min_refresh=10):
        if not isinstance(issuer,str) or ISSUER.fullmatch(issuer) is None:
            raise ValueError("pinned issuer required")
        if not callable(loader) or type(ttl) is not int or type(min_refresh) is not int or not 1<=min_refresh<=ttl<=300:
            raise ValueError("invalid cache policy")
        self.issuer=issuer
        self.url=issuer+"/cdn-cgi/access/certs"
        self.loader=loader
        self.ttl,self.min_refresh=ttl,min_refresh
        self.keys={}
        self.seen_keys={}
        self.loaded_at=None
        self.last_attempt=None
        self.highwater=None
        self.lock=threading.Lock()

    def _refresh(self,now):
        self.last_attempt=now
        # On failed refresh do not serve old keys, including previously known
        # keys. Bounded availability loss is preferable to stale authorization.
        self.keys={}
        self.loaded_at=None
        try:
            raw=self.loader(self.url)
            if not isinstance(raw,bytes) or not 1<=len(raw)<=MAX_JWKS:
                raise ValueError("JWKS response bounds")
            data=unique_json(raw)
            if not isinstance(data,dict) or not isinstance(data.get("keys"),list) or not 1<=len(data["keys"])<=8:
                raise ValueError("JWKS shape")
            new={}
            for k in data["keys"]:
                if (not isinstance(k,dict) or set(k)!={"kid","kty","alg","use","n","e"}
                        or k["kty"]!="RSA" or k["alg"]!="RS256" or k["use"]!="sig"
                        or not isinstance(k["kid"],str) or KID.fullmatch(k["kid"]) is None
                        or k["kid"] in new):
                    raise ValueError("invalid or duplicate signing key")
                n,e=integer(k["n"],512),integer(k["e"],4)
                if not 2048<=n.bit_length()<=4096 or n%2!=1 or e!=65537:
                    raise ValueError("RSA key strength")
                pub=rsa.RSAPublicNumbers(e,n).public_key()
                prior=self.seen_keys.get(k["kid"])
                if prior is not None and prior!=pub.public_numbers():
                    raise ValueError("changed key under same kid")
                new[k["kid"]]=pub
            if len(set(self.seen_keys)|set(new))>64:
                raise ValueError("key history capacity")
            self.seen_keys.update({kid:key.public_numbers() for kid,key in new.items()})
            self.keys=new
            self.loaded_at=now
        except Exception as exc:
            raise ValueError("trusted signing keys unavailable") from exc

    def select(self,kid,now):
        if not isinstance(kid,str) or KID.fullmatch(kid) is None or type(now) is not int:
            raise ValueError("invalid key selection")
        with self.lock:
            if self.highwater is not None and now<self.highwater:
                self.keys={}
                self.loaded_at=None
                raise ValueError("clock rollback")
            self.highwater=now
            current=self.loaded_at is not None and now-self.loaded_at<self.ttl
            if current and kid in self.keys:
                return self.keys[kid]
            # A single global refresh throttle bounds unknown-kid probing.
            if self.last_attempt is not None and now-self.last_attempt<self.min_refresh:
                raise ValueError("key refresh throttled")
            self._refresh(now)
            if kid not in self.keys:
                raise ValueError("unknown signing key")
            return self.keys[kid]

class AccessJWTVerifier:
    """Strict Cloudflare identity-token profile, using PyJWT for verification.

    The transport must supply a sequence of raw header pairs before ambiguous
    duplicates can be collapsed. A real proxy adapter is not installed.
    """
    def __init__(self,*,adapter,keys,clock=time.time,max_lifetime=900):
        if type(adapter) is not OwnerAdapter or type(keys) is not KeyCache or adapter.issuer!=keys.issuer:
            raise ValueError("consistent owner and key source required")
        if type(max_lifetime) is not int or not 1<=max_lifetime<=900:
            raise ValueError("invalid token lifetime")
        self.adapter,self.keys,self.clock,self.max_lifetime=adapter,keys,clock,max_lifetime

    def verify(self,headers):
        now=int(self.clock())
        if not isinstance(headers,(tuple,list)) or len(headers)>100:
            raise ValueError("bounded raw header sequence required")
        tokens=[]
        for item in headers:
            if not isinstance(item,(list,tuple)) or len(item)!=2 or any(not isinstance(v,str) for v in item):
                raise ValueError("invalid header")
            if item[0].lower()=="cf-access-jwt-assertion":
                tokens.append(item[1])
        if len(tokens)!=1:
            raise ValueError("exactly one Access assertion required")
        token=tokens[0]
        try:
            if not 1<=len(token)<=MAX_TOKEN:
                raise ValueError("token bounds")
            h,p,s=token.split(".")
            header=unique_json(b64decode(h))
            claims=unique_json(b64decode(p))
            sig=b64decode(s)
            if (not isinstance(header,dict) or set(header)!={"alg","kid","typ"}
                    or header["alg"]!="RS256" or header["typ"]!="JWT"
                    or not isinstance(header["kid"],str) or KID.fullmatch(header["kid"]) is None):
                raise ValueError("unsupported JWT header")
            if not isinstance(claims,dict) or any(k not in claims for k in REQUIRED):
                raise ValueError("missing token claims")
            # Strict profile before library coercion. The signature still must
            # verify before any claim is returned or trusted.
            if any(type(claims[k]) is not int for k in ("iat","nbf","exp")):
                raise ValueError("invalid token times")
            if (claims["iss"]!=self.adapter.issuer or claims["aud"]!=[self.adapter.audience]
                    or claims["sub"]!=self.adapter.owner or claims["email"]!=self.adapter.email
                    or claims["type"]!="app" or "common_name" in claims
                    or not self.adapter.owner):
                raise ValueError("identity claim mismatch")
            iat,nbf,exp=(claims[k] for k in ("iat","nbf","exp"))
            if not (0<=iat<=now and 0<=nbf<=now<exp and nbf<exp and 0<exp-iat<=self.max_lifetime):
                raise ValueError("token outside allowed lifetime")
            pub=self.keys.select(header["kid"],now)
            if len(sig)!=(pub.key_size+7)//8:
                raise ValueError("signature length")
            # The library independently checks signature and standard claims
            # with its real UTC clock. Synthetic clocks can only tighten, never
            # weaken, the real-time validation.
            verified=jwt.decode(token,pub,algorithms=["RS256"],issuer=self.adapter.issuer,
                                audience=self.adapter.audience,options={"require":list(REQUIRED)},leeway=0)
            if verified!=claims:
                raise ValueError("claim parser mismatch")
            return VerifiedAccessToken(claims["iss"],tuple(claims["aud"]),claims["sub"],claims["email"],
                                       iat,exp,claims["type"],hashlib.sha256(token.encode("ascii")).hexdigest())
        except Exception as exc:
            # No token, key material, upstream response or raw error in message.
            raise ValueError("Access assertion denied") from exc

    def qualify(self,headers,policy):
        verified=self.verify(headers)
        # Independently produced, short-lived token-bound policy evidence
        # remains mandatory. No claim (including amr) can synthesize it.
        return self.adapter.qualify(verified,policy,int(self.clock()))
