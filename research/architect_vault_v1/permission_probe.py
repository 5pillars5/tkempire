"""Ephemeral Linux CI permission probe, no account creation or service setup."""
import os
import pwd
from pathlib import Path
import subprocess
import sys
import tempfile

def main():
    if os.geteuid()!=0:
        raise SystemExit("fixture requires isolated root CI runner")
    identities=[pwd.getpwnam(x) for x in ("nobody","daemon","www-data")]
    writer,reader,outsider=identities
    if len({x.pw_uid for x in identities})!=3 or len({x.pw_gid for x in identities})!=3 or any(x.pw_uid==0 for x in identities):
        raise SystemExit("distinct non-root fixture identities required")
    with tempfile.TemporaryDirectory(prefix="vault-permission-fixture-") as tmp:
        root=Path(tmp);root.chmod(0o711)
        def directory(name,uid,gid,mode):
            p=root/name;p.mkdir();os.chown(p,uid,gid);p.chmod(mode);return p
        def file(parent,name,uid,gid,mode):
            p=parent/name;p.write_bytes(b"SYNTHETIC permission fixture");os.chown(p,uid,gid);p.chmod(mode);return p
        evidence=directory("evidence",writer.pw_uid,reader.pw_gid,0o2750)
        secret=directory("writer-key",writer.pw_uid,writer.pw_gid,0o700)
        anchor=directory("anchor",0,reader.pw_gid,0o750)
        backup=directory("backup-key",0,0,0o700)
        projection=file(evidence,"bundle",writer.pw_uid,reader.pw_gid,0o640)
        signing=file(secret,"key",writer.pw_uid,writer.pw_gid,0o600)
        checkpoint=file(anchor,"checkpoint",0,reader.pw_gid,0o640)
        recovery=file(backup,"key",0,0,0o600)
        checks=0
        def check(who,op,path,allowed):
            nonlocal checks
            code="""import os,sys
from pathlib import Path
assert os.geteuid()==int(sys.argv[1]) and os.geteuid()!=0 and os.getgroups()==[]
p=Path(sys.argv[3])
try:
    if sys.argv[2]=='read':p.read_bytes()
    elif sys.argv[2]=='write':
        with p.open('ab') as f:f.write(b'!')
    elif sys.argv[2]=='create':p.write_bytes(b'fixture')
    elif sys.argv[2]=='rename':p.rename(p.with_name('renamed'))
    else:raise RuntimeError('unexpected operation')
except PermissionError:sys.exit(13)
"""
            result=subprocess.run(["/usr/bin/python3","-I","-B","-c",code,str(who.pw_uid),op,str(path)],
                                  user=who.pw_uid,group=who.pw_gid,extra_groups=[],capture_output=True,timeout=5)
            expected=0 if allowed else 13
            if result.returncode!=expected:
                raise AssertionError((who.pw_name,op,path.name,expected,result.returncode,result.stderr.decode()))
            checks+=1
        check(writer,"read",projection,True)
        check(writer,"write",projection,True)
        check(writer,"create",evidence/"next",True)
        check(writer,"read",signing,True)
        check(writer,"read",checkpoint,False)
        check(writer,"write",checkpoint,False)
        check(writer,"create",anchor/"forged",False)
        check(writer,"read",recovery,False)
        check(reader,"read",projection,True)
        check(reader,"write",projection,False)
        check(reader,"create",evidence/"forged",False)
        check(reader,"rename",projection,False)
        check(reader,"read",checkpoint,True)
        check(reader,"write",checkpoint,False)
        check(reader,"read",signing,False)
        check(reader,"read",recovery,False)
        check(outsider,"read",projection,False)
        check(outsider,"read",checkpoint,False)
        check(outsider,"read",signing,False)
        check(outsider,"read",recovery,False)
        print("DISTINCT_UID_PERMISSION_FIXTURE_PASS checks="+str(checks)+" writer="+str(writer.pw_uid)+" reader="+str(reader.pw_uid)+" outsider="+str(outsider.pw_uid))
if __name__=="__main__":main()
