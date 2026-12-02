import hmac
import re
import secrets
import time

from .db import gist_connection

LINK_TTL_SECONDS = 300
_TICKET = re.compile(r"([1-9][0-9]{0,18})\.([0-9]{1,12})\.([0-9a-f]{64})")


def _signature(key, gist_id, revision, expiry):
    message = f"{gist_id}/{revision}/{expiry}".encode("ascii")
    return hmac.digest(key, message, "sha256").hex()


def issue_audio_link(app, key_id, gist_id, revision):
    now = int(time.time())
    window = now - now % 3600
    limit = app.config["AUDIO_LINKS_PER_HOUR"]
    if limit <= 0:
        return None, window + 3600 - now
    with gist_connection(app) as conn, conn:
        # The upsert serializes issuance across workers. Keep the account's
        # private signing key when an hourly window rolls over.
        row = conn.execute(
            """
            insert into audio_link_limits (api_key_id, signing_key, window_start, issued)
            values (?, ?, ?, 1)
            on conflict (api_key_id) do update set
                issued = case when window_start = excluded.window_start then issued + 1 else 1 end,
                window_start = excluded.window_start
            where window_start != excluded.window_start or issued < ?
            returning signing_key
            """,
            (key_id, secrets.token_bytes(32), window, limit),
        ).fetchone()
    if row is None:
        return None, window + 3600 - now
    expiry = now + LINK_TTL_SECONDS
    signature = _signature(row["signing_key"], gist_id, revision, expiry)
    origin = app.config["PUBLIC_API_BASE_URL"].rstrip("/")
    return (
        f"{origin}/api/v1/gists/{gist_id}/revisions/{revision}/narration/file"
        f"?ticket={key_id}.{expiry}.{signature}",
        None,
    )


def valid_audio_link(app, gist_id, revision, ticket):
    match = _TICKET.fullmatch(ticket or "")
    if not match:
        return False
    key_id, expiry, signature = match.groups()
    if int(expiry) <= time.time():
        return False
    with gist_connection(app) as conn:
        row = conn.execute(
            """
            select limits.signing_key from audio_link_limits limits
            join api_keys k on k.id = limits.api_key_id
            where k.id = ? and k.revoked_at is null and k.audio_generation_daily_limit is not 0
            """,
            (key_id,),
        ).fetchone()
    return row is not None and hmac.compare_digest(
        signature, _signature(row["signing_key"], gist_id, revision, expiry)
    )
