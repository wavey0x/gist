import json
import re
from contextlib import ExitStack
from ipaddress import ip_address
from threading import BoundedSemaphore

from flask import Blueprint, Response, current_app, jsonify, request, send_file

from .audio_links import issue_audio_link, valid_audio_link
from .auth import (
    WEB_SESSION_COOKIE_NAME,
    WEB_SESSION_TTL_DAYS,
    create_web_session,
    revoke_web_session,
    session_identity,
    verify_api_key,
    verify_web_session,
)
from .avatars import AVATAR_FILE_RE, send_avatar_file
from .db import gist_connection
from .errors import GistError, error_response
from .external_ids import validate_external_id
from .images import IMAGE_RETRY_HINT, create_image_asset, send_image_asset
from .listen_queue import get_listen_queue, replace_listen_queue
from .narration import (
    get_narration_audio,
    get_narration_status,
    start_narration,
)
from .notifications import (
    delete_push_subscription,
    get_notification_settings,
    update_notification_settings,
    upsert_push_subscription,
)
from .offline import get_offline_manifest
from .rate_limits import check_write_rate_limit, record_auth_failure_and_check_limit
from .service import (
    create_gist,
    delete_gist_created_by_key,
    export_gists_created_by_key,
    get_gist,
    get_public_render,
    list_gists_created_by_key,
    parse_revision_number,
    patch_gist,
)

gists_api = Blueprint("gists_api", __name__)
AVATAR_ROUTE_RE = re.compile(f"^{AVATAR_FILE_RE}$")
CREATE_GIST_FIELDS = frozenset({"title", "files"})
UPDATE_GIST_FIELDS = frozenset(
    {"title", "files", "expected_snapshot_sha256"}
)
LEGACY_GIST_FIELDS = frozenset({"markdown", "expected_content_sha256"})
LEGACY_GIST_REQUEST_MESSAGE = (
    "Legacy gist fields are no longer supported. Send a files snapshot and "
    "include expected_snapshot_sha256 for updates. See "
    "https://gist.wavey.info/llms.txt."
)
TRUSTED_PROXY_REMOTES = {
    str(ip_address(value))
    for value in ("127.0.0.1", "::1", "::ffff:127.0.0.1")
}


def _normalize_ip(value):
    try:
        return str(ip_address(value.strip()))
    except ValueError:
        return None


def _rightmost_forwarded_ip(header_value):
    for value in reversed(header_value.split(",")):
        parsed = _normalize_ip(value)
        if parsed:
            return parsed
    return None


def _client_ip():
    remote_addr = request.remote_addr or "unknown"
    normalized_remote_addr = _normalize_ip(remote_addr) or remote_addr
    if normalized_remote_addr in TRUSTED_PROXY_REMOTES:
        forwarded = _rightmost_forwarded_ip(request.headers.get("X-Forwarded-For", ""))
        if forwarded:
            return forwarded
        real_ip = _normalize_ip(request.headers.get("X-Real-IP", ""))
        if real_ip:
            return real_ip
    return normalized_remote_addr


def _validate_fields(values, allowed_fields):
    unknown_fields = sorted(set(values.keys()) - set(allowed_fields))
    if unknown_fields:
        raise GistError(
            "invalid_request",
            f"unknown field: {unknown_fields[0]}",
            400,
        )


def _validate_gist_fields(values, allowed_fields):
    if set(values.keys()) & LEGACY_GIST_FIELDS:
        raise GistError(
            "invalid_request",
            LEGACY_GIST_REQUEST_MESSAGE,
            400,
        )
    _validate_fields(values, allowed_fields)


