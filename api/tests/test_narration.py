import hashlib
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

import pytest

from gist_api import narration as narration_module
from gist_api.auth import set_audio_generation_daily_limit, verify_api_key_value
from gist_api.db import gist_connection
from gist_api.errors import GistError
from gist_api.narration import (
    extract_narration_text,
    start_narration,
)

from .conftest import auth_header, create_gist, make_key


def _login(client, key):
    response = client.post("/api/v1/auth/session", json={"api_key": key})
    assert response.status_code == 200


def _narration_path(gist_id, revision_number=1):
    return f"/api/v1/gists/{gist_id}/revisions/{revision_number}/narration"


def _create_markdown_gist(client, key, *, markdown="# Article\n\nReadable prose."):
    response = create_gist(client, key, markdown=markdown, title="Article")
    assert response.status_code == 201
    return response.get_json()["id"]


def _auth(app, key):
    with gist_connection(app) as conn:
        auth, error = verify_api_key_value(conn, key)
    assert error is None
    return auth


def test_extract_narration_text_uses_semantics_and_skips_non_prose():
    rendered = """
    <h1>Article title</h1>
    <p>Hello <strong>reader</strong>. <code>secret()</code> Continue.</p>
    <pre>hidden preformatted text</pre>
    <ul><li>First item<ul><li>Nested item</li></ul></li></ul>
    <blockquote><p>A useful quotation</p></blockquote>
    <table><tr><td>hidden table</td></tr></table>
    <p hidden>hidden paragraph</p>
    <p aria-hidden="true">hidden aria paragraph</p>
    <div class="mermaid"><p>hidden diagram</p></div>
    """

    assert extract_narration_text(rendered, "Article title") == (
        "Article title.\n\n"
        "Hello reader. Continue.\n\n"
        "First item.\n\n"
        "Nested item.\n\n"
        "A useful quotation."
    )


def test_extract_narration_text_enforces_exact_character_limit():
    text = extract_narration_text("<p>abc</p>", "", max_chars=4)
    assert text == "abc."
    with pytest.raises(GistError) as exc_info:
        extract_narration_text("<p>abc</p>", "", max_chars=3)
    assert exc_info.value.code == "narration_too_long"


def test_narration_is_on_demand_and_shared_across_guests_and_accounts(client, app):
    key = make_key(app)
    created = create_gist(
        client,
        key,
        markdown="# Article\n\nReadable prose.",
        title="Article",
    )
    assert created.status_code == 201
    gist_id = created.get_json()["id"]
    with gist_connection(app) as conn:
        assert conn.execute("select count(*) from narrations").fetchone()[0] == 0
    edited = client.patch(
        f"/api/v1/gists/{gist_id}",
        headers=auth_header(key),
        json={
            "title": "Edited title",
            "expected_snapshot_sha256": created.get_json()["snapshot_sha256"],
        },
    )
    assert edited.status_code == 200
    with gist_connection(app) as conn:
        assert conn.execute("select count(*) from narrations").fetchone()[0] == 0

    path = _narration_path(gist_id)
    assert (
        client.post("/api/v1/gists/bad/revisions/0/narration", json={}).status_code
        == 404
    )
    assert client.post(path, headers=auth_header(key), json={}).status_code == 401
    assert client.get(path).status_code == 404
    assert client.post(path, json={"text": "caller supplied"}).status_code == 400
    assert client.options(path).headers["Access-Control-Allow-Origin"] == "https://gist.example.com"
    assert client.post(path, json={}).status_code == 202
    assert client.get(path).get_json()["status"] == "pending"
    assert client.get("/api/v1/me/listen-queue").status_code == 401
    with gist_connection(app) as conn:
        assert conn.execute("select requested_by_key_id from narrations").fetchone()[0] is None
        assert conn.execute("select count(*) from narration_watchers").fetchone()[0] == 0
        assert conn.execute("select count(*) from listen_queue").fetchone()[0] == 0

    _login(client, key)
    bad_body = client.post(path, json={"text": "caller supplied"})
    assert bad_body.status_code == 400
    created = client.post(path, json={})
    assert created.status_code == 202
    assert created.get_json() == {"status": "pending", "retryable": False}
    assert client.get("/api/v1/me/listen-queue").get_json()["items"][0]["gist_id"] == gist_id

    with gist_connection(app) as conn:
        row = conn.execute("select * from narrations").fetchone()
        assert len(row["service_job_id"]) == 36
        assert row["status"] == "pending"
        assert conn.execute("select count(*) from narrations").fetchone()[0] == 1
        assert (
            conn.execute("select count(*) from narration_watchers").fetchone()[0] == 1
        )


