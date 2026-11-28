"""Tests for hq_donna_agents (Donna Client Agents v1). Retell, database and Telegram are mocked; SQL rules: sqltests/donna_client_agents_check.sql."""
import datetime as dt
import unittest

import hq_donna
import hq_donna_agents as A

HOURS = {d: [["09:00", "17:00"]] for d in ("mon", "tue", "wed", "thu", "fri")} | {"sat": [], "sun": []}
INTAKE = {"intake": "I1", "client_label": "Pine Plumbing", "lead": "L1", "status": "draft", "open_items": ["faqs: confirm"], "agent": None,
          "reception_config": {"business_name": "Pine Plumbing", "timezone": "America/Toronto", "hours": HOURS,
                               "services": [{"name": "Drain cleaning", "price_cents": 14900}, {"name": "Water heater install", "price_cents": 0}],
                               "faqs": [{"q": "Do you do emergencies?", "a": "Yes, 24/7 for burst pipes."}],
                               "escalation_number": "+16135550111", "booking": {"provider": "none", "public_url": ""}, "voice": {}}}


class Spec(unittest.TestCase):
    def test_spec_from_intake_only(self):
        s = A.spec(INTAKE)
        p = s["llm"]["general_prompt"]
        self.assertIn("virtual receptionist for Pine Plumbing", p)
        self.assertIn("Drain cleaning (from $149)", p)
        self.assertIn("; Water heater install.", p, "no price shown when none was given")
        self.assertIn("Do you do emergencies?", p)
        self.assertIn("Never take card details", p)
        self.assertIn("I'm an AI", s["llm"]["begin_message"])
        tools = {t["name"]: t for t in s["llm"]["general_tools"]}
        self.assertEqual(tools["transfer_to_team"]["transfer_destination"]["number"], "+16135550111")
        self.assertEqual(s["agent"]["data_storage_retention_days"], 30)
        self.assertNotIn("webhook_url", s["agent"])

    def test_no_valid_escalation_means_no_transfer(self):
        i = {**INTAKE, "reception_config": {**INTAKE["reception_config"], "escalation_number": "[CLIENT: escalation number E.164]"}}
        self.assertNotIn("transfer_to_team", [t["name"] for t in A.spec(i)["llm"]["general_tools"]])

    def test_code_changes_with_the_intake(self):
        other = {**INTAKE, "reception_config": {**INTAKE["reception_config"], "faqs": []}}
        self.assertNotEqual(A.spec_sha(A.spec(INTAKE)), A.spec_sha(A.spec(other)))
        self.assertIn(A.spec_sha(A.spec(INTAKE))[:6], A.preview(INTAKE))


class Create(unittest.TestCase):
    def setUp(self):
        self.calls, self.recorded = [], []

    def rpc(self, name, args):
        if name == "donna_intake_for_agent":
            return INTAKE
        if name == "donna_record_client_agent":
            self.recorded.append(args)
            return {"agent": "A1"}
        raise AssertionError(name)

    def http(self, method, url, headers, body=None):
        self.calls.append((method, url, body))
        return {"llm_id": "llm_abc123"} if url.endswith("/create-retell-llm") else {"agent_id": "agent_xyz789"}

    def test_preview_never_creates(self):
        out = A.agent_cmd("Pine Plumbing", rpc=self.rpc, env={"RETELL_API_KEY": "k"}, http=self.http)
        self.assertIn("create", out)
        self.assertEqual(self.calls, [])

    def test_wrong_code_refused(self):
        out = A.agent_cmd("Pine Plumbing create 000000", rpc=self.rpc, env={"RETELL_API_KEY": "k"}, http=self.http)
        self.assertIn("doesn't match", out)
        self.assertEqual(self.calls, [])

    def test_create_with_the_code(self):
        code = A.spec_sha(A.spec(INTAKE))[:6]
        out = A.agent_cmd(f"Pine Plumbing create {code}", rpc=self.rpc, env={"RETELL_API_KEY": "k"}, http=self.http)
        self.assertIn("agent_xyz789", out)
        self.assertEqual([u.rsplit("/", 1)[-1] for _, u, _ in self.calls], ["create-retell-llm", "create-agent"])
        self.assertEqual(self.calls[1][2]["response_engine"], {"type": "retell-llm", "llm_id": "llm_abc123"})
        self.assertEqual(self.recorded[0]["p_spec_sha"], A.spec_sha(A.spec(INTAKE)))
        self.assertNotIn("phone-number", " ".join(u for _, u, _ in self.calls), "never buys a number")

    def test_needs_key(self):
        code = A.spec_sha(A.spec(INTAKE))[:6]
        self.assertIn("RETELL_API_KEY", A.agent_cmd(f"Pine Plumbing create {code}", rpc=self.rpc, env={}, http=self.http))


