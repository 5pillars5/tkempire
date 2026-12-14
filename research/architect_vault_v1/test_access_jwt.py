import base64
from dataclasses import replace
import json
import time
import unittest

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa
from access_jwt import AccessJWTVerifier, KeyCache
from cloudflare_adapter import OwnerAdapter, PolicyEvidence

ISS="https://fixture.cloudflareaccess.com"
AUD="fixture-app"
OWNER="fixture-owner"
EMAIL="owner@example.test"
POLICY="a"*64

def b64(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")
def uint(v):
    return b64(v.to_bytes((v.bit_length()+7)//8,"big"))
def jwk(key,kid):
    n=key.public_key().public_numbers()
    return {"kid":kid,"kty":"RSA","alg":"RS256","use":"sig","n":uint(n.n),"e":uint(n.e)}

class JWTTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.old=rsa.generate_private_key(public_exponent=65537,key_size=2048)
        cls.new=rsa.generate_private_key(public_exponent=65537,key_size=2048)
    def setUp(self):
        self.now=int(time.time())
        self.clock=self.now
        self.calls=[]
        self.jwks={"keys":[jwk(self.old,"old")]}
        self.adapter=OwnerAdapter(issuer=ISS,audience=AUD,owner_subject=OWNER,owner_email=EMAIL,
                                  policy_digest=POLICY,gateway_issuer="fixture-gateway")
        self.cache=KeyCache(ISS,self.load,ttl=30,min_refresh=5)
        self.v=AccessJWTVerifier(adapter=self.adapter,keys=self.cache,clock=lambda:self.clock)
    def load(self,url):
        self.calls.append(url)
        if isinstance(self.jwks,Exception):
            raise self.jwks
        return json.dumps(self.jwks).encode()
    def claims(self,**changes):
        c={"iss":ISS,"aud":[AUD],"sub":OWNER,"email":EMAIL,"iat":self.now-1,
           "nbf":self.now-1,"exp":self.now+180,"type":"app","identity_nonce":"fixture"}
        c.update(changes)
        return c
    def token(self,key=None,kid="old",claims=None,headers=None):
        h={"kid":kid,"typ":"JWT"}
        if headers:h.update(headers)
        return jwt.encode(self.claims() if claims is None else claims,key or self.old,algorithm="RS256",headers=h)
    def header(self,t):
        return [("Cf-Access-Jwt-Assertion",t)]
    def verify(self,t):
        return self.v.verify(self.header(t))
    def deny(self,t):
        with self.assertRaises(ValueError):self.verify(t)
    def test_real_rsa_signature(self):
        t=self.token()
        r=self.verify(t)
        self.assertEqual(r.subject,OWNER)
        self.assertEqual(r.audience,(AUD,))
        import hashlib
        self.assertEqual(r.token_sha256,hashlib.sha256(t.encode()).hexdigest())
        self.assertEqual(self.calls,[ISS+"/cdn-cgi/access/certs"])
    def test_forged_signature_denied(self):
        self.deny(self.token(key=self.new))
    def test_tampered_payload_denied(self):
        h,p,s=self.token().split(".")
        self.deny(h+"."+b64(json.dumps(self.claims(country="XX")).encode())+"."+s)
    def test_algorithm_confusion_denied(self):
        self.deny(jwt.encode(self.claims(),"synthetic-secret-"*4,algorithm="HS256",headers={"kid":"old","typ":"JWT"}))
        h,p,_=self.token().split(".")
        self.deny(b64(b'{"alg":"none","kid":"old","typ":"JWT"}')+"."+p+".")
    def test_untrusted_jku_and_embedded_keys_denied(self):
        for x in ({"jku":"https://attacker.example/keys"},{"jwk":jwk(self.new,"old")},{"x5u":"https://attacker.example/key"},{"crit":["extra"],"extra":True}):
            self.deny(self.token(headers=x))
        self.assertEqual(self.calls,[])
    def test_wrong_owner_audience_issuer(self):
        for c in ({"sub":"other"},{"email":"other@example.test"},{"aud":["other"]},{"aud":[AUD,"other"]},{"aud":AUD},{"iss":"https://other.cloudflareaccess.com"},{"type":"org"},{"common_name":"service-token"}):
            self.deny(self.token(claims=self.claims(**c)))
    def test_service_or_empty_subject_denied(self):
        self.deny(self.token(claims=self.claims(sub="")))
    def test_expired_future_and_long_tokens(self):
        for c in ({"exp":self.now-1},{"iat":self.now+30},{"nbf":self.now+30},{"exp":self.now+1000},{"exp":str(self.now+60)},{"iat":True}):
            self.deny(self.token(claims=self.claims(**c)))
    def test_required_claims(self):
        for field in ("nbf","iss","aud","exp","email","sub","type","iat"):
            c=self.claims();del c[field]
            self.deny(self.token(claims=c))
    def test_duplicate_json_keys_denied(self):
        _,p,s=self.token().split(".")
        self.deny(b64(b'{"alg":"RS256","kid":"old","kid":"new","typ":"JWT"}')+"."+p+"."+s)
        h,_,s=self.token().split(".")
        c=json.dumps(self.claims())[:-1]+',"sub":"fixture-owner"}'
        self.deny(h+"."+b64(c.encode())+"."+s)
    def test_duplicate_headers_and_email_spoof(self):
        t=self.token()
        for headers in ([],[("Cf-Access-Authenticated-User-Email",EMAIL)],
                        self.header(t)+[("cf-access-jwt-assertion",t)],self.header(t+","+t)):
            with self.assertRaises(ValueError):self.v.verify(headers)
    def test_bounded_key_rotation_and_retired_key(self):
        self.verify(self.token())
        self.jwks={"keys":[jwk(self.old,"old"),jwk(self.new,"new")]}
        self.clock+=5
        self.verify(self.token(key=self.new,kid="new"))
        self.verify(self.token())
        self.jwks={"keys":[jwk(self.new,"new")]}
        self.clock+=30
        self.verify(self.token(key=self.new,kid="new"))
        self.deny(self.token())
        self.assertEqual(len(self.calls),3)
    def test_unknown_kid_refresh_is_bounded(self):
        self.verify(self.token())
        self.clock+=5
        for i in range(5):self.deny(self.token(kid="unknown-"+str(i)))
        self.assertEqual(len(self.calls),2)
    def test_expired_cache_no_stale_fallback(self):
        self.verify(self.token())
        self.jwks=OSError("fixture outage");self.clock+=30
        self.deny(self.token());self.deny(self.token())
        self.assertEqual(len(self.calls),2)
    def test_duplicate_jwks_kid_denied(self):
        self.jwks={"keys":[jwk(self.old,"old"),jwk(self.new,"old")]}
        self.deny(self.token())
    def test_wrong_key_type_and_weak_key_denied(self):
        for change in ({"kty":"oct"},{"alg":"HS256"},{"use":"enc"},{"n":uint(17)}):
            self.cache=KeyCache(ISS,self.load,ttl=30,min_refresh=5)
            self.v=AccessJWTVerifier(adapter=self.adapter,keys=self.cache,clock=lambda:self.clock)
            self.jwks={"keys":[dict(jwk(self.old,"old"),**change)]}
            self.deny(self.token())
    def test_key_reuse_under_same_kid_denied(self):
        self.verify(self.token())
        self.jwks={"keys":[jwk(self.new,"old")]}
        self.clock+=30
        self.deny(self.token(key=self.new))
    def test_clock_rollback_fails_closed(self):
        self.verify(self.token());self.clock-=1
        self.deny(self.token())
    def test_valid_jwt_does_not_prove_mfa(self):
        t=self.token(claims=self.claims(amr=["mfa"]))
        verified=self.verify(t)
        with self.assertRaises(ValueError):self.v.qualify(self.header(t),None)
        p=PolicyEvidence(AUD,OWNER,EMAIL,POLICY,verified.token_sha256,self.now-1,self.now+30,True,True,True,True)
        for bad in (replace(p,independent_mfa_verified=False),replace(p,token_sha256="b"*64),replace(p,policy_digest="b"*64)):
            with self.assertRaises(ValueError):self.v.qualify(self.header(t),bad)
        self.assertTrue(self.v.qualify(self.header(t),p).mfa_verified)
