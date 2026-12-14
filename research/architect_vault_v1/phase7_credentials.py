"""Private durable synthetic credential authority and WebAuthn ceremony.

Local POSIX/SQLite, explicit bootstrap and pinned owner enrollment only.
No registration HTTP API or real key material. Trusted parent hierarchy and
independently retained auth checkpoint are assumptions. Actual off-host
isolation, trust-root rollback, real enrollment and replacement remain gates.
"""
from contextlib import contextmanager
import os
from pathlib import Path
import re
import secrets
import sqlite3
import stat
from fido2.webauthn import AttestedCredentialData,UserVerificationRequirement
from phase7_webauthn import OwnerCeremony
from access_jwt import AccessJWTVerifier
from phase7_witness import kid,verify,signed,public_bytes
from private_spool import canonical,digest,strict_json,sha
from phase7_auth_anchor import AuthGuard,validate_state

DOMAIN=b"vault-phase7-credential-revoke-v1\x00"
HEX=re.compile(r"[0-9a-f]{64}")
MAX_PENDING=8

def enrollment_scope(verifier,owner_public,epoch,credential_sha256):
    a=verifier.adapter
    return {"version":1,"mode":"SYNTHETIC_ONLY","epoch":epoch,"rp":"vault.example.test",
        "issuer":a.issuer,"audience":a.audience,"owner":a.owner,"email":a.email,
        "gateway":a.gateway_issuer,"policy":a.policy_digest,"admin":kid(owner_public),
        "credential_sha256":sha(credential_sha256)}

