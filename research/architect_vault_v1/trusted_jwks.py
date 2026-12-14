"""Bounded Cloudflare JWKS HTTPS loader, uninstalled and synthetic-qualified only.

The parent kills a dedicated stdlib worker at its deadline, including DNS,
TLS, headers and body. No proxy/redirect, caller-supplied CA or credentials.
The live tenant and actual response profile have not been qualified.
"""
import http.client
from pathlib import Path
import re
import ssl
import subprocess
import sys

MAX_BYTES=65536
URL=re.compile(r"https://([a-z0-9-]+\.cloudflareaccess\.com)/cdn-cgi/access/certs")

def host_for(url):
    if not isinstance(url,str):
        raise ValueError("pinned JWKS URL required")
    m=URL.fullmatch(url)
    if m is None or len(m[1])>253 or len(m[1].split(".")[0])>63:
        raise ValueError("pinned JWKS URL required")
    return m[1]

def _fetch(url):
    host=host_for(url)
    context=ssl.create_default_context()
    context.minimum_version=ssl.TLSVersion.TLSv1_2
    if not context.check_hostname or context.verify_mode!=ssl.CERT_REQUIRED:
        raise ValueError("TLS trust required")
    conn=http.client.HTTPSConnection(host,443,timeout=3,context=context)
    try:
        conn.request("GET","/cdn-cgi/access/certs",headers={"Accept":"application/json",
                     "Accept-Encoding":"identity","Connection":"close","User-Agent":"Vault-JWKS-Research/1"})
        r=conn.getresponse()
        if r.status!=200:
            raise ValueError("JWKS HTTP status")
        def one(name):
            values=[v for k,v in r.getheaders() if k.lower()==name]
            if len(values)>1:
                raise ValueError("duplicate response header")
            return values[0] if values else None
        ctype=one("content-type")
        encoding=one("content-encoding")
        length=one("content-length")
        transfer=one("transfer-encoding")
        if (not ctype or ctype.partition(";")[0].strip().lower()!="application/json"
                or encoding not in (None,"identity")
                or transfer not in (None,"chunked") or (transfer is not None and length is not None)):
            raise ValueError("unsupported response encoding")
        if length is not None and (not re.fullmatch(r"[0-9]{1,6}",length) or not 1<=int(length)<=MAX_BYTES):
            raise ValueError("JWKS length")
        raw=r.read(MAX_BYTES+1)
        if not 1<=len(raw)<=MAX_BYTES or (length is not None and len(raw)!=int(length)):
            raise ValueError("JWKS response bounds")
        return raw
    finally:
        conn.close()

class TrustedHTTPSLoader:
    def __init__(self,issuer,*,deadline=7):
        if not isinstance(issuer,str) or type(deadline) is not int or not 1<=deadline<=10:
            raise ValueError("bounded loader settings")
        self.url=issuer+"/cdn-cgi/access/certs"
        host_for(self.url)
        self.deadline=deadline
    def __call__(self,url):
        if url!=self.url:
            raise ValueError("JWKS URL mismatch")
        try:
            proc=subprocess.run([sys.executable,"-I","-B",str(Path(__file__).resolve()),url],
                stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,
                env={"LANG":"C.UTF-8","PATH":"/usr/bin:/bin"},timeout=self.deadline,check=True)
            if not 1<=len(proc.stdout)<=MAX_BYTES:
                raise ValueError("worker response bounds")
            return proc.stdout
        except (OSError,subprocess.SubprocessError,ValueError) as exc:
            raise ValueError("trusted JWKS retrieval denied") from exc

if __name__=="__main__":
    try:
        if len(sys.argv)!=2:
            raise ValueError("one URL required")
        sys.stdout.buffer.write(_fetch(sys.argv[1]))
    except Exception:
        # Never print upstream errors, URLs, or response bodies on failure.
        sys.exit(2)
