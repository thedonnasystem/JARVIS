"""
Telegram <-> Claude bridge bot.

Reads your Telegram bot token and Anthropic API key from environment
variables (loaded from a local .env file - see .env.example). Never
edit this file to add secrets.
"""

import asyncio
import itertools
import json
import logging
import os
import re
import sqlite3
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

import psycopg2
import psycopg2.extras
from anthropic import Anthropic, APIError
from claude_agent_sdk import (
    AssistantMessage,
    ClaudeAgentOptions,
    ClaudeSDKClient,
    ResultMessage,
    SystemMessage,
    TextBlock,
    ToolUseBlock,
    query,
)
from claude_agent_sdk.types import PermissionResultAllow, PermissionResultDeny
from dotenv import load_dotenv

import hq
import hq_core
import hq_engine
import hq_executor
import hq_commands
import hq_meter
import hq_llm
import hq_open_brain
import hq_web
import hq_waterfall
import hq_repo
from telegram import InlineKeyboardButton, InlineKeyboardMarkup, Update
from telegram.constants import ChatAction
from telegram.ext import (
    Application,
    CallbackQueryHandler,
    CommandHandler,
    ContextTypes,
    MessageHandler,
    filters,
)

load_dotenv()

TELEGRAM_BOT_TOKEN = os.environ.get("TELEGRAM_BOT_TOKEN")
ANTHROPIC_API_KEY = os.environ.get("ANTHROPIC_API_KEY")
CLAUDE_MODEL = os.environ.get("CLAUDE_MODEL", "claude-opus-4-8")
SYSTEM_PROMPT = os.environ.get(
    "SYSTEM_PROMPT", "You are a helpful assistant, chatting with the user over Telegram."
)
# Chairman instruction (Nov 16 2026): on every channel Jarvis addresses the Chairman as "sir". Appended last so a custom SYSTEM_PROMPT keeps it.
SYSTEM_PROMPT = SYSTEM_PROMPT.rstrip() + '\nAlways address the user (the Chairman) as "sir".'

# Only this Telegram user id may use /build - find yours via @userinfobot.
JARVIS_OWNER_ID = os.environ.get("JARVIS_OWNER_ID")

# Where /build reads and writes files. Defaults to a folder that sits next to
# (not inside) this bot's own repo, so it never touches the bot's own code.
WORKSPACE_DIR = Path(
    os.environ.get(
        "WORKSPACE_DIR", str(Path(__file__).resolve().parent.parent / "jarvis-projects")
    )
).resolve()

# /build spending: every session reserves its whole ceiling at the HQ spend gateway first (kill switch, caps, focus mode all apply).
# The gateway will never grant more than the builder agent's remaining daily cap, so raising this number cannot raise real spend.
BUILD_SESSION_CENTS = int(os.environ.get("BUILD_SESSION_CENTS", "50"))
BUILD_PLAN_SHARE = 0.3  # the plan phase may use up to 30% of the session ceiling; the build phase gets the rest

# Webhook Jarvis calls when you ask it to kick off your Make.com scenario.
MAKE_WEBHOOK_URL = os.environ.get("MAKE_WEBHOOK_URL")

# Self-hosted n8n instance Jarvis can build and trigger workflows in.
N8N_BASE_URL = os.environ.get("N8N_BASE_URL", "").rstrip("/")
N8N_API_KEY = os.environ.get("N8N_API_KEY")

# Google Calendar (device-code OAuth flow - no redirect URI needed since Jarvis
# is Telegram-only). See /connectcalendar. The refresh token this produces is
# stored in its own oauth_tokens table (Postgres) - deliberately NOT the
# shared `memory` table any agent can recall(), and NOT a plaintext file.
# This is an interim home for it until Phase 3 wires up the Bitwarden vault.
GOOGLE_CLIENT_ID = os.environ.get("GOOGLE_CLIENT_ID")
GOOGLE_CLIENT_SECRET = os.environ.get("GOOGLE_CLIENT_SECRET")
GOOGLE_DEVICE_CODE_URL = "https://oauth2.googleapis.com/device/code"
GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"
GOOGLE_CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar"
CALENDAR_API_BASE = "https://www.googleapis.com/calendar/v3"

# Bitwarden Secrets Manager - the real vault (Phase 3). Uses a machine-account
# access token (not Moe's master password) so Jarvis can store/retrieve
# credentials autonomously. BW_ACCESS_TOKEN/BW_ORGANIZATION_ID are generated
# once by Moe in the Bitwarden web vault (Secrets Manager > machine accounts)
# and pasted into Railway's Variables - same pattern as every other API key
# this bot already uses, and NOT Moe's actual account password.
BW_ACCESS_TOKEN = os.environ.get("BW_ACCESS_TOKEN")
BW_ORGANIZATION_ID = os.environ.get("BW_ORGANIZATION_ID")
BW_PROJECT_ID = os.environ.get("BW_PROJECT_ID")  # optional - default project for new secrets
# Built-in vault (hq_vault): used when Bitwarden is not set up. VAULT_KEY lives only in
# Railway Variables; the database holds AES-256-GCM ciphertext only.
try:
    import hq_vault
    VAULT_KEY = hq_vault.parse_key(os.environ.get("VAULT_KEY"))
    if VAULT_KEY is None and os.environ.get("RAILWAY_VOLUME_MOUNT_PATH"):
        # No VAULT_KEY variable: keep the key on the service's private volume (created once, 0600),
        # away from the ciphertext in the database. Set VAULT_KEY to take over from the file.
        VAULT_KEY = hq_vault.key_from_file(os.path.join(os.environ["RAILWAY_VOLUME_MOUNT_PATH"], ".jarvis_vault.key"))
except Exception as _e:  # a malformed key disables the built-in vault, never crashes the bot
    hq_vault, VAULT_KEY = None, None
    logging.getLogger(__name__).warning("built-in vault disabled: %s", _e)

# How long an approval request waits for a yes/no tap before giving up.
APPROVAL_TIMEOUT_SECONDS = 300

MAX_TURNS = 20  # how many past messages (user+assistant) to keep per chat
TELEGRAM_MESSAGE_LIMIT = 4096
DB_PATH = os.environ.get("DB_PATH", "conversations.db")

# Shared memory now lives in Postgres (set by Railway's Postgres plugin) so
# every agent function reads/writes the same store. Falls back to the local
# SQLite file if DATABASE_URL isn't set (e.g. running outside Railway) so the
# bot still works, just without cross-restart shared memory guarantees.
DATABASE_URL = os.environ.get("DATABASE_URL")
IS_POSTGRES = bool(DATABASE_URL)

# How many shared-memory entries an agent pulls in as context by default.
MEMORY_RECALL_LIMIT = 10

logging.basicConfig(
    format="%(asctime)s - %(name)s - %(levelname)s - %(message)s", level=logging.INFO
)
logger = logging.getLogger(__name__)
# httpx logs every request URL at INFO, and Telegram puts the bot token in that URL.
# Keep the token out of the deploy logs.
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)

anthropic_client = Anthropic(api_key=ANTHROPIC_API_KEY)


def get_conn():
    """Return a DB-API connection - Postgres in production, SQLite as a
    local-only fallback if DATABASE_URL isn't set."""
    if IS_POSTGRES:
        return psycopg2.connect(DATABASE_URL)
    return sqlite3.connect(DB_PATH)


def init_db() -> None:
    """Create the conversation history table if it doesn't exist yet."""
    if IS_POSTGRES:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS messages (
                    id SERIAL PRIMARY KEY,
                    chat_id BIGINT NOT NULL,
                    role TEXT NOT NULL,
                    content TEXT NOT NULL,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
                )
                """
            )
            cur.execute(
                "CREATE INDEX IF NOT EXISTS idx_messages_chat_id ON messages (chat_id, id)"
            )
        return
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                chat_id INTEGER NOT NULL,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            )
            """
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_messages_chat_id ON messages (chat_id, id)"
        )


def load_history(chat_id: int) -> list[dict]:
    """Load this chat's saved conversation, oldest message first."""
    if IS_POSTGRES:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute(
                "SELECT role, content FROM messages WHERE chat_id = %s ORDER BY id ASC",
                (chat_id,),
            )
            rows = cur.fetchall()
        return [{"role": role, "content": content} for role, content in rows]
    with sqlite3.connect(DB_PATH) as conn:
        rows = conn.execute(
            "SELECT role, content FROM messages WHERE chat_id = ? ORDER BY id ASC",
            (chat_id,),
        ).fetchall()
    return [{"role": role, "content": content} for role, content in rows]


def save_message(chat_id: int, role: str, content: str) -> None:
    """Persist one message and trim old ones beyond MAX_TURNS for this chat."""
    if IS_POSTGRES:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute(
                "INSERT INTO messages (chat_id, role, content) VALUES (%s, %s, %s)",
                (chat_id, role, content),
            )
            cur.execute(
                """
                DELETE FROM messages
                WHERE chat_id = %s AND id NOT IN (
                    SELECT id FROM messages WHERE chat_id = %s ORDER BY id DESC LIMIT %s
                )
                """,
                (chat_id, chat_id, MAX_TURNS),
            )
        return
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute(
            "INSERT INTO messages (chat_id, role, content) VALUES (?, ?, ?)",
            (chat_id, role, content),
        )
        conn.execute(
            """
            DELETE FROM messages
            WHERE chat_id = ? AND id NOT IN (
                SELECT id FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT ?
            )
            """,
            (chat_id, chat_id, MAX_TURNS),
        )


def clear_history(chat_id: int) -> None:
    if IS_POSTGRES:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute("DELETE FROM messages WHERE chat_id = %s", (chat_id,))
        return
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute("DELETE FROM messages WHERE chat_id = ?", (chat_id,))


def init_n8n_registry() -> None:
    """Create the table that maps workflow names to n8n ids/webhooks.

    n8n itself is the source of truth for workflow content; this table just
    lets Jarvis look a workflow up by the plain-English name the user used,
    without having to search n8n every time.
    """
    if IS_POSTGRES:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS n8n_workflows (
                    name TEXT PRIMARY KEY,
                    workflow_id TEXT NOT NULL,
                    webhook_path TEXT,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
                )
                """
            )
        return
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS n8n_workflows (
                name TEXT PRIMARY KEY,
                workflow_id TEXT NOT NULL,
                webhook_path TEXT,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            )
            """
        )


def save_n8n_workflow(name: str, workflow_id: str, webhook_path: str | None) -> None:
    if IS_POSTGRES:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO n8n_workflows (name, workflow_id, webhook_path)
                VALUES (%s, %s, %s)
                ON CONFLICT (name) DO UPDATE
                    SET workflow_id = EXCLUDED.workflow_id,
                        webhook_path = EXCLUDED.webhook_path
                """,
                (name, workflow_id, webhook_path),
            )
        return
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute(
            "INSERT OR REPLACE INTO n8n_workflows (name, workflow_id, webhook_path) "
            "VALUES (?, ?, ?)",
            (name, workflow_id, webhook_path),
        )


def get_n8n_workflow(name: str) -> tuple[str, str | None] | None:
    """Case-insensitive lookup of a previously-registered workflow by name."""
    if IS_POSTGRES:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute(
                "SELECT workflow_id, webhook_path FROM n8n_workflows WHERE name ILIKE %s",
                (name,),
            )
            return cur.fetchone()
    with sqlite3.connect(DB_PATH) as conn:
        row = conn.execute(
            "SELECT workflow_id, webhook_path FROM n8n_workflows "
            "WHERE name = ? COLLATE NOCASE",
            (name,),
        ).fetchone()
    return row


# --- OAuth token storage (interim - migrates to Bitwarden in Phase 3) ------
#
# Deliberately a separate table from `memory`: it is never read by
# recall_memory or any agent, and it's not a plaintext file in the repo. This
# is the least-bad option available before the Bitwarden vault (Phase 3)
# exists - it will be migrated then.

def init_oauth_tokens() -> None:
    if IS_POSTGRES:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS oauth_tokens (
                    provider TEXT PRIMARY KEY,
                    refresh_token TEXT NOT NULL,
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
                )
                """
            )
        return
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS oauth_tokens (
                provider TEXT PRIMARY KEY,
                refresh_token TEXT NOT NULL,
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            )
            """
        )


def save_refresh_token(provider: str, token: str) -> None:
    if IS_POSTGRES:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO oauth_tokens (provider, refresh_token, updated_at)
                VALUES (%s, %s, now())
                ON CONFLICT (provider) DO UPDATE
                    SET refresh_token = EXCLUDED.refresh_token, updated_at = now()
                """,
                (provider, token),
            )
        return
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute(
            "INSERT OR REPLACE INTO oauth_tokens (provider, refresh_token) VALUES (?, ?)",
            (provider, token),
        )


def get_refresh_token(provider: str) -> str | None:
    if IS_POSTGRES:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute(
                "SELECT refresh_token FROM oauth_tokens WHERE provider = %s", (provider,)
            )
            row = cur.fetchone()
    else:
        with sqlite3.connect(DB_PATH) as conn:
            row = conn.execute(
                "SELECT refresh_token FROM oauth_tokens WHERE provider = ?", (provider,)
            ).fetchone()
    return row[0] if row else None


# --- Recurring reminders -----------------------------------------------------
#
# Persisted so they survive restarts/redeploys - main() reschedules every
# active row into the JobQueue on startup.

def init_reminders() -> None:
    if IS_POSTGRES:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS reminders (
                    id SERIAL PRIMARY KEY,
                    chat_id BIGINT NOT NULL,
                    text TEXT NOT NULL,
                    interval_minutes INTEGER,
                    next_fire_at TIMESTAMPTZ NOT NULL,
                    active BOOLEAN NOT NULL DEFAULT true,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
                )
                """
            )
        return
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS reminders (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                chat_id INTEGER NOT NULL,
                text TEXT NOT NULL,
                interval_minutes INTEGER,
                next_fire_at TEXT NOT NULL,
                active INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            )
            """
        )