def parse_gist_list_query():
    allowed_fields = {"q", "limit", "offset", "sort"}
    unknown_fields = sorted(set(request.args.keys()) - allowed_fields)
    if unknown_fields:
        raise GistError(
            "invalid_request",
            f"unknown query parameter: {unknown_fields[0]}",
            400,
        )
    for field in allowed_fields:
        if len(request.args.getlist(field)) > 1:
            raise GistError(
                "invalid_request",
                f"duplicate query parameter: {field}",
                400,
            )

    query = " ".join(request.args.get("q", "").split()) or None
    if query is not None and len(query) > 200:
        raise GistError("invalid_request", "q is too long", 400)

    def parse_integer(field, default, minimum, maximum=None):
        value = request.args.get(field)
        if value is None:
            return default
        if not value.isascii() or not value.isdigit():
            raise GistError(
                "invalid_request",
                f"{field} must be an integer",
                400,
            )
        parsed = int(value)
        if parsed < minimum or (maximum is not None and parsed > maximum):
            qualifier = (
                f"between {minimum} and {maximum}"
                if maximum is not None
                else f"at least {minimum}"
            )
            raise GistError(
                "invalid_request",
                f"{field} must be {qualifier}",
                400,
            )
        return parsed

    limit = parse_integer("limit", 20, 1, 100)
    offset = parse_integer("offset", 0, 0)
    sort = request.args.get("sort") or ("relevance" if query else "updated")
    if sort not in {"relevance", "updated", "created"}:
        raise GistError(
            "invalid_request",
            "sort must be relevance, updated, or created",
            400,
        )
    if sort == "relevance" and query is None:
        raise GistError(
            "invalid_request",
            "relevance sort requires q",
            400,
        )
    return {
        "query": query,
        "limit": limit,
        "offset": offset,
        "sort": sort,
    }


def parse_json_body(allowed_fields, *, gist_payload=False):
    max_bytes = current_app.config.get("MAX_REQUEST_BYTES", 1048576 + 2048)
    if request.content_length is not None and request.content_length > max_bytes:
        raise GistError("payload_too_large", "Payload too large", 413)
    if not request.is_json:
        raise GistError("invalid_request", "JSON body required", 400)
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        raise GistError("invalid_request", "JSON object required", 400)
    if gist_payload:
        _validate_gist_fields(data, allowed_fields)
    else:
        _validate_fields(data, allowed_fields)
    return data


def _check_multipart_size():
    max_bytes = current_app.config.get("MAX_MULTIPART_REQUEST_BYTES")
    if request.content_length is not None and request.content_length > max_bytes:
        raise GistError(
            "payload_too_large",
            f"Multipart upload is too large. {IMAGE_RETRY_HINT}",
            413,
        )


def parse_multipart_gist_body(allowed_fields):
    _check_multipart_size()
    if not request.mimetype == "multipart/form-data":
        raise GistError("invalid_request", "multipart form required", 400)

    _validate_fields(request.form, {"payload"})
    _validate_fields(request.files, {"images[]"})
    payload_values = request.form.getlist("payload")
    if len(payload_values) != 1:
        raise GistError(
            "invalid_request", "exactly one payload field is required", 400
        )
    if len(payload_values[0].encode("utf-8")) > current_app.config.get(
        "MAX_REQUEST_BYTES"
    ):
        raise GistError("payload_too_large", "Payload too large", 413)
    try:
        payload = json.loads(payload_values[0])
    except json.JSONDecodeError as exc:
        raise GistError("invalid_request", "payload must be valid JSON", 400) from exc
    if not isinstance(payload, dict):
        raise GistError("invalid_request", "payload must be a JSON object", 400)
    _validate_gist_fields(payload, allowed_fields)
    image_uploads = request.files.getlist("images[]")
    return payload, image_uploads


def parse_gist_body(allowed_fields):
    if request.mimetype == "multipart/form-data":
        return parse_multipart_gist_body(allowed_fields)
    return parse_json_body(allowed_fields, gist_payload=True), []


def require_gist_auth():
    with gist_connection(current_app) as conn:
        auth, error_code = verify_api_key(
            conn,
            request.headers.get("Authorization"),
        )
        if error_code == "unauthorized":
            limited = record_auth_failure_and_check_limit(
                conn,
                _client_ip(),
                current_app.config.get("API_AUTH_FAILURE_LIMIT_PER_MINUTE", 20),
            )
            if limited:
                return None, error_response("rate_limited", "Rate limited", 429)
            return None, error_response("unauthorized", "Unauthorized", 401)

    return auth, None


