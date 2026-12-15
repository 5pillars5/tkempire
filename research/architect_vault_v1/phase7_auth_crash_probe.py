"""Synthetic SIGKILL worker; not an installed service."""
import json
import os
from pathlib import Path
import signal
import sys
from cryptography.hazmat.primitives.asymmetric import ed25519
from access_jwt import AccessJWTVerifier,KeyCache
from cloudflare_adapter import OwnerAdapter
from private_spool import canonical
from phase7_auth_anchor import AuthAuthority,AuthGuard
from phase7_credentials import CredentialState,DurableCeremony
from test_access_jwt import ISS,AUD,OWNER,EMAIL,POLICY

def main():
    if len(sys.argv)!=2:raise ValueError("fixture input")
    d=json.loads(Path(sys.argv[1]).read_bytes())
    root=Path(d["root"])
    clock=lambda:d["clock"]
    owner=ed25519.Ed25519PublicKey.from_public_bytes(bytes.fromhex(d["owner"]))
    key=ed25519.Ed25519PrivateKey.from_private_bytes(bytes.fromhex(d["authority"]))
    adapter=OwnerAdapter(issuer=ISS,audience=AUD,owner_subject=OWNER,owner_email=EMAIL,policy_digest=POLICY,gateway_issuer="fixture-gateway")
    verifier=AccessJWTVerifier(adapter=adapter,keys=KeyCache(ISS,lambda _:canonical(d["jwks"]),ttl=30,min_refresh=5),clock=clock)
    bounds=[root/"web",root/"repo"]
    auth=AuthAuthority(root/"auth-authority",forbidden_roots=bounds+[root/"credential"],scope=d["scope"],owner_public=owner,private=key)
    guard=AuthGuard(scope=d["scope"],owner_public=owner,public=key.public_key(),latest=auth.latest,advance=auth.advance,clock=clock)
    state=CredentialState(root/"credential",forbidden_roots=bounds,verifier=verifier,owner_public=owner,epoch=d["epoch"],credential_sha256=d["credential_sha"],guard=guard)
    def kill():os.kill(os.getpid(),signal.SIGKILL)
    if d["boundary"] not in ("before_authority","after_authority","before_local","after_local"):raise ValueError("fixture boundary")
    DurableCeremony(state).finish(d["headers"],d["handle"],d["intent"],d["response"],**{d["boundary"]:kill})
    raise RuntimeError("kill boundary not reached")

if __name__=="__main__":main()
