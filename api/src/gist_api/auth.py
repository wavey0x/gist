import base64
import hashlib
import re
import secrets
import sqlite3
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from .avatars import normalize_avatar_url


KEY_RE = re.compile(
    r"^wapi_gist_([A-Za-z0-9_-]{8})_([A-Za-z0-9_-]{43})$"
)


@dataclass(frozen=True)
class AuthResult:
    key_id: int
    name: str
    github_login: str | None
    avatar_url: str | None
    key_value: str
    key_prefix: str
    audio_generation_daily_limit: int | None


GITHUB_LOGIN_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$")
WEB_SESSION_COOKIE_NAME = "wg_session"
WEB_SESSION_TTL_DAYS = 30
_PRESERVE = object()


def utc_now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace(
        "+00:00", "Z"
    )


def _utc_now_datetime():
    return datetime.now(timezone.utc)


def _format_datetime(value):
    return value.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _base64url_random(byte_count):
    return base64.urlsafe_b64encode(secrets.token_bytes(byte_count)).rstrip(b"=").decode(
        "ascii"
    )


def _parse_key(api_key):
    match = KEY_RE.match(api_key or "")
    if not match:
        return None
    public_prefix, _secret = match.groups()
    return f"wapi_gist_{public_prefix}"


def _normalize_key_name(name):
    name = (name or "").strip()

    if not name:
        raise ValueError("name is required")
    return name


def _normalize_github_login(github_login):
    if github_login is None:
        return None
    github_login = github_login.strip()
    if not github_login:
        return None
    if not GITHUB_LOGIN_RE.fullmatch(github_login):
        raise ValueError("github_login must be a valid GitHub username")
    return github_login


def _new_key_material():
    public_prefix = _base64url_random(6)
    secret = _base64url_random(32)
    full_key = f"wapi_gist_{public_prefix}_{secret}"
    key_prefix = f"wapi_gist_{public_prefix}"
    return full_key, key_prefix


def _token_hash(token):
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _github_avatar_url(github_login):
    if not github_login:
        return None
    return f"https://github.com/{github_login}.png?size=64"


def account_avatar_url(github_login, avatar_url):
    return avatar_url or _github_avatar_url(github_login)


def account_marker(key_value):
    value = f"waveygist-offline-account-v1\0{key_value}".encode("utf-8")
    return hashlib.sha256(value).hexdigest()


def session_identity(auth):
    avatar_url = account_avatar_url(auth.github_login, auth.avatar_url)
    body = {
        "name": auth.name,
        "key": auth.key_value,
        "account_marker": account_marker(auth.key_value),
        "key_prefix": auth.key_prefix,
        "can_generate_audio": auth.audio_generation_daily_limit != 0,
    }
    if auth.github_login:
        body["github_login"] = auth.github_login
    if avatar_url:
        body["avatar_url"] = avatar_url
    return body


def create_api_key(conn, name, github_login=None, avatar_url=None):
    name = _normalize_key_name(name)
    github_login = _normalize_github_login(github_login)
    avatar_url = normalize_avatar_url(avatar_url)
    now = utc_now()
    for _ in range(8):
        full_key, key_prefix = _new_key_material()

        try:
            with conn:
                cursor = conn.execute(
                    """
                    insert into api_keys(
                        name, github_login, avatar_url, key_value, key_prefix,
                        created_at
                    )
                    values (?, ?, ?, ?, ?, ?)
                    """,
                    (
                        name,
                        github_login,
                        avatar_url,
                        full_key,
                        key_prefix,
                        now,
                    ),
                )
                conn.execute(
                    """
                    insert into notification_settings(
                        api_key_id, new_gist_enabled, edited_gist_enabled,
                        created_at, updated_at
                    )
                    values (?, 1, 0, ?, ?)
                    """,
                    (cursor.lastrowid, now, now),
                )
            return {
                "id": cursor.lastrowid,
                "key": full_key,
                "key_prefix": key_prefix,
                "name": name,
                "github_login": github_login,
                "avatar_url": avatar_url,
                "created_at": now,
            }
        except sqlite3.IntegrityError:
            continue

    raise RuntimeError("could not allocate unique api key prefix")