def add_reminder_db(
    chat_id: int, text: str, next_fire_at: datetime, interval_minutes: int | None
) -> int:
    if IS_POSTGRES:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO reminders (chat_id, text, interval_minutes, next_fire_at)
                VALUES (%s, %s, %s, %s) RETURNING id
                """,
                (chat_id, text, interval_minutes, next_fire_at),
            )
            return cur.fetchone()[0]
    with sqlite3.connect(DB_PATH) as conn:
        cur = conn.execute(
            "INSERT INTO reminders (chat_id, text, interval_minutes, next_fire_at) "
            "VALUES (?, ?, ?, ?)",
            (chat_id, text, interval_minutes, next_fire_at.isoformat()),
        )
        return cur.lastrowid


def list_active_reminders() -> list[dict]:
    if IS_POSTGRES:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute(
                "SELECT id, chat_id, text, interval_minutes, next_fire_at FROM reminders "
                "WHERE active = true"
            )
            rows = cur.fetchall()
    else:
        with sqlite3.connect(DB_PATH) as conn:
            rows = conn.execute(
                "SELECT id, chat_id, text, interval_minutes, next_fire_at FROM reminders "
                "WHERE active = 1"
            ).fetchall()
    return [
        {"id": r[0], "chat_id": r[1], "text": r[2], "interval_minutes": r[3], "next_fire_at": r[4]}
        for r in rows
    ]


def deactivate_reminder(reminder_id: int) -> None:
    if IS_POSTGRES:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute("UPDATE reminders SET active = false WHERE id = %s", (reminder_id,))
        return
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute("UPDATE reminders SET active = 0 WHERE id = ?", (reminder_id,))


# --- Bitwarden vault index ---------------------------------------------------
#
# Stores ONLY a name -> Bitwarden secret-id mapping, never the credential
# value itself. The value only ever exists inside Bitwarden's encrypted vault,
# decrypted transiently in-process when fetched. This table is what lets
# Jarvis look a credential up by a human name ("AAA Adoption Stripe key")
# instead of needing the raw UUID.

def init_vault_index() -> None:
    if IS_POSTGRES:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS vault_index (
                    name TEXT PRIMARY KEY,
                    secret_id TEXT NOT NULL,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
                )
                """
            )
        return
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS vault_index (
                name TEXT PRIMARY KEY,
                secret_id TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            )
            """
        )


def save_vault_index(name: str, secret_id: str) -> None:
    if IS_POSTGRES:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO vault_index (name, secret_id) VALUES (%s, %s)
                ON CONFLICT (name) DO UPDATE SET secret_id = EXCLUDED.secret_id
                """,
                (name, secret_id),
            )
        return
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute(
            "INSERT OR REPLACE INTO vault_index (name, secret_id) VALUES (?, ?)",
            (name, secret_id),
        )


def get_vault_secret_id(name: str) -> str | None:
    if IS_POSTGRES:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute("SELECT secret_id FROM vault_index WHERE name ILIKE %s", (name,))
            row = cur.fetchone()
    else:
        with sqlite3.connect(DB_PATH) as conn:
            row = conn.execute(
                "SELECT secret_id FROM vault_index WHERE name = ? COLLATE NOCASE", (name,)
            ).fetchone()
    return row[0] if row else None


def init_vault_local() -> None:
    """Ciphertext store for the built-in vault (hq_vault). Never holds a readable value."""
    ddl = "CREATE TABLE IF NOT EXISTS vault_local (id TEXT PRIMARY KEY, name TEXT NOT NULL, blob TEXT NOT NULL, created_at {ts})"
    if IS_POSTGRES:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute(ddl.format(ts="TIMESTAMPTZ NOT NULL DEFAULT now()"))
        return
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute(ddl.format(ts="TEXT NOT NULL DEFAULT (datetime('now'))"))


def _vault_local_put(sid: str, name: str, blob: str) -> None:
    if IS_POSTGRES:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute("INSERT INTO vault_local (id, name, blob) VALUES (%s, %s, %s)", (sid, name, blob))
        return
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute("INSERT INTO vault_local (id, name, blob) VALUES (?, ?, ?)", (sid, name, blob))


def _vault_local_load(sid: str) -> str | None:
    if IS_POSTGRES:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute("SELECT blob FROM vault_local WHERE id = %s", (sid,))
            row = cur.fetchone()
    else:
        with sqlite3.connect(DB_PATH) as conn:
            row = conn.execute("SELECT blob FROM vault_local WHERE id = ?", (sid,)).fetchone()
    return row[0] if row else None


def list_vault_names() -> list[str]:
    if IS_POSTGRES:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute("SELECT name FROM vault_index ORDER BY name")
            rows = cur.fetchall()
    else:
        with sqlite3.connect(DB_PATH) as conn:
            rows = conn.execute("SELECT name FROM vault_index ORDER BY name").fetchall()
    return [r[0] for r in rows]


# --- Shared memory ----------------------------------------------------------
#
# One store every agent function reads from and writes to. This is what lets
# Jarvis answer "what's already been done" without re-asking Moe, and lets
# e.g. the Builder Agent pick up findings the Research Agent saved earlier.

def init_memory() -> None:
    if IS_POSTGRES:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute(
                """
                CREATE TABLE IF NOT EXISTS memory (
                    id SERIAL PRIMARY KEY,
                    agent TEXT NOT NULL,
                    category TEXT NOT NULL,
                    key TEXT,
                    value TEXT NOT NULL,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
                )
                """
            )
            cur.execute("CREATE INDEX IF NOT EXISTS idx_memory_category ON memory (category)")
        return
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS memory (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                agent TEXT NOT NULL,
                category TEXT NOT NULL,
                key TEXT,
                value TEXT NOT NULL,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            )
            """
        )
        conn.execute("CREATE INDEX IF NOT EXISTS idx_memory_category ON memory (category)")


def remember(agent: str, category: str, value: str, key: str | None = None) -> None:
    """Log one decision/finding/result to shared memory."""
    if IS_POSTGRES:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute(
                "INSERT INTO memory (agent, category, key, value) VALUES (%s, %s, %s, %s)",
                (agent, category, key, value),
            )
        return
    with sqlite3.connect(DB_PATH) as conn:
        conn.execute(
            "INSERT INTO memory (agent, category, key, value) VALUES (?, ?, ?, ?)",
            (agent, category, key, value),
        )


def recall(
    query: str | None = None,
    category: str | None = None,
    agent: str | None = None,
    limit: int = MEMORY_RECALL_LIMIT,
) -> list[dict]:
    """Search shared memory, most recent first."""
    clauses = []
    params: list = []
    ph = "%s" if IS_POSTGRES else "?"
    like_op = "ILIKE" if IS_POSTGRES else "LIKE"

    if query:
        # Search both the content (value) and the topic label (key) - a
        # follow-up like "build something using that CRM research" often
        # echoes the original topic more than the exact wording of the
        # findings themselves.
        clauses.append(f"(value {like_op} {ph} OR key {like_op} {ph})")
        params.append(f"%{query}%")
        params.append(f"%{query}%")
    if category:
        clauses.append(f"category = {ph}")
        params.append(category)
    if agent:
        clauses.append(f"agent = {ph}")
        params.append(agent)

    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    sql = (
        f"SELECT agent, category, key, value, created_at FROM memory {where} "
        f"ORDER BY id DESC LIMIT {ph}"
    )
    params.append(limit)

    if IS_POSTGRES:
        with get_conn() as conn, conn.cursor() as cur:
            cur.execute(sql, params)
            rows = cur.fetchall()
    else:
        with sqlite3.connect(DB_PATH) as conn:
            rows = conn.execute(sql, params).fetchall()

    return [
        {
            "agent": r[0],
            "category": r[1],
            "key": r[2],
            "value": r[3],
            "created_at": str(r[4]),
        }
        for r in rows
    ]


# In-memory state for the /build feature, keyed by Telegram chat id.
# Ephemeral by design - if the bot restarts mid-build, just run /build again.
build_sessions: dict[int, dict] = {}

# Pending yes/no approval requests (e.g. before building/activating/triggering
# an n8n workflow), keyed by a short request id. Ephemeral by design - if the
# bot restarts while a request is outstanding, it's simply lost and whatever
# was waiting on it will report a denial/timeout.
pending_approvals: dict[str, asyncio.Future] = {}
_approval_id_counter = itertools.count()


async def request_approval(
    context: ContextTypes.DEFAULT_TYPE,
    chat_id: int,
    description: str,
    timeout: float = APPROVAL_TIMEOUT_SECONDS,
) -> bool:
    """Ask the owner to approve an action on Telegram and wait for their tap.

    This is the safety boundary for every build/activate/trigger action Jarvis
    can take in n8n: nothing happens until this returns True. Returns False on
    an explicit deny, a timeout, or if the button is never pressed.
    """
    request_id = f"{chat_id}-{next(_approval_id_counter)}"
    future: asyncio.Future = asyncio.get_running_loop().create_future()
    pending_approvals[request_id] = future

    keyboard = InlineKeyboardMarkup(
        [
            [
                InlineKeyboardButton("✅ Approve", callback_data=f"approve:yes:{request_id}"),
                InlineKeyboardButton("❌ Deny", callback_data=f"approve:no:{request_id}"),
            ]
        ]
    )
    await hq_core.send_to(context.bot, chat_id, description, reply_markup=keyboard)

    try:
        return await asyncio.wait_for(future, timeout=timeout)
    except asyncio.TimeoutError:
        return False
    finally:
        pending_approvals.pop(request_id, None)


async def approval_callback(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    query_cb = update.callback_query
    try:
        await query_cb.answer()
    except Exception:
        # A stale/expired callback_query_id makes Telegram reject the ack
        # with a 400. That's cosmetic - don't let it stop us from actually
        # resolving the approval below.
        logger.warning("answerCallbackQuery failed (likely expired query id); continuing anyway")

    if not _is_owner(query_cb.from_user.id):
        return

    _, decision, request_id = query_cb.data.split(":", 2)
    future = pending_approvals.get(request_id)
    if future is None or future.done():
        await hq_core.edit_callback(query_cb, "This request is no longer active.")
        return

    approved = decision == "yes"
    future.set_result(approved)
    await hq_core.edit_callback(query_cb, "✅ Approved." if approved else "❌ Denied.")


# Bash commands /build will always refuse, even after you've approved a plan.
# This is a best-effort denylist, not a hard sandbox - see the README.
BASH_HARD_BLOCKS = (
    "git push",
    "git remote",
    "sudo ",
    "rm -rf /",
    "mkfs",
    "shutdown",
    "reboot",
    "chmod -r 777 /",
    "> /dev/sd",
    ":(){ :|:& };:",
)

# Matches the `gh` CLI as its own command word (start of string, or after a
# shell separator) so it doesn't false-positive on ordinary words like "high".
GH_CLI_PATTERN = re.compile(r"(^|[;&|]\s*)gh\s")


def _is_dangerous_bash(command: str) -> tuple[bool, str]:
    lowered = command.lower()
    for phrase in BASH_HARD_BLOCKS:
        if phrase in lowered:
            return True, f"contains '{phrase.strip()}'"
    if GH_CLI_PATTERN.search(lowered):
        return True, "uses the GitHub CLI (gh)"
    # Audit review F4b: blanking the child's env does not stop it reading the PARENT's environment through /proc or a dotenv file.
    for needle in ("/proc", "environ", ".env", "$ppid", "printenv"):
        if needle in lowered:
            return True, f"may read process or file secrets ('{needle}')"
    piping_to_shell = any(p in lowered for p in ("| sh", "|sh", "| bash", "|bash"))
    if ("curl" in lowered or "wget" in lowered) and piping_to_shell:
        return True, "downloads and pipes into a shell"
    return False, ""


def _resolve_within_workspace(path_str: str) -> Path | None:
    """Return the resolved path if it's inside WORKSPACE_DIR, else None."""
    candidate = Path(path_str)
    if not candidate.is_absolute():
        candidate = WORKSPACE_DIR / candidate
    try:
        resolved = candidate.resolve()
    except OSError:
        return None
    if resolved == WORKSPACE_DIR or WORKSPACE_DIR in resolved.parents:
        return resolved
    return None


def _snapshot_workspace() -> dict[str, float]:
    """Map every file currently under WORKSPACE_DIR to its last-modified time.

    Used to detect what actually changed on disk during a build, instead of
    trusting the model's tool calls (a requested write may have been denied,
    resolved somewhere other than WORKSPACE_DIR, or simply failed).
    """
    snapshot: dict[str, float] = {}
    if WORKSPACE_DIR.exists():
        for path in WORKSPACE_DIR.rglob("*"):
            if path.is_file():
                snapshot[str(path.relative_to(WORKSPACE_DIR))] = path.stat().st_mtime
    return snapshot


async def build_permission_gate(tool_name, input_data, context):
    """can_use_tool callback for the build phase - the actual safety boundary.

    Runs on every Write/Edit/Bash call once a build is approved and enforces:
    file writes must stay inside WORKSPACE_DIR, and Bash can't push to GitHub,
    run as root, or pipe a download into a shell. The global kill switch also applies
    here: once it is on, no further tool call is allowed and the session is interrupted.
    """
    if await asyncio.to_thread(hq_meter.kill_switch_on):
        return PermissionResultDeny(message="Kill switch is ON: no further tool use.", interrupt=True)
    if tool_name in ("Write", "Edit", "NotebookEdit"):
        file_path = input_data.get("file_path", "")
        if _resolve_within_workspace(file_path) is None:
            return PermissionResultDeny(
                message=(
                    f"'{file_path}' is outside the allowed workspace, so I can't "
                    f"write there. Use an absolute path starting with exactly "
                    f"'{WORKSPACE_DIR}' for every file you create or edit - for "
                    f"example '{WORKSPACE_DIR}/hello.py', not a bare relative "
                    "filename or a path anywhere else."
                )
            )
        return PermissionResultAllow(updated_input=input_data)

    if tool_name in ("Read", "Grep", "Glob"):
        probe = " ".join(str(v) for v in input_data.values()).lower()
        if any(n in probe for n in ("/proc", "environ", ".env")):
            return PermissionResultDeny(message="Reading process environment or dotenv files is blocked.")
        return PermissionResultAllow(updated_input=input_data)

    if tool_name == "Bash":
        command = str(input_data.get("command", ""))
        dangerous, reason = _is_dangerous_bash(command)
        if dangerous:
            return PermissionResultDeny(
                message=f"That command is blocked ({reason}). Try a different approach."
            )
        return PermissionResultAllow(updated_input=input_data)

    return PermissionResultAllow(updated_input=input_data)


def split_for_telegram(text: str) -> list[str]:
    """Telegram rejects messages over 4096 characters - split long replies."""
    if len(text) <= TELEGRAM_MESSAGE_LIMIT:
        return [text]
    chunks = []
    while text:
        chunks.append(text[:TELEGRAM_MESSAGE_LIMIT])
        text = text[TELEGRAM_MESSAGE_LIMIT:]
    return chunks


