#!/usr/bin/env python3
"""Known answers for conduct fact policies and fact events, computed with Python hashlib, hmac and json alone.

A policy commitment is SHA-256 of the canonical UTF-8 JSON array ["orynq:conduct:fact-policy:v1", policy]: object keys in
ascending order, ages as decimal strings, action types and the facts of each in ascending UTF-16 code unit order.
A keyed digest is HMAC-SHA-256, under the host's 32-byte key, of the lowercase hex SHA-256 of the canonical JSON array
[domain, payload]. Run from the repository root:
python3 -I packages/conduct/tests/fixtures/fact-policy-vectors.py > packages/conduct/tests/fixtures/fact-policy-vectors.json
"""
import hashlib
import hmac
import json
import sys

POLICY = "orynq:conduct:fact-policy:v1"
MANDATE = "ab" * 32
KEY = bytes(range(32))
ACTION_V1 = b"orynq:conduct:guard:action:v1|"


def canonical(value) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def digest(domain: str, payload) -> str:
    return hashlib.sha256(canonical([domain, payload]).encode("utf-8")).hexdigest()


def mac(domain: str, payload) -> str:
    return hmac.new(KEY, digest(domain, payload).encode("ascii"), hashlib.sha256).hexdigest()


def utf16(text: str) -> bytes:
    return text.encode("utf-16-be")


def ordered(policy):
    actions = [
        {**action, "facts": sorted(action["facts"], key=lambda fact: utf16(fact["name"]))}
        for action in sorted(policy["actions"], key=lambda action: utf16(action["actionType"]))
    ]
    return {**policy, "actions": actions}


def fact(name, source, comparison, age, blocks):
    return {"name": name, "source": source, "comparison": comparison, "maxAgeSeconds": age, "unknownBlocks": blocks}


def cbor_text(text: str) -> bytes:
    raw = text.encode("utf-8")
    assert len(raw) < 24
    return bytes([0x60 + len(raw)]) + raw


POLICIES = {
    "one fact": [{"actionType": "send-document", "facts": [fact("recipient", "account", "text", "60", True)]}],
    "every comparison and the age bounds": [{"actionType": "send-document", "facts": [
        fact("recipient", "account", "text", "0", True),
        fact("documentDate", "document", "date", "60", True),
        fact("pages", "document", "integer", "3600", False),
        fact("contentDigest", "document", "digest", "18446744073709551615", True),
    ]}],
    "action types and facts given out of order": [
        {"actionType": "send-document", "facts": [fact("b", "s", "text", "1", True), fact("a", "s", "text", "1", True)]},
        {"actionType": "pay-invoice", "facts": [fact("amount", "invoice", "integer", "60", True)]},
    ],
    "escapes, and names whose UTF-16 and code point orders differ": [{"actionType": "\u201csend\u201d\n", "facts": [
        fact("\uff5e", "a\"b\\c", "text", "1", True),
        fact("\U0001f600", "tab\there", "text", "1", False),
        fact("Ren\u00e9", "\u2028\u007f\u0001", "text", "1", True),
        fact("Rene\u0301", "s", "text", "1", True),
    ]}],
}

action = (bytes([0xA3, 0x00]) + cbor_text("egress") + b"\x01" + cbor_text("mail.example")
          + b"\x02" + b"\x19" + (7200).to_bytes(2, "big"))
policies = []
for name, actions in POLICIES.items():
    policy = {"mandateCommitment": MANDATE, "actions": actions}
    policies.append({"name": name, "policy": policy, "canonical": canonical([POLICY, ordered(policy)]),
                     "commitment": digest(POLICY, ordered(policy))})

json.dump({
    "policies": policies,
    "event": {
        "keyHex": KEY.hex(),
        "recordMac": mac("orynq:conduct:fact-record:v1", "case-7"),
        "actionMac": mac("orynq:conduct:fact-action:v1", hashlib.sha256(ACTION_V1 + action).hexdigest()),
        "values": [
            {"name": name, "comparison": comparison, "value": value,
             "mac": mac("orynq:conduct:fact-value:v1", [name, comparison, value])}
            for name, comparison, value in [
                ("contentDigest", "digest", "cd" * 32),
                ("documentDate", "date", "2026-12-01"),
                ("pages", "integer", "12"),
                ("recipient", "text", "Ren\u00e9 <rene@client.example>"),
            ]
        ],
    },
}, sys.stdout, indent=1)
sys.stdout.write("\n")
