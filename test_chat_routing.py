"""Owner chat routing (Dec 13 2026, owner's choice): free models first, a hard ask goes straight to Sonnet, and any owner
message counts as him being around (plain chat used to leave Jarvis in coast mode)."""
import asyncio
import os
import unittest
from unittest import mock

os.environ.setdefault("TELEGRAM_BOT_TOKEN", "test")
os.environ.setdefault("ANTHROPIC_API_KEY", "sk-test")
os.environ.setdefault("JARVIS_OWNER_ID", "1")

import hq_meter as MT  # noqa: E402
import hq_open_brain as OB  # noqa: E402


class ChatRouting(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import bot
        cls.bot = bot

    def test_hard_asks(self):
        h = self.bot._hard_ask
        for t in ["fix the website form", "build me a CRM", "what's wrong with Donna", "plan next week", "x" * 700, "audit the ads"]:
            self.assertTrue(h(t), t)
        for t in ["hi", "status please", "how much did we spend today?", "thanks", "what's on my list"]:
            self.assertFalse(h(t), t)

    def _run(self, text):
        b = self.bot
        ctx = mock.MagicMock()
        ctx.bot.send_chat_action = mock.AsyncMock()
        resp = mock.MagicMock(stop_reason="end_turn", content=[mock.MagicMock(type="text", text="Done, sir.")])
        with mock.patch.dict(os.environ, {"JARVIS_OPEN_BRAIN": "1"}), mock.patch.object(b, "load_history", return_value=[]), \
                mock.patch.object(b, "save_message"), mock.patch.object(b.hq, "hq_enabled", return_value=False), \
                mock.patch.object(OB, "chat", return_value={"text": "Free answer, sir.", "tool_calls": []}) as free, \
                mock.patch.object(OB, "memory_facts", return_value=[]), mock.patch.object(OB, "refresh_summary", side_effect=lambda h, prev, save, **k: prev), \
                mock.patch.object(b, "recall", return_value=[]), mock.patch.object(MT, "metered_create", return_value=resp) as paid:
            with mock.patch.object(b, "JARVIS_OWNER_ID", "1"):
                out = asyncio.run(b.jarvis_reply(1, text, ctx, typing=False))
        return out, free, paid

    def test_simple_chat_stays_on_free_models(self):
        out, free, paid = self._run("status please")
        self.assertEqual(out, "Free answer, sir.")
        self.assertTrue(free.called)
        paid.assert_not_called()

    def test_hard_ask_goes_to_sonnet_not_free(self):
        out, free, paid = self._run("fix the website contact form")
        self.assertEqual(out, "Done, sir.")
        free.assert_not_called()
        self.assertEqual(paid.call_args.kwargs["model"], self.bot.HARD_CHAT_MODEL)
        self.assertIn("sonnet", self.bot.HARD_CHAT_MODEL)

    def test_any_owner_message_ends_coast(self):
        with mock.patch.object(self.bot, "JARVIS_OWNER_ID", "1"), mock.patch.object(self.bot.hq_waterfall, "touch") as touch:
            self.assertTrue(self.bot._is_owner(1))
            self.assertFalse(self.bot._is_owner(2))
        self.assertEqual(touch.call_count, 1)


    def test_history_text_is_readable_and_skips_tool_rounds(self):
        rows = [{"role": "user", "content": "fix the site"}, {"role": "assistant", "content": [{"type": "tool_use"}]},
                {"role": "assistant", "content": "On it, sir."}]
        with mock.patch.object(self.bot, "load_history", return_value=rows):
            t = self.bot.history_text(1)
        self.assertEqual(t, "You: fix the site\n\nJarvis: On it, sir.")


    def test_triage_reply_cut_at_length_limit_still_parses(self):
        import hq_engine as E
        d = E._parse_decision('{"action": "close", "kind": "brief", "message": "Closed: no standing decision covers verifying Windsor\n\n[TRUNCATED: hit the length limit]')
        self.assertEqual((d["action"], d["kind"]), ("close", "brief"))
        self.assertTrue(d["message"].startswith("Closed: no standing decision"))
        self.assertNotIn("TRUNCATED", d["message"])
        self.assertIsNone(E._parse_decision("\n\n[TRUNCATED: hit the length limit]"))
        self.assertEqual(E._parse_decision('{"action": "send_to_owner", "kind": "money", "message": "ok"}')["action"], "send_to_owner")


if __name__ == "__main__":
    unittest.main()
