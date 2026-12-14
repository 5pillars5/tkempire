"""Synthetic per-request trusted adapter boundary, not an actual edge integration."""
from dataclasses import dataclass
from vault import Vault, AUDIENCE
from replay import DurableReplay

@dataclass(frozen=True)
class VerifiedIngress:
    issuer: str
    owner_subject: str
    audience: str
    expires_at: int
    mfa_verified: bool

class IngressBoundVault(Vault):
    """Only a trusted in-process transport adapter may populate vault.verified_ingress.

    Never derive it from arbitrary HTTP headers. A real JWT verifier, network
    isolation and MFA policy enforcement remain separate deployment gates.
    """
    def __init__(self,*,replay,**kwargs):
        if not isinstance(replay,DurableReplay):
            raise ValueError("durable replay guard required")
        super().__init__(replay=replay,**kwargs)
    def __call__(self,env,start):
        peer=env.get("vault.verified_ingress")
        now=int(self.clock())
        if (type(peer) is not VerifiedIngress or peer.issuer!=self.issuer
                or peer.owner_subject!=self.owner or peer.audience!=AUDIENCE
                or type(peer.expires_at) is not int or not now<peer.expires_at<=now+900
                or peer.mfa_verified is not True):
            return self.response(start,"403 Forbidden",b"Denied")
        return super().__call__(env,start)