def _set_session_cookie(response, token):
    response.set_cookie(
        WEB_SESSION_COOKIE_NAME,
        token,
        max_age=WEB_SESSION_TTL_DAYS * 24 * 60 * 60,
        path="/",
        secure=True,
        httponly=True,
        samesite="Lax",
    )


def _clear_session_cookie(response):
    response.delete_cookie(
        WEB_SESSION_COOKIE_NAME,
        path="/",
        secure=True,
        httponly=True,
        samesite="Lax",
    )


def _clear_session_cookie_on_error(code, message, status):
    response, status = error_response(code, message, status)
    _clear_session_cookie(response)
    return response, status


def require_web_session():
    with gist_connection(current_app) as conn:
        auth, error_code = verify_web_session(
            conn,
            request.cookies.get(WEB_SESSION_COOKIE_NAME),
        )

    if error_code:
        return None, _clear_session_cookie_on_error(
            "unauthorized",
            "Unauthorized",
            401,
        )
    return auth, None


def check_write_limit(auth):
    with gist_connection(current_app) as conn:
        limited = check_write_rate_limit(
            conn,
            auth.key_prefix,
            _client_ip(),
            current_app.config.get("API_WRITE_LIMIT_PER_24H", 150),
        )
    if limited:
        return error_response("rate_limited", "Rate limited", 429)
    return None


@gists_api.route("/api/v1/healthz", methods=["GET"])
def healthz():
    return jsonify({"ok": True})


@gists_api.route("/api/v1/avatars/<filename>", methods=["GET"])
def avatar(filename):
    if not AVATAR_ROUTE_RE.fullmatch(filename):
        return error_response("not_found", "Not found", 404)
    return send_avatar_file(filename)


@gists_api.route("/api/v1/images/<image_id>", methods=["GET"])
def image(image_id):
    try:
        return send_image_asset(image_id)
    except GistError as error:
        return error_response(error.code, error.message, error.status)


@gists_api.route("/api/v1/auth/session", methods=["POST"])
def post_auth_session():
    try:
        payload = parse_json_body({"api_key"})
    except GistError as error:
        return error_response(error.code, error.message, error.status)

    api_key = payload.get("api_key")
    if not isinstance(api_key, str):
        return error_response("unauthorized", "Unauthorized", 401)

    with gist_connection(current_app) as conn:
        token, auth, error_code = create_web_session(conn, api_key)
        if error_code == "unauthorized":
            limited = record_auth_failure_and_check_limit(
                conn,
                _client_ip(),
                current_app.config.get("API_AUTH_FAILURE_LIMIT_PER_MINUTE", 20),
            )
            if limited:
                return error_response("rate_limited", "Rate limited", 429)
            return error_response("unauthorized", "Unauthorized", 401)

    response = jsonify(session_identity(auth))
    _set_session_cookie(response, token)
    return response


@gists_api.route("/api/v1/auth/session", methods=["GET"])
def get_auth_session():
    auth, response = require_web_session()
    if response:
        return response
    return jsonify(session_identity(auth))


@gists_api.route("/api/v1/auth/session", methods=["DELETE"])
def delete_auth_session():
    with gist_connection(current_app) as conn:
        revoke_web_session(conn, request.cookies.get(WEB_SESSION_COOKIE_NAME))
    response = current_app.response_class(status=204)
    _clear_session_cookie(response)
    return response


@gists_api.route("/api/v1/images", methods=["POST"])
def post_image():
    auth, response = require_gist_auth()
    if response:
        return response
    response = check_write_limit(auth)
    if response:
        return response

    try:
        _check_multipart_size()
        if request.mimetype != "multipart/form-data":
            raise GistError("invalid_request", "multipart form required", 400)
        _validate_fields(request.form, set())
        _validate_fields(request.files, {"image"})
        image_uploads = request.files.getlist("image")
        if len(image_uploads) > 1:
            raise GistError("invalid_request", "duplicate field: image", 400)
        if not image_uploads:
            raise GistError("invalid_request", "image file is required", 400)
        return jsonify(
            create_image_asset(current_app, auth.key_id, image_uploads[0])
        ), 201
    except GistError as error:
        return error_response(error.code, error.message, error.status)


