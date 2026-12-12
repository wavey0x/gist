import errno
import io
import json

import pytest

from gist_api.db import gist_connection

from .conftest import auth_header, create_gist, make_key


PNG_1X1 = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"
    b"\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x00\x00\x00\x00"
)
JPEG_1X1 = (
    b"\xff\xd8\xff\xc0\x00\x11\x08\x00\x01\x00\x01"
    b"\x03\x01\x11\x00\x02\x11\x00\x03\x11\x00\xff\xd9"
)
WEBP_1X1 = (
    b"RIFF\x16\x00\x00\x00WEBPVP8X"
    b"\x0a\x00\x00\x00\x00\x00\x00\x00"
    b"\x00\x00\x00\x00\x00\x00"
)
SVG_2X1 = (
    b'<svg xmlns="http://www.w3.org/2000/svg" width="2px" height="1">'
    b"<style>rect { fill: #123456; }</style>"
    b'<rect width="2" height="1"/>'
    b"</svg>"
)
SVG_VIEWBOX = (
    b'<?xml version="1.0" encoding="UTF-8"?>\n'
    b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 12.5 7.2">'
    b'<path d="M0 0h12.5v7.2H0z"/>'
    b"</svg>"
)


def _upload_tuple(data=PNG_1X1, filename="chart.png"):
    return io.BytesIO(data), filename


def _gist_payload(markdown, *, title=None, expected_snapshot_sha256=None):
    payload = {"files": {"README.md": {"content": markdown}}}
    if title is not None:
        payload["title"] = title
    if expected_snapshot_sha256 is not None:
        payload["expected_snapshot_sha256"] = expected_snapshot_sha256
    return json.dumps(payload)


def test_image_upload_and_public_serving(client, app):
    key = make_key(app)

    denied = client.post("/api/v1/images")
    assert denied.status_code == 401

    uploaded = client.post(
        "/api/v1/images",
        headers=auth_header(key),
        data={"image": _upload_tuple()},
    )
    assert uploaded.status_code == 201
    body = uploaded.get_json()
    assert body["id"].startswith("img_")
    assert body["url"] == f"https://api.example.com/api/v1/images/{body['id']}"
    assert body["original_filename"] == "chart.png"
    assert body["mime_type"] == "image/png"
    assert body["byte_size"] == len(PNG_1X1)
    assert body["width"] == 1
    assert body["height"] == 1
    assert body["markdown"] == f"![chart.png]({body['url']})"

    public = client.get(f"/api/v1/images/{body['id']}")
    assert public.status_code == 200
    assert public.content_type == "image/png"
    assert public.data == PNG_1X1

    with gist_connection(app) as conn:
        conn.execute(
            "update image_assets set deleted_at = '2026-01-01T00:00:00.000Z'",
        )
        conn.commit()

    assert client.get(f"/api/v1/images/{body['id']}").status_code == 404
    assert client.get("/api/v1/images/not-an-image").status_code == 404


def test_image_upload_accepts_jpeg_and_webp(client, app):
    key = make_key(app)

    jpeg = client.post(
        "/api/v1/images",
        headers=auth_header(key),
        data={"image": _upload_tuple(JPEG_1X1, "photo.jpg")},
    )
    webp = client.post(
        "/api/v1/images",
        headers=auth_header(key),
        data={"image": _upload_tuple(WEBP_1X1, "preview.webp")},
    )

    assert jpeg.status_code == 201
    assert jpeg.get_json()["mime_type"] == "image/jpeg"
    assert webp.status_code == 201
    assert webp.get_json()["mime_type"] == "image/webp"


def test_image_upload_accepts_and_safely_serves_svg(client, app):
    key = make_key(app)

    uploaded = client.post(
        "/api/v1/images",
        headers=auth_header(key),
        data={"image": _upload_tuple(SVG_2X1, "diagram.svg")},
    )

    assert uploaded.status_code == 201
    body = uploaded.get_json()
    assert body["original_filename"] == "diagram.svg"
    assert body["mime_type"] == "image/svg+xml"
    assert body["byte_size"] == len(SVG_2X1)
    assert body["width"] == 2
    assert body["height"] == 1
    assert body["markdown"] == f"![diagram.svg]({body['url']})"

    public = client.get(f"/api/v1/images/{body['id']}")
    assert public.status_code == 200
    assert public.content_type == "image/svg+xml; charset=utf-8"
    assert public.data == SVG_2X1
    assert public.headers["X-Content-Type-Options"] == "nosniff"
    assert public.headers["Content-Security-Policy"] == (
        "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; "
        "base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
    )