def test_non_markdown_primary_file_is_not_narratable(client, app):
    key = make_key(app)
    created = client.post(
        "/api/v1/gists",
        headers=auth_header(key),
        json={"title": "Notes", "files": {"notes.txt": {"content": "hello"}}},
    )
    assert created.status_code == 201
    _login(client, key)

    response = client.post(_narration_path(created.get_json()["id"]), json={})
    assert response.status_code == 422
    assert response.get_json()["error"]["code"] == "not_narratable"


def test_narration_requests_are_idempotent_under_concurrency(client, app):
    key = make_key(app)
    gist_id = _create_markdown_gist(client, key)
    auth = _auth(app, key)

    def request_once():
        return start_narration(app, auth, gist_id, 1)

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _index: request_once(), range(2)))

    assert results == [
        {"status": "pending", "retryable": False},
        {"status": "pending", "retryable": False},
    ]
    with gist_connection(app) as conn:
        assert conn.execute("select count(*) from narrations").fetchone()[0] == 1
        assert (
            conn.execute("select count(*) from narration_watchers").fetchone()[0] == 1
        )


def test_daily_limit_ignores_display_name_and_does_not_count_cache_hits(client, app):
    key = make_key(app, "wavey0x")
    gist_ids = [_create_markdown_gist(client, key) for _ in range(4)]
    _login(client, key)

    for gist_id in gist_ids[:3]:
        assert client.post(_narration_path(gist_id), json={}).status_code == 202
    assert client.post(_narration_path(gist_ids[0]), json={}).status_code == 202

    limited = client.post(_narration_path(gist_ids[3]), json={})
    assert limited.status_code == 429
    assert limited.get_json()["error"]["code"] == "daily_limit"


def test_guest_quota_counts_only_new_recordings_per_ip(client, app):
    key = make_key(app)
    paths = [_narration_path(_create_markdown_gist(client, key)) for _ in range(5)]
    headers = {"X-Forwarded-For": "192.0.2.1, 203.0.113.5"}
    for path in paths[:3]:
        assert client.post(path, headers=headers, json={}).status_code == 202
    assert client.post(paths[0], headers=headers, json={}).status_code == 202
    limited = client.post(paths[3], headers=headers, json={})
    assert limited.status_code == 429
    assert limited.get_json()["error"]["code"] == "daily_limit"
    assert limited.headers["Access-Control-Allow-Origin"] == "https://gist.example.com"
    assert client.get(paths[3]).status_code == 404
    assert client.post(paths[3], json={}, headers={"X-Forwarded-For": "192.0.2.1"}).status_code == 202
    _login(client, key)
    assert client.post(paths[4], headers=headers, json={}).status_code == 202
    with gist_connection(app) as conn:
        assert conn.execute("select count(*) from guest_narration_events").fetchone()[0] == 4


def test_guest_quota_rolls_after_24_hours_and_serializes_concurrent_requests(client, app):
    key = make_key(app)
    ids = [_create_markdown_gist(client, key) for _ in range(5)]
    now = datetime(2026, 12, 1, 23, 59, tzinfo=timezone.utc)

    def generate(gist_id, at=now):
        return start_narration(app, None, gist_id, 1, guest_ip="192.0.2.1", now_datetime=at)

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert all(result["status"] == "pending" for result in pool.map(generate, [ids[0]] * 2))
    generate(ids[1])
    with ThreadPoolExecutor(max_workers=2) as pool:
        jobs = [pool.submit(generate, gist_id) for gist_id in ids[2:4]]
    assert sorted(job.exception().status if job.exception() else 202 for job in jobs) == [202, 429]
    with pytest.raises(GistError) as exc:
        generate(ids[4], now + timedelta(hours=24, milliseconds=-1))
    assert exc.value.status == 429
    assert generate(ids[4], now + timedelta(hours=24))["status"] == "pending"
    with gist_connection(app) as conn:
        assert conn.execute("select count(*) from guest_narration_events").fetchone()[0] == 1
        assert conn.execute("select count(*) from narrations").fetchone()[0] == 4


def test_audio_limit_zero_disables_capability_and_null_is_unlimited(client, app):
    disabled_key = make_key(app, "disabled")
    with gist_connection(app) as conn:
        disabled_id = conn.execute(
            "select id from api_keys where name = 'disabled'"
        ).fetchone()["id"]
        set_audio_generation_daily_limit(conn, disabled_id, 0)
    _login(client, disabled_key)
    assert client.get("/api/v1/auth/session").get_json()["can_generate_audio"] is False
    assert client.get("/api/v1/me/gists").get_json()["playlist_count"] == 0
    gist_id = _create_markdown_gist(client, disabled_key)
    assert client.post(_narration_path(gist_id), json={}).status_code == 403
    assert client.get(_narration_path(gist_id)).status_code == 403
    assert client.head(_narration_path(gist_id) + "/audio").status_code == 403

    client.delete("/api/v1/auth/session")
    unlimited_key = make_key(app, "unlimited")
    with gist_connection(app) as conn:
        unlimited_id = conn.execute(
            "select id from api_keys where name = 'unlimited'"
        ).fetchone()["id"]
        set_audio_generation_daily_limit(conn, unlimited_id, None)
    _login(client, unlimited_key)
    for _ in range(4):
        gist_id = _create_markdown_gist(client, unlimited_key)
        assert client.post(_narration_path(gist_id), json={}).status_code == 202


