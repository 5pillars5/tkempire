import base64
import hashlib
import hmac
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from vault import Vault, PrivateStore, Sessions, COOKIE, SECTIONS, AUDIENCE, b64, assert_claims

KEY=b"synthetic-key-only-not-production!"*2
HOST="vault.example.test"
ISS="fixture-gateway"
OWNER="fixture-owner-subject"

class Clock:
    now=10000
    def __call__(self): return self.now

def signed(c,key=KEY):
    body=b64(json.dumps(c,separators=(",",":")).encode())
    return body+"."+b64(hmac.digest(key,("vault-assertion-v1."+body).encode(),"sha256"))

class VaultTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root=Path(self.temp.name)
        self.private=root/"private";self.private.mkdir(mode=0o700)
        self.web=root/"web";self.web.mkdir()
        self.repo=root/"repo";self.repo.mkdir()
        self.file=self.private/"snapshot.json"
        self.data={"mode":"SYNTHETIC_ONLY","sections":{s:[] for s in SECTIONS}}
        self.data["sections"]["FDA approvals"]=[{"title":"SYNTHETIC <script>alert(1)</script>","status":"FIXTURE","detail":"Not an actual approval"}]
        self.write()
        self.clock=Clock()
        self.store=PrivateStore(self.private,[self.web,self.repo])
        self.v=Vault(host=HOST,issuer=ISS,owner_subject=OWNER,key=KEY,store=self.store,clock=self.clock)
    def write(self):
        self.file.write_text(json.dumps(self.data))
        self.file.chmod(0o600)
    def claims(self,**kw):
        c={"iss":ISS,"aud":AUDIENCE,"sub":OWNER,"iat":self.clock.now,
           "exp":self.clock.now+30,"auth_time":self.clock.now,"jti":"A"*32,"amr":["mfa"]}
        c.update(kw);return c
    def request(self,path="/",method="GET",cookie="",**kw):
        env={"REQUEST_METHOD":method,"PATH_INFO":path,"HTTP_HOST":HOST,"wsgi.url_scheme":"https",
             "HTTP_COOKIE":cookie,"QUERY_STRING":"","wsgi.input":io.BytesIO(b"")}
        env.update(kw)
        result={}
        def start(status,headers):result.update(status=status,headers=dict(headers))
        result["body"]=b"".join(self.v(env,start))
        return result
    def login(self,claims=None,token=None,**kw):
        return self.request("/session/exchange","POST",HTTP_ORIGIN="https://"+HOST,
                            HTTP_X_VAULT_ASSERTION=token if token is not None else signed(claims or self.claims()),**kw)
    def auth(self):
        r=self.login()
        self.assertEqual(r["status"],"303 See Other")
        return r["headers"]["Set-Cookie"].split(";")[0]
    def assertDenied(self,r):
        self.assertTrue(r["status"].startswith(("401","403","404","405","503")))
        self.assertNotIn(b"SYNTHETIC <script>",r["body"])
        self.assertIn("no-store",r["headers"]["Cache-Control"])
    def test_anonymous_routes(self):
        for path in ("/","/api/intelligence","/session/logout"):
            self.assertDenied(self.request(path))
    def test_unauthorized_static_paths(self):
        for path in ("/snapshot.json","/data/private","/../api/intelligence","/%2fapi/intelligence","/api/intelligence/","//"):
            self.assertDenied(self.request(path))
    def test_header_spoof(self):
        self.assertDenied(self.request(HTTP_X_VAULT_ASSERTION=signed(self.claims()),HTTP_X_FORWARDED_USER=OWNER))
    def test_wrong_host_and_forwarding(self):
        self.assertDenied(self.request(HTTP_HOST="evil.test",HTTP_X_FORWARDED_HOST=HOST))
        self.assertDenied(self.request(**{"wsgi.url_scheme":"http","HTTP_X_FORWARDED_PROTO":"https"}))
    def test_exchange_requires_post_and_origin(self):
        self.assertDenied(self.request("/session/exchange",HTTP_X_VAULT_ASSERTION=signed(self.claims())))
        self.assertDenied(self.request("/session/exchange","POST",HTTP_ORIGIN="https://evil.test",HTTP_X_VAULT_ASSERTION=signed(self.claims())))
    def test_bad_signature(self):
        self.assertDenied(self.login(token=signed(self.claims(),b"other"*10)))
    def test_owner_subject_only(self):
        self.assertDenied(self.login(self.claims(sub="another-owner")))
    def test_wrong_issuer(self):
        self.assertDenied(self.login(self.claims(iss="untrusted")))
    def test_wrong_audience(self):
        self.assertDenied(self.login(self.claims(aud="other-service")))
    def test_mfa_required(self):
        self.assertDenied(self.login(self.claims(amr=["pwd"])))
    def test_expired_assertion(self):
        self.assertDenied(self.login(self.claims(exp=self.clock.now)))
    def test_future_assertion(self):
        self.assertDenied(self.login(self.claims(iat=self.clock.now+1)))
    def test_long_assertion_lifetime(self):
        self.assertDenied(self.login(self.claims(exp=self.clock.now+61)))
    def test_stale_mfa(self):
        self.assertDenied(self.login(self.claims(auth_time=self.clock.now-301)))
    def test_replay(self):
        self.auth();self.assertDenied(self.login())
    def test_cookie_flags(self):
        r=self.login()
        c=r["headers"]["Set-Cookie"]
        self.assertTrue(c.startswith(COOKIE+"="))
        for flag in ("Secure","HttpOnly","SameSite=Strict","Path=/","Max-Age=900"):
            self.assertIn(flag,c)
        self.assertNotIn("Domain=",c)
        self.assertNotIn("fixture-owner",c)
    def test_authenticated_api(self):
        r=self.request("/api/intelligence",cookie=self.auth())
        self.assertEqual(r["status"],"200 OK")
        self.assertEqual(json.loads(r["body"]),self.data)
        self.assertIn("no-store",r["headers"]["Cache-Control"])
    def test_dashboard_escaping(self):
        r=self.request(cookie=self.auth())
        self.assertEqual(r["status"],"200 OK")
        self.assertIn(b"&lt;script&gt;",r["body"])
        self.assertNotIn(b"<script>",r["body"])
        self.assertIn("default-src 'none'",r["headers"]["Content-Security-Policy"])
    def test_duplicate_cookies(self):
        c=self.auth();self.assertDenied(self.request(cookie=c+"; "+c))
    def test_invalid_cookie(self):
        self.assertDenied(self.request(cookie=COOKIE+"=fake"))
    def test_query_rejected(self):
        self.assertDenied(self.request(cookie=self.auth(),QUERY_STRING="debug=1"))
    def test_idle_expiry(self):
        c=self.auth();self.clock.now+=300
        self.assertDenied(self.request(cookie=c))
    def test_absolute_expiry(self):
        c=self.auth()
        for _ in range(3):
            self.clock.now+=250
            self.assertEqual(self.request(cookie=c)["status"],"200 OK")
        self.clock.now+=150
        self.assertDenied(self.request(cookie=c))
    def test_logout_csrf(self):
        c=self.auth()
        self.assertDenied(self.request("/session/logout","POST",cookie=c,HTTP_ORIGIN="https://evil.test"))
        self.assertDenied(self.request("/session/logout","POST",cookie=c,HTTP_ORIGIN="https://"+HOST,
                                       CONTENT_TYPE="application/x-www-form-urlencoded",CONTENT_LENGTH="8",**{"wsgi.input":io.BytesIO(b"csrf=bad")}))
        self.assertEqual(self.request(cookie=c)["status"],"200 OK")
        csrf=self.v.sessions.lookup(c.split("=",1)[1])["csrf"]
        body=("csrf="+csrf).encode()
        r=self.request("/session/logout","POST",cookie=c,HTTP_ORIGIN="https://"+HOST,
                       CONTENT_TYPE="application/x-www-form-urlencoded",CONTENT_LENGTH=str(len(body)),**{"wsgi.input":io.BytesIO(body)})
        self.assertEqual(r["status"],"303 See Other")
        self.assertIn("Max-Age=0",r["headers"]["Set-Cookie"])
        self.assertDenied(self.request(cookie=c))
    def test_mutating_api_rejected(self):
        self.assertDenied(self.request("/api/intelligence","POST",cookie=self.auth()))
    def test_file_mode(self):
        c=self.auth();self.file.chmod(0o644)
        self.assertDenied(self.request("/api/intelligence",cookie=c))
    def test_directory_mode(self):
        c=self.auth();self.private.chmod(0o755)
        self.assertDenied(self.request(cookie=c))
    def test_symlink_file(self):
        c=self.auth();self.file.unlink()
        other=self.web/"leak.json";other.write_text(json.dumps(self.data));other.chmod(0o600)
        self.file.symlink_to(other)
        self.assertDenied(self.request(cookie=c))
    def test_hardlink_file(self):
        c=self.auth();os.link(self.file,self.web/"copy.json")
        self.assertDenied(self.request(cookie=c))
    def test_nonregular_file(self):
        c=self.auth();self.file.unlink();os.mkfifo(self.file,0o600)
        self.assertDenied(self.request(cookie=c))
    def test_storage_overlap(self):
        self.web.chmod(0o700)
        with self.assertRaises(ValueError):PrivateStore(self.web,[self.web,self.repo])
        with self.assertRaises(ValueError):PrivateStore(self.private,[self.private.parent,self.repo])
    def test_live_mode_rejected(self):
        c=self.auth();self.data["mode"]="LIVE";self.write()
        self.assertDenied(self.request(cookie=c))
    def test_missing_storage(self):
        c=self.auth();self.file.unlink();self.assertDenied(self.request(cookie=c))
    def test_cache_headers_every_response(self):
        c=self.auth()
        for r in (self.request(),self.request(cookie=c),self.request("/api/intelligence",cookie=c),self.request("/missing"),self.request(HTTP_HOST="bad.test")):
            self.assertIn("no-store",r["headers"]["Cache-Control"])
            self.assertEqual(r["headers"]["X-Frame-Options"],"DENY")
            self.assertEqual(r["headers"]["Referrer-Policy"],"no-referrer")
    def test_restart_revokes_sessions(self):
        c=self.auth()
        self.v=Vault(host=HOST,issuer=ISS,owner_subject=OWNER,key=KEY,store=self.store,clock=self.clock)
        self.assertDenied(self.request(cookie=c))
