"""
Builder pipeline (Dec 13 2026, owner: "Jarvis needs to be able to update things"): /build on a real codebase.

  /build <what to change> mentioning Jarvis, Donna (app / office / HQ) or the website
    -> fresh copy of that codebase in the build workspace, on a new branch from its live branch
    -> the existing plan -> owner approval -> build flow edits it (same permission gate: no pushes, no secrets)
    -> Jarvis commits, pushes the branch and opens a pull request; the repo's own checks run on it
  /merge <number>  (owner only) -> merges once every check passed; Railway then deploys the live branch by itself
  /deploys         -> whether the last deploy of Jarvis and Donna succeeded

The GitHub token (GITHUB_TOKEN) never reaches the coding agent: _build_env blanks every secret-looking variable, and the token is passed to
git only as a per-command header from this process, never written into the copy's .git/config.
"""
from __future__ import annotations

import base64
import json
import logging
import os
import re
import subprocess
import time
import urllib.request
from pathlib import Path

logger = logging.getLogger(__name__)

REPO = os.environ.get("JARVIS_REPO", "thedonnasystem/jarvis")
API = "https://api.github.com"
# What each target is, the live branch Railway deploys from, and where its code lives in the repo.
TARGETS = {
    "jarvis": {"base": os.environ.get("JARVIS_BASE_BRANCH", "claude/telegram-claude-bot-59nusk"), "dir": ".",
               "label": "Jarvis"},
    "donna": {"base": "build/donna-hq-v2", "dir": "sites/donna-hq", "label": "Donna's office and Donna HQ"},
    "website": {"base": "build/donna-site-r", "dir": "sites/donna", "label": "the Donna.AI website"},
}
_WORDS = [
    ("website", re.compile(r"\b(website|web ?site|landing page|site|homepage|calculator|hero|astro)\b", re.I)),
    ("donna", re.compile(r"\b(donna|donna'?s|leak report|prospect|office|donna hq|studio|videos?)\b", re.I)),
    ("jarvis", re.compile(r"\b(jarvis|yourself|your code|you(r)? (bot|commands?))\b", re.I)),
]


class RepoError(Exception):
    pass


def enabled() -> bool:
    return bool(os.environ.get("GITHUB_TOKEN"))


def target_for(text: str) -> str | None:
    """Which codebase a /build request is about; None = a plain scratch build (the old behaviour)."""
    m = re.search(r"\b(?:in|on|repo:?)\s*(jarvis|donna|website)\b", text or "", re.I)
    if m:
        return m.group(1).lower()
    for key, rx in _WORDS:
        if rx.search(text or ""):
            return key
    return None


def _auth_header() -> str:
    tok = os.environ.get("GITHUB_TOKEN", "")
    return "AUTHORIZATION: basic " + base64.b64encode(f"x-access-token:{tok}".encode()).decode()


def _git(cwd: Path, *args: str, auth: bool = False, timeout: int = 300) -> str:
    cmd = ["git"] + (["-c", f"http.extraheader={_auth_header()}"] if auth else []) + list(args)
    r = subprocess.run(cmd, cwd=str(cwd), capture_output=True, text=True, timeout=timeout,
                       env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})
    if r.returncode != 0:
        msg = (r.stderr or r.stdout or "").replace(os.environ.get("GITHUB_TOKEN", "\0"), "***")
        raise RepoError(f"git {args[0]} failed: {msg.strip()[:300]}")
    return r.stdout