def test_svg_dimensions_fall_back_to_viewbox(client, app):
    key = make_key(app)

    uploaded = client.post(
        "/api/v1/images",
        headers=auth_header(key),
        data={"image": _upload_tuple(SVG_VIEWBOX, "viewbox.svg")},
    )

    assert uploaded.status_code == 201
    body = uploaded.get_json()
    assert body["width"] == 13
    assert body["height"] == 8


@pytest.mark.parametrize(
    "data",
    [
        b'<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1">',
        b'<html xmlns="http://www.w3.org/1999/xhtml" width="1" height="1"/>',
        b'<svg xmlns="http://www.w3.org/2000/svg"/>',
        b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4097 1"/>',
        (
            b'<!DOCTYPE svg [<!ENTITY example "expanded">]>'
            b'<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1">'
            b"&example;</svg>"
        ),
    ],
)
def test_image_upload_rejects_invalid_svg(client, app, data):
    key = make_key(app)

    response = client.post(
        "/api/v1/images",
        headers=auth_header(key),
        data={"image": _upload_tuple(data, "invalid.svg")},
    )

    assert response.status_code == 400
    assert response.get_json()["error"]["code"] == "invalid_request"


def test_image_upload_rejects_aliases_and_extra_fields(client, app):
    key = make_key(app)

    extra_scalar = client.post(
        "/api/v1/images",
        headers=auth_header(key),
        data={"image": _upload_tuple(), "title": "not allowed"},
    )
    extra_file = client.post(
        "/api/v1/images",
        headers=auth_header(key),
        data={
            "image": _upload_tuple(),
            "other": _upload_tuple(filename="other.png"),
        },
    )
    gist_image_alias = client.post(
        "/api/v1/gists",
        headers=auth_header(key),
        data={
            "markdown": "# Alias",
            "images": _upload_tuple(),
        },
    )

    for response in (extra_scalar, extra_file, gist_image_alias):
        assert response.status_code == 400
        assert response.get_json()["error"]["code"] == "invalid_request"
        assert "unknown field" in response.get_json()["error"]["message"]


def test_image_upload_rejects_invalid_type_size_dimensions_and_quota(client, app):
    key = make_key(app)

    invalid = client.post(
        "/api/v1/images",
        headers=auth_header(key),
        data={"image": _upload_tuple(b"not image", "bad.txt")},
    )
    assert invalid.status_code == 400
    assert invalid.get_json()["error"]["code"] == "invalid_request"

    app.config["IMAGE_MAX_BYTES"] = len(PNG_1X1) - 1
    too_large = client.post(
        "/api/v1/images",
        headers=auth_header(key),
        data={"image": _upload_tuple(PNG_1X1, "large.png")},
    )
    assert too_large.status_code == 413
    too_large_error = too_large.get_json()["error"]
    assert too_large_error["code"] == "payload_too_large"
    assert "without this image" in too_large_error["message"]
    app.config["IMAGE_MAX_BYTES"] = 20 * 1024 * 1024

    app.config["IMAGE_MAX_DIMENSION"] = 0
    dimensions = client.post(
        "/api/v1/images",
        headers=auth_header(key),
        data={"image": _upload_tuple(PNG_1X1, "wide.png")},
    )
    assert dimensions.status_code == 400
    app.config["IMAGE_MAX_DIMENSION"] = 4096

    app.config["IMAGE_STORAGE_LIMIT_BYTES"] = len(PNG_1X1) - 1
    quota = client.post(
        "/api/v1/images",
        headers=auth_header(key),
        data={"image": _upload_tuple(PNG_1X1, "quota.png")},
    )
    assert quota.status_code == 413
    quota_error = quota.get_json()["error"]
    assert quota_error["code"] == "storage_quota_exceeded"
    assert "without images" in quota_error["message"]


def test_image_upload_storage_capacity_errors_are_actionable(client, app, monkeypatch):
    key = make_key(app)

    def fail_replace(_source, _destination):
        raise OSError(errno.ENOSPC, "No space left on device")

    monkeypatch.setattr("gist_api.images.os.replace", fail_replace)

    response = client.post(
        "/api/v1/images",
        headers=auth_header(key),
        data={"image": _upload_tuple(PNG_1X1, "full.png")},
    )

    assert response.status_code == 507
    error = response.get_json()["error"]
    assert error["code"] == "image_storage_unavailable"
    assert "without images" in error["message"]


