"""The $1M/month plan in Jarvis: phase and gate from the date, Donna's 7-day numbers against the weekly targets on Mondays, the owner's
checklist with ticks, plan context in Jarvis's orders, and /setkey for the free-model keys landing on Jarvis."""
import json
import unittest
from datetime import date

import hq_plan as P

REPORT = ("34 email(s) waiting for your OK.\nClients: 2 active.\n"
          "Last 7 days: 97 prospects found, 47 Leak Reports made, 120 emails sent, 9 reports opened, 4 replies, 6 audits booked, 1 won. Reply rate 3%.")


class PlanTests(unittest.TestCase):
    def test_phase_and_gate(self):
        self.assertEqual(P.phase_for(date(2026, 12, 14))["n"], 1)
        self.assertEqual(P.phase_for(date(2027, 6, 1))["n"], 2)
        self.assertEqual(P.phase_for(date(2031, 1, 1))["n"], 3)
        lines = P.status_lines(REPORT, date(2026, 12, 15), set(), weekly=False)
        self.assertIn("Phase 1: Prove it", lines[0]); self.assertIn("106 days left", lines[0])
        self.assertIn("Paying clients now: 2 of 20", lines[1])
        self.assertEqual(len(lines), 2, "no scoreboard on a normal day")

    def test_monday_scoreboard_and_checklist(self):
        lines = P.status_lines(REPORT, date(2026, 12, 14), {1, 2})        # a Monday
        text = "\n".join(lines)
        self.assertIn("✗ Leak Reports made: 47 (target 100)", text)
        self.assertIn("✓ Emails sent: 120 (target 100)", text)
        self.assertIn("✓ Audits booked: 6 (target 6)", text)
        self.assertIn("Reply rate: 3%", text)
        self.assertIn(f"Waiting on you ({len(P.CHECKLIST) - 2})", text)
        self.assertNotIn("Mailing address", text, "ticked items drop off")

    def test_unparsable_report_still_gives_phase(self):
        lines = P.status_lines("", date(2026, 12, 14), set())
        self.assertIn("Phase 1", lines[0]); self.assertNotIn("This week vs the plan", "\n".join(lines))

    def test_mark_done_persists(self):
        box = {}
        self.assertIn("Ticked: Mailing address", P.mark_done(1, box.get, lambda n, v, note: box.__setitem__(n, v)))
        self.assertEqual(json.loads(box["plan/checklist_done"]), [1])
        self.assertIn("Pick a number", P.mark_done(99, box.get, lambda *a: None))

    def test_review_context_names_targets(self):
        c = P.review_context(date(2026, 12, 14))
        self.assertIn("Phase 1", c); self.assertIn("Audits booked 6/week", c)


if __name__ == "__main__":
    unittest.main()