def _slug(text: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", (text or "change").lower()).strip("-")
    return (s[:40] or "change").strip("-")


OWNER_LOGIN = "fendimo"     # ops/PROTECTED_PATHS.json owner_login: his approval is the gate, so his token must never be Jarvis's
_checked_login: str | None = None


def _machine_account() -> None:
    """Same rule as the self-edit pipeline: the token must belong to a machine account, never the owner's (an owner token could approve
    protected changes on his behalf)."""
    global _checked_login
    if _checked_login is None:
        _checked_login = str(_api("GET", "/user").get("login", "")).lower()
    if not _checked_login or _checked_login == OWNER_LOGIN:
        raise RepoError("the GitHub token must belong to a separate machine account, not the owner's own account")


def prepare(key: str, task: str, workspace: Path) -> dict:
    """A clean copy of the target's live branch on a new branch. Returns {key, path, base, branch, dir}."""
    _machine_account()
    t = TARGETS[key]
    root = workspace / "repos" / key
    url = os.environ.get("JARVIS_REPO_URL") or f"https://github.com/{REPO}.git"
    if (root / ".git").exists():
        _git(root, "fetch", "--depth", "50", "origin", t["base"], auth=True)
        _git(root, "checkout", "-B", t["base"], "FETCH_HEAD")
        _git(root, "reset", "--hard", "FETCH_HEAD")
        _git(root, "clean", "-fdx", "-e", "node_modules")
    else:
        root.parent.mkdir(parents=True, exist_ok=True)
        _git(root.parent, "clone", "--depth", "50", "--branch", t["base"], url, str(root), auth=True, timeout=600)
    _git(root, "config", "user.name", "Jarvis")
    _git(root, "config", "user.email", "jarvis@users.noreply.github.com")
    branch = f"jarvis/{time.strftime('%Y%m%d-%H%M')}-{_slug(task)}"
    _git(root, "checkout", "-b", branch)
    return {"key": key, "path": str(root), "base": t["base"], "branch": branch, "dir": t["dir"], "label": t["label"]}


def _api(method: str, path: str, body: dict | None = None) -> dict:
    req = urllib.request.Request(API + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Authorization": "Bearer " + os.environ.get("GITHUB_TOKEN", ""), "Accept": "application/vnd.github+json",
                                          "User-Agent": "Jarvis/1.0", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            raw = r.read()
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        try:
            msg = json.loads(e.read()).get("message", "")
        except Exception:
            msg = ""
        raise RepoError(f"GitHub {e.code}: {msg[:200]}") from None


def finish(repo: dict, task: str, summary: str) -> dict | None:
    """Commit what changed, push the branch, open a pull request. None when nothing changed."""
    root = Path(repo["path"])
    if not _git(root, "status", "--porcelain").strip():
        return None
    _git(root, "add", "-A")
    title = f"Jarvis: {task.strip()[:70]}"
    _git(root, "commit", "-q", "-m", f"{title}\n\nRequested by the owner in Telegram (/build).\n\n{summary.strip()[:3000]}")
    _git(root, "push", "-u", "origin", repo["branch"], auth=True, timeout=300)
    files = [l for l in _git(root, "show", "--name-only", "--format=", "HEAD").splitlines() if l]
    pr = _api("POST", f"/repos/{REPO}/pulls", {"title": title, "head": repo["branch"], "base": repo["base"],
                                                 "body": f"Requested by the owner via Jarvis /build.\n\nTask: {task.strip()[:500]}\n\n"
                                                         f"What Jarvis says it did:\n{summary.strip()[:4000]}\n\nFiles: {len(files)}\n\n"
                                                         "Merge with /merge in Telegram once the checks pass; Railway deploys the live branch."})
    return {"number": pr.get("number"), "url": pr.get("html_url"), "files": files}


def checks(number: int) -> tuple[str, str]:
    """('passed' | 'running' | 'failed' | 'none', detail) for a pull request's head commit."""
    pr = _api("GET", f"/repos/{REPO}/pulls/{int(number)}")
    if pr.get("merged"):
        return "merged", "already merged"
    sha = (pr.get("head") or {}).get("sha", "")
    runs = _api("GET", f"/repos/{REPO}/commits/{sha}/check-runs?per_page=100").get("check_runs", [])
    if not runs:
        return "none", "no checks have reported yet"
    if any(r.get("status") != "completed" for r in runs):
        return "running", f"{sum(r.get('status') != 'completed' for r in runs)} check(s) still running"
    bad = [r["name"] for r in runs if r.get("conclusion") not in ("success", "neutral", "skipped")]
    return ("failed", "failed: " + ", ".join(bad)) if bad else ("passed", f"{len(runs)} check(s) passed")


def merge(number: int) -> str:
    """Owner-only (the /merge command checks that). Merges only when every check passed."""
    state, detail = checks(number)
    if state == "merged":
        return f"#{number} is already merged."
    if state != "passed":
        return f"Not merged: {detail}. I'll only merge once every check has passed."
    pr = _api("GET", f"/repos/{REPO}/pulls/{int(number)}")
    if not str((pr.get("head") or {}).get("ref", "")).startswith("jarvis/"):
        return "Not merged: I only merge pull requests I opened myself (branches starting with jarvis/)."
    _api("PUT", f"/repos/{REPO}/pulls/{int(number)}/merge", {"merge_method": "squash"})
    base = (pr.get("base") or {}).get("ref", "")
    label = next((t["label"] for t in TARGETS.values() if t["base"] == base), base)
    return f"Merged #{number}. Railway deploys {label} in about 2 minutes; send /deploys to check it went live."
