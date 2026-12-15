"""Fixed transient systemd test workload. No installation, keys or external I/O."""
import errno
import json
import mmap
import os
from pathlib import Path
import signal
import socket
import sys
import time

def require(ok,label):
    if not ok:raise AssertionError(label)
def counters(path):
    return {k:int(v) for k,v in (line.split() for line in path.read_text().splitlines())}
def denied(fn,label,allowed_errno=None):
    try:fn()
    except OSError as exc:
        if allowed_errno is not None:require(exc.errno in allowed_errno,(label,exc.errno))
        return
    raise AssertionError("unexpected permitted "+label)
def connect(address):
    with socket.create_connection((address,18444),timeout=2) as s:
        s.sendall(b"x");require(s.recv(1)==b"y","network positive readback")

def main():
    root=Path(sys.argv[1]);uid,gid,net=map(int,sys.argv[2:])
    require((os.geteuid(),os.getegid())==(uid,gid) and uid!=0,"nonroot identity")
    require(os.stat("/proc/self/ns/net").st_ino==net,"actual network namespace")
    status=dict(line.split(":",1) for line in Path("/proc/self/status").read_text().splitlines() if ":" in line)
    require(status["NoNewPrivs"].strip()=="1" and int(status["CapEff"],16)==0 and int(status["CapBnd"],16)==0,"privilege sandbox")
    own=root/"own"/"permitted";own.write_bytes(b"allowed");require(own.read_bytes()==b"allowed","permitted write")
    denied(lambda:(root/"other"/"visible").read_bytes(),"inaccessible role directory")
    require((root/"readonly").read_bytes()==b"baseline","readable baseline inside sandbox")
    denied(lambda:(root/"readonly").write_bytes(b"forbidden"),"read-only filesystem",{errno.EROFS})
    require(os.statvfs(root/"readonly").f_flag&os.ST_RDONLY,"actual read-only mount")
    require(not os.statvfs(root/"own").f_flag&os.ST_RDONLY,"actual writable exception mount")
    print("VAULT_EXPLICIT_READONLY_MOUNT_PASS",flush=True)
    denied(lambda:mmap.mmap(-1,4096,prot=mmap.PROT_READ|mmap.PROT_WRITE|mmap.PROT_EXEC),"writable executable mapping")
    connect("192.0.2.2");denied(lambda:connect("127.0.0.1"),"forbidden loopback endpoint")
    print("VAULT_SYSTEMD_SANDBOX_PASS nonroot=1 no_new_privs=1 capabilities=0 filesystem_denials=2 wx_denied=1 network_allow=1 network_deny=1",flush=True)

    line=next(x for x in Path("/proc/self/cgroup").read_text().splitlines() if x.startswith("0::"))
    cg=Path("/sys/fs/cgroup")/line[3:].lstrip("/")
    require(cg.is_dir() and cg.name.startswith("vlt9-"),"transient cgroup scope")
    quota,period=map(int,(cg/"cpu.max").read_text().split())
    require(quota*10==period,"10 percent CPU ceiling")
    require(int((cg/"memory.max").read_text())==128*1024**2,"memory max")
    require(int((cg/"memory.high").read_text())==96*1024**2,"memory high")
    require(int((cg/"memory.swap.max").read_text())==0,"memory swap ceiling")
    require(int((cg/"pids.max").read_text())==16,"task ceiling")

    cpu0=counters(cg/"cpu.stat");start=time.monotonic()
    n=1
    while time.monotonic()-start<3:n=(n*1664525+1013904223)&0xffffffff
    cpu1=counters(cg/"cpu.stat");require(cpu1["nr_throttled"]>cpu0["nr_throttled"] and cpu1["throttled_usec"]>cpu0["throttled_usec"],"actual CPU throttling")
    print("VAULT_CGROUP_CPU_PASS "+json.dumps({"quota_us":quota,"period_us":period,"throttled_periods_delta":cpu1["nr_throttled"]-cpu0["nr_throttled"],"throttled_usec_delta":cpu1["throttled_usec"]-cpu0["throttled_usec"]}),flush=True)

    p0=counters(cg/"pids.events")["max"];children=[];rejected=False
    try:
        for _ in range(24):
            try:p=os.fork()
            except OSError as exc:
                require(exc.errno==errno.EAGAIN,"fork error");rejected=True;break
            if p==0:time.sleep(25);os._exit(0)
            children.append(p)
        p1=counters(cg/"pids.events")["max"]
        require(rejected and p1>p0 and int((cg/"pids.current").read_text())<=16,"actual process limit")
        print("VAULT_CGROUP_PIDS_PASS "+json.dumps({"children":len(children),"max":16,"denials_delta":p1-p0}),flush=True)
    finally:
        for p in children:
            try:os.kill(p,signal.SIGKILL)
            except ProcessLookupError:pass
        for p in children:os.waitpid(p,0)

    # Linux MADV_POPULATE_WRITE (UAPI value 23, Linux >= 5.14) faults
    # anonymous writable pages in one syscall, rather than repeated userspace
    # faults that can stall on memory.high before reaching memory.max.
    advice=getattr(mmap,"MADV_POPULATE_WRITE",23)
    flags=mmap.MAP_PRIVATE|mmap.MAP_ANONYMOUS
    prot=mmap.PROT_READ|mmap.PROT_WRITE
    with mmap.mmap(-1,4*1024**2,flags=flags,prot=prot) as baseline:
        baseline.madvise(advice)
        baseline[0]=1
        require(baseline[0]==1,"positive writable memory baseline")
    events=cg/"memory.events.local"
    m0=counters(events)
    print("VAULT_MEMORY_PROBE_BEGIN "+json.dumps({"requested_bytes":192*1024**2,"memory_high_bytes":96*1024**2,"memory_max_bytes":128*1024**2,"current_bytes":int((cg/"memory.current").read_text()),"events":m0,"method":"MADV_POPULATE_WRITE"}),flush=True)
    p=os.fork()
    if p==0:
        try:
            with mmap.mmap(-1,192*1024**2,flags=flags,prot=prot) as pressure:
                pressure.madvise(advice)
                # A successful allocation exceeding the hard limit is failure.
                pressure[0]=1
                os._exit(12)
        except (OSError,MemoryError) as exc:
            print("VAULT_MEMORY_CHILD_ERROR "+repr(exc),flush=True)
            os._exit(13)
    start=time.monotonic();last=start;exitstatus=None
    while exitstatus is None:
        got,status=os.waitpid(p,os.WNOHANG)
        if got==p:
            exitstatus=status
            break
        now=time.monotonic()
        if now-last>=5:
            print("VAULT_MEMORY_PROGRESS "+json.dumps({"elapsed_s":round(now-start,2),"current_bytes":int((cg/"memory.current").read_text()),"events":counters(events)}),flush=True)
            last=now
        if now-start>=150:
            print("VAULT_MEMORY_PROBE_TIMEOUT "+json.dumps({"current_bytes":int((cg/"memory.current").read_text()),"events":counters(events)}),flush=True)
            try:os.kill(p,signal.SIGKILL)
            except ProcessLookupError:pass
            os.waitpid(p,0)
            raise AssertionError("memory probe timeout; manual cleanup is not OOM evidence")
        time.sleep(0.25)
    m1=counters(events)
    delta={k:m1[k]-m0[k] for k in ("high","max","oom","oom_kill")}
    print("VAULT_MEMORY_PROBE_RESULT "+json.dumps({"wait_status":exitstatus,"elapsed_s":round(time.monotonic()-start,2),"events_delta":delta}),flush=True)
    require(os.WIFSIGNALED(exitstatus) and os.WTERMSIG(exitstatus)==signal.SIGKILL and delta["oom_kill"]>0 and delta["oom"]>0 and delta["max"]>0,"actual cgroup memory enforcement")
    print("VAULT_CGROUP_MEMORY_PASS "+json.dumps({"max_bytes":128*1024**2,"oom_kill_delta":delta["oom_kill"],"oom_delta":delta["oom"],"max_events_delta":delta["max"],"high_events_delta":delta["high"]}),flush=True)
    print("VAULT_SANDBOX_CGROUP_PASS",flush=True)
if __name__=="__main__":main()
