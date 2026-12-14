import base64
import hashlib
import json
import struct
import time
import unittest
import jwt
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec,rsa
from fido2.cose import ES256
from fido2.webauthn import AttestedCredentialData
from access_jwt import AccessJWTVerifier,KeyCache
from cloudflare_adapter import OwnerAdapter
from private_spool import canonical
from phase7_webauthn import OwnerCeremony
from test_access_jwt import jwk,ISS,AUD,OWNER,EMAIL,POLICY

RP="vault.example.test"
INTENT="a"*64
def b64(b):return base64.urlsafe_b64encode(b).rstrip(b"=").decode()
class WebAuthnTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):cls.rsa=rsa.generate_private_key(public_exponent=65537,key_size=2048)
    def setUp(self):
        self.now=int(time.time());self.clock=self.now
        self.auth=ec.generate_private_key(ec.SECP256R1())
        self.cred=AttestedCredentialData.create(bytes(16),b"fixture-owner-credential",ES256.from_cryptography_key(self.auth.public_key()))
        adapter=OwnerAdapter(issuer=ISS,audience=AUD,owner_subject=OWNER,owner_email=EMAIL,policy_digest=POLICY,gateway_issuer="fixture-gateway")
        self.verifier=AccessJWTVerifier(adapter=adapter,keys=KeyCache(ISS,lambda _:canonical({"keys":[jwk(self.rsa,"fixture")]})),clock=lambda:self.clock)
        self.c=OwnerCeremony(self.verifier,self.cred,clock=lambda:self.clock)
        self.headers=self.token()
    def token(self,**kw):
        c={"iss":ISS,"aud":[AUD],"sub":OWNER,"email":EMAIL,"iat":self.now-1,"nbf":self.now-1,"exp":self.now+180,"type":"app"}
        c.update(kw)
        return [["Cf-Access-Jwt-Assertion",jwt.encode(c,self.rsa,algorithm="RS256",headers={"kid":"fixture","typ":"JWT"})]]
    def begin(self):return self.c.begin(self.headers,INTENT)
    def response(self,options,*,origin="https://"+RP,rp=RP,counter=1,flags=5,key=None,challenge=None,credential=None,cross=False):
        ch=options.public_key.challenge if challenge is None else challenge
        data=canonical({"type":"webauthn.get","challenge":b64(ch),"origin":origin,"crossOrigin":cross})
        auth=hashlib.sha256(rp.encode()).digest()+bytes([flags])+struct.pack(">I",counter)
        sig=(key or self.auth).sign(auth+hashlib.sha256(data).digest(),ec.ECDSA(hashes.SHA256()))
        cid=b64(credential or self.cred.credential_id)
        return {"id":cid,"rawId":cid,"type":"public-key","response":{"clientDataJSON":b64(data),"authenticatorData":b64(auth),"signature":b64(sig)}}
    def finish(self,h,o,**kw):return self.c.finish(self.headers,h,INTENT,self.response(o,**kw))
    def test_signed_owner_assertion_and_single_use(self):
        h,o=self.begin();r=self.finish(h,o)
        self.assertEqual(r["owner"],OWNER);self.assertEqual(r["intent"],INTENT)
        self.assertEqual(r["mode"],"SYNTHETIC_ONLY")
        with self.assertRaises(ValueError):self.finish(h,o)
    def test_wrong_signature_and_credential(self):
        for change in ({"key":ec.generate_private_key(ec.SECP256R1())},{"credential":b"other"}):
            h,o=self.begin()
            with self.assertRaises(ValueError):self.finish(h,o,**change)
    def test_wrong_origin_and_rp(self):
        for change in ({"origin":"https://evil.example.test"},{"rp":"evil.example.test"},{"cross":True}):
            h,o=self.begin()
            with self.assertRaises(ValueError):self.finish(h,o,**change)
    def test_required_user_presence_and_verification(self):
        for flag in (0,1,4,13,21):
            h,o=self.begin()
            with self.assertRaises(ValueError):self.finish(h,o,flags=flag)
    def test_wrong_challenge_and_counter_replay(self):
        h,o=self.begin()
        with self.assertRaises(ValueError):self.finish(h,o,challenge=b"x"*32)
        h,o=self.begin();self.finish(h,o,counter=1)
        h,o=self.begin()
        with self.assertRaises(ValueError):self.finish(h,o,counter=1)
        h,o=self.begin();self.finish(h,o,counter=2)
    def test_wrong_owner_token_and_intent_binding(self):
        with self.assertRaises(ValueError):self.c.begin(self.token(sub="other"),INTENT)
        h,o=self.begin()
        with self.assertRaises(ValueError):self.c.finish(self.token(identity_nonce="other"),h,INTENT,self.response(o))
        h,o=self.begin()
        with self.assertRaises(ValueError):self.c.finish(self.headers,h,"b"*64,self.response(o))
    def test_expiry_and_clock_rollback(self):
        h,o=self.begin();self.clock+=61
        with self.assertRaises(ValueError):self.finish(h,o)
        h,o=self.begin();self.clock-=1
        with self.assertRaises(ValueError):self.finish(h,o)
    def test_jwt_alone_never_proves_webauthn(self):
        with self.assertRaises(ValueError):self.c.finish(self.headers,"a"*64,INTENT,{})
    def test_challenge_capacity_and_failed_attempt_consumes(self):
        pending=[self.begin() for _ in range(8)]
        with self.assertRaises(ValueError):self.begin()
        h,o=pending[0]
        with self.assertRaises(ValueError):self.finish(h,o,flags=1)
        with self.assertRaises(ValueError):self.finish(h,o)
        self.begin()
    def test_parser_ambiguous_or_extra_fields_denied(self):
        h,o=self.begin();r=self.response(o);r["response"]["userHandle"]="abc"
        with self.assertRaises(ValueError):self.c.finish(self.headers,h,INTENT,r)
        h,o=self.begin();r=self.response(o);r["response"]["clientDataJSON"]=b64(b'{"origin":"x","origin":"y"}')
        with self.assertRaises(ValueError):self.c.finish(self.headers,h,INTENT,r)
