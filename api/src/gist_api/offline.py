from .auth import account_marker, utc_now
from .db import gist_connection
from .narration import _ready_audio_is_valid
from .service import revision_titles


def _manifest_item(row, titles, *, owned):
    item = {
        "id": row["external_id"],
        "revision_number": row["revision_number"],
        "owned": bool(owned),
        "snapshot_sha256": row["snapshot_sha256"],
        "display_title": titles[row["revision_id"]],
        "author_name": row["author_name"],
        "updated_at": row["updated_at"],
        "narration": None,
    }
    if row["author_avatar_url"]:
        item["author_avatar_url"] = row["author_avatar_url"]
    return item


def get_offline_manifest(app, auth):
    with gist_connection(app) as conn:
        owned_rows = conn.execute(
            """
            select
                g.external_id,
                r.id as revision_id,
                r.revision_number,
                r.title,
                r.author_name,
                r.snapshot_sha256,
                g.updated_at,
                author_key.avatar_url as author_avatar_url
            from gists g
            join gist_revisions r
              on r.gist_id = g.id
             and r.revision_number = g.latest_revision_number
            left join api_keys author_key on author_key.id = r.created_by_key_id
            where g.owner_key_id = ? and g.deleted_at is null
            order by g.updated_at desc, g.id desc
            """,
            (auth.key_id,),
        ).fetchall()
        narration_rows = conn.execute(
            """
            select
                g.external_id,
                g.owner_key_id,
                r.id as revision_id,
                r.revision_number,
                r.title,
                r.author_name,
                r.snapshot_sha256,
                r.created_at as updated_at,
                author_key.avatar_url as author_avatar_url,
                n.id as narration_id,
                n.audio_sha256,
                n.byte_size,
                n.mime_type,
                n.status,
                n.updated_at as narration_updated_at,
                n.finished_at
            from narration_watchers watchers
            join narrations n on n.id = watchers.narration_id
            join gist_revisions r on r.id = n.gist_revision_id
            join gists g on g.id = r.gist_id
            left join api_keys author_key on author_key.id = r.created_by_key_id
            where watchers.api_key_id = ?
              and n.status = 'ready'
              and g.deleted_at is null
            order by n.finished_at desc, n.id desc
            """,
            (auth.key_id,),
        ).fetchall()

        narration_rows = [row for row in narration_rows if _ready_audio_is_valid(row)]
        titles = revision_titles(conn, [*owned_rows, *narration_rows])
        owned = {}
        for row in owned_rows:
            key = (row["external_id"], row["revision_number"])
            owned[key] = _manifest_item(row, titles, owned=True)

        recordings = []
        for row in narration_rows:
            key = (row["external_id"], row["revision_number"])
            item = owned.pop(key, None)
            if item is None:
                item = _manifest_item(row, titles, owned=row["owner_key_id"] == auth.key_id)
            item["narration"] = {
                "etag": row["audio_sha256"],
                "byte_size": row["byte_size"],
            }
            recordings.append(item)

    return {
        "account_marker": account_marker(auth.key_value),
        "generated_at": utc_now(),
        "gists": [*owned.values(), *recordings],
    }