def test_multipart_size_error_is_image_actionable(client, app):
    key = make_key(app)
    app.config["MAX_MULTIPART_REQUEST_BYTES"] = 1

    response = client.post(
        "/api/v1/gists",
        headers=auth_header(key),
        data={
            "payload": _gist_payload("# Too large"),
            "images[]": [_upload_tuple(PNG_1X1, "large.png")],
        },
    )

    assert response.status_code == 413
    error = response.get_json()["error"]
    assert error["code"] == "payload_too_large"
    assert "without images" in error["message"]


def test_multipart_gist_replaces_attachment_references(client, app):
    key = make_key(app, name="agent")

    created = client.post(
        "/api/v1/gists",
        headers=auth_header(key),
        data={
            "payload": _gist_payload(
                "# Chart\n\n![Revenue](attachment:chart.png)", title="Chart"
            ),
            "images[]": [_upload_tuple(PNG_1X1, "chart.png")],
        },
    )

    assert created.status_code == 201
    body = created.get_json()
    image = body["images"][0]
    content = body["files"]["README.md"]["content"]
    assert content == f"# Chart\n\n![Revenue]({image['url']})"
    assert "attachment:chart.png" not in content
    assert body["id"]

    public = client.get(f"/api/v1/gists/{body['id']}/render")
    assert public.status_code == 200
    public_body = public.get_json()
    assert public_body["files"]["README.md"]["content"] == content
    assert (
        f'<img src="{image["url"]}" alt="Revenue" loading="lazy" '
        'decoding="async" referrerpolicy="no-referrer">'
        in public_body["files"]["README.md"]["rendered_html"]
    )


def test_multipart_gist_replaces_svg_attachment_reference(client, app):
    key = make_key(app)

    created = client.post(
        "/api/v1/gists",
        headers=auth_header(key),
        data={
            "payload": _gist_payload(
                "# Diagram\n\n![Flow](attachment:flow.svg)", title="Diagram"
            ),
            "images[]": [_upload_tuple(SVG_2X1, "flow.svg")],
        },
    )

    assert created.status_code == 201
    body = created.get_json()
    image = body["images"][0]
    assert image["mime_type"] == "image/svg+xml"
    assert body["files"]["README.md"]["content"] == (
        f"# Diagram\n\n![Flow]({image['url']})"
    )


def test_multipart_gist_appends_unreferenced_images(client, app):
    key = make_key(app)

    created = client.post(
        "/api/v1/gists",
        headers=auth_header(key),
        data={
            "payload": _gist_payload("# With image"),
            "images[]": [_upload_tuple(PNG_1X1, "chart.png")],
        },
    )

    assert created.status_code == 201
    body = created.get_json()
    image = body["images"][0]
    assert body["files"]["README.md"]["content"] == f"# With image\n\n![chart.png]({image['url']})"


def test_multipart_gist_can_be_image_only(client, app):
    key = make_key(app)

    created = client.post(
        "/api/v1/gists",
        headers=auth_header(key),
        data={
            "payload": _gist_payload("", title="Image only"),
            "images[]": [_upload_tuple(PNG_1X1, "chart.png")],
        },
    )

    assert created.status_code == 201
    body = created.get_json()
    image = body["images"][0]
    assert body["files"]["README.md"]["content"] == f"![chart.png]({image['url']})"

    public = client.get(f"/api/v1/gists/{body['id']}/render")
    assert public.status_code == 200
    public_body = public.get_json()
    assert (
        f'<img src="{image["url"]}" alt="chart.png" loading="lazy" '
        'decoding="async" referrerpolicy="no-referrer">'
        in public_body["files"]["README.md"]["rendered_html"]
    )


def test_multipart_gist_rejects_duplicate_attachment_filenames(client, app):
    key = make_key(app)

    response = client.post(
        "/api/v1/gists",
        headers=auth_header(key),
        data={
            "payload": _gist_payload("# Duplicate"),
            "images[]": [
                _upload_tuple(PNG_1X1, "same.png"),
                _upload_tuple(JPEG_1X1, "same.png"),
            ],
        },
    )

    assert response.status_code == 400
    assert response.get_json()["error"]["code"] == "invalid_request"
    with gist_connection(app) as conn:
        assert conn.execute("select count(*) from gists").fetchone()[0] == 0
        assert conn.execute("select count(*) from image_assets").fetchone()[0] == 0


