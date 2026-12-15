"""Owner chat routing (Dec 13 2026, owner's choice): free models first; on a hard ask Jarvis asks "paid AI or not?" and only
his "paid" reaches Sonnet; any owner message counts as him being around (plain chat used to leave Jarvis in coast mode);
Donna's Approve / Reject taps record the decision through her admin API."""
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

    def _run(self, text, paid=None, chat=1):
        b = self.bot
        ctx = mock.MagicMock()
        ctx.bot.send_chat_action = mock.AsyncMock()
        resp = mock.MagicMock(stop_reason="end_turn", content=[mock.MagicMock(type="text", text="Done, sir.")])
        with mock.patch.dict(os.environ, {"JARVIS_OPEN_BRAIN": "1"}), mock.patch.object(b, "load_history", return_value=[]), \
                mock.patch.object(b, "save_message"), mock.patch.object(b.hq, "hq_enabled", return_value=False), \
                mock.patch.object(OB, "chat", return_value={"text": "Free answer, sir.", "tool_calls": []}) as free, \
                mock.patch.object(OB, "memory_facts", return_value=[]), mock.patch.object(OB, "refresh_summary", side_effect=lambda h, prev, save, **k: prev), \
                mock.patch.object(b, "recall", return_value=[]), mock.patch.object(MT, "metered_create", return_value=resp) as paid_call:
            with mock.patch.object(b, "JARVIS_OWNER_ID", "1"):
                out = asyncio.run(b.jarvis_reply(chat, text, ctx, typing=False, paid=paid))
        return out, free, paid_call

    def test_simple_chat_stays_on_free_models(self):
        out, free, paid = self._run("status please")
        self.assertEqual(out, "Free answer, sir.")
        self.assertTrue(free.called)
        paid.assert_not_called()

    def test_hard_ask_asks_first_and_spends_nothing(self):
        out, free, paid = self._run("fix the website contact form", chat=7)
        self.assertIsInstance(out, self.bot.PaidAsk)
        self.assertIn("paid", out.lower())
        free.assert_not_called()
        paid.assert_not_called()
        self.assertEqual(self.bot._PAID_PENDING.pop(7), "fix the website contact form")
        kb = self.bot.paid_buttons().inline_keyboard[0]
        self.assertEqual([k.callback_data for k in kb], ["pa:y", "pa:n"])

    def test_paid_answer_goes_to_sonnet(self):
        out, free, paid = self._run("fix the website contact form", paid=True)
        self.assertEqual(out, "Done, sir.")
        free.assert_not_called()
        self.assertEqual(paid.call_args.kwargs["model"], self.bot.HARD_CHAT_MODEL)
        self.assertIn("sonnet", self.bot.HARD_CHAT_MODEL)

    def test_free_answer_stays_free(self):
        out, free, paid = self._run("fix the website contact form", paid=False)
        self.assertEqual(out, "Free answer, sir.")
        paid.assert_not_called()

    def test_typed_answer_resolves_the_question_and_anything_else_lapses_it(self):
        self.bot._PAID_PENDING[9] = "plan next week"
        out, free, paid = self._run("Paid", chat=9)
        self.assertEqual(out, "Done, sir.")
        self.assertEqual(paid.call_args.kwargs["messages"][-1]["content"], "plan next week")
        self.assertNotIn(9, self.bot._PAID_PENDING)
        self.bot._PAID_PENDING[9] = "plan next week"
        out, free, paid = self._run("status please", chat=9)
        self.assertEqual(out, "Free answer, sir.")
        self.assertNotIn(9, self.bot._PAID_PENDING)

    def test_donna_decision_text(self):
        t = self.bot.donna_decision_text
        self.assertIn("Rejected", t(False, {}))
        self.assertIn("social accounts", t(True, {"status": "approved_waiting", "kind": "content_post"}))
        self.assertIn("email sending", t(True, {"status": "approved_waiting", "kind": "outreach_email"}))
        self.assertIn("out", t(True, {"status": "sent"}))
        self.assertIn("Rated", t(True, {"status": "approved", "send": {"ok": True, "rated_only": True}}))
        self.assertIn("Mailing address", t(True, {"status": "failed", "error": "Mailing address missing"}))

    def test_donna_tap_calls_her_decide_endpoint(self):
        b = self.bot
        q = mock.MagicMock(data="dn:y:abc-123")
        q.from_user.id = 1
        q.message.chat_id = 1
        q.answer = mock.AsyncMock()
        q.edit_message_reply_markup = mock.AsyncMock()
        upd = mock.MagicMock(callback_query=q)
        ctx = mock.MagicMock()
        import hq_railway
        with mock.patch.object(b, "JARVIS_OWNER_ID", "1"), mock.patch.object(b.hq_waterfall, "touch"), \
                mock.patch.object(hq_railway, "donna_api", return_value={"status": "approved_waiting", "kind": "content_post"}) as api, \
                mock.patch.object(b.hq_core, "send_to", new=mock.AsyncMock()) as send:
            asyncio.run(b.donna_decide_callback(upd, ctx))
            api.assert_called_once_with("POST", "/admin/office/approvals/abc-123/decide", {"approve": True})
            self.assertIn("social accounts", send.call_args.args[2])
            q.data = "dn:n:../../admin"
            api.reset_mock()
            asyncio.run(b.donna_decide_callback(upd, ctx))
            api.assert_not_called()

    def test_approve_asks_for_a_rating_and_it_reaches_donna(self):
        b = self.bot
        q = mock.MagicMock(data="dn:y:ap_R1")
        q.from_user.id = 1
        q.message.chat_id = 1
        q.answer = mock.AsyncMock()
        q.edit_message_reply_markup = mock.AsyncMock()
        q.edit_message_text = mock.AsyncMock()
        upd = mock.MagicMock(callback_query=q)
        import hq_railway
        with mock.patch.object(b, "JARVIS_OWNER_ID", "1"), mock.patch.object(b.hq_waterfall, "touch"), \
                mock.patch.object(hq_railway, "donna_api", return_value={"status": "approved_waiting", "kind": "content_post"}) as api, \
                mock.patch.object(b.hq_core, "send_to", new=mock.AsyncMock()) as send:
            asyncio.run(b.donna_decide_callback(upd, mock.MagicMock()))
            self.assertIn("1 to 10", send.call_args.args[2])
            codes = [x.callback_data for r in send.call_args.kwargs["reply_markup"].inline_keyboard for x in r]
            self.assertEqual(codes[0], "rt:1:ap_R1"); self.assertEqual(codes[-1], "rt:10:ap_R1")
            api.reset_mock()
            q.data = "rt:6:ap_R1"
            asyncio.run(b.rating_callback(upd, mock.MagicMock()))
            api.assert_called_once_with("POST", "/admin/office/approvals/ap_R1/rate", {"rating": 6})
            self.assertIn("6/10", q.edit_message_text.call_args.args[0])
            api.reset_mock()
            q.data = "rt:11:ap_R1"
            asyncio.run(b.rating_callback(upd, mock.MagicMock()))
            api.assert_not_called()

    def test_reject_asks_why_and_the_reason_reaches_donna(self):
        b = self.bot
        q = mock.MagicMock(data="dn:n:ap_X1")
        q.from_user.id = 1
        q.message.chat_id = 1
        q.answer = mock.AsyncMock()
        q.edit_message_reply_markup = mock.AsyncMock()
        q.edit_message_text = mock.AsyncMock()
        upd = mock.MagicMock(callback_query=q)
        import hq_railway
        with mock.patch.object(b, "JARVIS_OWNER_ID", "1"), mock.patch.object(b.hq_waterfall, "touch"), \
                mock.patch.object(hq_railway, "donna_api", return_value={"status": "rejected"}) as api, \
                mock.patch.object(b.hq_core, "send_to", new=mock.AsyncMock()) as send:
            asyncio.run(b.donna_decide_callback(upd, mock.MagicMock()))
            api.assert_not_called()                                   # nothing recorded until he says why
            self.assertIn("Why", send.call_args.args[2])
            codes = [b.callback_data for r in send.call_args.kwargs["reply_markup"].inline_keyboard for b in r]
            self.assertIn("dr:voice:ap_X1", codes); self.assertIn("dr:hair:ap_X1", codes); self.assertIn("dr:own:ap_X1", codes)
            self.assertEqual(b._REJECT_PENDING[1], "ap_X1")
            q.data = "dr:voice:ap_X1"                                 # a quick reason
            asyncio.run(b.reject_reason_callback(upd, mock.MagicMock()))
            api.assert_called_once_with("POST", "/admin/office/approvals/ap_X1/decide", {"approve": False, "feedback": "I don't like the voice"})
            self.assertNotIn(1, b._REJECT_PENDING)
            api.reset_mock()                                          # or a typed one, via the normal chat path
            b._REJECT_PENDING[1] = "ap_X2"
            out = asyncio.run(b.jarvis_reply(1, "her smile looks frozen", mock.MagicMock(), typing=False))
            api.assert_called_once_with("POST", "/admin/office/approvals/ap_X2/decide", {"approve": False, "feedback": "her smile looks frozen"})
            self.assertIn("her smile looks frozen", out)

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



class BeatFinderRouting(unittest.TestCase):
    def test_beat_messages_go_to_the_label(self):
        """Owner (Dec 14 2026): 'beat: ...' goes to the B2B Records beat finder, never to the paid brain."""
        import bot
        import hq_railway
        seen = {}

        def fake(method, path, body=None):
            seen.update(method=method, path=path, body=body)
            return {"reply": "Try this: X"}
        with mock.patch.object(hq_railway, "donna_api", side_effect=fake), mock.patch.object(bot, "_hard_ask", side_effect=AssertionError("brain called")):
            out = asyncio.run(bot.jarvis_reply(1, "beat: not feeling it, build me something melodic today", None))
        self.assertEqual(out, "Try this: X")
        self.assertEqual(seen["path"], "/admin/label/beat")
        self.assertTrue(seen["body"]["text"].startswith("beat:"))
        self.assertTrue(bot._BEAT_RE.match("Beats - hard drill"))
        self.assertFalse(bot._BEAT_RE.match("what beat should I use"))