@gists_api.route("/api/v1/me/gists", methods=["GET"])
def list_my_gists():
    auth, response = require_web_session()
    if response:
        return response
    try:
        options = parse_gist_list_query()
        response = jsonify(
            list_gists_created_by_key(
                current_app, auth.key_id,
                audio_enabled=auth.audio_generation_daily_limit != 0,
                **options,
            )
        )
        response.headers["Cache-Control"] = "private, no-store"
        return response
    except GistError as error:
        return error_response(error.code, error.message, error.status)


@gists_api.route("/api/v1/me/offline-manifest", methods=["GET"])
def read_offline_manifest():
    auth, response = require_web_session()
    if response:
        return response
    body = jsonify(get_offline_manifest(current_app, auth))
    body.headers["Cache-Control"] = "private, no-store"
    return body


def require_audio_session(*, allow_guest=False):
    if (
        allow_guest
        and WEB_SESSION_COOKIE_NAME not in request.cookies
        and "Authorization" not in request.headers
    ):
        return None, None
    auth, response = require_web_session()
    if response:
        return None, response
    if auth.audio_generation_daily_limit == 0:
        return None, error_response("forbidden", "Audio access is disabled", 403)
    return auth, None


@gists_api.route("/api/v1/me/listen-queue", methods=["GET"])
def read_listen_queue():
    auth, response = require_audio_session()
    if response:
        return response
    body = jsonify(get_listen_queue(current_app, auth.key_id))
    body.headers["Cache-Control"] = "private, no-store"
    return body


@gists_api.route("/api/v1/me/listen-queue", methods=["PUT"])
def put_listen_queue():
    auth, response = require_audio_session()
    if response:
        return response
    try:
        payload = parse_json_body({"gist_ids"})
        body = jsonify(replace_listen_queue(current_app, auth.key_id, payload))
        body.headers["Cache-Control"] = "private, no-store"
        return body
    except GistError as error:
        return error_response(error.code, error.message, error.status)


@gists_api.route("/api/v1/me/gists/export", methods=["GET"])
def export_my_gists():
    auth, response = require_web_session()
    if response:
        return response
    archive, filename = export_gists_created_by_key(current_app, auth.key_id)
    response = send_file(
        archive,
        mimetype="application/zip",
        as_attachment=True,
        download_name=filename,
        max_age=0,
    )
    response.headers["Cache-Control"] = "private, no-store"
    return response


@gists_api.route("/api/v1/me/notification-settings", methods=["GET"])
def read_notification_settings():
    auth, response = require_web_session()
    if response:
        return response
    return jsonify(get_notification_settings(current_app, auth.key_id))


@gists_api.route("/api/v1/me/notification-settings", methods=["PUT"])
def put_notification_settings():
    auth, response = require_web_session()
    if response:
        return response
    try:
        payload = parse_json_body({"new_gist", "edited_gist"})
        return jsonify(
            update_notification_settings(current_app, auth.key_id, payload)
        )
    except GistError as error:
        return error_response(error.code, error.message, error.status)


@gists_api.route("/api/v1/me/push-subscriptions", methods=["PUT"])
def put_push_subscription():
    auth, response = require_web_session()
    if response:
        return response
    try:
        payload = parse_json_body({"endpoint", "keys"})
        return jsonify(upsert_push_subscription(current_app, auth.key_id, payload))
    except GistError as error:
        return error_response(error.code, error.message, error.status)


@gists_api.route("/api/v1/me/push-subscriptions", methods=["DELETE"])
def remove_push_subscription():
    auth, response = require_web_session()
    if response:
        return response
    try:
        payload = parse_json_body({"endpoint"})
        delete_push_subscription(current_app, auth.key_id, payload)
        return "", 204
    except GistError as error:
        return error_response(error.code, error.message, error.status)


@gists_api.route("/api/v1/me/gists/<gist_id>", methods=["DELETE"])
def remove_my_gist(gist_id):
    auth, response = require_web_session()
    if response:
        return response
    response = check_write_limit(auth)
    if response:
        return response

    try:
        delete_gist_created_by_key(current_app, auth.key_id, gist_id)
        return "", 204
    except GistError as error:
        return error_response(error.code, error.message, error.status)