def test_multipart_patch_can_append_image_to_existing_gist(client, app):
    key = make_key(app)
    created = create_gist(client, key, "# Start")
    assert created.status_code == 201
    gist_id = created.get_json()["id"]
    snapshot = created.get_json()["snapshot_sha256"]

    patched = client.patch(
        f"/api/v1/gists/{gist_id}",
        headers=auth_header(key),
        data={
            "payload": _gist_payload(
                "# Start", expected_snapshot_sha256=snapshot
            ),
            "images[]": [_upload_tuple(PNG_1X1, "patch.png")],
        },
    )

    assert patched.status_code == 200
    body = patched.get_json()
    image = body["images"][0]
    assert body["revision_number"] == 2
    assert body["files"]["README.md"]["content"] == f"# Start\n\n![patch.png]({image['url']})"


@pytest.mark.parametrize("marker", ["wg-image", "wg-gallery", "wg-gallery=trip-2"])
def test_gallery_markers_and_captions_survive_attachment_publish_and_render(client, app, marker):
    from lxml import html

    key = make_key(app)
    markdown = (
        f'# Photos\n\n[01][photo]\n\n'
        f'![Lake](attachment:lake.png#{marker} "Lake at dawn")\n\n'
        f'[![Thumbnail](https://example.com/small.png)][photo]\n\n'
        f'[photo]: attachment:lake.png#{marker} "Photo 05"\n'
    )
    response = client.post(
        "/api/v1/gists",
        headers=auth_header(key),
        data={"payload": _gist_payload(markdown), "images[]": _upload_tuple(filename="lake.png")},
    )
    assert response.status_code == 201
    body = response.get_json()
    image_url = body["images"][0]["url"]
    rendered = client.get(f'/api/v1/gists/{body["id"]}/render').get_json()
    root = html.fragment_fromstring(rendered["files"]["README.md"]["rendered_html"], create_parent="div")
    assert [node.get("href") for node in root.xpath(".//a")] == [f"{image_url}#{marker}"] * 2
    assert [node.get("title") for node in root.xpath(".//a")] == ["Photo 05"] * 2
    assert root.xpath(".//img")[0].get("src") == f"{image_url}#{marker}"
    assert root.xpath(".//img")[0].get("alt") == "Lake"
    assert "attachment:" not in rendered["files"]["README.md"]["content"]


def test_render_dimensions_follow_snapshot_and_exclude_foreign_svg_and_deleted(client, app):
    key = make_key(app)

    def upload(data, name):
        return client.post(
            "/api/v1/images", headers=auth_header(key),
            data={"image": _upload_tuple(data, name)},
        ).get_json()

    first = upload(PNG_1X1, "one.png")
    second = upload(WEBP_1X1, "two.webp")
    svg = upload(SVG_2X1, "vector.svg")
    foreign = second["url"].replace("api.example.com", "other.example.com")
    content = (
        f"![One]({first['url']}?x=1#wg-gallery)\n\n![Again]({first['url']})\n\n"
        f"![Vector]({svg['url']})\n\n![External]({foreign})"
    )
    created = create_gist(client, key, content).get_json()
    route = f"/api/v1/gists/{created['id']}"
    assert client.get(f"{route}/render").get_json()["raster_dimensions"] == {first["id"]: [1, 1]}
    updated = client.patch(
        route, headers=auth_header(key),
        json={
            "files": {
                "README.md": {"content": content},
                "other.md": {"content": f"![Two]({second['url']})"},
            },
            "expected_snapshot_sha256": created["snapshot_sha256"],
        },
    )
    assert updated.status_code == 200
    latest = client.get(f"{route}/render").get_json()
    assert latest["raster_dimensions"] == {first["id"]: [1, 1], second["id"]: [1, 1]}
    old = client.get(f"{route}/revisions/1/render").get_json()
    assert old["raster_dimensions"] == {first["id"]: [1, 1]}
    assert old["files"]["README.md"]["content"] == content
    assert old["snapshot_sha256"] == created["snapshot_sha256"]
    with gist_connection(app) as conn:
        conn.execute("update image_assets set deleted_at = 'removed' where public_id = ?", (first["id"],))
        conn.commit()
    assert "raster_dimensions" not in client.get(f"{route}/revisions/1/render").get_json()
