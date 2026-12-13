"""Builder pipeline: the right codebase is picked, the copy is cut from the live branch on a jarvis/ branch, the token never lands in
.git/config, changes end as a pushed branch + pull request, and /merge refuses until every check passed or for branches Jarvis didn't open."""
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import hq_repo as R


def sh(cwd, *a):
    subprocess.run(list(a), cwd=cwd, check=True, capture_output=True)


class RepoTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.remote = self.tmp / "remote.git"
        seed = self.tmp / "seed"
        seed.mkdir()
        sh(seed, "git", "init", "-q", "-b", "build/donna-hq-v2")
        sh(seed, "git", "config", "user.email", "t@t"); sh(seed, "git", "config", "user.name", "t")
        (seed / "app.js").write_text("console.log(1)\n")
        sh(seed, "git", "add", "-A"); sh(seed, "git", "commit", "-qm", "init")
        sh(self.tmp, "git", "clone", "-q", "--bare", str(seed), str(self.remote))
        self.env = mock.patch.dict(os.environ, {"GITHUB_TOKEN": "ghp_secret123", "JARVIS_REPO_URL": str(self.remote)})
        self.env.start()
        R._checked_login = "jarvis-bot"

    def tearDown(self):
        self.env.stop()

    def test_target_for(self):
        self.assertEqual(R.target_for("fix the website hero text"), "website")
        self.assertEqual(R.target_for("make Donna's leak report show the date"), "donna")
        self.assertEqual(R.target_for("add a /ping command to yourself"), "jarvis")
        self.assertEqual(R.target_for("repo: jarvis add a test"), "jarvis")
        self.assertIsNone(R.target_for("write a hello world script"))

    def test_prepare_finish_and_no_token_in_git_config(self):
        r = R.prepare("donna", "Show the date on leak reports", self.tmp / "ws")
        self.assertTrue(r["branch"].startswith("jarvis/"))
        self.assertNotIn("ghp_secret123", (Path(r["path"]) / ".git" / "config").read_text())
        self.assertIsNone(R.finish(r, "x", "nothing"), "no change, no pull request")
        (Path(r["path"]) / "app.js").write_text("console.log(2)\n")
        with mock.patch.object(R, "_api", return_value={"number": 7, "html_url": "https://github.com/x/pull/7"}) as api:
            pr = R.finish(r, "Show the date on leak reports", "Changed app.js")
        self.assertEqual((pr["number"], pr["files"]), (7, ["app.js"]))
        body = api.call_args.args[2]
        self.assertEqual((body["head"], body["base"]), (r["branch"], "build/donna-hq-v2"))
        out = subprocess.run(["git", "branch", "--list", r["branch"]], cwd=self.remote, capture_output=True, text=True).stdout
        self.assertIn(r["branch"], out, "branch pushed")
        # a second prepare starts clean from the live branch again
        r2 = R.prepare("donna", "another", self.tmp / "ws")
        self.assertEqual((Path(r2["path"]) / "app.js").read_text(), "console.log(1)\n")

    def test_owner_token_is_refused(self):
        R._checked_login = "fendimo"
        with self.assertRaises(R.RepoError):
            R.prepare("donna", "x", self.tmp / "ws")

    def _api(self, conclusion, status="completed", ref="jarvis/x"):
        def f(method, path, body=None):
            if path.endswith("/check-runs?per_page=100"):
                return {"check_runs": [{"name": "unit", "status": status, "conclusion": conclusion}]}
            if method == "PUT":
                self.merged = True
                return {}
            return {"merged": False, "head": {"sha": "abc", "ref": ref}, "base": {"ref": "build/donna-hq-v2"}}
        return f

    def test_merge_only_when_checks_pass_and_only_own_branches(self):
        self.merged = False
        with mock.patch.object(R, "_api", side_effect=self._api("failure")):
            self.assertIn("Not merged", R.merge(7))
        with mock.patch.object(R, "_api", side_effect=self._api(None, "in_progress")):
            self.assertIn("still running", R.merge(7))
        with mock.patch.object(R, "_api", side_effect=self._api("success", ref="feature/human")):
            self.assertIn("only merge pull requests I opened", R.merge(7))
        self.assertFalse(self.merged)
        with mock.patch.object(R, "_api", side_effect=self._api("success")):
            self.assertIn("Merged #7", R.merge(7))
        self.assertTrue(self.merged)


if __name__ == "__main__":
    unittest.main()