def test_ready_audio_supports_head_and_byte_ranges(monkeypatch, client, app):
    key = make_key(app)
    gist_id = _create_markdown_gist(client, key)
    _login(client, key)
    path = _narration_path(gist_id)
    assert client.post(path, json={}).status_code == 202

    audio = b"ID3article-audio-bytes"
    with gist_connection(app) as conn:
        row = conn.execute("select id from narrations").fetchone()
        with conn:
            conn.execute(
                """
                update narrations
                set status = 'ready', engine_fingerprint = 'test-engine',
                    audio_sha256 = ?, mime_type = 'audio/mpeg',
                    byte_size = ?, duration_ms = 1200, error_code = null,
                    updated_at = ?, finished_at = ?
                where id = ?
                """,
                (
                    hashlib.sha256(audio).hexdigest(),
                    len(audio),
                    "2026-08-28T12:00:00.000Z",
                    "2026-08-28T12:00:00.000Z",
                    row["id"],
                ),
            )
    sha256 = hashlib.sha256(audio).hexdigest()

    class AudioResponse:
        def __init__(self, status_code, body, headers):
            self.status_code = status_code
            self.body = body
            self.headers = headers

        def iter_content(self, chunk_size):
            assert chunk_size == 64 * 1024
            yield self.body

        def close(self):
            pass

    def service_audio(_app, _job_id, *, method, headers):
        base = {
            "Content-Type": "audio/mpeg",
            "X-Content-SHA256": sha256,
            "X-Audio-Duration-Ms": "1200",
            "X-Engine-Fingerprint": "test-engine",
            "Accept-Ranges": "bytes",
            "ETag": f'"{sha256}"',
        }
        raw_range = headers.get("Range")
        if raw_range == "bytes=3-9":
            body = audio[3:10]
            return AudioResponse(
                206,
                body,
                {**base, "Content-Length": str(len(body)), "Content-Range": f"bytes 3-9/{len(audio)}"},
            )
        if raw_range == "bytes=999-":
            return AudioResponse(416, b"", {**base, "Content-Range": f"bytes */{len(audio)}"})
        return AudioResponse(200, b"" if method == "HEAD" else audio, {**base, "Content-Length": str(len(audio))})

    monkeypatch.setattr(narration_module, "get_service_audio", service_audio)

    status = client.get(path)
    assert status.status_code == 200
    assert status.get_json() == {
        "status": "ready",
        "retryable": False,
        "audio_url": f"/api/gists/{gist_id}/revisions/1/narration/audio",
    }
    grant = client.get(f"{path}/audio")
    assert grant.status_code == 307
    audio_url = grant.headers["Location"]
    assert audio_url.startswith(f"https://api.example.com{path}/file?ticket=")
    client = app.test_client()  # Delivery uses the grant alone.
    assert client.get(f"{path}/file").status_code == 403
    assert client.get(audio_url.replace("/revisions/1/", "/revisions/2/")).status_code == 403
    assert client.options(audio_url).headers["Access-Control-Allow-Origin"] == "https://gist.example.com"
    head = client.head(audio_url)
    assert head.status_code == 200
    assert head.headers["Content-Length"] == str(len(audio))
    assert head.headers["Cache-Control"] == "private, no-store, no-transform"
    head.close()
    partial = client.get(audio_url, headers={"Range": "bytes=3-9"})
    assert partial.status_code == 206
    assert partial.data == audio[3:10]
    assert partial.headers["Content-Range"] == f"bytes 3-9/{len(audio)}"
    partial.close()
    invalid = client.get(audio_url, headers={"Range": "bytes=999-"})
    assert invalid.status_code == 416
    invalid.close()
    streams = [client.get(audio_url, buffered=False) for _ in range(3)]
    try:
        assert all(r.status_code == 200 for r in streams)
        busy = client.get(audio_url)
        assert busy.status_code == 503 and int(busy.headers["Retry-After"]) > 0
    finally:
        for stream in streams:
            stream.close()
    with client.get(audio_url) as recovered:
        assert recovered.data == audio