class Report(unittest.TestCase):
    def test_period_and_outside_hours(self):
        period, lo, hi = A._period(dt.date(2026, 12, 2))
        self.assertEqual(period, "2026-11")
        self.assertLess(lo, hi)
        sat = int(dt.datetime(2026, 11, 28, 11, 0, tzinfo=A.R.TZ).timestamp() * 1000)
        tue_night = int(dt.datetime(2026, 11, 24, 21, 0, tzinfo=A.R.TZ).timestamp() * 1000)
        tue_day = int(dt.datetime(2026, 11, 24, 10, 0, tzinfo=A.R.TZ).timestamp() * 1000)
        self.assertTrue(A._outside(sat, HOURS) and A._outside(tue_night, HOURS))
        self.assertFalse(A._outside(tue_day, HOURS))
        calls = [{"call_status": "ended", "start_timestamp": sat, "duration_ms": 120000, "call_analysis": {"custom_analysis_data": {"booked": True, "callback_number": "+1"}}},
                 {"call_status": "ended", "start_timestamp": tue_day, "duration_ms": 60000, "call_analysis": {"custom_analysis_data": {"urgent": True}}},
                 {"call_status": "error", "start_timestamp": tue_day}]
        self.assertEqual(A.stats(calls, HOURS), {"calls": 2, "outside_hours": 1, "booked": 1, "urgent": 1, "messages": 1, "minutes": 3})

    def test_report_email_passes_casl(self):
        s, b = A.report_email("Pine Plumbing", "Pat Lee", "2026-11", {"calls": 40, "outside_hours": 12, "booked": 9, "urgent": 2, "messages": 30, "minutes": 95},
                              "PO Box 1, Ottawa ON")
        self.assertEqual(hq_donna.casl_problems("follow_up_email", s, b), [])
        self.assertIn("November 2026", s)
        self.assertIn("Calls outside your business hours: 12", b)

    def test_value_line_uses_only_the_clients_own_prices(self):
        st = {"calls": 40, "outside_hours": 12, "booked": 9, "urgent": 2, "messages": 30, "minutes": 95}
        svc = [{"name": "Drain clearing", "price_cents": 18900}, {"name": "Free estimate", "price_cents": 0}, {"name": "Water heater", "price_cents": 120050}]
        self.assertEqual(A.value_line(st, svc), "If each booking request became a job at your lowest listed price ($189), that's $1,701 of work.".replace("request ", "requests ", 1))
        self.assertIn("($1,200.50)", A.value_line({"booked": 1}, [{"price_cents": 120050}]))
        self.assertIn("booking request became", A.value_line({"booked": 1}, [{"price_cents": 120050}]))
        self.assertIsNone(A.value_line(st, [{"name": "Free estimate", "price_cents": 0}]))
        self.assertIsNone(A.value_line({"booked": 0}, svc))
        self.assertIsNone(A.value_line(st, None))
        s, b = A.report_email("Pine Plumbing", "Pat Lee", "2026-11", st, "PO Box 1, Ottawa ON", services=svc)
        self.assertIn("$1,701 of work", b)
        self.assertIn("Know another business owner", b)
        self.assertEqual(hq_donna.casl_problems("follow_up_email", s, b), [])
        _, plain = A.report_email("Pine Plumbing", "Pat Lee", "2026-11", st, "PO Box 1, Ottawa ON")
        self.assertNotIn("of work", plain)

    def test_run_once_per_month(self):
        class Ctx:
            run_id = "RUN"
            def __init__(s): s.saved = []
            def check(s, a): pass
            def rpc(s, name, args):
                if name == "donna_client_agents":
                    return [{"id": "A1", "client_label": "Pine Plumbing", "lead": "L1", "retell_agent_id": "agent_x", "reception_config": {"hours": HOURS}, "last_report": None},
                            {"id": "A2", "client_label": "Done Co", "lead": "L2", "retell_agent_id": "agent_y", "reception_config": {}, "last_report": "2026-11"},
                            {"id": "A3", "client_label": "Paused Co", "lead": "L3", "retell_agent_id": "agent_z", "reception_config": {}, "last_report": None,
                             "status": "paused"}]
                if name == "donna_lead_context":
                    return {"person": "Pat"}
                if name == "donna_save_draft":
                    s.saved.append(args["p_lead"]); return {"draft": "D1"}
                if name == "donna_stage_outbox":
                    return {"outbox": "O1"}
                if name == "donna_record_client_report":
                    return {"report": "R1"}
                raise AssertionError(name)
        ctx = Ctx()
        r = A.client_report_run(ctx, {}, env={"RETELL_API_KEY": "k"}, http=lambda *a, **k: [], address_get=lambda: {"mailing_address": "PO Box 1"},
                                today=dt.date(2026, 12, 1))
        self.assertEqual(ctx.saved, ["L1"], "Done Co already has November's report; Paused Co gets none")
        self.assertEqual(r["period"], "2026-11")
        with self.assertRaises(hq_donna.DonnaRefused):
            A.client_report_run(Ctx(), {}, env={}, http=lambda *a, **k: [])