@gists_api.route("/api/v1/gists", methods=["POST"])
def post_gist():
    auth, response = require_gist_auth()
    if response:
        return response
    response = check_write_limit(auth)
    if response:
        return response

    try:
        payload, image_uploads = parse_gist_body(CREATE_GIST_FIELDS)
        body = create_gist(
            current_app,
            auth.key_id,
            auth.name,
            payload,
            image_uploads=image_uploads,
        )
        return jsonify(body), 201
    except GistError as error:
        return error_response(error.code, error.message, error.status)


@gists_api.route("/api/v1/gists", methods=["GET"])
def list_owned_gists():
    auth, response = require_gist_auth()
    if response:
        return response
    try:
        options = parse_gist_list_query()
        response = jsonify(
            list_gists_created_by_key(current_app, auth.key_id, **options)
        )
        response.headers["Cache-Control"] = "private, no-store"
        return response
    except GistError as error:
        return error_response(error.code, error.message, error.status)


@gists_api.route("/api/v1/gists/<gist_id>", methods=["GET"])
def read_gist(gist_id):
    auth, response = require_gist_auth()
    if response:
        return response

    try:
        return jsonify(get_gist(current_app, gist_id, include_files=True))
    except GistError as error:
        return error_response(error.code, error.message, error.status)


@gists_api.route("/api/v1/gists/<gist_id>/render", methods=["GET"])
def render_gist(gist_id):
    try:
        return jsonify(get_public_render(current_app, gist_id))
    except GistError as error:
        return error_response(error.code, error.message, error.status)


@gists_api.route(
    "/api/v1/gists/<gist_id>/revisions/<revision_number>/render",
    methods=["GET"],
)
def render_gist_revision(gist_id, revision_number):
    try:
        return jsonify(get_public_render(current_app, gist_id, revision_number))
    except GistError as error:
        return error_response(error.code, error.message, error.status)


def _validate_narration_target(gist_id, revision_number):
    if not validate_external_id(gist_id):
        return error_response("not_found", "Not found", 404)
    try:
        parse_revision_number(revision_number)
    except GistError as error:
        return error_response(error.code, error.message, error.status)
    return None


@gists_api.after_request
def narration_headers(response):
    # Guests contact the API directly for IP-limited requests. Cover
    # preflights, redirects and quota errors as well as successful responses.
    if request.endpoint in {
        "gists_api.gist_revision_narration",
        "gists_api.read_gist_revision_narration_audio",
    }:
        response.headers["Access-Control-Allow-Origin"] = current_app.config[
            "PUBLIC_GIST_BASE_URL"
        ].rstrip("/")
        response.headers["Access-Control-Allow-Methods"] = "GET, HEAD, POST, OPTIONS"
        response.headers["Access-Control-Allow-Headers"] = (
            "Content-Type, Range, If-Range, If-None-Match"
        )
        response.headers["Access-Control-Expose-Headers"] = "Retry-After"
        response.headers["Cache-Control"] = "private, no-store"
    return response


@gists_api.route(
    "/api/v1/gists/<gist_id>/revisions/<revision_number>/narration",
    methods=["GET", "POST"],
)
def gist_revision_narration(gist_id, revision_number):
    response = _validate_narration_target(gist_id, revision_number)
    if response:
        return response
    auth, response = require_audio_session(allow_guest=True)
    if response:
        return response
    try:
        if request.method == "POST":
            parse_json_body(set())
            body = start_narration(
                current_app, auth, gist_id, revision_number,
                guest_ip=None if auth else _client_ip(),
            )
        else:
            body = get_narration_status(current_app, gist_id, revision_number)
        if auth is None and body["status"] == "ready":
            origin = current_app.config["PUBLIC_API_BASE_URL"].rstrip("/")
            body["audio_url"] = f"{origin}{request.path}/audio"
        started = request.method == "POST" and body["status"] == "pending"
        return jsonify(body), 202 if started else 200
    except GistError as error:
        return error_response(error.code, error.message, error.status)