async def start(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    clear_history(update.effective_chat.id)
    await hq_core.reply_to(update.message, 
        "Hi! I'm connected to Claude. Send me a message and I'll reply.\n"
        "Our conversation is saved, so I'll still remember it if you restart me.\n"
        "Use /reset to clear our conversation history."
    )


async def reset(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    clear_history(update.effective_chat.id)
    await hq_core.reply_to(update.message, "Conversation history cleared.")


# Audit hardening (AUDIT_PATHS.md F4, F5).
# F4: a /build session runs shell commands with the bot's own environment, so a command as simple as `printenv` would hand the model the
# database service key, the mail key and every other secret, and with them a way around every gate in HQ. Blank them for the child process
# (the Agent SDK lets options.env override the inherited environment). Only the model key the session itself needs is kept.
BUILD_ENV_KEEP = frozenset({"ANTHROPIC_API_KEY"})
_SECRET_ENV_NAME = re.compile(
    r"KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|WEBHOOK|DATABASE_URL|SUPABASE|RESEND|MAIL_|TELEGRAM|N8N|GOOGLE|^BW_|^B2_|BACKUP|JARVIS_OWNER|AUTH|DSN|_URL$|^RESTORE_|POSTGRES|PGPASS|PASS", re.I)


def _build_env() -> dict[str, str]:
    return {k: "" for k in os.environ if k not in BUILD_ENV_KEEP and _SECRET_ENV_NAME.search(k)}


# F5: Make.com and n8n triggers are external actions. They were only owner-gated (Make not even approved per call) and neither looked at
# the kill switch. Fails closed: an unreadable kill switch counts as ON.
def _external_action_blocked() -> str | None:
    if hq_meter.kill_switch_on(ttl=0):
        return "Kill switch is ON (or unreadable): no external automation runs until it is switched off."
    return None


# Claude decides when to call this based on the description below - no need
# to match an exact phrase like "kick off my Make scenario".
MAKE_SCENARIO_TOOL = {
    "name": "trigger_make_scenario",
    "description": (
        "Trigger the user's Make.com automation scenario by calling its "
        "webhook. Use this whenever the user asks to kick off, run, trigger, "
        "or start their Make.com scenario, automation, or workflow."
    ),
    "input_schema": {"type": "object", "properties": {}},
}


def _should_offer_make_tool(user_id: int) -> bool:
    # Gated the same way as /build - anyone who messages the bot shouldn't
    # be able to trigger a real automation in your business.
    return bool(MAKE_WEBHOOK_URL) and _is_owner(user_id)


async def trigger_make_webhook() -> str:
    """POST to MAKE_WEBHOOK_URL. Returns a short status string for Claude."""
    if not MAKE_WEBHOOK_URL:
        return "The Make.com webhook isn't configured - MAKE_WEBHOOK_URL is missing from .env."
    blocked = _external_action_blocked()
    if blocked:
        return f"REFUSED: {blocked}"

    def _post() -> str:
        req = urllib.request.Request(
            MAKE_WEBHOOK_URL,
            data=b"{}",
            method="POST",
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            return f"Webhook responded with HTTP {resp.status}."

    try:
        result = await asyncio.to_thread(_post)
        logger.info("Triggered Make.com webhook: %s", result)
        return result
    except urllib.error.HTTPError as e:
        logger.error("Make.com webhook returned an error: %s", e)
        return f"Webhook call failed with HTTP {e.code}."
    except Exception as e:
        logger.exception("Make.com webhook call failed")
        return f"Webhook call failed: {e}"


# --- n8n integration -------------------------------------------------------
#
# Claude decides when to call these based on their descriptions below. Every
# build/activate/trigger action goes through request_approval() first - see
# handle_build_n8n_workflow / handle_trigger_n8n_workflow.

BUILD_N8N_WORKFLOW_TOOL = {
    "name": "build_n8n_workflow",
    "description": (
        "Create and activate a brand-new workflow in the user's self-hosted "
        "n8n instance. Use this when the user asks you to build, create, or "
        "set up a new automation/workflow in n8n. You must construct the "
        "complete n8n workflow JSON yourself: a JSON object with a 'nodes' "
        "array and a 'connections' object, following n8n's node-based "
        "workflow schema (each node needs at minimum id, name, type, "
        "typeVersion, position, and parameters). The workflow MUST include "
        "exactly one Webhook trigger node (type 'n8n-nodes-base.webhook') "
        "with a short unique 'path' (e.g. a slug of the workflow name), so "
        "it can be triggered later with trigger_n8n_workflow. If the user "
        "wants this workflow to run on a recurring schedule (e.g. daily, "
        "hourly), also add a Schedule Trigger node (type "
        "'n8n-nodes-base.scheduleTrigger') configured with that cadence, in "
        "addition to the Webhook node. This tool will NOT run until the "
        "user approves it on Telegram - the result you get back tells you "
        "whether it was approved and whether it succeeded. Do not tell the "
        "user the workflow exists until you see a success result."
    ),
    "input_schema": {
        "type": "object",
        "properties": {
            "name": {
                "type": "string",
                "description": "Short, human-readable workflow name.",
            },
            "workflow_json": {
                "type": "string",
                "description": (
                    "The complete n8n workflow definition as a JSON string "
                    "(a JSON object with 'nodes' and 'connections' keys)."
                ),
            },
            "summary": {
                "type": "string",
                "description": (
                    "One or two plain-English sentences describing what this "
                    "workflow does and what happens when it runs, shown to "
                    "the user in the Telegram approval prompt."
                ),
            },
        },
        "required": ["name", "workflow_json", "summary"],
    },
}

TRIGGER_N8N_WORKFLOW_TOOL = {
    "name": "trigger_n8n_workflow",
    "description": (
        "Immediately run an existing n8n workflow by name, via its webhook "
        "trigger. Use this when the user asks to run, trigger, kick off, or "
        "test a workflow that already exists in n8n - not for building a new "
        "one. This tool will NOT run until the user approves it on Telegram."
    ),
    "input_schema": {
        "type": "object",
        "properties": {
            "name": {
                "type": "string",
                "description": "The workflow's name, as created or listed.",
            }
        },
        "required": ["name"],
    },
}

LIST_N8N_WORKFLOWS_TOOL = {
    "name": "list_n8n_workflows",
    "description": (
        "List workflows that exist in the user's n8n instance, and whether "
        "each is active. Read-only - use this freely when the user asks "
        "what workflows exist or wants a status check; it does not require "
        "approval."
    ),
    "input_schema": {"type": "object", "properties": {}},
}


def _should_offer_n8n_tools(user_id: int) -> bool:
    # Same reasoning as the Make.com tool: only the owner can build/trigger
    # real automations, and only once n8n is actually configured.
    return bool(N8N_BASE_URL) and bool(N8N_API_KEY) and _is_owner(user_id)


def _n8n_request(method: str, path: str, body: dict | None = None) -> dict:
    """Blocking helper - always call via asyncio.to_thread."""
    url = f"{N8N_BASE_URL}{path}"
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={
            "X-N8N-API-KEY": N8N_API_KEY or "",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        raw = resp.read()
        return json.loads(raw) if raw else {}


async def n8n_create_workflow(name: str, workflow_json: dict) -> dict:
    body = {
        "name": name,
        "nodes": workflow_json["nodes"],
        "connections": workflow_json["connections"],
        "settings": workflow_json.get("settings", {}),
    }
    return await asyncio.to_thread(_n8n_request, "POST", "/api/v1/workflows", body)


async def n8n_activate_workflow(workflow_id: str) -> dict:
    return await asyncio.to_thread(
        _n8n_request, "POST", f"/api/v1/workflows/{workflow_id}/activate"
    )


async def n8n_get_workflow(workflow_id: str) -> dict:
    return await asyncio.to_thread(_n8n_request, "GET", f"/api/v1/workflows/{workflow_id}")


async def n8n_list_workflows() -> list[dict]:
    result = await asyncio.to_thread(_n8n_request, "GET", "/api/v1/workflows")
    return result.get("data", [])


def _extract_webhook_path(workflow_json: dict) -> str | None:
    for node in workflow_json.get("nodes", []):
        if node.get("type") == "n8n-nodes-base.webhook":
            return node.get("parameters", {}).get("path")
    return None


async def trigger_webhook_path(path: str) -> str:
    blocked = _external_action_blocked()
    if blocked:
        return f"REFUSED: {blocked}"
    url = f"{N8N_BASE_URL}/webhook/{path.lstrip('/')}"

    def _post() -> int:
        req = urllib.request.Request(
            url, data=b"{}", method="POST", headers={"Content-Type": "application/json"}
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            return resp.status

    status = await asyncio.to_thread(_post)
    return f"Webhook responded with HTTP {status}."


async def handle_build_n8n_workflow(
    tool_input: dict, context: ContextTypes.DEFAULT_TYPE, chat_id: int
) -> str:
    name = tool_input.get("name") or "Untitled workflow"
    summary = tool_input.get("summary", "").strip()
    raw_json = tool_input.get("workflow_json", "")

    try:
        workflow_json = json.loads(raw_json)
    except (json.JSONDecodeError, TypeError) as e:
        return f"Couldn't parse the workflow JSON: {e}. Fix it and try again."

    if not isinstance(workflow_json, dict) or "nodes" not in workflow_json or "connections" not in workflow_json:
        return "The workflow JSON must be an object with 'nodes' and 'connections' keys."

    description = (
        f"🔧 Build n8n workflow: {name}\n\n"
        f"{summary or '(no description given)'}\n\n"
        "This will create it in n8n and activate it. Approve?"
    )
    if not await request_approval(context, chat_id, description):
        return "DENIED: the user did not approve this. Do not create the workflow or tell the user it exists."

    try:
        created = await n8n_create_workflow(name, workflow_json)
        workflow_id = created.get("id")
        if not workflow_id:
            return f"n8n did not return a workflow id. Raw response: {created}"

        await n8n_activate_workflow(workflow_id)
        webhook_path = _extract_webhook_path(workflow_json)
        save_n8n_workflow(name, workflow_id, webhook_path)

        result = f"SUCCESS: created and activated '{name}' (n8n id {workflow_id})."
        if webhook_path:
            result += f" It can be triggered via trigger_n8n_workflow(name='{name}')."
        else:
            result += " It has no Webhook node, so it can't be triggered on demand."
        remember(
            agent="builder",
            category="workflow",
            key=name,
            value=f"Built and activated n8n workflow '{name}' (id {workflow_id}). {summary}",
        )
        return result
    except Exception as e:
        logger.exception("Failed to build n8n workflow")
        return f"FAILED: could not create/activate the workflow in n8n: {e}"


async def handle_trigger_n8n_workflow(
    tool_input: dict, context: ContextTypes.DEFAULT_TYPE, chat_id: int
) -> str:
    name = (tool_input.get("name") or "").strip()
    if not name:
        return "No workflow name was given."

    display_name = name
    webhook_path = None
    row = get_n8n_workflow(name)

    if row:
        _, webhook_path = row
    else:
        # Not built through Jarvis (or the local registry was wiped) - fall
        # back to asking n8n directly.
        try:
            workflows = await n8n_list_workflows()
        except Exception as e:
            return f"Couldn't reach n8n to look up '{name}': {e}"
        match = next(
            (w for w in workflows if w.get("name", "").strip().lower() == name.lower()), None
        )
        if not match:
            return f"No workflow called '{name}' was found. Use list_n8n_workflows to see what exists."
        display_name = match.get("name", name)
        try:
            detail = await n8n_get_workflow(match["id"])
            webhook_path = _extract_webhook_path(detail)
            save_n8n_workflow(display_name, match["id"], webhook_path)
        except Exception:
            logger.exception("Failed to fetch workflow detail from n8n")

    if not webhook_path:
        return f"'{display_name}' has no Webhook trigger node, so it can't be triggered on demand."

    description = f"▶️ Trigger n8n workflow: {display_name}\n\nApprove?"
    if not await request_approval(context, chat_id, description):
        return "DENIED: the user did not approve this. Do not trigger the workflow."

    try:
        result = await trigger_webhook_path(webhook_path)
        remember(
            agent="builder",
            category="workflow",
            key=display_name,
            value=f"Triggered n8n workflow '{display_name}'. {result}",
        )
        return f"SUCCESS: triggered '{display_name}'. {result}"
    except Exception as e:
        logger.exception("Failed to trigger n8n workflow")
        return f"FAILED: could not trigger '{display_name}': {e}"


async def handle_list_n8n_workflows() -> str:
    try:
        workflows = await n8n_list_workflows()
    except Exception as e:
        return f"Couldn't reach n8n: {e}"
    if not workflows:
        return "There are no workflows in n8n yet."
    lines = [
        f"- {w.get('name')} ({'active' if w.get('active') else 'inactive'})"
        for w in workflows
    ]
    return "Workflows in n8n:\n" + "\n".join(lines)


# --- Google Calendar integration --------------------------------------------
#
# Device-code OAuth flow (RFC 8628): Moe visits a URL and types a short code
# once. No redirect URI/web server needed, which fits a Telegram-only bot.
# See /connectcalendar for the one-time setup and get_google_access_token()
# for how every other calendar call gets a live token afterwards.

def _post_form(url: str, data: dict) -> dict:
    """Blocking helper - always call via asyncio.to_thread."""
    encoded = urllib.parse.urlencode(data).encode()
    req = urllib.request.Request(
        url,
        data=encoded,
        method="POST",
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as e:
        body = e.read().decode()
        try:
            return json.loads(body)
        except (json.JSONDecodeError, TypeError):
            return {"error": f"http_{e.code}", "error_description": body[:300]}


def _calendar_request(
    method: str, path: str, access_token: str, body: dict | None = None, params: dict | None = None
) -> dict:
    """Blocking helper - always call via asyncio.to_thread."""
    url = f"{CALENDAR_API_BASE}{path}"
    if params:
        url += "?" + urllib.parse.urlencode(params)
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={"Authorization": f"Bearer {access_token}", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        raw = resp.read()
        return json.loads(raw) if raw else {}


def _google_configured() -> bool:
    return bool(GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET)


async def google_request_device_code() -> dict:
    return await asyncio.to_thread(
        _post_form,
        GOOGLE_DEVICE_CODE_URL,
        {"client_id": GOOGLE_CLIENT_ID, "scope": GOOGLE_CALENDAR_SCOPE},
    )


async def google_poll_for_token(device_code: str) -> dict:
    return await asyncio.to_thread(
        _post_form,
        GOOGLE_TOKEN_URL,
        {
            "client_id": GOOGLE_CLIENT_ID,
            "client_secret": GOOGLE_CLIENT_SECRET,
            "device_code": device_code,
            "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
        },
    )


# Cached in-process so we don't refresh on every single calendar call - a
# fresh access token is good for ~1hr, refresh tokens don't expire on their own.
_google_access_token_cache: dict = {"token": None, "expires_at": 0.0}


async def get_google_access_token() -> str | None:
    """Return a live access token, refreshing via the stored refresh token if
    needed. Returns None if Calendar has never been connected."""
    refresh_token = get_refresh_token("google_calendar")
    if not refresh_token:
        return None

    now = time.time()
    if _google_access_token_cache["token"] and now < _google_access_token_cache["expires_at"] - 60:
        return _google_access_token_cache["token"]

    token_resp = await asyncio.to_thread(
        _post_form,
        GOOGLE_TOKEN_URL,
        {
            "client_id": GOOGLE_CLIENT_ID,
            "client_secret": GOOGLE_CLIENT_SECRET,
            "refresh_token": refresh_token,
            "grant_type": "refresh_token",
        },
    )
    if "access_token" not in token_resp:
        logger.error("Failed to refresh Google access token: %s", token_resp)
        return None

    _google_access_token_cache["token"] = token_resp["access_token"]
    _google_access_token_cache["expires_at"] = now + token_resp.get("expires_in", 3600)
    return _google_access_token_cache["token"]


async def calendar_list_events(time_min: datetime, time_max: datetime) -> list[dict]:
    token = await get_google_access_token()
    if not token:
        raise RuntimeError("Calendar isn't connected yet - run /connectcalendar first.")
    params = {
        "timeMin": time_min.isoformat(),
        "timeMax": time_max.isoformat(),
        "singleEvents": "true",
        "orderBy": "startTime",
    }
    result = await asyncio.to_thread(
        _calendar_request, "GET", "/calendars/primary/events", token, None, params
    )
    return result.get("items", [])


async def calendar_create_event(
    summary: str, start_iso: str, end_iso: str, description: str = ""
) -> dict:
    token = await get_google_access_token()
    if not token:
        raise RuntimeError("Calendar isn't connected yet - run /connectcalendar first.")
    body = {
        "summary": summary,
        "description": description,
        "start": {"dateTime": start_iso},
        "end": {"dateTime": end_iso},
    }
    return await asyncio.to_thread(_calendar_request, "POST", "/calendars/primary/events", token, body)


async def connect_calendar(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    chat_id = update.effective_chat.id
    if not _is_owner(update.effective_user.id):
        return
    if not _google_configured():
        await hq_core.reply_to(update.message, 
            "Google Calendar isn't configured yet - GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET "
            "are missing from Railway's Variables."
        )
        return

    device_resp = await google_request_device_code()
    if "device_code" not in device_resp:
        await hq_core.reply_to(update.message, f"Couldn't start Google sign-in: {device_resp}")
        return

    verification_url = device_resp.get("verification_url") or device_resp.get("verification_uri")
    user_code = device_resp["user_code"]
    interval = device_resp.get("interval", 5)
    expires_in = device_resp.get("expires_in", 1800)
    device_code = device_resp["device_code"]

    await hq_core.reply_to(update.message, 
        "To connect your Google Calendar:\n\n"
        f"1. Go to {verification_url}\n"
        f"2. Enter this code: {user_code}\n\n"
        f"I'll confirm automatically once you approve it (expires in {expires_in // 60} min)."
    )

    async def _poll() -> None:
        nonlocal interval
        deadline = time.monotonic() + expires_in
        while time.monotonic() < deadline:
            await asyncio.sleep(interval)
            token_resp = await google_poll_for_token(device_code)
            if "refresh_token" in token_resp:
                save_refresh_token("google_calendar", token_resp["refresh_token"])
                remember(
                    agent="operations",
                    category="account",
                    key="google_calendar",
                    value="Google Calendar connected via device-code OAuth.",
                )
                await hq_core.send_to(context.bot, chat_id, "✅ Google Calendar connected.")
                return
            error = token_resp.get("error")
            if error == "authorization_pending":
                continue
            if error == "slow_down":
                interval += 5
                continue
            if error in ("access_denied", "expired_token"):
                reason = "denied" if error == "access_denied" else "expired"
                await hq_core.send_to(context.bot, 
                    chat_id, f"Calendar connection {reason} - run /connectcalendar again."
                )
                return
            logger.error("Unexpected device-token response: %s", token_resp)
            await hq_core.send_to(context.bot, 
                chat_id, f"Calendar connection failed: {token_resp}. Try /connectcalendar again."
            )
            return
        await hq_core.send_to(context.bot, 
            chat_id, "Calendar connection timed out - run /connectcalendar again."
        )

    asyncio.create_task(_poll())


# --- Bitwarden Secrets Manager vault ------------------------------------------
#
# Real vault, not shared memory. Authenticates with a machine-account access
# token (BW_ACCESS_TOKEN) - never Moe's master password. This is the store
# every agent should push a credential to instead of remember()ing it.

_bw_client = None
_bw_authenticated = False


def bitwarden_configured() -> bool:
    return bool(BW_ACCESS_TOKEN and BW_ORGANIZATION_ID)


def local_vault_configured() -> bool:
    return bool(hq_vault and VAULT_KEY)


def vault_configured() -> bool:
    """True when either Bitwarden or the built-in encrypted vault can hold a credential."""
    return bitwarden_configured() or local_vault_configured()


def vault_org_id() -> str:
    return BW_ORGANIZATION_ID if bitwarden_configured() else "local"


_local_vault = None


def _get_local_vault():
    global _local_vault
    if not local_vault_configured():
        return None
    if _local_vault is None:
        init_vault_local()
        _local_vault = hq_vault.LocalVault(VAULT_KEY, _vault_local_put, _vault_local_load)
    return _local_vault


def _vault_client():
    """Blocking. Router over Bitwarden (when set up) and the built-in vault: new secrets go to
    Bitwarden if configured, else built-in; built-in ids (lv:...) always open from the built-in vault."""
    if not vault_configured():
        return None
    return hq_vault.Router(_get_bw_client(), _get_local_vault()) if hq_vault else _get_bw_client()


def _get_bw_client():
    """Blocking helper - always call via asyncio.to_thread."""
    global _bw_client, _bw_authenticated
    if not bitwarden_configured():
        return _get_local_vault()
    from bitwarden_sdk import BitwardenClient

    if _bw_client is None:
        _bw_client = BitwardenClient()
    if not _bw_authenticated:
        _bw_client.auth().login_access_token(BW_ACCESS_TOKEN)
        _bw_authenticated = True
    return _bw_client


async def vault_store(key: str, value: str, note: str = "") -> str:
    """Store one credential in the vault. Returns its Bitwarden secret id -
    the value itself is never returned/logged from here."""

    def _create() -> str:
        client = _vault_client()
        if client is None:
            raise RuntimeError("The vault isn't configured.")
        project_ids = [BW_PROJECT_ID] if BW_PROJECT_ID else None
        resp = client.secrets().create(vault_org_id(), key, value, note, project_ids)
        return str(resp.data.id)

    return await asyncio.to_thread(_create)


async def vault_retrieve(secret_id: str) -> str:
    def _get() -> str:
        client = _vault_client()
        if client is None:
            raise RuntimeError("The vault isn't configured.")
        resp = client.secrets().get(secret_id)
        return resp.data.value

    return await asyncio.to_thread(_get)


# --- Recurring reminders / JobQueue ------------------------------------------

async def _fire_reminder(context: ContextTypes.DEFAULT_TYPE) -> None:
    job = context.job
    await hq_core.send_to(context.bot, job.chat_id, f"⏰ Reminder: {job.data['text']}")
    if job.data.get("one_time"):
        deactivate_reminder(job.data["reminder_id"])


def schedule_reminder_job(
    app: Application,
    reminder_id: int,
    chat_id: int,
    text: str,
    first_run_at: datetime,
    interval_minutes: int | None,
) -> None:
    if interval_minutes:
        app.job_queue.run_repeating(
            _fire_reminder,
            interval=interval_minutes * 60,
            first=first_run_at,
            chat_id=chat_id,
            data={"text": text, "reminder_id": reminder_id},
            name=f"reminder-{reminder_id}",
        )
    else:
        app.job_queue.run_once(
            _fire_reminder,
            when=first_run_at,
            chat_id=chat_id,
            data={"text": text, "reminder_id": reminder_id, "one_time": True},
            name=f"reminder-{reminder_id}",
        )


def reschedule_all_reminders(app: Application) -> None:
    """Called once at startup - JobQueue is in-memory only, so every active
    reminder in Postgres needs to be re-registered after every restart."""
    now = datetime.now(timezone.utc)
    for r in list_active_reminders():
        next_fire_at = r["next_fire_at"]
        if isinstance(next_fire_at, str):
            next_fire_at = datetime.fromisoformat(next_fire_at)
        if next_fire_at.tzinfo is None:
            next_fire_at = next_fire_at.replace(tzinfo=timezone.utc)
        if next_fire_at < now:
            # Missed it while the bot was down (redeploy, crash, etc.) - fire
            # soon instead of silently dropping it or instantly spamming.
            next_fire_at = now + timedelta(seconds=10)
        schedule_reminder_job(
            app, r["id"], r["chat_id"], r["text"], next_fire_at, r["interval_minutes"]
        )
        logger.info("Rescheduled reminder #%s for %s", r["id"], next_fire_at)


# --- The five agents --------------------------------------------------------
#
# Jarvis (the main conversation) is the orchestrator: it decides which agent a
# request needs and calls it as a tool. Every agent reads relevant context
# from shared memory before acting and writes its result back, so any other
# agent (or a later conversation) can pick up where it left off without
# re-asking Moe.

RESEARCH_AGENT_TOOL = {
    "name": "research_agent",
    "description": (
        "Research Agent - web research, sourcing, competitive/product "
        "research. Use for questions that need looking something up or "
        "reasoning through options (market research, competitor analysis, "
        "sourcing tools/suppliers/pricing, technical research). It searches "
        "the web when possible and saves its findings to shared memory under "
        "category 'research' so the Builder Agent or a later conversation can "
        "reuse them without Moe repeating himself."
    ),
    "input_schema": {
        "type": "object",
        "properties": {
            "task": {
                "type": "string",
                "description": "The research question or task, as specific as possible.",
            }
        },
        "required": ["task"],
    },
}

RECALL_MEMORY_TOOL = {
    "name": "recall_memory",
    "description": (
        "Search shared memory for anything already researched, decided, "
        "built, or logged, across every agent. Use this before starting real "
        "work (e.g. before building something, check whether research on it "
        "already exists) or when Moe asks what's already been done, so you "
        "don't re-ask him for context you already have."
    ),
    "input_schema": {
        "type": "object",
        "properties": {
            "query": {
                "type": "string",
                "description": "Keyword(s) to search for in shared memory.",
            },
            "category": {
                "type": "string",
                "description": (
                    "Optional filter: 'research', 'content', 'todo', "
                    "'decision', 'account', 'workflow', or 'social'."
                ),
            },
        },
        "required": ["query"],
    },
}

CONTENT_AGENT_TOOL = {
    "name": "content_agent",
    "description": (
        "Content Agent - writes captions, copy, concepts, and lyrics for "
        "Moe's brands (AAA Adoption and other business ventures, Klumbsy / "
        "Born2Ball Records music, Sheikhspeare faith content). Use whenever "
        "Moe wants a caption, post copy, song concept, lyric help, or "
        "branding text drafted. Image/video generation is a future paid "
        "add-on, not available yet - say so if asked. Saves drafts to shared "
        "memory under category 'content' so the Social Agent can pick them "
        "up once posting is wired up."
    ),
    "input_schema": {
        "type": "object",
        "properties": {
            "brief": {
                "type": "string",
                "description": "What to write, the brand/context, tone, and platform if relevant.",
            }
        },
        "required": ["brief"],
    },
}

OPERATIONS_AGENT_TOOL = {
    "name": "operations_agent",
    "description": (
        "Operations Agent - calendar, time/reminders, to-dos, scheduling. Use "
        "for 'what's on today/this week', adding a calendar event, "
        "setting a one-time or recurring reminder, listing reminders, or "
        "adding/checking to-dos. Google Calendar is live once Moe has run "
        "/connectcalendar; if a calendar action fails because it's not "
        "connected, tell him to run /connectcalendar. Also owns the "
        "Bitwarden credential vault: whenever you or Moe generate/receive a "
        "password, API key, or other credential for any account, store it "
        "with store_credential immediately instead of just repeating it back "
        "- never keep a credential only in the conversation. Use "
        "get_credential when Moe asks for a saved credential by name, and "
        "list_credentials to see what's stored. When a task needs a new API "
        "key or account for some service and one isn't already in the vault, "
        "use request_signup to ask Moe to create it himself (never try to "
        "sign up for anything yourself, never ask him for a password) - once "
        "he pastes back the resulting key/token, immediately store_credential it."
    ),
    "input_schema": {
        "type": "object",
        "properties": {
            "action": {
                "type": "string",
                "enum": [
                    "add_todo",
                    "list_todos",
                    "current_time",
                    "todays_events",
                    "upcoming_events",
                    "add_event",
                    "set_reminder",
                    "list_reminders",
                    "store_credential",
                    "get_credential",
                    "list_credentials",
                    "request_signup",
                ],
                "description": "What to do.",
            },
            "text": {
                "type": "string",
                "description": (
                    "The to-do text (action=add_todo) or reminder message "
                    "(action=set_reminder)."
                ),
            },
            "name": {
                "type": "string",
                "description": (
                    "Human-readable credential name, e.g. 'AAA Adoption Stripe key' - "
                    "required for store_credential/get_credential."
                ),
            },
            "value": {
                "type": "string",
                "description": "The actual credential/secret value - required for store_credential.",
            },
            "note": {
                "type": "string",
                "description": "Optional note about the credential, for store_credential.",
            },
            "service_name": {
                "type": "string",
                "description": (
                    "Human-readable service name, e.g. 'NewsAPI' - required for "
                    "action=request_signup."
                ),
            },
            "signup_url": {
                "type": "string",
                "description": "Direct signup/registration URL - required for action=request_signup.",
            },
            "details": {
                "type": "string",
                "description": (
                    "Optional: which plan/tier to pick and why Jarvis needs this, "
                    "for action=request_signup."
                ),
            },
            "summary": {
                "type": "string",
                "description": "Event title - required for action=add_event.",
            },
            "start_iso": {
                "type": "string",
                "description": (
                    "Event start as an ISO 8601 datetime with timezone offset, "
                    "e.g. 2026-07-30T14:00:00-04:00 - required for action=add_event."
                ),
            },
            "end_iso": {
                "type": "string",
                "description": "Event end, same ISO format - required for action=add_event.",
            },
            "description": {
                "type": "string",
                "description": "Optional longer event description, for action=add_event.",
            },
            "days_ahead": {
                "type": "integer",
                "description": "How many days ahead to list, for action=upcoming_events. Defaults to 7.",
            },
            "remind_at_iso": {
                "type": "string",
                "description": (
                    "When the reminder should first fire, ISO 8601 with timezone "
                    "offset - required for action=set_reminder."
                ),
            },
            "interval_minutes": {
                "type": "integer",
                "description": (
                    "For action=set_reminder: omit for a one-time reminder, or set "
                    "to make it recurring every N minutes (e.g. 1440 for daily)."
                ),
            },
        },
        "required": ["action"],
    },
}

SOCIAL_AGENT_TOOL = {
    "name": "social_agent",
    "description": (
        "Social Agent - posts and manages social accounts once they exist. "
        "Posting isn't wired up yet (Meta Graph API integration is a later "
        "phase). Use this when Moe asks to post/schedule something publicly "
        "so the request gets logged to shared memory and he gets an honest "
        "'not live yet' answer instead of a false confirmation."
    ),
    "input_schema": {
        "type": "object",
        "properties": {
            "request": {
                "type": "string",
                "description": "What Moe asked to post/manage, verbatim.",
            }
        },
        "required": ["request"],
    },
}


async def handle_research_agent(tool_input: dict) -> str:
    task = (tool_input.get("task") or "").strip()
    if not task:
        return "No research task was given."

    prior = recall(query=task, category="research", limit=5)
    context_note = ""
    if prior:
        context_note = "Earlier related research already in shared memory:\n" + "\n".join(
            f"- ({p['created_at']}) {p['value'][:300]}" for p in prior
        )

    research_prompt = (
        f"Research task: {task}\n\n"
        + (context_note + "\n\n" if context_note else "")
        + "Give a concise, well-sourced answer. If you cannot access the web, "
        "reason from what you know and clearly say the answer is not "
        "web-verified."
    )

    def _call(use_web_search: bool):
        kwargs = {}
        if use_web_search:
            kwargs["tools"] = [{"type": "web_search_20250305", "name": "web_search", "max_uses": 5}]
        return hq_meter.metered_create(
            anthropic_client, "chat research agent",
            model=CLAUDE_MODEL,
            max_tokens=1500,
            system="You are the Research Agent, a focused research assistant.",
            messages=[{"role": "user", "content": research_prompt}],
            **kwargs,
        )

    if hq_open_brain.enabled():   # open brain: free open models, no web search tool (the prompt tells it to say so)
        findings = (await asyncio.to_thread(hq_open_brain.text, "You are the Research Agent, a focused research assistant.", research_prompt,
                                            "chat research agent")).strip()
    else:
        try:
            response = await asyncio.to_thread(_call, True)
        except APIError:
            logger.warning("web_search tool unavailable for research_agent, falling back to no-tool")
            response = await asyncio.to_thread(_call, False)
        findings = "".join(b.text for b in response.content if b.type == "text").strip()
    if not findings:
        findings = "(no findings returned)"

    remember(agent="research", category="research", key=task[:200], value=findings)
    return f"RESEARCH FINDINGS (saved to shared memory):\n\n{findings}"


async def handle_recall_memory(tool_input: dict) -> str:
    query = (tool_input.get("query") or "").strip()
    category = (tool_input.get("category") or "").strip() or None
    if not query:
        return "No search query was given."

    results = recall(query=query, category=category, limit=MEMORY_RECALL_LIMIT)
    if not results:
        return "Nothing in shared memory matches that."

    lines = [
        f"- [{r['agent']}/{r['category']}] ({r['created_at']}) {r['value'][:400]}"
        for r in results
    ]
    return "Shared memory matches:\n" + "\n".join(lines)


async def handle_content_agent(tool_input: dict) -> str:
    brief = (tool_input.get("brief") or "").strip()
    if not brief:
        return "No content brief was given."

    content_system = ("You are the Content Agent. Write captions/copy/lyrics that sound "
                      "like Moe - direct, hungry, emotional, ambitious, never generic "
                      "corporate hype. Match whatever brand/platform is specified.")
    if hq_open_brain.enabled():
        draft = (await asyncio.to_thread(hq_open_brain.text, content_system, brief, "chat content agent", max_output=800)).strip()
    else:
        response = await asyncio.to_thread(
            hq_meter.metered_create,
            anthropic_client, "chat content agent",
            model=CLAUDE_MODEL,
            max_tokens=800,
            system=content_system,
            messages=[{"role": "user", "content": brief}],
        )
        draft = "".join(b.text for b in response.content if b.type == "text").strip()
    if not draft:
        draft = "(no draft returned)"

    remember(agent="content", category="content", key=brief[:200], value=draft)
    return f"DRAFT (saved to shared memory, not posted anywhere):\n\n{draft}"


def _format_event(ev: dict) -> str:
    start = ev.get("start", {}).get("dateTime") or ev.get("start", {}).get("date", "?")
    summary = ev.get("summary", "(no title)")
    return f"- {start}: {summary}"


async def handle_operations_agent(
    tool_input: dict,
    context: ContextTypes.DEFAULT_TYPE,
    chat_id: int,
    redact: list[str] | None = None,
) -> str:
    action = tool_input.get("action")
    now = datetime.now(timezone.utc)

    if action == "current_time":
        return f"Current date/time (UTC): {now.strftime('%A, %B %d, %Y %H:%M')}"

    if action == "add_todo":
        text = (tool_input.get("text") or "").strip()
        if not text:
            return "No to-do text was given."
        remember(agent="operations", category="todo", key=None, value=text)
        return f"Saved to-do: {text}"

    if action == "list_todos":
        todos = recall(category="todo", limit=50)
        if not todos:
            return "No to-dos saved yet."
        lines = [f"- ({t['created_at']}) {t['value']}" for t in todos]
        return "Current to-dos:\n" + "\n".join(lines)

    if action == "todays_events":
        start = now.replace(hour=0, minute=0, second=0, microsecond=0)
        end = start + timedelta(days=1)
        try:
            events = await calendar_list_events(start, end)
        except RuntimeError as e:
            return str(e)
        except Exception as e:
            logger.exception("Calendar lookup failed")
            return f"Couldn't reach Google Calendar: {e}"
        if not events:
            return "Nothing on the calendar today."
        return "Today's events:\n" + "\n".join(_format_event(e) for e in events)

    if action == "upcoming_events":
        days_ahead = int(tool_input.get("days_ahead") or 7)
        end = now + timedelta(days=days_ahead)
        try:
            events = await calendar_list_events(now, end)
        except RuntimeError as e:
            return str(e)
        except Exception as e:
            logger.exception("Calendar lookup failed")
            return f"Couldn't reach Google Calendar: {e}"
        if not events:
            return f"Nothing on the calendar in the next {days_ahead} days."
        return f"Next {days_ahead} days:\n" + "\n".join(_format_event(e) for e in events)

    if action == "add_event":
        summary = (tool_input.get("summary") or "").strip()
        start_iso = tool_input.get("start_iso")
        end_iso = tool_input.get("end_iso")
        if not (summary and start_iso and end_iso):
            return "add_event needs summary, start_iso, and end_iso."
        try:
            created = await calendar_create_event(
                summary, start_iso, end_iso, tool_input.get("description", "")
            )
        except RuntimeError as e:
            return str(e)
        except Exception as e:
            logger.exception("Calendar event creation failed")
            return f"Couldn't create the event: {e}"
        remember(
            agent="operations",
            category="calendar",
            key=summary,
            value=f"Created calendar event '{summary}' {start_iso} - {end_iso}.",
        )
        link = created.get("htmlLink", "")
        return f"SUCCESS: created '{summary}' ({start_iso} - {end_iso}). {link}"

    if action == "set_reminder":
        text = (tool_input.get("text") or "").strip()
        remind_at_iso = tool_input.get("remind_at_iso")
        interval_minutes = tool_input.get("interval_minutes")
        if not (text and remind_at_iso):
            return "set_reminder needs text and remind_at_iso."
        try:
            first_run_at = datetime.fromisoformat(remind_at_iso)
        except ValueError:
            return f"remind_at_iso '{remind_at_iso}' isn't a valid ISO datetime."
        if first_run_at.tzinfo is None:
            first_run_at = first_run_at.replace(tzinfo=timezone.utc)
        interval_minutes = int(interval_minutes) if interval_minutes else None
        reminder_id = add_reminder_db(chat_id, text, first_run_at, interval_minutes)
        schedule_reminder_job(
            context.application, reminder_id, chat_id, text, first_run_at, interval_minutes
        )
        cadence = f"every {interval_minutes} min starting" if interval_minutes else "once, at"
        return f"SUCCESS: reminder #{reminder_id} set - {cadence} {first_run_at.isoformat()}."

    if action == "list_reminders":
        reminders = list_active_reminders()
        if not reminders:
            return "No active reminders."
        lines = [
            f"- #{r['id']} \"{r['text']}\" next at {r['next_fire_at']}"
            + (f" (every {r['interval_minutes']} min)" if r["interval_minutes"] else " (one-time)")
            for r in reminders
        ]
        return "Active reminders:\n" + "\n".join(lines)

    if action == "store_credential":
        name = (tool_input.get("name") or "").strip()
        value = (tool_input.get("value") or "").strip()
        if not (name and value):
            return "store_credential needs name and value."
        if not vault_configured():
            return (
                "The vault isn't configured yet - neither VAULT_KEY nor "
                "BW_ACCESS_TOKEN/BW_ORGANIZATION_ID is in Railway's Variables. Tell "
                "Moe this credential could NOT be saved anywhere safe."
            )
        try:
            secret_id = await vault_store(name, value, tool_input.get("note", ""))
        except Exception as e:
            logger.exception("Vault store failed")
            return f"FAILED to store '{name}' in the vault: {e}"
        save_vault_index(name, secret_id)
        # Log only that it happened - never the value - to shared memory.
        remember(
            agent="operations",
            category="account",
            key=name,
            value=f"Credential '{name}' stored in the encrypted vault.",
        )
        if redact is not None:
            redact.append(value)
        return f"SUCCESS: '{name}' is now stored in the encrypted vault."

    if action == "get_credential":
        name = (tool_input.get("name") or "").strip()
        if not name:
            return "get_credential needs a name."
        if not vault_configured():
            return "The Bitwarden vault isn't configured yet."
        secret_id = get_vault_secret_id(name)
        if not secret_id:
            return f"No credential named '{name}' is in the vault index."
        try:
            value = await vault_retrieve(secret_id)
        except Exception as e:
            logger.exception("Vault retrieve failed")
            return f"FAILED to retrieve '{name}': {e}"
        if redact is not None:
            redact.append(value)
        return f"Retrieved '{name}' from the vault: {value}"

    if action == "list_credentials":
        if not vault_configured():
            return "The Bitwarden vault isn't configured yet."
        names = list_vault_names()
        if not names:
            return "No credentials stored yet."
        return "Stored credentials:\n" + "\n".join(f"- {n}" for n in names)

    if action == "request_signup":
        service_name = (tool_input.get("service_name") or "").strip()
        signup_url = (tool_input.get("signup_url") or "").strip()
        details = (tool_input.get("details") or "").strip()
        if not (service_name and signup_url):
            return "request_signup needs service_name and signup_url."
        remember(
            agent="operations",
            category="account",
            key=f"{service_name} (signup requested)",
            value=(
                f"Asked Moe to sign up for {service_name} at {signup_url}. "
                f"Purpose: {details or 'not specified'}. Awaiting the resulting "
                "credential - once Moe pastes it, store it with store_credential."
            ),
        )
        note_line = f"\nWhy: {details}" if details else ""
        return (
            f"I can't create accounts or fill in signup forms myself - that always "
            f"needs to be you. Here's what to do:\n\n"
            f"1. Open {signup_url}\n"
            f"2. Sign up for {service_name} (free tier).{note_line}\n"
            f"3. Once you have the API key, paste it here and I'll store it in the "
            f"vault and log the account."
        )

    return f"Unknown operations action: {action}"


async def handle_social_agent(tool_input: dict) -> str:
    request = (tool_input.get("request") or "").strip()
    remember(agent="social", category="social", key=None, value=request or "(no detail given)")
    return (
        "NOT LIVE YET: posting/account management isn't wired up - the Meta "
        "Graph API integration hasn't been built yet. This request has been "
        "logged to shared memory so it's not lost, but nothing was posted."
    )


async def dispatch_tool_call(
    tool_name: str,
    tool_input: dict,
    context: ContextTypes.DEFAULT_TYPE,
    chat_id: int,
    redact: list[str] | None = None,
) -> str:
    if tool_name == "trigger_make_scenario":
        if not await request_approval(context, chat_id, "▶️ Trigger the Make.com scenario?\n\nIt runs outside HQ and can message or change things. Approve?"):
            return "DENIED: the user did not approve this. Do not trigger the scenario."
        return await trigger_make_webhook()
    if tool_name == "build_n8n_workflow":
        return await handle_build_n8n_workflow(tool_input, context, chat_id)
    if tool_name == "trigger_n8n_workflow":
        return await handle_trigger_n8n_workflow(tool_input, context, chat_id)
    if tool_name == "list_n8n_workflows":
        return await handle_list_n8n_workflows()
    if tool_name == "research_agent":
        return await handle_research_agent(tool_input)
    if tool_name == "recall_memory":
        return await handle_recall_memory(tool_input)
    if tool_name == "content_agent":
        return await handle_content_agent(tool_input)
    if tool_name == "operations_agent":
        return await handle_operations_agent(tool_input, context, chat_id, redact)
    if tool_name == "social_agent":
        return await handle_social_agent(tool_input)
    if tool_name in hq_commands.HQ_CHAT_TOOL_NAMES:
        return await hq_commands.handle_chat_tool(tool_name, tool_input)
    return f"Unknown tool: {tool_name}"


NON_OWNER_REPLY = "This is a private assistant."


HARD_CHAT_MODEL = os.environ.get("JARVIS_HARD_CHAT_MODEL") or os.environ.get("HQ_MODEL_STANDARD") or "claude-sonnet-5-5"
_HARD_WORDS = re.compile(r"\b(build|fix|debug|code|deploy|refactor|plan|strategy|strategi[sz]e|audit|analy[sz]e|design|architect|spec|"
                         r"proposal|business plan|pricing|negotiat|contract|why (is|isn't|doesn't|did)|what's wrong|figure out|compare)\b", re.I)


def _hard_ask(text: str) -> bool:
    """A request that needs real reasoning (Sonnet) rather than a quick answer (free models)."""
    t = text or ""
    return len(t) > 600 or bool(_HARD_WORDS.search(t))


class PaidAsk(str):
    """Jarvis's reply is a question: paid AI for this one or not? Telegram adds the two buttons; the web app shows the text."""


_PAID_PENDING: dict = {}       # chat_id -> the message waiting for the owner's paid / free answer
_PAID_WORDS = {"paid": True, "sonnet": True, "use paid": True, "paid ai": True, "free": False, "no": False, "haiku": False, "cheap": False}


def _paid_question() -> PaidAsk:
    if hq_open_brain.enabled():
        return PaidAsk("This one needs real thinking. Use paid AI (Sonnet, a few cents) or free models?\nTap a button, or reply \"paid\" or \"free\".")
    return PaidAsk("This one needs real thinking. Free models are off right now. Use Sonnet (better, a few cents) or Haiku (about 1 cent)?\n"
                   "Tap a button, or reply \"paid\" or \"free\".")


def paid_buttons() -> InlineKeyboardMarkup:
    cheap = "🆓 Free" if hq_open_brain.enabled() else "🪙 Haiku"
    return InlineKeyboardMarkup([[InlineKeyboardButton("💰 Paid (Sonnet)", callback_data="pa:y"), InlineKeyboardButton(cheap, callback_data="pa:n")]])


async def jarvis_reply(chat_id: int, user_text: str, context, typing: bool = True, paid: bool | None = None) -> str:
    """One owner turn with Jarvis: same brain, tools, memory and history for Telegram and the web app.
    Returns the reply text. Only call this for the owner. Owner (Dec 13 2026): Jarvis asks before he uses paid AI for a hard ask;
    `paid` is his answer (True = Sonnet, False = free models, or Haiku while they're off)."""
    if paid is None and chat_id in _REJECT_PENDING and (user_text or "").strip() and not (user_text or "").startswith("/"):
        aid = _REJECT_PENDING.pop(chat_id)
        t = user_text.strip()
        return await donna_reject(aid, "" if t.lower() in ("skip", "no reason") else t)
    if paid is None and _BEAT_RE.match(user_text or ""):
        return await beat_reply(user_text)
    if paid is None and chat_id in _PAID_PENDING:
        answer = _PAID_WORDS.get((user_text or "").strip().lower().rstrip(".!"))
        if answer is not None:
            return await jarvis_reply(chat_id, _PAID_PENDING.pop(chat_id), context, typing, paid=answer)
        _PAID_PENDING.pop(chat_id, None)     # he moved on: the question lapses
    if paid is None and _hard_ask(user_text) and os.environ.get("JARVIS_ASK_BEFORE_PAID", "1") != "0":
        _PAID_PENDING[chat_id] = user_text
        return _paid_question()
    owner_id = int(JARVIS_OWNER_ID) if JARVIS_OWNER_ID and str(JARVIS_OWNER_ID).isdigit() else 0
    history = load_history(chat_id)
    messages = history + [{"role": "user", "content": user_text}]

    async def _typing():
        if typing:
            try:
                await context.bot.send_chat_action(chat_id=chat_id, action=ChatAction.TYPING)
            except Exception:
                pass

    await _typing()

    tools = []
    if _should_offer_make_tool(owner_id):
        tools.append(MAKE_SCENARIO_TOOL)
    if _should_offer_n8n_tools(owner_id):
        tools.extend([BUILD_N8N_WORKFLOW_TOOL, TRIGGER_N8N_WORKFLOW_TOOL, LIST_N8N_WORKFLOWS_TOOL])
    tools.extend([RESEARCH_AGENT_TOOL, RECALL_MEMORY_TOOL, CONTENT_AGENT_TOOL, OPERATIONS_AGENT_TOOL, SOCIAL_AGENT_TOOL])
    if hq.hq_enabled():
        tools.extend(hq_commands.HQ_CHAT_TOOLS)
    kwargs = {"tools": tools} if tools else {}

    MAX_TOOL_ROUNDS = 5  # a confused model can't loop forever

    # Owner (Dec 13 2026): free models first; Sonnet only for a hard ask and only when he says "paid".
    hard = bool(paid) if paid is not None else (_hard_ask(user_text) and os.environ.get("JARVIS_ASK_BEFORE_PAID", "1") == "0")
    chat_model = HARD_CHAT_MODEL if hard else CLAUDE_MODEL

    def _call(purpose: str, msgs: list):
        return hq_meter.metered_create(anthropic_client, purpose, model=chat_model, max_tokens=2048 if not hard else 4096,
                                       system=SYSTEM_PROMPT, messages=msgs, **kwargs)

    # Credential values that pass through store_credential/get_credential are scrubbed before the turn
    # is saved to history, so a fetched secret never sits in plaintext in the messages table.
    redact_values: list[str] = []
    if hq_open_brain.enabled() and not hard:
        reply_text = await _open_brain_turn(history, user_text, tools, context, chat_id, redact_values, _typing, MAX_TOOL_ROUNDS)
        if reply_text is None:
            return _OPEN_BRAIN_LAST_ERROR.get(chat_id, hq_llm.OFFLINE_REPLY)    # failed turn is not saved; never a silent switch to paid
        return _persist_turn(chat_id, user_text, reply_text, redact_values)
    try:
        response = await asyncio.to_thread(_call, "owner chat", messages)
        for _ in range(MAX_TOOL_ROUNDS):
            if response.stop_reason != "tool_use":
                break
            assistant_content = response.content
            tool_results = []
            for block in assistant_content:
                if block.type != "tool_use":
                    continue
                await _typing()
                result_text = await dispatch_tool_call(block.name, block.input, context, chat_id, redact_values)
                tool_results.append({"type": "tool_result", "tool_use_id": block.id, "content": result_text})
            messages = messages + [
                {"role": "assistant", "content": assistant_content},
                {"role": "user", "content": tool_results},
            ]
            response = await asyncio.to_thread(_call, "owner chat (tool round)", messages)
    except hq_meter.MeterBlocked as e:
        return hq_meter.status_reply(e)  # deterministic text, no AI
    except APIError as e:
        logger.exception("Anthropic API error")
        return f"Sorry, I hit an error talking to Claude: {e.message}"  # failed turn is not saved

    reply_text = "".join(block.text for block in response.content if block.type == "text")
    if not reply_text:
        reply_text = "(Claude returned no text - it may have refused this request.)"
    return _persist_turn(chat_id, user_text, reply_text, redact_values)


_OPEN_BRAIN_LAST_ERROR: dict = {}


async def _open_brain_turn(history, user_text, tools, context, chat_id, redact_values, typing, max_rounds) -> str | None:
    """Owner turn on the open brain: hq_llm's free-provider rotation with OpenAI-format tool calling. Returns the reply, or None with the reason in
    _OPEN_BRAIN_LAST_ERROR (deterministic text, no AI): budget / kill switch, every free provider at its limit, owner chat not allowed on free
    providers, client data without a self-hosted model."""
    summary = await asyncio.to_thread(hq_open_brain.load_summary, lambda: recall(query=f"chat:{chat_id}", category="chat_summary", limit=1))
    memories = await asyncio.to_thread(hq_open_brain.memory_facts, user_text)
    system, msgs, turn_tools, _ = hq_open_brain.build_packet(history, user_text, tools, summary.get("summary", ""), memories,
                                                             system=os.environ.get("JARVIS_FREE_SYSTEM_PROMPT") or hq_open_brain.COMPACT_SYSTEM)
    try:
        r = await asyncio.to_thread(hq_open_brain.chat, system, msgs, turn_tools, "owner chat")
        for _ in range(max_rounds):
            calls = r.get("tool_calls") or []
            if not calls:
                break
            msgs = msgs + [hq_open_brain.assistant_turn(r)]
            for c in calls:
                await typing()
                result_text = await dispatch_tool_call(c["name"], c["arguments"], context, chat_id, redact_values)
                for secret_value in redact_values:       # a fetched credential never goes to a third-party model provider
                    if secret_value:
                        result_text = str(result_text).replace(secret_value, "[credential withheld from the model]")
                msgs.append(hq_open_brain.tool_turn(c["id"], result_text))
            msgs = hq_open_brain.shrink_round(system, msgs, turn_tools)
            r = await asyncio.to_thread(hq_open_brain.chat, system, msgs, turn_tools, "owner chat (tool round)")
    except hq_meter.MeterBlocked as e:
        _OPEN_BRAIN_LAST_ERROR[chat_id] = hq_meter.status_reply(e)
        return None
    except hq_llm.BrainOffline as e:            # exhausted / owner chat not allowed / client data: plain text, nothing spent
        if hq_meter.kill_switch_on():           # a refusal before the gateway must still show the kill switch first (deterministic, no AI)
            _OPEN_BRAIN_LAST_ERROR[chat_id] = hq_meter.status_reply(hq_meter.MeterBlocked("kill switch", "kill"))
        else:
            _OPEN_BRAIN_LAST_ERROR[chat_id] = str(e).split(" (")[0] if isinstance(e, hq_llm.AllProvidersExhausted) else str(e)
        return None
    except hq_llm.PromptTooLarge:
        _OPEN_BRAIN_LAST_ERROR[chat_id] = "Sir, that message is too long for the free models. Please send it in smaller parts."
        return None
    text = (r.get("text") or "").strip()
    try:                                                    # the rolling summary of older turns (small tier; any failure keeps the old one)
        await asyncio.to_thread(hq_open_brain.refresh_summary, history, summary,
                                lambda v: remember(agent="jarvis-chat", category="chat_summary", key=f"chat:{chat_id}", value=v))
    except Exception:
        logger.warning("chat summary refresh failed")
    return text or "(The model returned no text.)"


def _persist_turn(chat_id: int, user_text: str, reply_text: str, redact_values: list) -> str:
    persisted_user_text, persisted_reply_text = user_text, reply_text
    for secret_value in redact_values:
        if not secret_value:
            continue
        persisted_user_text = persisted_user_text.replace(secret_value, "[credential redacted]")
        persisted_reply_text = persisted_reply_text.replace(secret_value, "[credential redacted]")
    save_message(chat_id, "user", persisted_user_text)
    save_message(chat_id, "assistant", persisted_reply_text)
    return reply_text


async def handle_message(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    # Security: every chat turn costs a Claude call on the owner's API key. Strangers who find the
    # bot get one line and nothing else: no model call, no history saved.
    if not _is_owner(update.effective_user.id):
        await hq_core.reply_to(update.message, NON_OWNER_REPLY)
        return
    reply_text = await jarvis_reply(update.effective_chat.id, update.message.text, context)
    await hq_core.reply_to(update.message, reply_text, **_markup_for(reply_text))      # addressed once, then split (R1)


async def handle_voice(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    """Owner voice notes -> text -> the same chat path as typed messages. Needs OPENAI_API_KEY; otherwise says so."""
    if not _is_owner(update.effective_user.id):
        await hq_core.reply_to(update.message, NON_OWNER_REPLY)
        return
    import hq_voice
    v = update.message.voice or update.message.audio
    if not hq_voice.configured():
        await hq_core.reply_to(update.message, "Voice notes are built but switched off: add OPENAI_API_KEY to the bot's environment and I'll transcribe them.")
        return
    why = hq_voice.too_long(getattr(v, "duration", 0), getattr(v, "file_size", 0))
    if why:
        await hq_core.reply_to(update.message, why)
        return
    f = await context.bot.get_file(v.file_id)
    data = bytes(await f.download_as_bytearray())
    est = hq_voice.estimate_cents(getattr(v, "duration", 0))
    try:
        text = await asyncio.to_thread(
            hq_meter.metered_call, hq_meter.CHAT_AGENT, est, hq_voice.MODEL_LABEL, "voice transcription",
            lambda: hq_voice.transcribe(data))
    except hq_meter.MeterBlocked as e:
        await hq_core.reply_to(update.message, hq_meter.status_reply(e))
        return
    if not text:
        await hq_core.reply_to(update.message, "I couldn't make out that voice note. Try again or type it.")
        return
    await hq_core.reply_to(update.message, "Heard: " + text[:500])
    reply_text = await jarvis_reply(update.effective_chat.id, text, context)
    await hq_core.reply_to(update.message, reply_text, **_markup_for(reply_text))      # addressed once, then split (R1)


def _markup_for(reply_text) -> dict:
    return {"reply_markup": paid_buttons()} if isinstance(reply_text, PaidAsk) else {}


async def paid_callback(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    """The owner's answer to "paid AI for this one or not?" (Dec 13 2026)."""
    q = update.callback_query
    try:
        await q.answer()
    except Exception:
        pass
    if not _is_owner(q.from_user.id):
        return
    chat_id = q.message.chat_id
    text = _PAID_PENDING.pop(chat_id, None)
    if text is None:
        await hq_core.edit_callback(q, "That question has lapsed. Ask again and I'll check with you.")
        return
    paid = q.data == "pa:y"
    await hq_core.edit_callback(q, "Using Sonnet for this one." if paid else ("Using free models for this one." if hq_open_brain.enabled() else "Using Haiku for this one."))
    reply_text = await jarvis_reply(chat_id, text, context, paid=paid)
    await hq_core.send_to(context.bot, chat_id, reply_text)


_APPROVAL_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def donna_decision_text(approve: bool, r: dict) -> str:
    if not approve:
        return "❌ Rejected. Donna won't use it, and she learns from it."
    st, err = (r or {}).get("status"), (r or {}).get("error") or ""
    if ((r or {}).get("send") or {}).get("rated_only"):
        return "✅ Rated. It counts for the video maker that made it (test videos are never posted)."
    if st in ("sent", "auto_sent"):
        return "✅ Approved and out."
    if st == "approved_waiting":
        return "✅ Approved. It goes out as soon as " + ("the social accounts are connected." if r.get("kind") == "content_post" else "email sending is connected.")
    return "✅ Approved, but it couldn't go out: " + (err[:200] or st or "unknown reason")


_REJECT_PENDING: dict = {}     # chat_id -> Donna approval id waiting for the owner's reason
REJECT_REASONS = {"voice": "I don't like the voice", "fake": "It looks fake / AI-ish", "hair": "Her hair looks wrong",
                  "hands": "Hands or fingers look wrong", "phone": "A phone or object looks wrong", "hook": "The hook is weak",
                  "long": "Too long", "brand": "Off-brand: not how Donna should come across"}


def reject_reason_buttons(aid: str) -> InlineKeyboardMarkup:
    rows = [[InlineKeyboardButton(label, callback_data=f"dr:{code}:{aid}")] for code, label in
            (("voice", "🎙 Voice"), ("fake", "🤖 Looks fake"), ("hair", "💇 Hair"), ("hands", "✋ Hands / fingers"), ("phone", "📱 Phone / objects"),
             ("hook", "🪝 Weak hook"), ("long", "⏱ Too long"), ("brand", "🎨 Off-brand"))]
    pairs = [rows[i] + rows[i + 1] if i + 1 < len(rows) else rows[i] for i in range(0, len(rows), 2)]
    return InlineKeyboardMarkup(pairs + [[InlineKeyboardButton("✍️ Type my own reason", callback_data=f"dr:own:{aid}"), InlineKeyboardButton("Skip", callback_data=f"dr:skip:{aid}")]])


_BEAT_RE = re.compile(r"^\s*beats?\s*[:\-]", re.I)


async def beat_reply(text: str) -> str:
    """Owner (Dec 14 2026): B2B Records beat finder. "beat: not feeling it", "beat: hard gangster rap today", "beat: love it",
    or "beat: <YouTube links / playlist>" go straight to the label's beat brain on the Donna server (free: YouTube + no paid AI)."""
    import hq_railway
    try:
        r = await asyncio.to_thread(hq_railway.donna_api, "POST", "/admin/label/beat", {"text": text[:500]})
    except Exception as e:
        return f"The beat finder couldn't answer: {str(e)[:200]}"
    return (r or {}).get("reply") or "Nothing from the beat finder."


async def donna_reject(aid: str, reason: str) -> str:
    """Record the owner's rejection with his reason (Donna stores it as a lesson her content writer reads)."""
    import hq_railway
    body = {"approve": False}
    if reason:
        body["feedback"] = reason[:1000]
    try:
        await asyncio.to_thread(hq_railway.donna_api, "POST", f"/admin/office/approvals/{aid}/decide", body)
    except Exception as e:
        return f"Donna couldn't record that: {str(e)[:200]}"
    return f"❌ Rejected. Donna will remember: \"{reason[:200]}\"" if reason else "❌ Rejected."


async def reject_reason_callback(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    q = update.callback_query
    try:
        await q.answer()
    except Exception:
        pass
    if not _is_owner(q.from_user.id):
        return
    _, code, aid = q.data.split(":", 2)
    if not _APPROVAL_ID.match(aid):
        return
    if code == "own":
        _REJECT_PENDING[q.message.chat_id] = aid
        await hq_core.edit_callback(q, "Type the reason in your next message.")
        return
    _REJECT_PENDING.pop(q.message.chat_id, None)
    msg = await donna_reject(aid, REJECT_REASONS.get(code, ""))
    await hq_core.edit_callback(q, msg)


async def donna_decide_callback(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    """Approve / Reject taps on Donna's videos and emails: she sends them to the owner through this bot (Dec 13 2026)."""
    q = update.callback_query
    if not _is_owner(q.from_user.id):
        try:
            await q.answer()
        except Exception:
            pass
        return
    _, d, aid = q.data.split(":", 2)
    approve = d == "y"
    if not approve and _APPROVAL_ID.match(aid):
        # Owner (Dec 13 2026): a rejection asks why, so Donna learns what's wrong. Nothing is recorded until he answers.
        _REJECT_PENDING[q.message.chat_id] = aid
        try:
            await q.answer()
        except Exception:
            pass
        try:
            await q.edit_message_reply_markup(reply_markup=None)
        except Exception:
            pass
        await hq_core.send_to(context.bot, q.message.chat_id, "Why are you rejecting it? Tap a reason or type your own. Donna remembers it for the next ones.",
                              reply_markup=reject_reason_buttons(aid))
        return
    if not _APPROVAL_ID.match(aid):
        msg = "That button is broken: open HQ to decide."
    else:
        import hq_railway
        try:
            r = await asyncio.to_thread(hq_railway.donna_api, "POST", f"/admin/office/approvals/{aid}/decide", {"approve": approve})
            msg = donna_decision_text(approve, r)
        except Exception as e:
            msg = f"Donna couldn't record that: {str(e)[:200]}"
            approve = False      # nothing to rate
    try:
        await q.answer(hq_core.popup_for(q.from_user.id, msg))
    except Exception:
        pass
    try:
        await q.edit_message_reply_markup(reply_markup=None)
    except Exception:
        pass
    if approve and _APPROVAL_ID.match(aid):
        # Owner (Dec 13 2026): "those videos I approved are all 6/10". Approving isn't loving it, so each approval asks for a 1-10.
        await hq_core.send_to(context.bot, q.message.chat_id, msg + "\nHow good is it, 1 to 10? Only 8+ becomes the style Donna copies.",
                              reply_markup=rating_buttons(aid))
        return
    await hq_core.send_to(context.bot, q.message.chat_id, msg)


def rating_buttons(aid: str) -> InlineKeyboardMarkup:
    row = lambda a, b: [InlineKeyboardButton(str(n), callback_data=f"rt:{n}:{aid}") for n in range(a, b + 1)]
    return InlineKeyboardMarkup([row(1, 5), row(6, 10)])


async def rating_callback(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    q = update.callback_query
    try:
        await q.answer()
    except Exception:
        pass
    if not _is_owner(q.from_user.id):
        return
    _, n, aid = q.data.split(":", 2)
    if not (n.isdigit() and 1 <= int(n) <= 10 and _APPROVAL_ID.match(aid)):
        return
    import hq_railway
    try:
        await asyncio.to_thread(hq_railway.donna_api, "POST", f"/admin/office/approvals/{aid}/rate", {"rating": int(n)})
        msg = f"Rated {n}/10." + (" Donna will match this one." if int(n) >= 8 else " Donna will aim higher than this.")
    except Exception as e:
        msg = f"Donna couldn't record the rating: {str(e)[:200]}"
    await hq_core.edit_callback(q, msg)


def history_text(chat_id: int, limit: int = 50) -> str:
    """The owner's last messages with Jarvis as plain text (Dec 13 2026: so he, or Claude with his file, can see what was asked)."""
    rows = load_history(chat_id)[-limit:]
    out = []
    for m in rows:
        c = m.get("content")
        if not isinstance(c, str):
            continue                     # tool rounds are not part of the readable conversation
        out.append(("You" if m.get("role") == "user" else "Jarvis") + ": " + c.strip())
    return "\n\n".join(out) or "No saved messages yet."


async def merge_cmd(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    """/merge <pr number>: ship a pull request Jarvis opened, only once every check passed (owner only)."""
    if not _is_owner(update.effective_user.id):
        return
    arg = (context.args or [""])[0].lstrip("#")
    if not arg.isdigit():
        await hq_core.reply_to(update.message, "Send /merge <pull request number>, e.g. /merge 73.")
        return
    if not hq_repo.enabled():
        await hq_core.reply_to(update.message, "I can't merge yet: I need a GitHub token (GITHUB_TOKEN) on my server.")
        return
    try:
        await hq_core.reply_to(update.message, await asyncio.to_thread(hq_repo.merge, int(arg)))
    except Exception as e:
        await hq_core.reply_to(update.message, f"Not merged: {e if isinstance(e, hq_repo.RepoError) else type(e).__name__}")


async def deploys_cmd(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not _is_owner(update.effective_user.id):
        return
    import hq_railway
    await hq_core.reply_to(update.message, await asyncio.to_thread(hq_railway.deploy_status))


async def history_cmd(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if not _is_owner(update.effective_user.id):
        return
    import io
    text = history_text(update.effective_chat.id)
    f = io.BytesIO(text.encode("utf-8"))
    f.name = "jarvis-chat-history.txt"
    await context.bot.send_document(chat_id=update.effective_chat.id, document=f,
                                    caption="Your last messages with me. Forward this file to Claude if you want it reviewed.")


def _is_owner(user_id: int) -> bool:
    ok = bool(JARVIS_OWNER_ID) and str(user_id) == str(JARVIS_OWNER_ID)
    if ok:
        # Dec 13 2026: any message from the owner counts as him being around (only slash commands did, so plain chat
        # left Jarvis in coast mode while the owner was talking to him). Throttled and never raises.
        try:
            hq_waterfall.touch()
        except Exception:
            pass
    return ok


async def build(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    chat_id = update.effective_chat.id

    if not _is_owner(update.effective_user.id):
        await hq_core.reply_to(update.message, 
            "The /build feature isn't enabled for you. Set JARVIS_OWNER_ID in "
            ".env to your Telegram user id to enable it."
        )
        return

    if chat_id in build_sessions:
        await hq_core.reply_to(update.message, 
            "I'm already working on something in this chat. Send /cancelbuild "
            "to stop it first."
        )
        return

    task_text = " ".join(context.args) if context.args else ""
    if not task_text:
        await hq_core.reply_to(update.message, "Usage: /build <what you want me to build>")
        return

    WORKSPACE_DIR.mkdir(parents=True, exist_ok=True)
    build_sessions[chat_id] = {"status": "planning", "task": task_text, "session_id": None}
    # Builder pipeline (Dec 13 2026): a task about Jarvis, Donna or the website works on a fresh copy of that codebase and ends in a pull request.
    key = hq_repo.target_for(task_text) if hq_repo.enabled() else None
    if key:
        try:
            build_sessions[chat_id]["repo"] = await asyncio.to_thread(hq_repo.prepare, key, task_text, WORKSPACE_DIR)
            r = build_sessions[chat_id]["repo"]
            await hq_core.reply_to(update.message, f"Working on a fresh copy of {r['label']} (branch {r['branch']}). When it's built I'll open a pull request; nothing goes live until you /merge it.")
        except Exception as e:
            build_sessions.pop(chat_id, None)
            await hq_core.reply_to(update.message, f"I couldn't get a copy of the code: {e if isinstance(e, hq_repo.RepoError) else type(e).__name__}")
            return

    await hq_core.reply_to(update.message, 
        "🔎 Looking into it - I'll only plan for now, no changes yet..."
    )
    asyncio.create_task(run_plan_phase(chat_id, context, task_text))


async def cancel_build(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    chat_id = update.effective_chat.id
    if not _is_owner(update.effective_user.id):
        return
    if build_sessions.pop(chat_id, None):
        await hq_core.reply_to(update.message, "Okay, stopped.")
    else:
        await hq_core.reply_to(update.message, "Nothing is running right now.")


def _build_dir(chat_id: int) -> Path:
    r = (build_sessions.get(chat_id) or {}).get("repo")
    return Path(r["path"]) if r else WORKSPACE_DIR


def _repo_brief(chat_id: int) -> str:
    r = (build_sessions.get(chat_id) or {}).get("repo")
    if not r:
        return ""
    return (f"\n\nThis is the LIVE codebase of {r['label']} (git branch {r['branch']}, cut from {r['base']}, which deploys to production when merged). "
            f"Its code is under {r['path']}/{r['dir']}. Make the smallest change that does the job, follow the code's existing style, add or update "
            "tests next to the code you change, and run the project's existing tests before you finish (say which you ran and the result). "
            "Never commit, push or touch git: I do that after you finish.")


async def run_plan_phase(
    chat_id: int, context: ContextTypes.DEFAULT_TYPE, task_text: str
) -> None:
    session_id = None
    plan_text_parts: list[str] = []
    plan_usd = None
    stopped_by_kill = False
    try:
        sess = await asyncio.to_thread(
            hq_meter.begin_session, "builder", f"/build plan: {task_text[:80]}",
            max(1, int(BUILD_SESSION_CENTS * BUILD_PLAN_SHARE)))
    except hq_meter.MeterBlocked as e:
        build_sessions.pop(chat_id, None)
        await hq_core.send_to(context.bot, chat_id, hq_meter.status_reply(e))
        return

    bdir = _build_dir(chat_id)
    plan_prompt = (
        f"{task_text}\n\n"
        f"Your workspace is {bdir} - explore it as needed. When you "
        f"describe files you'd create or change, always give the full path "
        f"starting with {bdir} (e.g. {bdir}/hello.py), never "
        "a bare filename or a path outside this directory. Propose a concrete, "
        "specific plan for how you'd build this. Do not write or edit any "
        "files or run any commands yet - just explain what you'd create or "
        "change, and why." + _repo_brief(chat_id)
    )

    try:
        async for message in query(
            prompt=plan_prompt,
            options=ClaudeAgentOptions(
                cwd=str(bdir),
                permission_mode="plan",
                allowed_tools=["Read", "Grep", "Glob", "WebSearch", "WebFetch"],
                disallowed_tools=["Write", "Edit", "Bash", "NotebookEdit", "AskUserQuestion", "Read(//proc/**)", "Read(**/.env*)"],
                max_budget_usd=sess.max_usd,
                env=_build_env(),
            ),
        ):
            if await asyncio.to_thread(hq_meter.kill_switch_on):
                stopped_by_kill = True
                break
            if isinstance(message, SystemMessage) and message.subtype == "init":
                session_id = message.data.get("session_id")
            elif isinstance(message, AssistantMessage):
                for block in message.content:
                    if isinstance(block, TextBlock):
                        plan_text_parts.append(block.text)
            elif isinstance(message, ResultMessage):
                plan_usd = getattr(message, "total_cost_usd", None)
                if message.subtype != "success":
                    logger.error("Plan phase failed: %s", message.subtype)
    except Exception:
        logger.exception("Plan phase crashed")
        await asyncio.to_thread(hq_meter.end_session, sess, plan_usd)
        build_sessions.pop(chat_id, None)
        await hq_core.send_to(context.bot, 
            chat_id, "Sorry, I hit an error while planning. Try /build again."
        )
        return

    # Settle what it really cost (unknown cost settles at the full reservation, never at 0).
    plan_cents = await asyncio.to_thread(hq_meter.end_session, sess, plan_usd)
    if stopped_by_kill:
        build_sessions.pop(chat_id, None)
        await hq_core.send_to(context.bot, chat_id, hq_meter.status_reply(hq_meter.MeterBlocked("", "kill")))
        return

    state = build_sessions.get(chat_id)
    if state is None:  # /cancelbuild was sent while we were working
        return

    plan_text = "\n".join(plan_text_parts).strip() or "(No plan text returned.)"
    state["status"] = "awaiting_approval"
    state["session_id"] = session_id
    state["plan_cents"] = plan_cents

    await hq_core.send_to(context.bot, chat_id, plan_text)      # addressed once, then split (R1)

    keyboard = InlineKeyboardMarkup(
        [
            [
                InlineKeyboardButton(
                    "✅ Build it", callback_data=f"build:approve:{chat_id}"
                ),
                InlineKeyboardButton(
                    "❌ Cancel", callback_data=f"build:cancel:{chat_id}"
                ),
            ]
        ]
    )
    await hq_core.send_to(context.bot, 
        chat_id, "Want me to go ahead and build this?", reply_markup=keyboard
    )


async def build_callback(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    query_cb = update.callback_query
    await query_cb.answer()

    if not _is_owner(query_cb.from_user.id):
        return

    _, action, chat_id_str = query_cb.data.split(":")
    chat_id = int(chat_id_str)

    state = build_sessions.get(chat_id)
    if not state or state.get("status") != "awaiting_approval":
        await hq_core.edit_callback(query_cb, "This request is no longer active.")
        return

    if action == "cancel":
        build_sessions.pop(chat_id, None)
        await hq_core.edit_callback(query_cb, "Cancelled - no changes were made.")
        return

    state["status"] = "building"
    await hq_core.edit_callback(query_cb, "🛠 Building now...")
    asyncio.create_task(run_build_phase(chat_id, context, state))


async def run_build_phase(
    chat_id: int, context: ContextTypes.DEFAULT_TYPE, state: dict
) -> None:
    status_message = await hq_core.send_to(context.bot, chat_id, "Starting...")
    last_edit = 0.0

    async def update_status(text: str) -> None:
        nonlocal last_edit
        now = time.monotonic()
        if now - last_edit < 2 and not text.startswith(("✅", "⚠️")):
            return
        last_edit = now
        try:
            await hq_core.edit_to(status_message, chat_id, text)      # addressed, then cut to the limit (SF7)
        except Exception:
            pass  # text unchanged or rate-limited - not worth failing over

    result_summary = None
    final_text_parts: list[str] = []
    build_usd = None
    stopped_by_kill = False
    try:
        sess = await asyncio.to_thread(
            hq_meter.begin_session, "builder", f"/build: {str(state.get('task', ''))[:80]}",
            BUILD_SESSION_CENTS - int(state.get("plan_cents") or 0))
    except hq_meter.MeterBlocked as e:
        build_sessions.pop(chat_id, None)
        await update_status(hq_meter.status_reply(e))
        return
    bdir = _build_dir(chat_id)
    build_prompt = (
        "Go ahead and build the plan you just proposed. Create and edit every "
        f"file using its full absolute path starting with exactly "
        f"{bdir} (e.g. {bdir}/hello.py) - never a bare "
        "relative filename, and never a path outside this directory." + _repo_brief(chat_id)
    )

    WORKSPACE_DIR.mkdir(parents=True, exist_ok=True)
    before_snapshot = _snapshot_workspace()

    # The module-level query() function ties the whole session to the
    # lifetime of its input: with a can_use_tool callback, if the prompt
    # generator finishes before a tool call is fully permitted and executed,
    # the connection those permission decisions travel over can close
    # mid-flight ("AbortError: Stream closed"). ClaudeSDKClient decouples
    # sending the prompt from consuming the response, keeping the session
    # open for the whole turn - which is what a can_use_tool callback needs.
    try:
        async with ClaudeSDKClient(
            options=ClaudeAgentOptions(
                cwd=str(bdir),
                resume=state["session_id"],
                permission_mode="default",
                disallowed_tools=["AskUserQuestion"],
                can_use_tool=build_permission_gate,
                max_budget_usd=sess.max_usd,
                env=_build_env(),
            )
        ) as client:
            await client.query(build_prompt)
            async for message in client.receive_response():
                if await asyncio.to_thread(hq_meter.kill_switch_on):
                    stopped_by_kill = True
                    await client.interrupt()
                    break
                if isinstance(message, AssistantMessage):
                    for block in message.content:
                        if isinstance(block, ToolUseBlock):
                            # These are what Claude *requested* - just for a
                            # live progress ping. Whether they actually
                            # landed on disk is checked afterwards via
                            # before/after_snapshot, since a request can be
                            # denied or fail silently.
                            if block.name in ("Write", "Edit", "NotebookEdit"):
                                file_path = block.input.get("file_path")
                                await update_status(f"✏️ Editing {file_path}")
                            elif block.name == "Bash":
                                command = str(block.input.get("command", ""))[:200]
                                await update_status(f"⚙️ Running: {command}")
                            else:
                                await update_status(f"🔍 Using {block.name}...")
                        elif isinstance(block, TextBlock):
                            final_text_parts.append(block.text)
                elif isinstance(message, ResultMessage):
                    result_summary = message
                    build_usd = getattr(message, "total_cost_usd", None)
    except Exception:
        logger.exception("Build phase crashed")
        await asyncio.to_thread(hq_meter.end_session, sess, build_usd)
        build_sessions.pop(chat_id, None)
        await hq_core.send_to(context.bot, 
            chat_id, "Something went wrong while building. Check the logs."
        )
        return

    await asyncio.to_thread(hq_meter.end_session, sess, build_usd)
    build_sessions.pop(chat_id, None)
    if stopped_by_kill:
        await update_status("⚠️ " + hq_meter.status_reply(hq_meter.MeterBlocked("", "kill")) + " The workspace may be partly changed.")

    # Ground truth: what actually changed on disk, not what was requested.
    after_snapshot = _snapshot_workspace()
    created = sorted(after_snapshot.keys() - before_snapshot.keys())
    modified = sorted(
        p for p in (after_snapshot.keys() & before_snapshot.keys())
        if after_snapshot[p] != before_snapshot[p]
    )
    final_text = "\n".join(final_text_parts).strip()

    if not created and not modified:
        message_text = (
            "⚠️ Claude finished, but I couldn't find any new or changed files "
            f"in {WORKSPACE_DIR}. It may have tried writing outside the "
            "workspace (which I block) or hit an error. Here's what it said:\n\n"
            f"{final_text or '(no explanation given)'}"
        )
        parts = hq_core.parts_for(chat_id, message_text)      # addressed once, then split: nothing lost, no piece over the limit (R1)
        await update_status(message_text)                   # edit_to shows exactly parts[0]
        await hq_core.send_rest(context.bot, chat_id, parts[1:])
        return

    changes = [f"- created {p}" for p in created] + [f"- modified {p}" for p in modified]
    files_list = "\n".join(changes)
    cost = (
        f"${result_summary.total_cost_usd:.2f}"
        if result_summary and result_summary.total_cost_usd
        else "n/a"
    )
    status_prefix = "✅ Done." if (result_summary and result_summary.subtype == "success") else (
        f"⚠️ Finished with an error ({result_summary.subtype if result_summary else 'unknown'}), "
        "but some files did change:"
    )
    repo = state.get("repo")
    if repo:
        try:
            pr = await asyncio.to_thread(hq_repo.finish, repo, str(state.get("task", "")), final_text or files_list)
        except Exception as e:
            pr, err = None, (e if isinstance(e, hq_repo.RepoError) else type(e).__name__)
            await update_status(f"{status_prefix}\n\nThe code changed, but I couldn't open the pull request: {err}. The changes stay on branch {repo['branch']} in my workspace.")
            return
        if pr:
            await update_status(f"{status_prefix}\n\nPull request #{pr['number']} for {repo['label']}: {pr['url']}\n{len(pr['files'])} file(s) changed. Cost: {cost}\n\n"
                                f"Its checks are running now. Send /merge {pr['number']} to ship it once they pass (I refuse while any check fails).")
            return
    await update_status(
        f"{status_prefix}\n\nChanges in {WORKSPACE_DIR}:\n{files_list}\n\nCost: {cost}\n\n"
        "Review it and commit/push yourself when you're happy with it."
    )


def main() -> None:
    if not TELEGRAM_BOT_TOKEN:
        raise SystemExit(
            "TELEGRAM_BOT_TOKEN is not set. Put it in a .env file - see .env.example."
        )
    if not ANTHROPIC_API_KEY:
        raise SystemExit(
            "ANTHROPIC_API_KEY is not set. Put it in a .env file - see .env.example."
        )

    init_db()
    init_n8n_registry()
    init_memory()
    init_oauth_tokens()
    init_reminders()
    init_vault_index()

    logger.info(
        "Shared memory backend: %s", "Postgres" if IS_POSTGRES else "SQLite (local fallback)"
    )

    if not (N8N_BASE_URL and N8N_API_KEY):
        logger.warning(
            "N8N_BASE_URL/N8N_API_KEY not set - n8n build/trigger tools are "
            "disabled until both are added to Railway's Variables."
        )

    if not _google_configured():
        logger.warning(
            "GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET not set - /connectcalendar "
            "and Calendar tools are disabled until both are added to Railway's "
            "Variables."
        )

    if bitwarden_configured():
        logger.info("Vault: Bitwarden Secrets Manager")
    elif local_vault_configured():
        logger.info("Vault: built-in encrypted vault (VAULT_KEY)")
    if not vault_configured():
        logger.warning(
            "VAULT_KEY and BW_ACCESS_TOKEN/BW_ORGANIZATION_ID not set - the Bitwarden vault "
            "(store_credential/get_credential) is disabled until both are "
            "added to Railway's Variables."
        )

    if not JARVIS_OWNER_ID:
        logger.warning(
            "JARVIS_OWNER_ID is not set - /build is disabled until you add your "
            "Telegram user id to .env. Chat still works normally."
        )

    # concurrent_updates is required for the approval gate: while
    # request_approval() is awaiting a button tap inside one update's
    # handler, the bot must still be able to process the callback_query
    # update from that very tap. Without this, python-telegram-bot handles
    # updates one at a time and the two deadlock until the approval times out.
    app = Application.builder().token(TELEGRAM_BOT_TOKEN).concurrent_updates(True).build()
    app.add_handler(CommandHandler("start", start))
    app.add_handler(CommandHandler("reset", reset))
    app.add_handler(CommandHandler("build", build))
    app.add_handler(CommandHandler("cancelbuild", cancel_build))
    app.add_handler(CommandHandler("history", history_cmd))
    app.add_handler(CommandHandler("merge", merge_cmd))
    app.add_handler(CommandHandler("deploys", deploys_cmd))
    app.add_handler(CommandHandler("connectcalendar", connect_calendar))
    if hq.hq_enabled():
        hq_commands.register(app, CommandHandler, CallbackQueryHandler)
        try:  # /railway, /setkey, /donnaapp, /donnasay: Jarvis puts the owner's keys on Donna's server and talks to her office
            import hq_railway
            hq_railway.configure(get_vault_secret_id)
            hq_railway.register(app, CommandHandler)
        except Exception:
            logger.exception("Railway / Donna app commands not loaded")
    app.add_handler(CallbackQueryHandler(build_callback, pattern=r"^build:"))
    app.add_handler(CallbackQueryHandler(approval_callback, pattern=r"^approve:"))
    app.add_handler(CallbackQueryHandler(paid_callback, pattern=r"^pa:[yn]$"))
    app.add_handler(CallbackQueryHandler(donna_decide_callback, pattern=r"^dn:[yn]:"))
    app.add_handler(CallbackQueryHandler(reject_reason_callback, pattern=r"^dr:[a-z]+:"))
    app.add_handler(CallbackQueryHandler(rating_callback, pattern=r"^rt:\d+:"))
    app.add_handler(MessageHandler(filters.TEXT & ~filters.COMMAND, handle_message))
    app.add_handler(MessageHandler(filters.VOICE | filters.AUDIO, handle_voice))

    reschedule_all_reminders(app)

    # Fendezy HQ: Jarvis is the only agent allowed to contact the owner.
    if hq.hq_enabled():
        app.job_queue.run_repeating(hq.deliver_owner_messages, interval=60, first=15, name="hq-owner-messages")
        app.job_queue.run_repeating(hq_engine.tick, interval=300, first=45, name="hq-engine")
        app.job_queue.run_repeating(hq_executor.expire_stale_job, interval=hq_executor.EXPIRE_EVERY_SECONDS, first=120, name="hq-executor-expire",
                                    job_kwargs={"max_instances": 1, "coalesce": True, "misfire_grace_time": 60})
        hq_web.configure(jarvis_reply)
        try:  # Jarvis hands store generated passwords and API tokens in this same Bitwarden vault (values never reach the database or a model)
            import hq_hands
            hq_hands.configure_vault(_vault_client if vault_configured() else None, vault_org_id(), BW_PROJECT_ID, save_vault_index)
        except Exception:
            logger.exception("jarvis hands vault not configured")
        app.job_queue.run_repeating(hq_web.poll, interval=hq_web.POLL_SECONDS, first=20, name="hq-web",
                                    job_kwargs={"max_instances": 1, "coalesce": True, "misfire_grace_time": 5})
        try:  # Donna Replies v1: replies stop follow-ups, unsubscribe replies are honoured (DONNA_REPLIES=1); read-only, nothing is sent from here
            import hq_donna_replies
            app.job_queue.run_repeating(hq_donna_replies.tick, interval=600, first=120, name="donna-replies",
                                        job_kwargs={"max_instances": 1, "coalesce": True, "misfire_grace_time": 120})
        except Exception:
            logger.exception("donna replies not scheduled")
        try:  # Donna Revenue Loop v1: inbound sync (DONNA_INBOUND=1) and owner-review drafts (DONNA_AUTODRAFT=1); both off by default, nothing is sent from here
            import hq_donna_revenue
            app.job_queue.run_repeating(hq_donna_revenue.tick, interval=300, first=90, name="donna-revenue",
                                        job_kwargs={"max_instances": 1, "coalesce": True, "misfire_grace_time": 60})
        except Exception:
            logger.exception("donna revenue loop not scheduled")
        logger.info("Fendezy HQ bridge on: owner messages every 60s, task board and escalations every 5 min")
    else:
        logger.warning(
            "HQ_SUPABASE_URL/HQ_SUPABASE_SERVICE_KEY not set - the Fendezy HQ "
            "bridge is off until both are added to Railway's Variables."
        )

    logger.info("Bot starting (model=%s)...", CLAUDE_MODEL)
    app.run_polling()


if __name__ == "__main__":
    main()