def verify_api_key_value(conn, api_key):
    key_prefix = _parse_key(api_key)
    if not key_prefix:
        return None, "unauthorized"

    row = conn.execute(
        """
        select id, name, github_login, avatar_url, key_value, key_prefix,
               audio_generation_daily_limit
        from api_keys
        where key_prefix = ? and revoked_at is null
        """,
        (key_prefix,),
    ).fetchone()
    if row is None:
        return None, "unauthorized"
    if not secrets.compare_digest(row["key_value"], api_key):
        return None, "unauthorized"

    with conn:
        conn.execute(
            "update api_keys set last_used_at = ? where id = ?",
            (utc_now(), row["id"]),
        )

    return (
        AuthResult(
            key_id=row["id"],
            name=row["name"],
            github_login=row["github_login"],
            avatar_url=row["avatar_url"],
            key_value=row["key_value"],
            key_prefix=row["key_prefix"],
            audio_generation_daily_limit=row["audio_generation_daily_limit"],
        ),
        None,
    )


def verify_api_key(conn, authorization_header):
    if not authorization_header or not authorization_header.startswith("Bearer "):
        return None, "unauthorized"

    api_key = authorization_header[len("Bearer ") :].strip()
    return verify_api_key_value(conn, api_key)


def create_web_session(conn, api_key):
    auth, error_code = verify_api_key_value(conn, api_key)
    if error_code is not None:
        return None, None, error_code

    now_dt = _utc_now_datetime()
    now = _format_datetime(now_dt)
    expires_at = _format_datetime(now_dt + timedelta(days=WEB_SESSION_TTL_DAYS))

    for _ in range(8):
        token = _base64url_random(48)
        try:
            with conn:
                conn.execute(
                    """
                    insert into web_sessions(
                        token_hash, api_key_id, created_at, expires_at
                    )
                    values (?, ?, ?, ?)
                    """,
                    (_token_hash(token), auth.key_id, now, expires_at),
                )
            return token, auth, None
        except sqlite3.IntegrityError:
            continue

    raise RuntimeError("could not allocate unique web session token")


def verify_web_session(conn, token):
    if not token:
        return None, "unauthorized"

    now = utc_now()
    row = conn.execute(
        """
        select
            api_keys.id as api_key_id,
            api_keys.name,
            api_keys.github_login,
            api_keys.avatar_url,
            api_keys.key_value,
            api_keys.key_prefix,
            api_keys.audio_generation_daily_limit
        from web_sessions
        join api_keys on api_keys.id = web_sessions.api_key_id
        where web_sessions.token_hash = ?
          and web_sessions.revoked_at is null
          and web_sessions.expires_at > ?
          and api_keys.revoked_at is null
        """,
        (_token_hash(token), now),
    ).fetchone()
    if row is None:
        return None, "unauthorized"

    with conn:
        conn.execute(
            "update api_keys set last_used_at = ? where id = ?",
            (now, row["api_key_id"]),
        )

    return (
        AuthResult(
            key_id=row["api_key_id"],
            name=row["name"],
            github_login=row["github_login"],
            avatar_url=row["avatar_url"],
            key_value=row["key_value"],
            key_prefix=row["key_prefix"],
            audio_generation_daily_limit=row["audio_generation_daily_limit"],
        ),
        None,
    )


def revoke_web_session(conn, token):
    if not token:
        return
    with conn:
        conn.execute(
            """
            update web_sessions
            set revoked_at = coalesce(revoked_at, ?)
            where token_hash = ?
            """,
            (utc_now(), _token_hash(token)),
        )


def list_api_keys(conn):
    rows = conn.execute(
        """
        select
            id, name, github_login, avatar_url, key_prefix,
            audio_generation_daily_limit,
            created_at, last_used_at, revoked_at
        from api_keys
        order by id
        """
    ).fetchall()

    return [
        {
            "id": row["id"],
            "name": row["name"],
            "github_login": row["github_login"],
            "avatar_url": row["avatar_url"],
            "key_prefix": row["key_prefix"],
            "audio_generation_daily_limit": row[
                "audio_generation_daily_limit"
            ],
            "created_at": row["created_at"],
            "last_used_at": row["last_used_at"],
            "revoked_at": row["revoked_at"],
        }
        for row in rows
    ]


def revoke_api_key(conn, key_prefix_or_id):
    now = utc_now()
    with conn:
        if str(key_prefix_or_id).isdigit():
            selector = "id = ?"
            selector_value = int(key_prefix_or_id)
        else:
            selector = "key_prefix = ?"
            selector_value = key_prefix_or_id
        row = conn.execute(
            f"select id from api_keys where {selector}",
            (selector_value,),
        ).fetchone()
        if row is not None:
            conn.execute(
                """
                update api_keys
                set revoked_at = coalesce(revoked_at, ?)
                where id = ?
                """,
                (now, row["id"]),
            )
            conn.execute(
                "delete from push_subscriptions where api_key_id = ?",
                (row["id"],),
            )