@gists_api.route(
    "/api/v1/gists/<gist_id>/revisions/<revision_number>/narration/audio",
    methods=["GET", "HEAD"],
)
def read_gist_revision_narration_audio(gist_id, revision_number):
    response = _validate_narration_target(gist_id, revision_number)
    if response:
        return response
    auth, response = require_audio_session(allow_guest=True)
    if response:
        return response
    link, retry_after = issue_audio_link(
        current_app, auth.key_id if auth else None, gist_id, revision_number,
        source_ip=None if auth else _client_ip(),
    )
    if link is None:
        return "", 429, {"Retry-After": str(retry_after)}
    return "", 307, {"Location": link}


_audio_streams = BoundedSemaphore(3)


@gists_api.route(
    "/api/v1/gists/<gist_id>/revisions/<revision_number>/narration/file",
    methods=["GET", "HEAD", "OPTIONS"],
)
def stream_narration_file(gist_id, revision_number):
    # A fixed allow-origin also covers cross-origin redirects whose Origin
    # header is absent. Browsers enforce the policy; the ticket authorizes reads.
    cors = {
        "Access-Control-Allow-Origin": current_app.config["PUBLIC_GIST_BASE_URL"].rstrip("/"),
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": "Range, If-Range, If-None-Match, X-Offline-Save",
        "Access-Control-Expose-Headers": "Accept-Ranges, Content-Range, ETag, Retry-After",
        "Cache-Control": "private, no-store, no-transform",
    }
    if request.method == "OPTIONS":
        return "", 204, cors
    if _validate_narration_target(gist_id, revision_number) or not valid_audio_link(
        current_app, gist_id, revision_number, request.args.get("ticket")
    ):
        return "", 403, cors
    if not _audio_streams.acquire(blocking=False):
        return "", 503, {**cors, "Retry-After": "5"}

    cleanup = ExitStack()
    cleanup.callback(_audio_streams.release)
    try:
        forwarded = {
            name: request.headers[name]
            for name in ("Range", "If-Range", "If-None-Match")
            if name in request.headers
        }
        upstream, metadata = get_narration_audio(
            current_app,
            gist_id,
            revision_number,
            method=request.method,
            headers=forwarded,
        )
        cleanup.callback(upstream.close)
        response_headers = {
            name: value
            for name in ("Accept-Ranges", "Content-Length", "Content-Range", "ETag")
            if (value := upstream.headers.get(name)) is not None
        }
        response_headers["Content-Type"] = "audio/mpeg"
        response_headers["X-Content-SHA256"] = metadata["audio_sha256"]
        response_headers["X-Audio-Duration-Ms"] = str(metadata["duration_ms"])
        response_headers["X-Engine-Fingerprint"] = metadata["engine_fingerprint"]
        response_headers.setdefault("ETag", f'"{metadata["audio_sha256"]}"')
        body = None if request.method == "HEAD" or upstream.status_code in {304, 416} else (
            upstream.iter_content(chunk_size=64 * 1024)
        )
        response = Response(body, status=upstream.status_code, headers={**cors, **response_headers})
        # WSGI closes the response on completion or client disconnect.
        response.call_on_close(cleanup.pop_all().close)
        return response
    except GistError as error:
        response, status = error_response(error.code, error.message, error.status)
        response.headers.update(cors)
        return response, status
    finally:
        cleanup.close()


@gists_api.route("/api/v1/gists/<gist_id>", methods=["PATCH"])
def update_gist(gist_id):
    auth, response = require_gist_auth()
    if response:
        return response
    response = check_write_limit(auth)
    if response:
        return response

    try:
        body = patch_gist(
            current_app,
            auth.key_id,
            auth.name,
            gist_id,
            *parse_gist_body(UPDATE_GIST_FIELDS),
        )
        return jsonify(body)
    except GistError as error:
        return error_response(error.code, error.message, error.status)


@gists_api.route("/api/v1/gists/<gist_id>", methods=["DELETE"])
def remove_gist(gist_id):
    auth, response = require_gist_auth()
    if response:
        return response
    response = check_write_limit(auth)
    if response:
        return response

    try:
        delete_gist_created_by_key(current_app, auth.key_id, gist_id)
        return "", 204
    except GistError as error:
        return error_response(error.code, error.message, error.status)
