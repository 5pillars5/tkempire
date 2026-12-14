"""Cloudflare owner-only identity contract. Synthetic fixtures only.

A real verifier and an independently validated MFA-policy attestation are required.
This code does not implement or claim production JWT/MFA verification.
"""
from dataclasses import dataclass
import hmac
import re
from ingress import VerifiedIngress
from vault import AUDIENCE

@dataclass(frozen=True)
class VerifiedAccessToken:
    issuer: str
    audience: tuple
    subject: str
    email: str
    issued_at: int
    expires_at: int
    token_type: str
    token_sha256: str

@dataclass(frozen=True)
class PolicyEvidence:
    application_audience: str
    owner_subject: str
    owner_email: str
    policy_digest: str
    token_sha256: str
    checked_at: int
    expires_at: int
    independent_mfa_verified: bool
    owner_only_verified: bool
    no_bypass_verified: bool
    origin_isolated_verified: bool

def digest_valid(x):
    return isinstance(x,str) and re.fullmatch(r"[0-9a-f]{64}",x) is not None

class OwnerAdapter:
    """Only a trusted server adapter may create typed evidence; not HTTP input.

    MFA evidence MUST be bound to this token and independently validated; a
    normal Access JWT or configured email alone must never create it.
    """
    def __init__(self,*,issuer,audience,owner_subject,owner_email,policy_digest,gateway_issuer):
        if not isinstance(issuer,str) or not re.fullmatch(r"https://[a-z0-9-]+\.cloudflareaccess\.com",issuer):
            raise ValueError("exact Cloudflare issuer required")
        if not all(isinstance(v,str) and v for v in (audience,owner_subject,owner_email,gateway_issuer)) or not digest_valid(policy_digest):
            raise ValueError("owner and pinned policy required")
        self.issuer,self.audience,self.owner,self.email,self.policy_digest,self.gateway_issuer=issuer,audience,owner_subject,owner_email,policy_digest,gateway_issuer
    def qualify(self,token,policy,now):
        if type(now) is not int or type(token) is not VerifiedAccessToken or type(policy) is not PolicyEvidence:
            raise ValueError("verified token and policy evidence required")
        if (token.issuer!=self.issuer or token.audience!=(self.audience,) or token.subject!=self.owner
                or token.email!=self.email or token.token_type!="app" or not digest_valid(token.token_sha256)):
            raise ValueError("identity mismatch")
        if any(type(v) is not int for v in (token.issued_at,token.expires_at,policy.checked_at,policy.expires_at)):
            raise ValueError("invalid times")
        if not token.issued_at<=now<token.expires_at or not now-300<=policy.checked_at<=now<policy.expires_at<=policy.checked_at+300:
            raise ValueError("expired token or policy proof")
        if (policy.application_audience!=self.audience or policy.owner_subject!=self.owner or policy.owner_email!=self.email
                or not digest_valid(policy.policy_digest) or not digest_valid(policy.token_sha256)
                or not hmac.compare_digest(policy.policy_digest,self.policy_digest)
                or not hmac.compare_digest(policy.token_sha256,token.token_sha256)):
            raise ValueError("unbound policy evidence")
        if any(v is not True for v in (policy.independent_mfa_verified,policy.owner_only_verified,policy.no_bypass_verified,policy.origin_isolated_verified)):
            raise ValueError("policy assurances incomplete")
        return VerifiedIngress(self.gateway_issuer,self.owner,AUDIENCE,min(token.expires_at,policy.expires_at,now+900),True)
