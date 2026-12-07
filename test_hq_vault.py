import sqlite3
import unittest
from types import SimpleNamespace

import hq_vault as V


def store():
    db = sqlite3.connect(":memory:")
    db.execute("CREATE TABLE vault_local (id TEXT PRIMARY KEY, name TEXT, blob TEXT)")
    put = lambda sid, name, blob: db.execute("INSERT INTO vault_local VALUES (?,?,?)", (sid, name, blob))
    def load(sid):
        r = db.execute("SELECT blob FROM vault_local WHERE id=?", (sid,)).fetchone()
        return r[0] if r else None
    return db, put, load


class LocalVaultTests(unittest.TestCase):
    def setUp(self):
        self.key = V.parse_key(V.new_key())
        self.db, put, load = store()
        self.v = V.LocalVault(self.key, put, load)

    def test_round_trip_and_db_holds_only_ciphertext(self):
        sid = self.v.secrets().create("local", "Stripe key", "sk_test_SECRETVALUE123", "note", None).data.id
        self.assertTrue(sid.startswith("lv:"))
        self.assertEqual(self.v.secrets().get(sid).data.value, "sk_test_SECRETVALUE123")
        dump = "\n".join(str(r) for r in self.db.execute("SELECT * FROM vault_local"))
        self.assertNotIn("SECRETVALUE", dump)

    def test_wrong_key_cannot_open(self):
        sid = self.v.secrets().create("local", "k", "value-1").data.id
        other = V.LocalVault(V.parse_key(V.new_key()), self.v.put, self.v.load)
        with self.assertRaises(V.VaultError):
            other.secrets().get(sid)

    def test_entry_cannot_be_moved_to_another_id(self):
        a = self.v.secrets().create("local", "a", "AAA").data.id
        b = self.v.secrets().create("local", "b", "BBB").data.id
        blob_a = self.v.load(a)
        self.db.execute("UPDATE vault_local SET blob=? WHERE id=?", (blob_a, b))
        with self.assertRaises(V.VaultError):
            self.v.secrets().get(b)

    def test_tampered_entry_refused(self):
        sid = self.v.secrets().create("local", "a", "AAA").data.id
        blob = self.v.load(sid)
        bad = blob[:-4] + ("AAAA" if blob[-4:] != "AAAA" else "BBBB")
        self.db.execute("UPDATE vault_local SET blob=? WHERE id=?", (bad, sid))
        with self.assertRaises(V.VaultError):
            self.v.secrets().get(sid)

    def test_empty_value_refused_and_unknown_id(self):
        with self.assertRaises(V.VaultError):
            self.v.secrets().create("local", "x", "")
        with self.assertRaises(V.VaultError):
            self.v.secrets().get("lv:nope")
        with self.assertRaises(V.VaultError):
            self.v.secrets().get("bitwarden-uuid")

    def test_repr_hides_key(self):
        self.assertNotIn(str(self.key), repr(self.v))


class KeyTests(unittest.TestCase):
    def test_parse(self):
        self.assertIsNone(V.parse_key(""))
        self.assertEqual(len(V.parse_key(V.new_key())), 32)
        with self.assertRaises(V.VaultError):
            V.parse_key("too-short")


class RouterTests(unittest.TestCase):
    def test_routes_builtin_ids_to_local_and_new_secrets_to_primary(self):
        db, put, load = store()
        local = V.LocalVault(V.parse_key(V.new_key()), put, load)
        old = local.secrets().create("local", "old", "OLD").data.id
        calls = []

        class BW:
            def secrets(self):
                return SimpleNamespace(
                    create=lambda *a: calls.append(("create", a)) or SimpleNamespace(data=SimpleNamespace(id="uuid-1")),
                    get=lambda sid: calls.append(("get", sid)) or SimpleNamespace(data=SimpleNamespace(value="BW")))

        r = V.Router(BW(), local)
        self.assertEqual(r.secrets().get(old).data.value, "OLD")
        self.assertEqual(r.secrets().create("org", "n", "v").data.id, "uuid-1")
        self.assertEqual(r.secrets().get("uuid-1").data.value, "BW")
        self.assertEqual([c[0] for c in calls], ["create", "get"])

    def test_unconfigured(self):
        with self.assertRaises(V.VaultError):
            V.Router(None, None).secrets().create("o", "n", "v")
        with self.assertRaises(V.VaultError):
            V.Router(None, None).secrets().get("lv:x")


if __name__ == "__main__":
    unittest.main()


class BotVaultTests(unittest.TestCase):
    """End to end through Jarvis's own credential tools, with the built-in vault on sqlite."""

    def test_store_get_list_through_jarvis_tools(self):
        import asyncio
        import os
        import tempfile
        from unittest import mock
        os.environ.setdefault("TELEGRAM_BOT_TOKEN", "test")
        os.environ.setdefault("ANTHROPIC_API_KEY", "sk-test")
        os.environ.setdefault("JARVIS_OWNER_ID", "1")
        import bot
        d = tempfile.mkdtemp()
        dbp = os.path.join(d, "t.db")
        with mock.patch.object(bot, "IS_POSTGRES", False), mock.patch.object(bot, "DB_PATH", dbp), \
                mock.patch.object(bot, "BW_ACCESS_TOKEN", None), mock.patch.object(bot, "BW_ORGANIZATION_ID", None), \
                mock.patch.object(bot, "VAULT_KEY", V.parse_key(V.new_key())), mock.patch.object(bot, "_local_vault", None), \
                mock.patch.object(bot, "remember", lambda **k: None):
            bot.init_vault_index()
            self.assertTrue(bot.vault_configured())
            red = []
            out = asyncio.run(bot.handle_operations_agent({"action": "store_credential", "name": "Resend key", "value": "re_TOPSECRET_42"}, None, 1, redact=red))
            self.assertIn("SUCCESS", out)
            self.assertIn("re_TOPSECRET_42", red)
            out = asyncio.run(bot.handle_operations_agent({"action": "get_credential", "name": "resend key"}, None, 1, redact=[]))
            self.assertIn("re_TOPSECRET_42", out)
            out = asyncio.run(bot.handle_operations_agent({"action": "list_credentials"}, None, 1, redact=[]))
            self.assertIn("Resend key", out)
            raw = open(dbp, "rb").read()
            self.assertNotIn(b"TOPSECRET", raw)


class KeyFileTests(unittest.TestCase):
    def test_created_once_private_and_stable(self):
        import os
        import stat
        import tempfile
        p = os.path.join(tempfile.mkdtemp(), "sub", ".jarvis_vault.key")
        k1 = V.key_from_file(p)
        self.assertEqual(len(k1), 32)
        self.assertEqual(stat.S_IMODE(os.stat(p).st_mode), 0o600)
        self.assertEqual(V.key_from_file(p), k1)