class Lifecycle(unittest.TestCase):
    """Donna Client Lifecycle v1: pause / resume / cancel a client's line. Retell and the database are fakes; SQL rules: sqltests/donna_client_lifecycle_check.sql."""
    DAY = dt.date(2026, 12, 2)

    def setUp(self):
        self.agent = {"id": "A1", "client_label": "Pine Plumbing", "retell_agent_id": "agent_pine01", "status": "active", "detached": [], "last_report": "2026-11"}
        self.calls, self.status = [], []
        self.numbers = [{"phone_number": "+16135550100", "inbound_agents": [{"agent_id": "agent_pine01", "weight": 1}]},
                        {"phone_number": "+16135550101", "inbound_agents": [{"agent_id": "agent_pine01", "weight": 0.5}, {"agent_id": "agent_other", "weight": 0.5}]},
                        {"phone_number": "+16135550199", "inbound_agent_id": "agent_unrelated"}]

    def rpc(self, name, args):
        if name == "donna_client_agents":
            return [self.agent]
        if name == "donna_set_client_status":
            self.status.append(args); return {"to": args["p_status"]}
        raise AssertionError(name)

    def http(self, method, url, headers, body=None, **k):
        self.calls.append((method, url.split(".com", 1)[1], body))
        return self.numbers if url.endswith("/list-phone-numbers") else {}

    def cmd(self, text, env=None):
        return A.client_cmd(text, rpc=self.rpc, env={"RETELL_API_KEY": "k"} if env is None else env, http=self.http, today=self.DAY)

    def test_preview_changes_nothing_and_gives_a_daily_code(self):
        out = self.cmd("pine plumbing pause | unpaid since Dec 1")
        code = A.lifecycle_code(self.agent, "pause", self.DAY)
        self.assertIn(f"/donna client Pine Plumbing pause {code} | unpaid since Dec 1", out)
        self.assertIn("+16135550100, +16135550101", out)
        self.assertEqual([c[0] for c in self.calls], ["GET"], "a preview only reads")
        self.assertEqual(self.status, [])
        self.assertNotEqual(code, A.lifecycle_code(self.agent, "pause", self.DAY + dt.timedelta(days=1)), "codes change daily")
        self.assertNotEqual(code, A.lifecycle_code(self.agent, "cancel", self.DAY))
        self.assertIn("doesn't match", self.cmd("Pine Plumbing pause 000000"))
        self.assertEqual(self.status, [])

    def test_pause_detaches_only_this_agent_and_keeps_the_exact_bindings(self):
        code = A.lifecycle_code(self.agent, "pause", self.DAY)
        out = self.cmd(f"Pine Plumbing pause {code} | unpaid since Dec 1")
        patches = [c for c in self.calls if c[0] == "PATCH"]
        self.assertEqual(patches[0], ("PATCH", "/update-phone-number/+16135550100", {"inbound_agents": None}))
        self.assertEqual(patches[1], ("PATCH", "/update-phone-number/+16135550101", {"inbound_agents": [{"agent_id": "agent_other", "weight": 1.0}]}))
        self.assertEqual(len(patches), 2, "a number this agent doesn't answer is never touched")
        st = self.status[0]
        self.assertEqual((st["p_status"], st["p_note"]), ("paused", "unpaid since Dec 1"))
        self.assertEqual(st["p_detached"][1]["inbound_agents"], self.numbers[1]["inbound_agents"], "the original list is kept for the resume")
        self.assertIn("Resume: /donna client Pine Plumbing resume", out)

    def test_resume_restores_exactly_what_was_detached(self):
        self.agent |= {"status": "paused", "detached": [{"number": "+16135550101", "inbound_agents": self.numbers[1]["inbound_agents"]}]}
        self.assertIn("+16135550101 exactly as before", self.cmd("Pine Plumbing resume"))
        out = self.cmd(f"Pine Plumbing resume {A.lifecycle_code(self.agent, 'resume', self.DAY)}")
        self.assertEqual(self.calls[-1], ("PATCH", "/update-phone-number/+16135550101", {"inbound_agents": self.numbers[1]["inbound_agents"]}))
        self.assertEqual((self.status[0]["p_status"], self.status[0]["p_detached"]), ("active", None))
        self.assertIn("active again", out)

    def test_cancel_points_to_stripe_and_never_touches_money(self):
        out = self.cmd(f"Pine Plumbing cancel {A.lifecycle_code(self.agent, 'cancel', self.DAY)}")
        self.assertEqual(self.status[0]["p_status"], "cancelled")
        self.assertIn("cancel their monthly payment in Stripe", out)
        self.assertFalse(any("stripe" in c[1] for c in self.calls))

    def test_refusals(self):
        self.agent["status"] = "cancelled"
        self.assertIn("onboarded again", self.cmd("Pine Plumbing resume"))
        self.agent["status"] = "paused"
        self.assertIn("already paused", self.cmd("Pine Plumbing pause"))
        self.assertIn("No client agent called Oak", self.cmd("Oak pause"))
        self.assertIn("RETELL_API_KEY", self.cmd("Pine Plumbing cancel", env={}))
        self.assertIn("Use:", self.cmd("Pine Plumbing delete"))
        self.assertEqual(self.status, [])

    def test_a_retell_failure_midway_records_what_was_detached(self):
        code = A.lifecycle_code(self.agent, "pause", self.DAY)
        def http(method, url, headers, body=None, **k):
            if method == "PATCH" and url.endswith("+16135550101"):
                raise RuntimeError("HTTP 500")
            return self.http(method, url, headers, body)
        out = A.client_cmd(f"Pine Plumbing pause {code}", rpc=self.rpc, env={"RETELL_API_KEY": "k"}, http=http, today=self.DAY)
        self.assertEqual([x["number"] for x in self.status[0]["p_detached"]], ["+16135550100"])
        self.assertIn("Retell refused +16135550101", out)

    def test_without_reweights_to_one(self):
        r = A.without([{"agent_id": "a", "weight": 0.4}, {"agent_id": "b", "weight": 0.3}, {"agent_id": "c", "weight": 0.3}], "a")
        self.assertAlmostEqual(sum(x["weight"] for x in r), 1.0, places=6)
        three = A.without([{"agent_id": x, "weight": 0.25} for x in "abcd"], "a")
        self.assertEqual(round(sum(x["weight"] for x in three), 6), 1.0)
        self.assertIsNone(A.without([{"agent_id": "a", "weight": 1}], "a"))

    def test_clients_roster(self):
        now = dt.datetime(2026, 12, 2, tzinfo=dt.timezone.utc)
        rows = [self.agent, {"id": "A2", "client_label": "Oak Dental", "retell_agent_id": "agent_oak", "status": "cancelled", "status_at": "2026-11-20T10:00:00+00:00",
                             "status_note": "moved provider"}]
        out = A.clients_text(rpc=lambda n, a: rows, now=now)
        self.assertIn("1 active, 0 paused, 1 cancelled (1 in the last 30 days)", out)
        self.assertIn("Oak Dental: cancelled since 2026-11-20", out)
        self.assertIn("moved provider", out)
        self.assertIn("No client agents yet", A.clients_text(rpc=lambda n, a: []))

    def test_signed_monthly_from_won_deals_of_active_clients_only(self):
        rows = [{"client_label": "Pine Plumbing", "retell_agent_id": "a1", "lead": "L1", "status": "active"},
                {"client_label": "Oak Dental", "retell_agent_id": "a2", "lead": "L2", "status": "active"},
                {"client_label": "Gone Co", "retell_agent_id": "a3", "lead": "L3", "status": "cancelled"}]
        seen = []
        def get(path):
            seen.append(path)
            return [{"lead_id": "L1", "value_cents": 49700, "updated_at": "2026-12-01"}, {"lead_id": "L1", "value_cents": 19700, "updated_at": "2026-11-01"}]
        out = A.clients_text(rpc=lambda n, a: rows, get=get)
        self.assertIn("Signed: $497 a month from 1 active client", out, "the latest amount per client; a cancelled client never counts")
        self.assertIn("1 with no amount on file", out)
        self.assertIn("lead_id=in.(L1,L2)", seen[0])
        self.assertIn("stage=eq.won", seen[0])
        def boom(path):
            raise RuntimeError("down")
        self.assertIn("Clients: 2 active", A.clients_text(rpc=lambda n, a: rows, get=boom), "the roster still shows")


if __name__ == "__main__":
    unittest.main()