def test_failed_job_has_one_explicit_retry(client, app):
    key = make_key(app)
    gist_id = _create_markdown_gist(client, key)
    _login(client, key)
    path = _narration_path(gist_id)
    client.post(path, json={})
    with gist_connection(app) as conn:
        with conn:
            conn.execute(
                """
                update narrations
                set status = 'failed', retry_count = 0,
                    error_code = 'generation_failed', finished_at = updated_at
                """
            )

    failed = client.get(path)
    assert failed.get_json() == {"status": "failed", "retryable": True}
    retried = client.post(path, json={})
    assert retried.status_code == 202
    assert retried.get_json() == {"status": "pending", "retryable": False}

    with gist_connection(app) as conn:
        with conn:
            conn.execute(
                """
                update narrations
                set status = 'failed', retry_count = 1,
                    error_code = 'generation_failed', finished_at = updated_at
                """
            )
    terminal = client.post(path, json={})
    assert terminal.status_code == 200
    assert terminal.get_json() == {"status": "failed", "retryable": False}


def test_source_digest_change_is_rejected(client, app):
    key = make_key(app)
    gist_id = _create_markdown_gist(client, key)
    _login(client, key)
    path = _narration_path(gist_id)
    client.post(path, json={})
    with gist_connection(app) as conn:
        with conn:
            conn.execute(
                """
                update gist_revision_files
                set rendered_html = '<h1>Article</h1><p>Changed in place.</p>'
                """
            )

    response = client.get(path)
    assert response.status_code == 409
    assert response.get_json()["error"]["code"] == "source_mismatch"


def test_new_source_render_replaces_the_single_narration_identity(client, app):
    key = make_key(app)
    gist_id = _create_markdown_gist(client, key)
    _login(client, key)
    path = _narration_path(gist_id)
    assert client.post(path, json={}).status_code == 202

    with gist_connection(app) as conn:
        with conn:
            conn.execute(
                """
                update gist_revision_files
                set render_version = 'test-render-v2',
                    rendered_html = '<h1>Article</h1><p>New rendering.</p>'
                """
            )

    assert client.post(path, json={}).status_code == 202
    with gist_connection(app) as conn:
        rows = conn.execute("select text_sha256 from narrations").fetchall()
        cleanup_count = conn.execute(
            "select count(*) from narration_cleanup_jobs"
        ).fetchone()[0]
    assert len(rows) == 1
    assert cleanup_count == 1


def test_audio_grants_are_limited_per_account_and_expire(client, app, monkeypatch):
    from gist_api import audio_links

    key = make_key(app)
    _login(client, key)
    gist_id = _create_markdown_gist(client, key)
    key_id = _auth(app, key).key_id
    app.config["AUDIO_LINKS_PER_HOUR"] = 2
    clock = 1_800_000_000
    monkeypatch.setattr(audio_links.time, "time", lambda: clock)
    path = f"{_narration_path(gist_id)}/audio"
    # Each request uses its own SQLite connection, as independent workers do.
    with ThreadPoolExecutor(max_workers=4) as pool:
        grants = list(pool.map(lambda _: audio_links.issue_audio_link(app, key_id, gist_id, "1"), range(4)))
    assert sum(link is not None for link, _ in grants) == 2
    response = client.get(path)
    assert response.status_code == 429
    assert int(response.headers["Retry-After"]) == 3600
    ticket = next(link for link, _ in grants if link).split("ticket=")[1]
    assert audio_links.valid_audio_link(app, gist_id, "1", ticket)
    assert not audio_links.valid_audio_link(app, gist_id, "2", ticket)
    clock += 300
    assert not audio_links.valid_audio_link(app, gist_id, "1", ticket)
    clock += 3300
    assert client.head(path).status_code == 307


def test_guest_link_limits_are_independent_and_tickets_expire(client, app, monkeypatch):
    from gist_api import audio_links

    key = make_key(app)
    gist_id = _create_markdown_gist(client, key)
    path = _narration_path(gist_id) + "/audio"
    app.config["AUDIO_LINKS_PER_HOUR"] = 1
    clock = 1_800_000_000 + 3599
    monkeypatch.setattr(audio_links.time, "time", lambda: clock)
    grant = client.head(path)
    assert grant.status_code == 307
    assert grant.headers["Access-Control-Allow-Origin"] == "https://gist.example.com"
    ticket = grant.location.split("ticket=")[1]
    assert client.get(path).status_code == 429
    assert client.get(path, headers={"X-Forwarded-For": "192.0.2.1"}).status_code == 307
    clock += 1
    assert client.head(path).status_code == 307
    assert audio_links.valid_audio_link(app, gist_id, "1", ticket)
    assert not audio_links.valid_audio_link(app, gist_id, "2", ticket)
    _login(client, key)
    assert client.get(path).status_code == 307
    clock += 299
    assert not audio_links.valid_audio_link(app, gist_id, "1", ticket)