class CredentialState:
    """One pinned credential, durable count and irreversible signed revocation.

    No implicit create or repair. A new enrollment/epoch requires a separate
    operator action; this module intentionally does not implement replacement.
    """
    def __init__(self,root,*,forbidden_roots,verifier,owner_public,epoch,credential_sha256,guard,credential=None,create=False):
        if type(verifier) is not AccessJWTVerifier or not isinstance(epoch,str) or not re.fullmatch(r"[A-Za-z0-9_-]{24,64}",epoch):
            raise ValueError("explicit fixture enrollment scope")
        self.verifier,self.owner_public=verifier,owner_public
        public_bytes(owner_public)
        self.root=Path(root)
        if not self.root.is_absolute() or self.root.resolve(strict=True)!=self.root:raise ValueError("canonical private credential path")
        bounds=tuple(Path(x).resolve(strict=True) for x in forbidden_roots)
        if len(bounds)<2 or any(self.root==x or self.root.is_relative_to(x) or x.is_relative_to(self.root) for x in bounds):
            raise ValueError("credential path overlaps forbidden root")
        self.path=self.root/"credentials.sqlite"
        s=self.root.lstat()
        if not stat.S_ISDIR(s.st_mode) or s.st_uid!=os.geteuid() or stat.S_IMODE(s.st_mode)!=0o700:raise ValueError("private credential directory")
        self.identity=(s.st_dev,s.st_ino)
        self.db_identity=None
        self.scope=enrollment_scope(verifier,owner_public,epoch,credential_sha256)
        self.scope_hash=digest(canonical(self.scope))
        if type(guard) is not AuthGuard or guard.scope!=self.scope_hash or kid(guard.owner_public)!=kid(owner_public) or guard.clock is not verifier.clock:
            raise ValueError("independent auth checkpoint required")
        self.guard=guard
        if create is True:
            if list(self.root.iterdir()) or credential is None or digest(bytes(credential))!=credential_sha256:
                raise ValueError("explicit empty enrollment bootstrap")
            OwnerCeremony(verifier,credential,clock=verifier.clock)
            fd=os.open(self.path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600);os.close(fd)
            with self.connection(check=False) as db:
                db.executescript("CREATE TABLE config(scope BLOB NOT NULL,credential BLOB NOT NULL);"
                                 "CREATE TABLE state(id INTEGER PRIMARY KEY CHECK(id=1),counter INTEGER NOT NULL,revision INTEGER NOT NULL,revoked INTEGER NOT NULL,highwater INTEGER NOT NULL,grant BLOB);"
                                 "CREATE TABLE anchor(id INTEGER PRIMARY KEY CHECK(id=1),receipt BLOB NOT NULL);"
                                 "CREATE TABLE pending(handle TEXT PRIMARY KEY,token TEXT NOT NULL,intent TEXT NOT NULL,challenge BLOB NOT NULL,expires INTEGER NOT NULL,revision INTEGER NOT NULL);")
                db.execute("BEGIN IMMEDIATE")
                db.execute("INSERT INTO config VALUES(?,?)",(canonical(self.scope),bytes(credential)))
                db.execute("INSERT INTO state VALUES(1,0,1,0,0,NULL)")
                initial=self.guard.advance(None,self.material(db))
                db.execute("INSERT INTO anchor VALUES(1,?)",(initial,))
                db.execute("COMMIT")
            self.sync()
        elif credential is not None or create is not False:raise ValueError("no implicit credential enrollment")
        with self.connection() as db:self.local_receipt(db)
        s=self.path.lstat();self.db_identity=(s.st_dev,s.st_ino)
    def sync(self):
        d=os.open(self.root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        try:os.fsync(d)
        finally:os.close(d)
    def check(self):
        s=self.root.lstat()
        if (s.st_dev,s.st_ino)!=self.identity or not stat.S_ISDIR(s.st_mode) or s.st_uid!=os.geteuid() or stat.S_IMODE(s.st_mode)!=0o700:raise ValueError("credential directory replaced")
        s=self.path.lstat()
        if (not stat.S_ISREG(s.st_mode) or s.st_uid!=os.geteuid() or stat.S_IMODE(s.st_mode)!=0o600 or s.st_nlink!=1
                or (self.db_identity is not None and (s.st_dev,s.st_ino)!=self.db_identity)):
            raise ValueError("credential database boundary")
    @contextmanager
    def connection(self,check=True):
        self.check()
        db=sqlite3.connect(self.path.as_uri()+"?mode=rw",uri=True,timeout=2,isolation_level=None)
        try:
            db.execute("PRAGMA journal_mode=DELETE");db.execute("PRAGMA synchronous=FULL")
            if check:
                rows=db.execute("SELECT scope,credential FROM config").fetchall()
                if len(rows)!=1 or rows[0][0]!=canonical(self.scope) or digest(rows[0][1])!=self.scope["credential_sha256"]:
                    raise ValueError("pinned credential mismatch")
            yield db
        finally:db.close()
    def state(self,db):
        rows=db.execute("SELECT counter,revision,revoked,highwater,grant FROM state WHERE id=1").fetchall()
        if len(rows)!=1:raise ValueError("credential state missing")
        count,rev,revoked,high,grant=rows[0]
        if any(type(x) is not int for x in (count,rev,revoked,high)) or not 0<=count<=2**32-1 or not 0<=high<=2**53-1 or (rev,revoked) not in ((1,0),(2,1)):
            raise ValueError("credential state invalid")
        if revoked:
            body=verify(DOMAIN,grant,self.owner_public)
            if body!={"version":1,"action":"REVOKE","scope":self.scope_hash,"expected_revision":1,"issued_at":body.get("issued_at")} or type(body["issued_at"]) is not int or not 0<=body["issued_at"]<=high:
                raise ValueError("revocation grant integrity")
        elif grant is not None:raise ValueError("unexpected revocation grant")
        return count,rev,revoked,high
    def material(self,db):
        count,rev,revoked,high=self.state(db)
        grant=db.execute("SELECT grant FROM state WHERE id=1").fetchone()[0]
        rows=db.execute("SELECT handle,token,intent,challenge,expires,revision FROM pending ORDER BY handle").fetchall()
        pending=[dict(zip(("handle","token","intent","challenge","expires","revision"),(h,t,i,c.hex(),e,r))) for h,t,i,c,e,r in rows]
        return validate_state({"scope":self.scope_hash,"counter":count,"revision":rev,"revoked":revoked,"highwater":high,
            "grant":None if grant is None else grant.hex(),"pending":pending},self.scope_hash,self.owner_public)
    def local_receipt(self,db):
        rows=db.execute("SELECT receipt FROM anchor WHERE id=1").fetchall()
        if len(rows)!=1:raise ValueError("local auth checkpoint missing")
        raw=rows[0][0]
        if self.guard.receipt(raw)["state"]!=self.material(db):raise ValueError("local auth checkpoint integrity")
        return raw
    def start(self,db):
        db.execute("BEGIN IMMEDIATE")
        raw=self.local_receipt(db)
        if self.guard.latest()!=raw:raise ValueError("authentication rollback or incomplete commit; explicit recovery required")
        return raw
    def commit(self,db,prior,*,before_authority=None,after_authority=None,before_local=None,after_local=None):
        state=self.material(db)
        if self.guard.receipt(prior)["state"]!=state:
            if before_authority:before_authority()
            raw=self.guard.advance(prior,state)
            if after_authority:after_authority()
            db.execute("UPDATE anchor SET receipt=? WHERE id=1",(raw,))
        else:
            raw=prior
            if self.guard.latest()!=raw:raise ValueError("authority changed")
        if before_local:before_local()
        db.execute("COMMIT");self.sync()
        if after_local:after_local()
        if self.local_receipt(db)!=raw or self.guard.latest()!=raw:
            raise ValueError("authentication checkpoint readback")
        return raw
    def recover(self):
        """Explicit restore of the latest signed state, never re-anchor old data.

        Existing locally signed predecessor required; missing/corrupt database
        requires a separately authorized recovery procedure. Sessions must be
        discarded by the caller before resuming service.
        """
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            prior=self.local_receipt(db)
            latest=self.guard.latest()
            old,new=self.guard.receipt(prior),self.guard.receipt(latest)
            if old["sequence"]>new["sequence"] or (old["sequence"]==new["sequence"] and prior!=latest):
                raise ValueError("authority rollback or fork")
            if int(self.verifier.clock())<new["state"]["highwater"]:raise ValueError("recovery clock rollback")
            if latest!=prior:
                from phase7_auth_anchor import transition
                transition(old["state"],new["state"])
                m=new["state"]
                db.execute("UPDATE state SET counter=?,revision=?,revoked=?,highwater=?,grant=? WHERE id=1",
                           (m["counter"],m["revision"],m["revoked"],m["highwater"],None if m["grant"] is None else bytes.fromhex(m["grant"])))
                db.execute("DELETE FROM pending")
                for r in m["pending"]:
                    db.execute("INSERT INTO pending VALUES(?,?,?,?,?,?)",(r["handle"],r["token"],r["intent"],bytes.fromhex(r["challenge"]),r["expires"],r["revision"]))
                db.execute("UPDATE anchor SET receipt=? WHERE id=1",(latest,))
            if self.local_receipt(db)!=latest or self.guard.latest()!=latest:raise ValueError("recovery verification")
            db.execute("COMMIT");self.sync()
            if self.local_receipt(db)!=latest or self.guard.latest()!=latest:raise ValueError("recovery readback")
            return new["sequence"]
    def credential(self,db):
        raw=db.execute("SELECT credential FROM config").fetchone()[0]
        if digest(raw)!=self.scope["credential_sha256"]:raise ValueError("credential mismatch")
        return AttestedCredentialData(raw)
    def now(self,db,*,active=True):
        n=int(self.verifier.clock());count,rev,revoked,high=self.state(db)
        if not 0<=n<=2**53-1 or n<high:raise ValueError("durable auth clock rollback")
        if active and revoked:raise ValueError("owner credential revoked")
        db.execute("UPDATE state SET highwater=? WHERE id=1",(n,))
        db.execute("DELETE FROM pending WHERE expires<=?",(n,))
        return n,count,rev,revoked
    @contextmanager
    def authorize(self,revision):
        """Hold a transaction through protected dispatch, linearize revocation."""
        with self.connection() as db:
            prior=self.start(db)
            now,_,rev,_=self.now(db)
            if rev!=revision:raise ValueError("revoked credential revision")
            yield now
            self.commit(db,prior)
    def snapshot(self):
        with self.connection() as db:
            self.start(db)
            return self.state(db)
    def revoke(self,grant):
        body=verify(DOMAIN,grant,self.owner_public)
        if (set(body)!={"version","action","scope","expected_revision","issued_at"} or type(body["version"]) is not int
                or body["version"]!=1 or body["action"]!="REVOKE" or body["scope"]!=self.scope_hash
                or type(body["expected_revision"]) is not int or body["expected_revision"]!=1 or type(body["issued_at"]) is not int):
            raise ValueError("invalid owner revocation grant")
        with self.connection() as db:
            prior=self.start(db)
            n,count,rev,revoked=self.now(db,active=False)
            if revoked or rev!=body["expected_revision"] or not 0<=n-body["issued_at"]<=60:
                raise ValueError("revocation CAS or expiry")
            db.execute("UPDATE state SET revision=2,revoked=1,grant=? WHERE id=1",(grant,))
            db.execute("DELETE FROM pending")
            self.commit(db,prior)
            if self.state(db)[:3]!=(count,2,1):raise ValueError("revocation readback")

def revoke_grant(private,state,now):
    """Synthetic owner authority helper, not an HTTP route."""
    return signed(DOMAIN,{"version":1,"action":"REVOKE","scope":state.scope_hash,
                         "expected_revision":1,"issued_at":now},private)

class DurableCeremony:
    def __init__(self,state):
        if type(state) is not CredentialState:raise ValueError("durable credential state required")
        self.state,self.verifier=state,state.verifier
    def begin(self,headers,intent):
        token=self.verifier.verify(headers)
        if not isinstance(intent,str) or HEX.fullmatch(intent) is None:raise ValueError("session intent")
        with self.state.connection() as db:
            prior=self.state.start(db)
            now,_,rev,_=self.state.now(db)
            if db.execute("SELECT count(*) FROM pending").fetchone()[0]>=MAX_PENDING or now>=token.expires_at:
                raise ValueError("challenge capacity or expiry")
            c=OwnerCeremony(self.verifier,self.state.credential(db),clock=self.verifier.clock)
            challenge=secrets.token_bytes(32)
            options,_=c.server.authenticate_begin([c.credential],user_verification=UserVerificationRequirement.REQUIRED,challenge=challenge)
            handle=secrets.token_hex(32)
            db.execute("INSERT INTO pending VALUES(?,?,?,?,?,?)",(handle,token.token_sha256,intent,challenge,min(now+60,token.expires_at),rev))
            self.state.commit(db,prior)
            return handle,options
    def finish(self,headers,handle,intent,response,*,before_counter=None,after_counter=None,before_authority=None,after_authority=None,before_local=None,after_local=None):
        if not isinstance(handle,str) or HEX.fullmatch(handle) is None:raise ValueError("challenge handle")
        # First persist consumption, even if subsequent signature/identity
        # verification fails or the worker dies before committing the counter.
        with self.state.connection() as db:
            prior=self.state.start(db)
            self.state.now(db)
            row=db.execute("SELECT token,intent,challenge,expires,revision FROM pending WHERE handle=?",(handle,)).fetchone()
            db.execute("DELETE FROM pending WHERE handle=?",(handle,))
            self.state.commit(db,prior)
        if row is None:raise ValueError("challenge expired or consumed")
        token=self.verifier.verify(headers)
        if row[:2]!=(token.token_sha256,intent):raise ValueError("token or intent changed")
        with self.state.connection() as db:
            prior=self.state.start(db)
            now,count,rev,_=self.state.now(db)
            if row[4]!=rev or not now<min(row[3],token.expires_at):raise ValueError("challenge revision or expiry")
            c=OwnerCeremony(self.verifier,self.state.credential(db),clock=self.verifier.clock)
            _,state=c.server.authenticate_begin([c.credential],user_verification=UserVerificationRequirement.REQUIRED,challenge=row[2])
            counter=c.verify_assertion(state,response,count)
            db.execute("UPDATE state SET counter=? WHERE id=1",(counter,))
            if before_counter:before_counter()
            self.state.commit(db,prior,before_authority=before_authority,after_authority=after_authority,before_local=before_local,after_local=after_local)
            if after_counter:after_counter()
            if self.state.state(db)[:3]!=(counter,rev,0):raise ValueError("credential counter readback")
            return {"mode":"SYNTHETIC_ONLY","owner":token.subject,"token_sha256":token.token_sha256,
                    "intent":intent,"verified_at":now,"expires_at":min(now+300,token.expires_at),"revision":rev,"jti":handle}
