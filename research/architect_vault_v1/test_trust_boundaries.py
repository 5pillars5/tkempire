import datetime as dt
import http.server
import os
from pathlib import Path
import socket
import ssl
import subprocess
import tempfile
import threading
import unittest
from unittest import mock

from cryptography import x509
from cryptography.hazmat.primitives import hashes,serialization
from cryptography.hazmat.primitives.asymmetric import rsa,ed25519
from cryptography.x509.oid import NameOID
from trusted_jwks import TrustedHTTPSLoader,_fetch
from signed_archive import AnchorStore,sign_snapshot,verify_current,verify_candidate,encrypt_backup,decrypt_backup,restore_to,DOMAIN
from private_spool import AtomicSpool,canonical,strict_json
from test_phase3 import AT,all_receipts

ISS="https://fixture.cloudflareaccess.com"
URL=ISS+"/cdn-cgi/access/certs"
BODY=b'{"keys":[]}'

class HTTPSBoundaryTests(unittest.TestCase):
    def test_only_pinned_endpoint(self):
        l=TrustedHTTPSLoader(ISS)
        for url in (ISS+"/other","http://fixture.cloudflareaccess.com/cdn-cgi/access/certs",
                    "https://other.cloudflareaccess.com/cdn-cgi/access/certs",URL+"?x=1",URL+"#x"):
            with self.assertRaises(ValueError):l(url)
        for issuer in ("https://fixture.cloudflareaccess.com:443","https://fixture.cloudflareaccess.com.evil.test","https://a@fixture.cloudflareaccess.com"):
            with self.assertRaises(ValueError):TrustedHTTPSLoader(issuer)
    def test_worker_timeout_fails_closed(self):
        l=TrustedHTTPSLoader(ISS,deadline=2)
        with mock.patch("trusted_jwks.subprocess.run",side_effect=subprocess.TimeoutExpired("worker",2)) as m:
            with self.assertRaises(ValueError):l(URL)
        self.assertEqual(m.call_args.kwargs["timeout"],2)
        self.assertNotIn("HTTPS_PROXY",m.call_args.kwargs["env"])
        self.assertEqual(m.call_args.args[0][-1],URL)
    def test_worker_output_bound(self):
        l=TrustedHTTPSLoader(ISS)
        for body in (b"",b"x"*65537):
            with mock.patch("trusted_jwks.subprocess.run",return_value=subprocess.CompletedProcess([],0,body)):
                with self.assertRaises(ValueError):l(URL)

class LocalTLSFixtureTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp=tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.tmp.cleanup)
        key=rsa.generate_private_key(public_exponent=65537,key_size=2048)
        name=x509.Name([x509.NameAttribute(NameOID.COMMON_NAME,"fixture.cloudflareaccess.com")])
        now=dt.datetime.now(dt.timezone.utc)
        cert=(x509.CertificateBuilder().subject_name(name).issuer_name(name)
              .public_key(key.public_key()).serial_number(x509.random_serial_number())
              .not_valid_before(now-dt.timedelta(days=1)).not_valid_after(now+dt.timedelta(days=1))
              .add_extension(x509.BasicConstraints(ca=True,path_length=None),critical=True)
              .add_extension(x509.SubjectAlternativeName([x509.DNSName("fixture.cloudflareaccess.com")]),critical=False)
              .sign(key,hashes.SHA256()))
        cls.cert=Path(cls.tmp.name)/"cert.pem";cls.key=Path(cls.tmp.name)/"key.pem"
        cls.cert.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
        cls.key.write_bytes(key.private_bytes(serialization.Encoding.PEM,serialization.PrivateFormat.PKCS8,serialization.NoEncryption()))
        cls.key.chmod(0o600)
    def request(self,*,status=200,body=BODY,headers=None,trust=True,wrong_host=False):
        seen=[]
        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self,*args):pass
            def do_GET(self):
                seen.append((self.path,self.headers.get("Authorization"),self.headers.get("Cookie")))
                self.send_response(status)
                for k,v in (headers if headers is not None else [("Content-Type","application/json"),("Content-Length",str(len(body)))]):
                    self.send_header(k,v)
                self.end_headers()
                try:self.wfile.write(body)
                except (OSError,ssl.SSLError):pass
        server=http.server.ThreadingHTTPServer(("127.0.0.1",0),Handler)
        ctx=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER);ctx.load_cert_chain(self.cert,self.key)
        server.socket=ctx.wrap_socket(server.socket,server_side=True)
        t=threading.Thread(target=server.serve_forever,kwargs={"poll_interval":0.01},daemon=True);t.start()
        real_connect=socket.create_connection
        client=ssl.create_default_context(cafile=str(self.cert)) if trust else ssl.create_default_context()
        try:
            # Only the test overrides routing and synthetic CA. Production
            # loader has no CA/transport injection option or loopback URL.
            with mock.patch("socket.create_connection",side_effect=lambda address,*a,**k:real_connect(server.server_address,*a,**k)),mock.patch("trusted_jwks.ssl.create_default_context",return_value=client):
                raw=_fetch("https://other.cloudflareaccess.com/cdn-cgi/access/certs" if wrong_host else URL)
            self.assertEqual(seen,[("/cdn-cgi/access/certs",None,None)])
            return raw
        finally:
            server.shutdown();server.server_close();t.join(2)
    def test_actual_tls_verified_host(self):
        self.assertEqual(self.request(),BODY)
    def test_untrusted_certificate(self):
        with self.assertRaises(ssl.SSLCertVerificationError):self.request(trust=False)
    def test_wrong_certificate_hostname(self):
        with self.assertRaises(ssl.SSLCertVerificationError):self.request(wrong_host=True)
    def test_redirect_never_followed(self):
        with self.assertRaises(ValueError):self.request(status=302,headers=[("Location","https://evil.example/")])
    def test_oversize_and_bad_content_type(self):
        with self.assertRaises(ValueError):self.request(body=b"x"*65537)
        with self.assertRaises(ValueError):self.request(headers=[("Content-Type","text/html")])
    def test_ambiguous_response_and_compression(self):
        for headers in ([("Content-Type","application/json"),("Content-Encoding","gzip")],
                        [("Content-Type","application/json"),("Content-Type","application/json")],
                        [("Content-Type","application/json"),("Content-Length","1"),("Transfer-Encoding","chunked")]):
            with self.assertRaises(ValueError):self.request(headers=headers)

class SignedArchiveTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        root=Path(self.tmp.name)
        self.web=root/"web";self.web.mkdir();self.repo=root/"repo";self.repo.mkdir()
        self.spooldir=root/"spool";self.spooldir.mkdir(mode=0o700)
        self.anchordir=root/"anchor";self.anchordir.mkdir(mode=0o700)
        self.dest=root/"restore";self.dest.mkdir(mode=0o700)
        self.spool=AtomicSpool(self.spooldir,[self.web,self.repo])
        self.epoch="synthetic-fixture-epoch-12345"
        self.authority=AnchorStore(self.anchordir,[self.web,self.repo],spool_root=self.spooldir,epoch=self.epoch)
        self.key=ed25519.Ed25519PrivateKey.generate()
        self.pub=self.key.public_key()
        self.backupkey=os.urandom(32)
    def publish(self,t=AT,previous=None):
        self.spool.publish(receipts=all_receipts(t),failures={},now=t)
        return sign_snapshot(self.spool,self.key,epoch=self.epoch,previous=previous)
    def first(self):
        raw=self.publish()
        a=self.authority.advance(raw,self.pub,expected=None,bootstrap=True)
        return raw,a
    def second(self):
        old,a=self.first()
        new=self.publish(AT+dt.timedelta(minutes=1),a)
        b=self.authority.advance(new,self.pub,expected=a)
        return old,a,new,b
    def test_signed_current_and_anchor_restart(self):
        raw,a=self.first()
        reopened=AnchorStore(self.anchordir,[self.web,self.repo],spool_root=self.spooldir,epoch=self.epoch)
        self.assertEqual(reopened.read(),a)
        self.assertEqual(verify_current(raw,self.pub,reopened.read()),self.spool.read())
        self.assertEqual((self.anchordir/"ANCHOR").stat().st_mode&0o777,0o600)
    def test_signed_tampering_and_wrong_key(self):
        raw,a=self.first()
        x=strict_json(raw);x["body"]["generation"]["sources"]["FDA"]["rows"][0]["title"]="SYNTHETIC tampered"
        for candidate,key in ((canonical(x),self.pub),(raw,ed25519.Ed25519PrivateKey.generate().public_key())):
            with self.assertRaises(ValueError):verify_current(candidate,key,a)
    def test_signed_but_inconsistent_receipts_denied(self):
        raw,a=self.first()
        x=strict_json(raw);x["body"]["generation"]["sources"]["FDA"]["rows"][0]["title"]="SYNTHETIC forged"
        x["signature"]=self.key.sign(DOMAIN+canonical(x["body"])).hex()
        with self.assertRaises(ValueError):verify_candidate(canonical(x),self.pub,epoch=self.epoch,previous=None)
    def test_valid_older_signature_rollback_denied(self):
        old,a,new,b=self.second()
        self.assertEqual(b.sequence,2)
        with self.assertRaises(ValueError):verify_current(old,self.pub,b)
        self.assertEqual(verify_current(new,self.pub,b),self.spool.read())
    def test_uncommitted_future_denied(self):
        old,a=self.first()
        new=self.publish(AT+dt.timedelta(minutes=1),a)
        with self.assertRaises(ValueError):verify_current(new,self.pub,a)
    def test_fork_and_cas_denied(self):
        old,a,new,b=self.second()
        with self.assertRaises(ValueError):self.authority.advance(new,self.pub,expected=a)
        with self.assertRaises(ValueError):self.authority.advance(old,self.pub,expected=b)
    def test_missing_anchor_no_implicit_reset(self):
        raw,a=self.first()
        (self.anchordir/"ANCHOR").unlink()
        with self.assertRaises(FileNotFoundError):self.authority.read()
        with self.assertRaises(ValueError):self.authority.advance(raw,self.pub,expected=a)
    def test_anchor_must_be_separate(self):
        with self.assertRaises(ValueError):AnchorStore(self.spooldir,[self.web,self.repo],spool_root=self.spooldir,epoch=self.epoch)
    def test_epoch_mismatch(self):
        raw,a=self.first()
        with self.assertRaises(ValueError):verify_candidate(raw,self.pub,epoch="different-synthetic-epoch-1",previous=None)
    def test_encrypted_backup_restore_readback(self):
        raw,a=self.first()
        blob=encrypt_backup(raw,self.pub,a,self.backupkey)
        self.assertNotIn(b"SYNTHETIC event",blob)
        p=Path(self.tmp.name)/"encrypted.backup";p.write_bytes(blob);p.chmod(0o600)
        restored=restore_to(p.read_bytes(),self.pub,a,self.backupkey,destination=self.dest,
                            forbidden_roots=[self.web,self.repo,self.spooldir,self.anchordir])
        self.assertEqual(restored,self.spool.read())
        self.assertEqual((self.dest/"snapshot.bundle").read_bytes(),raw)
        self.assertEqual((self.dest/"snapshot.bundle").stat().st_mode&0o777,0o600)
    def test_backup_wrong_key_tamper_and_old_anchor_denied(self):
        old,a,new,b=self.second()
        blob=encrypt_backup(old,self.pub,a,self.backupkey)
        for data,anchor,key in ((blob,a,os.urandom(32)),(blob[:-1]+bytes([blob[-1]^1]),a,self.backupkey),(blob,b,self.backupkey)):
            with self.assertRaises(ValueError):decrypt_backup(data,self.pub,anchor,key)
    def test_restore_never_overwrites(self):
        raw,a=self.first()
        blob=encrypt_backup(raw,self.pub,a,self.backupkey)
        (self.dest/"sentinel").write_text("unchanged")
        with self.assertRaises(ValueError):restore_to(blob,self.pub,a,self.backupkey,destination=self.dest,forbidden_roots=[self.web,self.repo])
        self.assertEqual((self.dest/"sentinel").read_text(),"unchanged")
