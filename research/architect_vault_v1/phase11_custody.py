"""Phase 11 synthetic role-separated recovery policy; no live service or keys.

The authority may sign arbitrary proposals. The independent anchor validates
public history, current signed external pin, actual live JWT and Phase 10
credential transitions before signing. No private key is needed for replay.
"""
from pathlib import Path

from phase10_recovery import (ANCHOR, EVENT, MAX_RECORDS, MODE, RecoveryJournal,
                              Store, integer, keys, require, scope_for)
from phase7_witness import kid, signed, verify
from private_spool import ZERO, canonical, digest, sha

ROLES=("authority","admin","recovery","anchor","pin")
PIN_PROOF=b"vault-phase11-external-pin-proof-v1\x00"


class PublicOnly:
    def __init__(self,key):self.key=key
    def public_key(self):return self.key


class PublicReplay(RecoveryJournal):
    """Reuse exact Phase 10 transition and signed-history verification."""
    def __init__(self,verifier,public):
        require(type(public) is dict and set(public)==set(ROLES),"five role keys")
        require(len({kid(k) for k in public.values()})==5,"distinct role keys")
        self.verifier=verifier;self.public=dict(public)
        self.admin=public["admin"];self.recovery=public["recovery"]
        self.authority=PublicOnly(public["authority"])
        self.anchor_key=PublicOnly(public["anchor"])
        # Bind fifth public key into the native Phase 10 epoch/scope.
        self.epoch="phase11-"+kid(public["pin"])[:48]
        self.scope=scope_for(verifier,self.epoch,self.admin,self.recovery,
                             self.authority.public_key(),self.anchor_key.public_key())

    def pin_record(self,record):
        keys(record,"version mode scope sequence pin")
        n=integer(record["sequence"],0,MAX_RECORDS);p=sha(record["pin"])
        require(type(record["version"]) is int and record["version"]==1
                and record["mode"]==MODE and record["scope"]==self.scope
                and ((n==0)==(p==ZERO)),"external pin proof scope")
        return record

    def proof(self,raw):
        return self.pin_record(verify(PIN_PROOF,raw,self.public["pin"]))

    def current(self,rows,proof):
        record=self.proof(proof);state,pin=self.audit(rows)
        require(record["sequence"]==len(rows) and record["pin"]==pin,
                "external pin/history disagreement: HOLD")
        return state,pin,len(rows)

    def validate_proposal(self,rows,proof,raw,headers):
        state,pin,n=self.current(rows,proof)
        require(n<MAX_RECORDS,"anchor capacity")
        b=verify(EVENT,raw,self.public["authority"])
        keys(b,"version scope seq previous at event")
        now=self.now();at=integer(b["at"],max(0,now-10),now)
        require(type(b["version"]) is int and b["version"]==1
                and b["scope"]==self.scope and b["previous"]==pin
                and integer(b["seq"],1,MAX_RECORDS)==n+1,"proposal binding")
        e=b["event"];require(type(e) is dict,"event schema")
        kind=e.get("type")
        if kind in ("BEGIN_AUTH","BEGIN_REPLACE","AUTH","REPLACE"):
            # Unlike historical replay, this independent live decision validates
            # the actual gateway assertion, not an authority-supplied hash.
            token=self.verifier.verify(headers)
            require(e.get("token")==token.token_sha256 and now<token.expires_at,
                    "independent gateway token binding")
            if kind.startswith("BEGIN_"):
                require(type(e.get("expires")) is int and e["expires"]<=token.expires_at,
                        "challenge exceeds token lifetime")
        else:require(headers==[],"unexpected gateway headers")
        self.apply(state,e,pin,now)
        self.apply(state,e,pin,at)  # replay must also accept exact signed time
        return b


def prove_pin(policy,record,key):
    require(kid(key.public_key())==kid(policy.public["pin"]),"pin signer role")
    return signed(PIN_PROOF,policy.pin_record(record),key)


def propose(policy,proof,event,key):
    require(kid(key.public_key())==kid(policy.public["authority"]),"authority signer role")
    p=policy.proof(proof)
    return signed(EVENT,{"version":1,"scope":policy.scope,"seq":p["sequence"]+1,
                         "previous":p["pin"],"at":policy.now(),"event":event},key)


class IndependentAnchor:
    def __init__(self,store,policy,key):
        require(store.scope==policy.scope and kid(key.public_key())==kid(policy.public["anchor"]),
                "anchor signer role")
        self.store=store;self.policy=policy;self.key=key

    def append(self,proof,raw,headers):
        with self.store.connect() as db:
            db.execute("BEGIN IMMEDIATE");rows=self.store.rows(db)
            b=self.policy.validate_proposal(rows,proof,raw,headers)
            anchor=signed(ANCHOR,{"version":1,"scope":self.policy.scope,"seq":b["seq"],
                                  "previous":b["previous"],"receipt":digest(raw),
                                  "at":b["at"]},self.key)
            row=(b["seq"],raw,anchor)
            self.policy.audit([*rows,row])
            db.execute("INSERT INTO records VALUES(?,?,?)",row);db.execute("COMMIT")
            readback=self.store.rows(db)
            require(readback==[*rows,row],"anchor readback")
            self.policy.audit(readback)
        return anchor

    def history(self,proof):
        with self.store.connect() as db:
            db.execute("BEGIN")
            rows=self.store.rows(db);self.policy.current(rows,proof)
            return rows


def sync_replica(store,policy,rows,proof,*,recovery=False):
    """A local mirror is never authority; read current independent proof."""
    state,pin,n=policy.current(rows,proof)
    require(n>0 and state is not None,"empty history")
    with store.connect() as db:
        db.execute("BEGIN IMMEDIATE");local=store.rows(db)
        if recovery:
            last=verify(EVENT,rows[-1][1],policy.public["authority"])["event"]
            require(not local and last["type"]=="RECOVER"
                    and last["destination"]==digest(str(store.root).encode()),
                    "fresh scratch and destination-bound recovery required")
        else:
            require(local==rows[:len(local)],"local divergence: HOLD")
            require(local or rows[0][0]==1,"explicit genesis prefix")
        db.executemany("INSERT INTO records VALUES(?,?,?)",rows[len(local):])
        db.execute("COMMIT")
        require(store.rows(db)==rows,"replica readback")
    return {"pin":pin,"sequence":n,"state":state}