def set_audio_generation_daily_limit(conn, key_prefix_or_id, limit):
    if limit is not None:
        if isinstance(limit, bool) or not isinstance(limit, int) or limit < 0:
            raise ValueError("audio generation limit must be zero or a positive integer")
    row = _api_key_row(conn, key_prefix_or_id)
    with conn:
        cursor = conn.execute(
            """
            update api_keys
            set audio_generation_daily_limit = ?
            where id = ?
            """,
            (limit, row["id"]),
        )
    if cursor.rowcount != 1:
        raise RuntimeError("audio generation limit update changed an unexpected row count")
    return {
        "id": row["id"],
        "key_prefix": row["key_prefix"],
        "audio_generation_daily_limit": limit,
    }


def _api_key_row(conn, key_prefix_or_id):
    if str(key_prefix_or_id).isdigit():
        selector = "id = ?"
        selector_value = int(key_prefix_or_id)
    else:
        selector = "key_prefix = ?"
        selector_value = key_prefix_or_id

    row = conn.execute(
        f"""
        select id, name, github_login, avatar_url, key_prefix, created_at
        from api_keys
        where {selector}
        """,
        (selector_value,),
    ).fetchone()
    if row is None:
        raise ValueError("key not found")
    return row


def _updated_key_profile(
    row,
    name=None,
    github_login=_PRESERVE,
    avatar_url=_PRESERVE,
):
    new_name = _normalize_key_name(name or row["name"])
    new_github_login = (
        row["github_login"]
        if github_login is _PRESERVE
        else _normalize_github_login(github_login)
    )
    new_avatar_url = (
        row["avatar_url"]
        if avatar_url is _PRESERVE
        else normalize_avatar_url(avatar_url)
    )
    return new_name, new_github_login, new_avatar_url


def update_api_key(
    conn,
    key_prefix_or_id,
    name=None,
    github_login=_PRESERVE,
    avatar_url=_PRESERVE,
):
    row = _api_key_row(conn, key_prefix_or_id)
    new_name, new_github_login, new_avatar_url = _updated_key_profile(
        row,
        name=name,
        github_login=github_login,
        avatar_url=avatar_url,
    )

    with conn:
        conn.execute(
            """
            update api_keys
            set name = ?, github_login = ?, avatar_url = ?
            where id = ?
            """,
            (new_name, new_github_login, new_avatar_url, row["id"]),
        )

    return {
        "id": row["id"],
        "key_prefix": row["key_prefix"],
        "name": new_name,
        "github_login": new_github_login,
        "avatar_url": new_avatar_url,
        "created_at": row["created_at"],
    }


def rotate_api_key(
    conn,
    key_prefix_or_id,
    name=None,
    github_login=_PRESERVE,
    avatar_url=_PRESERVE,
):
    row = _api_key_row(conn, key_prefix_or_id)
    new_name, new_github_login, new_avatar_url = _updated_key_profile(
        row,
        name=name,
        github_login=github_login,
        avatar_url=avatar_url,
    )
    now = utc_now()

    for _ in range(8):
        full_key, key_prefix = _new_key_material()
        try:
            with conn:
                conn.execute(
                    """
                    update api_keys
                    set name = ?,
                        github_login = ?,
                        avatar_url = ?,
                        key_value = ?,
                        key_prefix = ?,
                        last_used_at = null,
                        revoked_at = null
                    where id = ?
                    """,
                    (
                        new_name,
                        new_github_login,
                        new_avatar_url,
                        full_key,
                        key_prefix,
                        row["id"],
                    ),
                )
                conn.execute(
                    """
                    update web_sessions
                    set revoked_at = coalesce(revoked_at, ?)
                    where api_key_id = ?
                    """,
                    (now, row["id"]),
                )
            return {
                "id": row["id"],
                "key": full_key,
                "key_prefix": key_prefix,
                "name": new_name,
                "github_login": new_github_login,
                "avatar_url": new_avatar_url,
                "created_at": row["created_at"],
            }
        except sqlite3.IntegrityError:
            continue

    raise RuntimeError("could not allocate unique api key prefix")
