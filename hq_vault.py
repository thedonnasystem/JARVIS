"""Built-in encrypted credential vault for Jarvis.

Used when Bitwarden Secrets Manager is not configured. It exposes the same small
client surface bot.py and hq_hands already call on the Bitwarden SDK:

    client.secrets().create(org_id, name, value, note, project_ids).data.id
    client.secrets().get(secret_id).data.value

so nothing else changes. Values are sealed with AES-256-GCM under VAULT_KEY (a
Railway variable, never in the database); the database only ever holds
ciphertext. The secret id is bound in as associated data, so a sealed value
cannot be moved to another id. Ids start with "lv:" so they never collide with
Bitwarden ids.
"""
from __future__ import annotations

import base64
import os
import secrets as _rand
from types import SimpleNamespace
from typing import Callable

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

PREFIX = "lv:"
_VERSION = b"v1"


class VaultError(RuntimeError):
    pass


def parse_key(raw: str | None) -> bytes | None:
    """VAULT_KEY is 32 random bytes, base64 (url-safe or standard). Anything else is refused."""
    if not raw:
        return None
    s = raw.strip()
    for dec in (base64.urlsafe_b64decode, base64.b64decode):
        try:
            k = dec(s + "=" * (-len(s) % 4))
        except Exception:
            continue
        if len(k) == 32:
            return k
    raise VaultError("VAULT_KEY must be 32 random bytes in base64 (generate with: python -c \"import os,base64;print(base64.urlsafe_b64encode(os.urandom(32)).decode())\")")


def key_from_file(path: str) -> bytes:
    """Read the vault key from `path`, creating it (owner-only, 0600) on first use. Used when VAULT_KEY is not set:
    the key sits on the service's private volume, the ciphertext in the database, so neither alone opens a value."""
    if os.path.exists(path):
        with open(path, "r", encoding="ascii") as f:
            k = parse_key(f.read())
        if k is None:
            raise VaultError("vault key file is empty")
        return k
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="ascii") as f:
        f.write(new_key())
    return key_from_file(path)


def new_key() -> str:
    return base64.urlsafe_b64encode(os.urandom(32)).decode()


def seal(key: bytes, sid: str, value: str) -> str:
    nonce = os.urandom(12)
    ct = AESGCM(key).encrypt(nonce, value.encode("utf-8"), _VERSION + sid.encode())
    return _VERSION.decode() + "." + base64.b64encode(nonce + ct).decode()


def unseal(key: bytes, sid: str, blob: str) -> str:
    ver, _, body = blob.partition(".")
    if ver != _VERSION.decode():
        raise VaultError("unknown vault entry format")
    raw = base64.b64decode(body)
    try:
        return AESGCM(key).decrypt(raw[:12], raw[12:], _VERSION + sid.encode()).decode("utf-8")
    except Exception:
        raise VaultError("vault entry could not be opened (wrong VAULT_KEY or tampered entry)") from None


class _Secrets:
    def __init__(self, vault: "LocalVault"):
        self._v = vault

    def create(self, org_id, name, value, note="", project_ids=None):
        if not name or value is None or str(value) == "":
            raise VaultError("a name and a value are required")
        sid = PREFIX + _rand.token_hex(12)
        self._v.put(sid, str(name)[:200], seal(self._v.key, sid, str(value)))
        return SimpleNamespace(data=SimpleNamespace(id=sid))

    def get(self, sid):
        sid = str(sid)
        if not sid.startswith(PREFIX):
            raise VaultError("not a built-in vault id")
        blob = self._v.load(sid)
        if blob is None:
            raise VaultError("no such vault entry")
        return SimpleNamespace(data=SimpleNamespace(id=sid, value=unseal(self._v.key, sid, blob)))


class LocalVault:
    """put(sid, name, blob) and load(sid) -> blob|None are the storage; they only ever see ciphertext."""

    def __init__(self, key: bytes, put: Callable[[str, str, str], None], load: Callable[[str], str | None]):
        if not isinstance(key, bytes) or len(key) != 32:
            raise VaultError("vault key must be 32 bytes")
        self.key, self.put, self.load = key, put, load

    def secrets(self) -> _Secrets:
        return _Secrets(self)

    def __repr__(self) -> str:  # never show the key
        return "LocalVault(<sealed>)"


class Router:
    """One client over both vaults: new secrets go to `primary` (Bitwarden when set up, else built-in);
    built-in ids (lv:...) always open from the built-in vault."""

    def __init__(self, primary, local):
        self.primary, self.local = primary, local

    def secrets(self):
        r = self

        class _S:
            def create(self, *a, **k):
                if r.primary is None:
                    raise VaultError("the vault is not configured")
                return r.primary.secrets().create(*a, **k)

            def get(self, sid):
                c = r.local if str(sid).startswith(PREFIX) else r.primary
                if c is None:
                    raise VaultError("the vault holding this entry is not configured")
                return c.secrets().get(sid)

        return _S()
