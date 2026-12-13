import asyncio
import json
import unittest
from types import SimpleNamespace

import hq_hands
import hq_railway as R


class FakeVault:
    def __init__(self):
        self.items, self.index = {}, {}

    def store(self, name, value, note=""):
        sid = f"sid{len(self.items)}"
        self.items[sid] = value.reveal() if hasattr(value, "reveal") else str(value)
        self.index[name] = sid
        return sid

    def get(self, sid):
        return self.items[sid]


class RailwayTests(unittest.TestCase):
    def setUp(self):
        self.vault = FakeVault()
        self._old = hq_hands.VAULT
        hq_hands.VAULT = self.vault
        self.calls = []

        def http(url, headers, body, method):
            self.calls.append((url, headers, json.loads(body) if body else None, method))
            if url == R.API:
                q = json.loads(body)["query"]
                if "project(id" in q:
                    return 200, {"data": {"project": {"name": "shop-os-demos"}}} if headers["Authorization"] == "Bearer good" else {"errors": [{"message": "Not Authorized"}]}
                return 200, {"data": {"variableCollectionUpsert": True}}
            if url.endswith("/api/admin/launch"):
                return 200, {"ready": 3, "total": 4, "items": [{"label": "AI", "done": True, "how": ""}, {"label": "Email", "done": False, "how": "Railway: RESEND_API_KEY"}]}
            if url.endswith("/api/admin/office"):
                return 200, {"approvals_waiting": 2, "prospects": {"total": 5, "contacted": 2, "replied": 1, "won": 0}, "spent_today_cents": 37, "budget_cents": 500}
            if url.endswith("/api/admin/office/chat"):
                return 200, {"reply": "Got it."}
            if url.endswith("/api/admin/office/report/claim"):
                self.claims = getattr(self, "claims", 0) + 1
                return 200, {"first": self.claims == 1, "day": "2026-12-09", "text": "Waiting for your OK: 2.\nHealth: 1 problem(s): 2 video(s) failed today"}
            if "ws_donna_app_records" in url:
                return getattr(self, "table", 404), []
            return 404, {"error": "no"}
        R.configure(lambda name: self.vault.index.get(name), http)

    def tearDown(self):
        hq_hands.VAULT = self._old
        R.configure(None, None)

    def test_requests_carry_a_user_agent(self):
        R.save_token("good")
        self.assertTrue(all(c[1].get("User-Agent", "").startswith("Jarvis/") for c in self.calls), "Railway 403s Python-urllib")

    def test_bad_token_is_not_kept(self):
        with self.assertRaises(R.RailwayError):
            R.save_token("bad")
        self.assertNotIn(R.TOKEN_NAME, self.vault.index)

    def test_connect_bootstraps_internal_keys_once(self):
        self.assertEqual(R.save_token("good"), "shop-os-demos")
        made = R.bootstrap()
        self.assertEqual(set(made), {"DONNA_APP_KEY", "DONNA_ADMIN_TOKEN", "INBOUND_EMAIL_SECRET", "CALCOM_WEBHOOK_SECRET"})
        upsert = [c for c in self.calls if c[0] == R.API and "variableCollectionUpsert" in c[2]["query"]][-1][2]["variables"]["input"]
        self.assertEqual(upsert["serviceId"], R.SERVICES["donna-hq"]["service"])
        self.assertEqual(upsert["variables"]["PUBLIC_URL"], "https://donna-hq-production.up.railway.app")
        self.assertGreaterEqual(len(upsert["variables"]["DONNA_APP_KEY"]), 43)
        first = upsert["variables"]["DONNA_ADMIN_TOKEN"]
        self.assertEqual(R.bootstrap(), [], "second run reuses the vault copies")
        again = [c for c in self.calls if c[0] == R.API and "variableCollectionUpsert" in c[2]["query"]][-1][2]["variables"]["input"]["variables"]
        self.assertEqual(again["DONNA_ADMIN_TOKEN"], first)

    def test_setkey_only_allowed_names_and_vaulted(self):
        R.save_token("good")
        self.assertEqual(R.set_key("anthropic_api_key", " sk-ant-xyz "), "donna-hq")
        self.assertEqual(self.vault.get(self.vault.index["donna-hq/ANTHROPIC_API_KEY"]), "sk-ant-xyz")
        with self.assertRaises(R.RailwayError):
            R.set_key("RAILWAY_TOKEN", "x")
        with self.assertRaises(R.RailwayError):
            R.set_vars("donna-hq", {"PATH": "/evil"})

    def test_no_token_means_clear_message(self):
        with self.assertRaises(R.RailwayError) as e:
            R.set_key("ANTHROPIC_API_KEY", "x")
        self.assertIn("/railway", str(e.exception))

    def test_launch_text_and_chat(self):
        R.save_token("good"); R.bootstrap()
        t = R.launch_text()
        self.assertIn("3 of 4 done", t); self.assertIn("RESEND_API_KEY", t); self.assertIn("Waiting for your OK: 2", t)
        admin = [c for c in self.calls if c[0].endswith("/api/admin/launch")][0][1]["Authorization"]
        self.assertEqual(admin, "Bearer " + self.vault.get(self.vault.index["donna-hq/DONNA_ADMIN_TOKEN"]))
        self.assertEqual(R.donna_api("POST", "/admin/office/chat", {"message": "hi"})["reply"], "Got it.")

    def test_bootstrap_copies_telegram_so_donna_can_ping_the_owner(self):
        import os
        names = ("TELEGRAM_BOT_TOKEN", "JARVIS_OWNER_ID", "ANTHROPIC_API_KEY", "HQ_SUPABASE_URL", "HQ_SUPABASE_SERVICE_KEY")
        old = {k: os.environ.get(k) for k in names}
        os.environ.update({"TELEGRAM_BOT_TOKEN": "123:abc", "JARVIS_OWNER_ID": "777", "ANTHROPIC_API_KEY": "sk-ant-j", "HQ_SUPABASE_URL": "https://db.example", "HQ_SUPABASE_SERVICE_KEY": "svc"})
        try:
            R.save_token("good")
            self.table = 404
            R.bootstrap()
            v = [c for c in self.calls if c[0] == R.API and "variableCollectionUpsert" in c[2]["query"]][-1][2]["variables"]["input"]["variables"]
            self.assertEqual((v["TELEGRAM_BOT_TOKEN"], v["DONNA_OWNER_CHAT_ID"], v["ANTHROPIC_API_KEY"]), ("123:abc", "777", "sk-ant-j"))
            self.assertNotIn("DONNA_SUPABASE_URL", v, "no database until Donna's table exists")
            self.table = 200
            R.bootstrap()
            v = [c for c in self.calls if c[0] == R.API and "variableCollectionUpsert" in c[2]["query"]][-1][2]["variables"]["input"]["variables"]
            self.assertEqual((v["DONNA_SUPABASE_URL"], v["DONNA_SUPABASE_KEY"]), ("https://db.example", "svc"))
        finally:
            for k, x in old.items():
                os.environ.pop(k, None) if x is None else os.environ.__setitem__(k, x)

    def test_daily_round_once_a_day_with_orders(self):
        R.save_token("good"); R.bootstrap()
        R._review = lambda text: {"orders": ["run renderer"] if "failed" in text else [], "note": "Videos failed; I told her to retry."}
        try:
            msg = R.daily_round()
            self.assertIn("Waiting for your OK: 2", msg); self.assertIn("My orders to Donna:", msg); self.assertIn("Donna: Got it.", msg)
            chat = [c for c in self.calls if c[0].endswith("/api/admin/office/chat")][-1][2]
            self.assertEqual(chat, {"message": "run renderer", "from": "jarvis"})
            self.assertIsNone(R.daily_round(), "second claim the same day sends nothing")
        finally:
            R._review = None

    def test_auto_sync_only_when_something_changed(self):
        import os
        upserts = lambda: len([c for c in self.calls if c[0] == R.API and "variableCollectionUpsert" in c[2]["query"]])
        self.assertEqual(R.auto_sync(), "no railway token")
        R.save_token("good")
        self.assertEqual(R.auto_sync(), "synced")
        n = upserts()
        self.assertEqual(R.auto_sync(), "unchanged", "no restart of Donna when nothing changed")
        self.assertEqual(upserts(), n)
        old = os.environ.get("GROQ_API_KEY")
        os.environ["GROQ_API_KEY"] = "gsk-new"
        try:
            self.assertEqual(R.auto_sync(), "synced", "a new key on Jarvis reaches Donna by itself")
            v = [c for c in self.calls if c[0] == R.API and "variableCollectionUpsert" in c[2]["query"]][-1][2]["variables"]["input"]["variables"]
            self.assertEqual(v["GROQ_API_KEY"], "gsk-new")
        finally:
            os.environ.pop("GROQ_API_KEY", None) if old is None else os.environ.__setitem__("GROQ_API_KEY", old)

    def test_sync_job_switches_donna_to_in_chat_buttons(self):
        from unittest import mock
        with mock.patch.object(R, "auto_sync", return_value="unchanged"), mock.patch.object(R, "donna_api", return_value={"inline": True}) as api:
            asyncio.run(R.auto_sync_job(None))
        api.assert_called_once_with("POST", "/admin/office/telegram-buttons", {"inline": True})

    def test_railway_without_token_resyncs_when_vaulted(self):
        import hq_commands
        old = hq_commands._owner
        replies = []
        msg = SimpleNamespace(reply_text=lambda t: _async(replies.append(t)), delete=lambda: _async(None))
        try:
            hq_commands._owner = lambda u: True
            R.save_token("good")
            asyncio.run(R.railway_cmd(SimpleNamespace(message=msg), SimpleNamespace(args=[])))
            self.assertIn("re-synced", replies[-1])
        finally:
            hq_commands._owner = old

    def test_commands_owner_only_and_delete_the_key_message(self):
        import hq_commands
        old = hq_commands._owner
        replies, deleted = [], []
        msg = SimpleNamespace(reply_text=lambda t: _async(replies.append(t)), delete=lambda: _async(deleted.append(1)))
        upd = SimpleNamespace(message=msg)
        try:
            hq_commands._owner = lambda u: False
            asyncio.run(R.setkey_cmd(upd, SimpleNamespace(args=["ANTHROPIC_API_KEY", "sk"])))
            self.assertEqual((replies, deleted), ([], []))
            hq_commands._owner = lambda u: True
            R.save_token("good")
            asyncio.run(R.setkey_cmd(upd, SimpleNamespace(args=["ANTHROPIC_API_KEY", "sk-ant-1"])))
            self.assertEqual(deleted, [1]); self.assertIn("is set on donna-hq", replies[-1]); self.assertNotIn("sk-ant-1", replies[-1])
        finally:
            hq_commands._owner = old


async def _noop():
    return None


def _async(_):
    return _noop()


if __name__ == "__main__":
    unittest.main()
