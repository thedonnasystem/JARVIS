import os, unittest
from unittest import mock
import hq_mail as M
from hq_policy import Decision

GOOD = "Hi\n\nSent by Moe, The Donna System, 1 Main St, Ottawa ON.\nTo stop receiving emails from us, reply \"unsubscribe\"."
ROW = {"id": "a1", "to_ref": "x@example.com", "body": GOOD, "lead_id": "L1", "agent": "donna-ops", "venture_id": "v1"}
PROF = {"sender_name": "Moe", "brand": "The Donna System", "mailing_address": "1 Main St, Ottawa ON"}
ENV = {"RESEND_API_KEY": "k", "MAIL_FROM": "Moe <m@example.com>", "DONNA_REPLIES": "1", "MAIL_REPLY_TO": "donna@inbound.example"}


class T(unittest.TestCase):
    def test_off_without_config(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertFalse(M.configured())
            self.assertEqual(M.deliver_approved()["reason"], "not configured")

    def test_refusals(self):
        self.assertIsNone(M.refusal(ROW, {"do_not_contact": False}))
        self.assertIn("recipient", M.refusal({**ROW, "to_ref": "nope"}))
        self.assertIn("do-not-contact", M.refusal(ROW, {"do_not_contact": True}))
        self.assertIn("CASL", M.refusal({**ROW, "body": "Hi, buy now"}))
        self.assertIn("CASL", M.refusal({**ROW, "body": GOOD + "\n[ADD YOUR BUSINESS MAILING ADDRESS - required by CASL]"}))

    def test_not_live_sends_nothing(self):
        with mock.patch.dict(os.environ, ENV), mock.patch.object(M, "live", return_value=False), mock.patch.object(M, "_post") as p:
            self.assertEqual(M.deliver_approved()["reason"], "not live"); p.assert_not_called()

    def _run(self, decision="allow", posted=True, refused=False, slug="donna", prof=PROF, venture_id="v1", suppressed=(), allowed=(True, True), attest={"ok": True}, channel="email", env=None):
        row = {**ROW, "body": "no footer"} if refused else {**ROW, "venture_id": venture_id}
        row["channel"] = channel
        def get(path):
            if path.startswith("outbox"): return [row]
            if path.startswith("ventures"): return [{"slug": slug}] if slug else []
            if path.startswith("company_profile"): return [prof] if prof else []
            return [{"do_not_contact": False}]
        answers = list(allowed)
        def rpc(method, path, body=None, **k):          # the database RPCs (hq._request): is_suppressed, outreach_send_allowed
            if path.endswith("/rpc/is_suppressed"): return bool(suppressed)
            if path.endswith("/rpc/outreach_send_allowed"): return {"allowed": answers.pop(0) if answers else False}
            raise AssertionError(path)
        with mock.patch.dict(os.environ, ENV if env is None else env, clear=env is not None), mock.patch.object(M, "live", return_value=True), \
             mock.patch.object(M, "_get", side_effect=get), mock.patch.object(M.hq, "_request", side_effect=rpc), \
             mock.patch("hq_policy.authorize", return_value=Decision("send_email", decision, "r")), \
             mock.patch.object(M.hq_gatemark, "attest", return_value=attest), \
             mock.patch.object(M, "_claim", return_value=True), mock.patch.object(M, "_release"), \
             mock.patch.object(M, "_post", return_value=posted) as post, mock.patch.object(M, "_mark_sent") as mark:
            return M.deliver_approved(), post, mark

    def test_suppressed_address_is_never_posted_even_when_the_lead_row_is_clean(self):
        out, post, mark = self._run(suppressed=[{"address": "x@example.com"}])
        self.assertEqual((out["sent"], out["skipped"]), (0, 1)); post.assert_not_called(); mark.assert_not_called()

    def test_suppression_check_fails_closed(self):
        import urllib.error
        # PR #15 review: the check is the database's is_suppressed (plaintext AND hash-only); ANY error, a missing function included, is "suppressed"
        for exc in (RuntimeError("boom"), urllib.error.HTTPError("u", 500, "x", {}, None), urllib.error.HTTPError("u", 404, "x", {}, None), TimeoutError()):
            with mock.patch.object(M.hq, "_request", side_effect=exc):
                self.assertTrue(M.suppressed("a@b.co"), repr(exc))
        for odd in (None, "false", 0, {}, []):
            with mock.patch.object(M.hq, "_request", return_value=odd):
                self.assertTrue(M.suppressed("a@b.co"), repr(odd))
        with mock.patch.object(M.hq, "_request", return_value=False) as rq:
            self.assertFalse(M.suppressed("a@b.co")); self.assertFalse(M.suppressed(""))
            self.assertEqual(rq.call_args[0][:2], ("POST", "/rest/v1/rpc/is_suppressed"))
        with mock.patch.object(M.hq, "_request", return_value=True):
            self.assertTrue(M.suppressed("a@b.co")); self.assertTrue(M.suppressed("not an address"))

    def test_sends_and_marks(self):
        out, post, mark = self._run()
        self.assertEqual(out["sent"], 1); post.assert_called_once(); mark.assert_called_once()

    def test_donna_email_is_held_until_unsubscribes_can_be_read(self):
        for missing in ("DONNA_REPLIES", "MAIL_REPLY_TO"):
            out, post, mark = self._run(env={k: v for k, v in ENV.items() if k != missing})
            self.assertEqual((out["sent"], out["skipped"], out.get("held_no_replies")), (0, 1, 1), missing); post.assert_not_called(); mark.assert_not_called()
        out, post, mark = self._run(env={k: v for k, v in ENV.items() if k != "DONNA_REPLIES"}, slug="new-venture",
                                    prof={"sender_name": "Moe", "brand": "B", "mailing_address": "1 Main St, Ottawa ON"})
        self.assertEqual(out["sent"], 1, "another venture is not held by Donna's reply poller")

    def test_policy_deny_or_ask_skips(self):
        for d in ("deny", "ask_owner"):
            out, post, mark = self._run(decision=d)
            self.assertEqual((out["sent"], out["skipped"]), (0, 1)); post.assert_not_called(); mark.assert_not_called()

    def test_provider_failure_leaves_approved(self):
        out, post, mark = self._run(posted=False)
        self.assertEqual((out["failed"], out["sent"]), (1, 0)); mark.assert_not_called()

    def test_missing_footer_never_posted(self):
        out, post, mark = self._run(refused=True)
        self.assertEqual(out["skipped"], 1); post.assert_not_called()

    def test_new_venture_without_profile_is_never_sent(self):
        for prof in (None, {"mailing_address": "1 Main St, Ottawa ON"}, {"brand": "B", "sender_name": "S"}):
            out, post, mark = self._run(slug="new-venture", prof=prof)
            self.assertEqual((out["sent"], out["skipped"]), (0, 1)); post.assert_not_called(); mark.assert_not_called()

    def test_new_venture_with_full_profile_sends_only_with_its_own_address(self):
        mine = {"sender_name": "Moe", "brand": "Cleanouts", "mailing_address": "9 Elm St, Ottawa ON"}
        out, post, mark = self._run(slug="new-venture", prof=mine)           # body carries Donna's address, not this venture's
        self.assertEqual((out["sent"], out["skipped"]), (0, 1)); post.assert_not_called()
        mine2 = {**mine, "mailing_address": "1 Main St, Ottawa ON"}          # body's address now matches this venture's profile
        out, post, mark = self._run(slug="new-venture", prof=mine2)
        self.assertEqual(out["sent"], 1)

    def test_draft_without_a_venture_is_never_sent(self):
        out, post, mark = self._run(slug=None)
        self.assertEqual((out["sent"], out["skipped"]), (0, 1)); post.assert_not_called()

    def test_donna_without_address_is_never_sent(self):
        out, post, mark = self._run(slug="donna", prof={"sender_name": "Moe"})
        self.assertEqual((out["sent"], out["skipped"]), (0, 1)); post.assert_not_called()

    def test_profile_rules(self):
        with mock.patch.object(M, "_get", return_value=[{"mailing_address": "1 Main St"}]):
            self.assertEqual(M.profile("donna"), {"sender_name": "Moe", "brand": "The Donna System", "mailing_address": "1 Main St"})  # donna defaults
            self.assertIsNone(M.profile("other"))                                  # no defaults for anyone else
            self.assertIsNone(M.profile(None))
        with mock.patch.object(M, "_get", return_value=[{"sender_name": "S", "brand": "B", "mailing_address": M.PLACEHOLDER}]):
            self.assertIsNone(M.profile("other"))
        with mock.patch.object(M, "_get", return_value=[{"sender_name": "S", "brand": "B", "mailing_address": "2 Elm St"}]):
            f = M.footer("other")
            self.assertIn("S, B\n2 Elm St", f); self.assertIn("unsubscribe", f)
        with mock.patch.object(M, "_get", return_value=[]):
            with self.assertRaises(M.ProfileMissing): M.footer("other")

    # ---- PR #15 review finding 2: the sender asks the database before the claim and again right before the provider call ----
    def test_gate_closed_after_approval_no_claim_no_provider_call(self):
        out, post, mark = self._run(allowed=(False,))
        post.assert_not_called(); mark.assert_not_called()

    # ---- v3: channel prohibition and the sender's outside high-water mark ----
    def test_prohibited_channels_are_never_sent_or_approved(self):
        for ch in ("telegram", "post", "mail", "whatsapp", "signal", "other", "sms", "Email", "", None, "fax"):
            self.assertIn("channel", M.refusal({**ROW, "channel": ch}) or "", repr(ch))
            out, post, mark = self._run(channel=ch)
            self.assertEqual((out["sent"], out["skipped"]), (0, 1), repr(ch)); post.assert_not_called(); mark.assert_not_called()
        self.assertIsNone(M.refusal({**ROW, "channel": "email"})); self.assertIsNone(M.refusal(ROW))      # no channel key = the email default of the query
        self.assertEqual(M.channel_problem("telegram"), "channel_prohibited"); self.assertEqual(M.channel_problem("post"), "channel_prohibited")
        self.assertEqual(M.channel_problem("fax"), "unknown_channel"); self.assertIsNone(M.channel_problem("email")); self.assertIsNone(M.channel_problem("text")); self.assertIsNone(M.channel_problem("call"))

    def test_unattested_sender_sends_nothing(self):
        for a in ({"ok": False, "reason": "sender_unanchored"}, {"ok": False, "reason": "rollback_detected"}, {"ok": False, "reason": "hwm_unavailable"}, {}):
            out, post, mark = self._run(attest=a)
            self.assertEqual(out["sent"], 0); self.assertTrue(str(out["reason"]).startswith("gate: ")); post.assert_not_called(); mark.assert_not_called()

    def test_send_allowed_is_strictly_a_yes(self):
        for reply in ({"allowed": False}, {"allowed": "true"}, {"allowed": 1}, {}, None, "ok", [], [{"allowed": False}], [{"allowed": True}, {"allowed": True}]):
            with mock.patch.object(M.hq, "_request", return_value=reply):
                self.assertFalse(M.send_allowed("a1"), repr(reply))
        import urllib.error
        for exc in (RuntimeError("x"), urllib.error.HTTPError("u", 404, "x", {}, None), urllib.error.HTTPError("u", 500, "x", {}, None), TimeoutError()):
            with mock.patch.object(M.hq, "_request", side_effect=exc):
                self.assertFalse(M.send_allowed("a1"), repr(exc))
        with mock.patch.object(M.hq, "_request", return_value={"allowed": True, "reason": "ok"}) as rq:
            self.assertTrue(M.send_allowed("a1"))
            self.assertEqual(rq.call_args[0][:3], ("POST", "/rest/v1/rpc/outreach_send_allowed", {"p_outbox": "a1"}))
        with mock.patch.object(M.hq, "_request", return_value=[{"allowed": True}]):
            self.assertTrue(M.send_allowed("a1"))

    def test_claim_asks_before_it_patches(self):
        with mock.patch.object(M, "send_allowed", return_value=False), mock.patch.object(M.hq, "_request") as rq:
            self.assertFalse(M._claim(ROW)); rq.assert_not_called()          # not even the PATCH is attempted
        with mock.patch.object(M, "send_allowed", return_value=True), mock.patch.object(M.hq, "_request", return_value=[{"id": "a1"}]) as rq:
            self.assertTrue(M._claim(ROW)); self.assertEqual(rq.call_args[0][0], "PATCH")

    def test_gate_closes_between_claim_and_post_claim_is_released_and_nothing_is_posted(self):
        out, post, mark = self._run(allowed=(False,))     # (the claim is stubbed here, so this is the check IMMEDIATELY before the provider call; the HTTP-level test below runs both)
        post.assert_not_called(); mark.assert_not_called()
        self.assertEqual((out["sent"], out["failed"]), (0, 1))

    def test_hash_only_suppression_is_honoured(self):
        out, post, mark = self._run(suppressed=[True])         # is_suppressed answers true (hash-only entries never appear in contact_suppressions)
        post.assert_not_called(); self.assertEqual(out["skipped"], 1)

    def test_end_to_end_over_the_http_layer_gate_closed_means_zero_provider_calls(self):
        """No mock of hq_mail internals: a fake HTTP layer stands in for PostgREST and for the email provider. With the gate closed after approval the claim is refused
        and the provider endpoint is never contacted; with it open exactly one provider call happens; closing it between the claim and the POST also gives zero."""
        import io, json, urllib.request
        class Resp(io.BytesIO):
            status = 200
            def __enter__(s): return s
            def __exit__(s, *a): return False
        import tempfile, json as _j
        hwm = tempfile.NamedTemporaryFile("w", suffix=".jsonl", delete=False); hwm.write(_j.dumps({"gen": 1, "epoch": 5, "fp": None}) + "\n"); hwm.close()
        self.addCleanup(os.unlink, hwm.name)
        def run(gate, attest=None):
            provider, claims, seen = [], [], []
            answers = list(gate)
            def urlopen(req, timeout=None):
                url, method = req.full_url, req.get_method()
                body = json.loads(req.data) if req.data else None
                if "api.resend.com" in url:
                    provider.append(url); return Resp(b'{"id":"x"}')
                path = url.split("supabase.test", 1)[1]
                if path.startswith("/rest/v1/system_state"): return Resp(json.dumps([{"mode": "live", "kill_switch": False}]).encode())
                if path.startswith("/rest/v1/outbox?status=eq.approved&channel=eq.email"): return Resp(json.dumps([ROW]).encode())
                if path.startswith("/rest/v1/outbox?id=eq.a1&status=eq.approved&sent_at=is.null"): claims.append(path); return Resp(json.dumps([{"id": "a1"}]).encode())
                if path.startswith("/rest/v1/outbox?id=eq.a1&status=eq.approved"): return Resp(b"")   # release / mark sent
                if path.endswith("/rpc/ffm_sender_attest"): seen.append(body); return Resp(json.dumps(attest or {"ok": True, "epoch": 5, "open": True}).encode())
                if path.endswith("/rpc/is_suppressed"): return Resp(b"false")
                if path.endswith("/rpc/outreach_send_allowed"): return Resp(json.dumps({"allowed": answers.pop(0) if answers else False}).encode())
                if path.startswith("/rest/v1/leads?id=eq.L1"): return Resp(json.dumps([{"do_not_contact": False}]).encode()) if method == "GET" else Resp(b"")
                if path.startswith("/rest/v1/ventures"): return Resp(json.dumps([{"slug": "donna"}]).encode())
                if path.startswith("/rest/v1/company_profile"): return Resp(json.dumps([PROF]).encode())
                if path.startswith("/rest/v1/audit_log"): return Resp(b"")
                raise AssertionError(f"unexpected {method} {path}")
            with mock.patch.dict(os.environ, {**ENV, "GATE_HWM_FILE": hwm.name}), mock.patch.object(M.hq, "HQ_SUPABASE_URL", "https://supabase.test"), mock.patch.object(urllib.request, "urlopen", urlopen), \
                 mock.patch("hq_policy.authorize", return_value=Decision("send_email", "allow", "r")):
                out = M.deliver_approved()
            return out, provider, claims, seen
        out, provider, claims, seen = run([False])
        self.assertEqual((provider, claims, out["sent"]), ([], [], 0))        # gate closed after approval: no claim, NO provider call
        out, provider, claims, seen = run([True, False])
        self.assertEqual((len(provider), out["sent"]), (0, 0))                # closed mid-flow: claimed, then released, still no provider call
        out, provider, claims, seen = run([True, True])
        self.assertEqual((len(provider), len(claims)), (1, 1))                # open: exactly one provider call
        self.assertEqual(seen, [{"p_hwm_gen": 1, "p_hwm_epoch": 5, "p_hwm_instance": None}])  # the sender told the database its OUTSIDE high-water mark first
        # rollback detected by the database (its epoch is behind our mark): nothing is claimed, nothing is posted, whatever else would allow it
        out, provider, claims, seen = run([True, True], attest={"ok": False, "reason": "rollback_detected", "detail": "epoch 3 < 5"})
        self.assertEqual((provider, claims, out["sent"], out["reason"]), ([], [], 0, "gate: rollback_detected"))

    def test_mark_sent_never_drags_a_lead_back_to_prospecting(self):
        # a booked audit, a proposal, a won client's onboarding or monthly report: the email is sent, but the lead keeps its stage and gets no
        # "book your free audit" follow-ups; only a lead still being prospected becomes 'contacted' with a follow-up in 3 days
        calls = []
        with mock.patch.object(M.hq, "_request", side_effect=lambda *a, **k: calls.append(a)):
            M._mark_sent({"id": "o1", "lead_id": "L1"})
        leads = [c for c in calls if c[1].startswith("/rest/v1/leads")]
        self.assertEqual(len(leads), 2)
        promote, touch = leads
        self.assertIn("status=in.(new,drafted,approved_to_send,sent,contacted)", promote[1])
        self.assertEqual(promote[2]["status"], "contacted")
        self.assertIn("next_followup_at", promote[2])
        self.assertIn("status=not.in.(new,drafted,approved_to_send,sent,contacted)", touch[1])
        self.assertEqual(set(touch[2]), {"last_contact_at"}, "a booked / won / replied lead: only the contact time moves")
        for stage in ("booked", "replied", "won", "lost", "do_not_contact"):
            self.assertNotIn(stage, M.PROSPECTING)

    def test_never_raises(self):
        with mock.patch.dict(os.environ, ENV), mock.patch.object(M, "live", side_effect=RuntimeError("db down")):
            self.assertEqual(M.deliver_approved()["reason"], "RuntimeError")


class LiveModes(unittest.TestCase):
    def test_any_mode_but_dry_run_and_never_with_the_kill_switch(self):
        cases = [({"mode": "dry_run", "kill_switch": False}, False), ({"mode": "approve_first", "kill_switch": False}, True),
                 ({"mode": "auto_in_caps", "kill_switch": False}, True), ({"mode": "auto_in_caps", "kill_switch": True}, False), ({}, False)]
        for row, want in cases:
            with mock.patch.object(M, "_get", return_value=[row] if row else []):
                self.assertEqual(M.live(), want, row)

class Received(unittest.TestCase):
    def test_read_only_and_validated(self):
        import io, json as _j
        class R:
            def __init__(s, body): s.body = body
            def __enter__(s): return s
            def __exit__(s, *a): return False
            def read(s): return _j.dumps(s.body).encode()
        seen = []
        def fake(req, timeout=20):
            seen.append((req.get_method(), req.full_url))
            return R({"data": [{"id": "rid-1234567"}]} if "?limit=" in req.full_url else {"text": "hello"})
        with mock.patch.dict(os.environ, {"RESEND_API_KEY": "k"}), mock.patch.object(M, "_open", fake):
            self.assertEqual(M.received(500), [{"id": "rid-1234567"}])
            self.assertEqual(M.received_text("rid-1234567"), "hello")
            with self.assertRaises(ValueError):
                M.received_text("../emails")
        self.assertTrue(all(method == "GET" for method, _ in seen))
        self.assertIn("limit=100", seen[0][1], "capped at the provider's maximum")


if __name__ == "__main__":
    unittest.main()
