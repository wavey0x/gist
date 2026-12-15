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


def issue_audio_link(app, key_id, gist_id, revision, *, source_ip=None):
    now = int(time.time())
    window = now - now % 3600
    limit = app.config["AUDIO_LINKS_PER_HOUR"]
    if limit <= 0:
        return None, window + 3600 - now
    with gist_connection(app) as conn, conn:
        if key_id is None:
            # Retain the previous window until its last ticket expires.
            conn.execute(
                "delete from audio_link_limits where source_ip is not null and window_start <= ?",
                (now - 3600 - LINK_TTL_SECONDS,),
            )
        # Either the account or the guest IP uniquely identifies this window.
        row = conn.execute(
            """
            insert into audio_link_limits (api_key_id, source_ip, signing_key, window_start, issued)
            values (?, ?, ?, ?, 1)
            on conflict do update set
                issued = case when window_start = excluded.window_start then issued + 1 else 1 end,
                window_start = excluded.window_start
            where window_start != excluded.window_start or issued < ?
            returning id, signing_key
            """,
            (key_id, source_ip, secrets.token_bytes(32), window, limit),
        ).fetchone()
    if row is None:
        return None, window + 3600 - now
    expiry = now + LINK_TTL_SECONDS
    signature = _signature(row["signing_key"], gist_id, revision, expiry)
    origin = app.config["PUBLIC_API_BASE_URL"].rstrip("/")
    return (
        f"{origin}/api/v1/gists/{gist_id}/revisions/{revision}/narration/file"
        f"?ticket={row['id']}.{expiry}.{signature}",
        None,
    )


def valid_audio_link(app, gist_id, revision, ticket):
    match = _TICKET.fullmatch(ticket or "")
    if not match:
        return False
    signing_id, expiry, signature = match.groups()
    if int(expiry) <= time.time():
        return False
    with gist_connection(app) as conn:
        row = conn.execute(
            """
            select limits.signing_key from audio_link_limits limits
            left join api_keys k on k.id = limits.api_key_id
            where limits.id = ? and (limits.source_ip is not null or
                (k.id is not null and k.revoked_at is null and k.audio_generation_daily_limit is not 0))
            """,
            (signing_id,),
        ).fetchone()
    return row is not None and hmac.compare_digest(
        signature, _signature(row["signing_key"], gist_id, revision, expiry)
    )
