"""Uninstalled standalone synthetic Vault prototype. Standard library only.

Trusted server gateway assertion contract, NOT a complete OIDC/MFA implementation.
No live integration, no trading, no production credentials or data.
"""
import base64
import hashlib
import hmac
import html
import json
import os
import re
import secrets
import stat
import threading
import time
from http.cookies import SimpleCookie, CookieError
from pathlib import Path
from urllib.parse import urlsplit

MAX_BYTES = 1_048_576
COOKIE = "__Host-architect_session"
AUDIENCE = "architect-vault-research"
HEADERS = [
    ("Cache-Control", "private, no-store, max-age=0"),
    ("Pragma", "no-cache"), ("Expires", "0"), ("Vary", "Cookie"),
    ("X-Content-Type-Options", "nosniff"), ("X-Frame-Options", "DENY"),
    ("Referrer-Policy", "no-referrer"), ("X-Robots-Tag", "noindex, nofollow, noarchive"),
    ("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"),
    ("Strict-Transport-Security", "max-age=31536000"),
]
ROUTES = {"/", "/api/intelligence", "/session/exchange", "/session/logout"}
SECTIONS = ("FDA approvals", "Clinical trials", "SEC filings", "FDA news",
            "Small-cap watchlist", "Historical outcomes")

def b64(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")

def unb64(value):
    if not isinstance(value,str) or not re.fullmatch(r"[A-Za-z0-9_-]+",value):
        raise ValueError("bad encoding")
    raw=base64.urlsafe_b64decode(value + "="*((-len(value))%4))
    if b64(raw)!=value:
        raise ValueError("noncanonical")
    return raw

def no_duplicates(pairs):
    obj={}
    for k,v in pairs:
        if k in obj:
            raise ValueError("duplicate JSON key")
        obj[k]=v
    return obj

def decode_json(raw):
    return json.loads(raw,object_pairs_hook=no_duplicates,
                      parse_constant=lambda _: (_ for _ in ()).throw(ValueError("invalid constant")))

def assert_claims(token, key, issuer, owner, now):
    """Verify a versioned HMAC assertion issued by a separately trusted gateway.

    The gateway MUST first validate upstream OIDC signature, issuer, audience,
    nonce, state, PKCE and verified MFA assurance; never sign browser claims.
    This is not an OIDC ID-token parser. One-time assertion use enforced below.
    """
    if not isinstance(token,str) or len(token)>8192:
        raise ValueError("bad assertion")
    body,sig=token.split(".")
    expected=hmac.digest(key,("vault-assertion-v1."+body).encode("ascii"),"sha256")
    if not hmac.compare_digest(unb64(sig),expected):
        raise ValueError("signature")
    c=decode_json(unb64(body))
    required={"iss","aud","sub","iat","exp","auth_time","jti","amr"}
    if not isinstance(c,dict) or set(c)!=required:
        raise ValueError("claims")
    if c["iss"]!=issuer or c["aud"]!=AUDIENCE or c["sub"]!=owner:
        raise ValueError("identity")
    if any(type(c[k]) is not int for k in ("iat","exp","auth_time")):
        raise ValueError("time")
    if not (now-60 <= c["iat"] <= now < c["exp"] <= c["iat"]+60):
        raise ValueError("assertion expired")
    if not (now-300 <= c["auth_time"] <= c["iat"]):
        raise ValueError("stale authentication")
    if not isinstance(c["jti"],str) or not re.fullmatch(r"[A-Za-z0-9_-]{24,128}",c["jti"]):
        raise ValueError("jti")
    if not isinstance(c["amr"],list) or any(not isinstance(x,str) for x in c["amr"]) or "mfa" not in c["amr"]:
        raise ValueError("mfa required")
    return c

class Sessions:
    """Bounded single-process session/replay store; restart invalidates sessions.

    Not appropriate for multiple workers until atomic shared storage is qualified.
    """
    def __init__(self,clock=time.time,ttl=900,idle=300,max_sessions=8,replay=None):
        if not 1<=ttl<=900 or not 1<=idle<=ttl or not 1<=max_sessions<=16:
            raise ValueError("unsafe session settings")
        self.clock,self.ttl,self.idle,self.max_sessions=clock,ttl,idle,max_sessions
        self.active={}
        self.used={}
        self.replay=replay
        self.last_clock=None
        self.lock=threading.Lock()
    @staticmethod
    def digest(token):
        return hashlib.sha256(token.encode("ascii")).hexdigest()
    def clean(self,now):
        if self.last_clock is not None and now<self.last_clock:
            self.active.clear()
            # Retain consumed assertions and high-water mark. Deny until clock recovers.
            return False
        self.last_clock=now
        for k,v in list(self.active.items()):
            if now>=v["expires"] or now-v["last"]>=self.idle:
                del self.active[k]
        for k,v in list(self.used.items()):
            if now>=v:
                del self.used[k]
        return True
    def issue(self,claims):
        with self.lock:
            now=int(self.clock())
            if not self.clean(now):
                raise ValueError("clock rollback")
            if claims["exp"]<=now or claims["jti"] in self.used or len(self.used)>=4096:
                raise ValueError("replay or capacity")
            if len(self.active)>=self.max_sessions:
                raise ValueError("session capacity")
            # Consume persistently before creating a session or sending a cookie.
            if self.replay is not None:
                self.replay.consume(claims)
            self.used[claims["jti"]]=claims["exp"]
            token=secrets.token_urlsafe(32)
            csrf=secrets.token_urlsafe(32)
            self.active[self.digest(token)]={"expires":now+self.ttl,"last":now,"csrf":csrf}
            return token
    def lookup(self,token):
        if not isinstance(token,str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}",token):
            return None
        with self.lock:
            now=int(self.clock())
            if not self.clean(now):
                return None
            s=self.active.get(self.digest(token))
            if s is None:
                return None
            s["last"]=now
            return dict(s)
    def revoke(self,token,csrf):
        with self.lock:
            now=int(self.clock())
            if not self.clean(now):
                return False
            if not isinstance(token,str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}",token):
                return False
            k=self.digest(token)
            s=self.active.get(k)
            if s is None or not isinstance(csrf,str) or not hmac.compare_digest(s["csrf"],csrf):
                return False
            del self.active[k]
            return True

class PrivateStore:
    """Read a fixed synthetic snapshot from owner-only directory outside repo/webroot.

    POSIX dirfd and O_NOFOLLOW on final components; parent hierarchy must be
    operator-controlled and separately verified before installation.
    """
    def __init__(self,root,forbidden_roots):
        if not hasattr(os,"O_NOFOLLOW") or not hasattr(os,"O_DIRECTORY"):
            raise ValueError("POSIX required")
        root=Path(root)
        if not root.is_absolute() or root.is_symlink():
            raise ValueError("private absolute storage required")
        self.root=root.resolve(strict=True)
        if root != self.root:
            raise ValueError("noncanonical or symlink ancestor")
        forbidden_roots=tuple(forbidden_roots)
        if len(forbidden_roots)<2:
            raise ValueError("explicit repository and webroot boundaries required")
        self.directory_identity=None
        for forbidden in forbidden_roots:
            forbidden=Path(forbidden).resolve(strict=True)
            if self.root==forbidden or self.root.is_relative_to(forbidden) or forbidden.is_relative_to(self.root):
                raise ValueError("storage overlap")
        fd=self.check_dir()
        try:
            info=os.fstat(fd)
            self.directory_identity=(info.st_dev,info.st_ino)
        finally:
            os.close(fd)
    def check_dir(self):
        fd=os.open(self.root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        try:
            info=os.fstat(fd)
            if info.st_uid!=os.geteuid() or stat.S_IMODE(info.st_mode)!=0o700:
                raise ValueError("private directory mode/owner")
            if self.directory_identity is not None and (info.st_dev,info.st_ino)!=self.directory_identity:
                raise ValueError("private directory replaced")
            return fd
        except BaseException:
            os.close(fd)
            raise
    def read(self):
        directory=self.check_dir()
        try:
            fd=os.open("snapshot.json",os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=directory)
            try:
                info=os.fstat(fd)
                if (not stat.S_ISREG(info.st_mode) or info.st_uid!=os.geteuid()
                        or stat.S_IMODE(info.st_mode)!=0o600 or info.st_nlink!=1 or info.st_size>MAX_BYTES):
                    raise ValueError("private snapshot mode/type")
                with os.fdopen(fd,"rb",closefd=False) as f:
                    raw=f.read(MAX_BYTES+1)
                if len(raw)>MAX_BYTES:
                    raise ValueError("snapshot too large")
                data=decode_json(raw)
                if not isinstance(data,dict) or set(data)!={"mode","sections"} or data["mode"]!="SYNTHETIC_ONLY":
                    raise ValueError("non-synthetic snapshot forbidden")
                sections=data["sections"]
                if not isinstance(sections,dict) or set(sections)!=set(SECTIONS):
                    raise ValueError("section schema")
                for section,rows in sections.items():
                    if not isinstance(rows,list) or len(rows)>100:
                        raise ValueError("row limit")
                    for row in rows:
                        if not isinstance(row,dict) or set(row)!={"title","status","detail"} or any(not isinstance(v,str) or len(v)>500 for v in row.values()):
                            raise ValueError("row schema")
                return data
            finally:
                os.close(fd)
        finally:
            os.close(directory)

def get_cookie(value):
    if not isinstance(value,str) or len(value)>4096:
        return None
    # Reject duplicates, including ambiguous whitespace, before cookie parsing.
    if sum(1 for item in value.split(";") if item.partition("=")[0].strip()==COOKIE)!=1:
        return None
    try:
        c=SimpleCookie();c.load(value)
        return c[COOKIE].value if COOKIE in c else None
    except CookieError:
        return None

def cookie(value="",max_age=0):
    return f"{COOKIE}={value}; Path=/; Max-Age={max_age}; Secure; HttpOnly; SameSite=Strict"

def render(data,csrf):
    sections=[]
    for section in SECTIONS:
        rows=data["sections"][section]
        items="".join("<li><strong>"+html.escape(r["title"])+"</strong> — "+html.escape(r["status"])+"<p>"+html.escape(r["detail"])+"</p></li>" for r in rows)
        sections.append("<section><h2>"+html.escape(section)+"</h2><ul>"+(items or "<li>No synthetic records</li>")+"</ul></section>")
    return ("<!doctype html><html lang='en'><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'>"
            "<title>Architect's Vault — synthetic research</title>"
            "<style>body{background:#08101a;color:#dce9f5;font:16px system-ui;margin:0;padding:24px}main{max-width:1000px;margin:auto}h1{color:#80e4db}article{display:grid;grid-template-columns:repeat(auto-fit,minmax(245px,1fr));gap:16px}section{border:1px solid #36576a;border-radius:12px;padding:16px}h2{font-size:18px;color:#b5e5e2}p{color:#b2c4d6}button{background:#162b38;color:white;border:1px solid #7ac3bf;padding:10px;border-radius:6px}</style>"
            "<main><h1>Architect's Intelligence Vault</h1><p>SYNTHETIC RESEARCH ONLY · no live signals or trading</p>"
            "<form method='post' action='/session/logout'><input type='hidden' name='csrf' value='"+html.escape(csrf,quote=True)+"'><button>Sign out</button></form><article>"
            +"".join(sections)+"</article></main></html>").encode("utf-8")

class Vault:
    """WSGI prototype; no listener/installer or production configuration supplied."""
    def __init__(self,*,host,issuer,owner_subject,key,store,clock=time.time,replay=None):
        if not re.fullmatch(r"[a-z0-9.-]+",host) or "." not in host or not issuer or not owner_subject:
            raise ValueError("explicit identity configuration required")
        if not isinstance(key,bytes) or len(key)<32:
            raise ValueError("gateway key length")
        self.host,self.origin,self.issuer,self.owner,self.key=host,"https://"+host,issuer,owner_subject,key
        self.store,self.clock,self.sessions=store,clock,Sessions(clock=clock,replay=replay)
    def response(self,start,status,body=b"",ctype="text/plain; charset=utf-8",extra=()):
        start(status,HEADERS+[("Content-Type",ctype),("Content-Length",str(len(body)))]+list(extra))
        return [body]
    def __call__(self,env,start):
        reply=lambda status,body=b"",ctype="text/plain; charset=utf-8",extra=():self.response(start,status,body,ctype,extra)
        # Trust neither forwarding nor client identity headers. HTTPS must be
        # set by the trusted WSGI transport, not a public X-Forwarded-Proto.
        if env.get("HTTP_HOST")!=self.host or env.get("wsgi.url_scheme")!="https":
            return reply("403 Forbidden",b"Denied")
        path=env.get("PATH_INFO","")
        if path not in ROUTES or env.get("QUERY_STRING",""):
            return reply("404 Not Found",b"Not found")
        method=env.get("REQUEST_METHOD","")
        if path=="/session/exchange":
            if method!="POST" or env.get("HTTP_ORIGIN")!=self.origin:
                return reply("403 Forbidden",b"Denied")
            # Gateway assertion must be server-forwarded, never returned to a
            # browser. Production ingress must strip client headers and restrict
            # exchange to the trusted gateway. Signature is still verified.
            try:
                claims=assert_claims(env.get("HTTP_X_VAULT_ASSERTION"),self.key,self.issuer,self.owner,int(self.clock()))
                token=self.sessions.issue(claims)
            except (ValueError,TypeError,UnicodeError,KeyError):
                return reply("401 Unauthorized",b"Denied")
            return reply("303 See Other",extra=(("Location","/"),("Set-Cookie",cookie(token,self.sessions.ttl))))
        token=get_cookie(env.get("HTTP_COOKIE",""))
        s=self.sessions.lookup(token)
        if s is None:
            return reply("401 Unauthorized",b"Authentication required")
        if path=="/session/logout":
            if method!="POST" or env.get("HTTP_ORIGIN")!=self.origin or env.get("CONTENT_TYPE")!="application/x-www-form-urlencoded":
                return reply("403 Forbidden",b"Denied")
            try:
                length=int(env.get("CONTENT_LENGTH","0"))
                if not 1<=length<=128:
                    raise ValueError("body")
                body=env["wsgi.input"].read(length).decode("ascii")
                if not body.startswith("csrf=") or not self.sessions.revoke(token,body[5:]):
                    raise ValueError("csrf")
            except (ValueError,KeyError,UnicodeError):
                return reply("403 Forbidden",b"Denied")
            return reply("303 See Other",extra=(("Location","/"),("Set-Cookie",cookie())))
        if method!="GET":
            return reply("405 Method Not Allowed",b"Method not allowed",extra=(("Allow","GET"),))
        try:
            data=self.store.read()
        except (OSError,ValueError,TypeError,UnicodeError):
            return reply("503 Service Unavailable",b"Private data unavailable")
        if path=="/api/intelligence":
            return reply("200 OK",json.dumps(data,ensure_ascii=False).encode("utf-8"),"application/json; charset=utf-8")
        return reply("200 OK",render(data,s["csrf"]),"text/html; charset=utf-8")
