# Wavey Gist API

Standalone Flask backend for self-hosted multi-file text gists.

## Local Development

Install dependencies:

```sh
uv sync
npm ci
cp .env.example .env
```

Run the development server:

```sh
SQLITE_DB_PATH=.local/gists.sqlite3 \
PUBLIC_GIST_BASE_URL=http://localhost:3000 \
uv run flask --app 'gist_api.app:create_app' run --port 3001
```

## Production

Run Gunicorn from this directory:

```sh
uv sync --no-dev --frozen
npm ci --omit=dev
uv run gunicorn 'gist_api.wsgi:app' --bind 127.0.0.1:8015
```

Required settings are read from environment variables. `SQLITE_DB_PATH` must
point at the dedicated gist SQLite database. `MAX_GIST_TEXT_BYTES` defaults to
1 MiB across a complete snapshot, `MAX_GIST_FILES` defaults to 32, and
`MAX_REQUEST_BYTES` independently caps JSON bodies and multipart `payload`
fields. `GIST_EXTERNAL_ID_LENGTH` controls new random gist IDs and defaults to
`16`.

Web Push is optional. Configure the API and worker with
`WEB_PUSH_VAPID_PUBLIC_KEY`; optionally override the comma-separated
`WEB_PUSH_ALLOWED_ENDPOINT_HOSTS`. The worker additionally requires
`WEB_PUSH_VAPID_PRIVATE_KEY_FILE` and a `mailto:` or HTTPS
`WEB_PUSH_VAPID_SUBJECT`. Keep the private key file outside the repository with
mode `0600`.

Run the single background worker separately from Gunicorn:

```sh
uv run push-worker
```

The worker delivers Web Push, reconciles narration jobs with the independent
private narration service, and drains narration deletion outboxes. Use
`uv run push-worker --once` to drain work that is currently due and exit. Run
only one worker process.

## Article Audio

Anyone with a gist link can listen to or request audio for its stored Markdown
revision. Send an empty JSON object to request narration. Callers cannot supply
text, a voice, a URL, or a filesystem path. Guests can start three new
recordings per IP address in a rolling 24-hour window. Signed-in users have a
separate per-key limit that defaults to three. Pending and ready recordings
are shared and do not count toward either limit. Only signed-in requests add
items to a listening queue or register for notifications and offline sync.
Set a key to unlimited or disabled with the following commands.

```sh
uv run admin keys audio-limit <key_prefix_or_id> unlimited
uv run admin keys audio-limit <key_prefix_or_id> 0
```

The audio endpoint issues a five-minute redirect for GET or HEAD.
The signed delivery URL supports byte ranges. Treat the URL as a bearer
credential and redact its `ticket` query parameter and redirect Location from
logs. Link issuance is limited by `AUDIO_LINKS_PER_HOUR` (default 180) per
account or guest IP. Each worker serves up to three concurrent audio streams.
Guests contact the public API directly so it sees the visitor's IP address.
Set `PUBLIC_GIST_BASE_URL` to the frontend origin and allow OPTIONS for the
narration routes.

Configure `NARRATION_SERVICE_ORIGIN` with the service's HTTPS base path and
`NARRATION_SERVICE_TOKEN` with Wavey Gist's tenant credential. The API sends
only final normalized plaintext, its SHA-256, and a random job UUID. It does
not send gist URLs, user identity, browser credentials, callbacks, or push
subscriptions.

The default limits are 100,000 extracted narration characters and 128 MiB per
MP3. Canonical files remain private in the narration service. Browsers reach
them only through a signed `narration/file` link minted by the
audio route; it supports byte ranges and an exact SHA-256 ETag. Deletion
delivery is idempotent.

Run the service with `umask 077` so the SQLite database and WAL files are not
readable by other local users. If a reverse proxy fronts the API, configure it
to append or overwrite `X-Forwarded-For`; the app trusts forwarded client IPs
only from loopback proxy remotes and uses the rightmost valid forwarded IP for
rate limits.

## Configuration

All settings are environment variables; see [.env.example](.env.example).

| Name | Default | Description |
| --- | --- | --- |
| `SQLITE_DB_PATH` | required | Dedicated SQLite database path. |
| `PUBLIC_GIST_BASE_URL` | deployment-specific | Public frontend URL used in API responses. |
| `PUBLIC_API_BASE_URL` | `http://localhost:3001` | Public backend URL for avatar, image, and audio links. Must not be localhost when the frontend is public. |
| `AVATAR_STORAGE_DIR` | `avatars/` beside the database | Avatar images saved by the admin CLI. |
| `GIST_IMAGE_STORAGE_DIR` | `images/` beside the database | Uploaded gist images. |
| `GIST_IMAGE_STORAGE_LIMIT_BYTES` | `5368709120` | Global image storage cap. |
| `GIST_IMAGE_MAX_BYTES` | `20971520` | Maximum size of one image. |
| `GIST_IMAGE_MAX_DIMENSION` | `4096` | Maximum image width or height. |
| `GIST_IMAGE_MAX_PER_REQUEST` | `10` | Maximum images in one multipart request. |
| `MAX_GIST_TEXT_BYTES` | `1048576` | Maximum UTF-8 bytes across a snapshot. |
| `MAX_GIST_FILES` | `32` | Maximum files in a snapshot. |
| `MAX_REQUEST_BYTES` | `MAX_GIST_TEXT_BYTES + 65536` | Maximum JSON body or multipart `payload` field. |
| `MAX_MULTIPART_REQUEST_BYTES` | text plus image limits | Maximum multipart request body. |
| `GIST_EXTERNAL_ID_LENGTH` | `16` | Length of new gist IDs (16–64). |
| `SQLITE_BUSY_TIMEOUT_MS` | `5000` | SQLite busy timeout. |
| `API_WRITE_LIMIT_PER_24H` | `150` | Writes per key and source IP. |
| `API_AUTH_FAILURE_LIMIT_PER_MINUTE` | `20` | Auth failures per source IP. |
| `GIST_HIGHLIGHT_TIMEOUT_SECONDS` | `8` | Syntax-highlighting budget per snapshot. |
| `GIST_MAX_HIGHLIGHT_BLOCK_BYTES` | `204800` | Maximum bytes in one highlighted block. |
| `GIST_MAX_HIGHLIGHT_BLOCKS` | `64` | Maximum highlighted blocks per render. |
| `GIST_MAX_HIGHLIGHT_TOTAL_BYTES` | `524288` | Maximum highlighted bytes per render. |
| `GIST_NODE_BIN` | `node` on `PATH` | Node binary for the highlighter. |
| `NARRATION_SERVICE_ORIGIN` | required for audio | HTTPS origin of the narration service. |
| `NARRATION_SERVICE_TOKEN` | required for audio | Tenant credential for the narration service. |
| `GIST_NARRATION_TEXT_LIMIT_CHARS` | `100000` | Maximum narration characters. |
| `GIST_NARRATION_FILE_LIMIT_BYTES` | `134217728` | Maximum size of one narration MP3. |
| `AUDIO_LINKS_PER_HOUR` | `180` | Playback links per account or guest IP per UTC hour. |
| `WEB_PUSH_VAPID_PUBLIC_KEY` | unset | Enables Web Push. |
| `WEB_PUSH_VAPID_PRIVATE_KEY_FILE` | unset | Worker-only VAPID private key file. |
| `WEB_PUSH_VAPID_SUBJECT` | unset | Worker-only `mailto:` or HTTPS subject. |
| `WEB_PUSH_ALLOWED_ENDPOINT_HOSTS` | major push services | Comma-separated push endpoint hosts. |

## Routes

Public routes need no auth; anyone with a gist ID can read it:

```text
GET    /api/v1/healthz
GET    /api/v1/gists/{gist_id}/render
GET    /api/v1/gists/{gist_id}/revisions/{revision_number}/render
GET    /api/v1/images/{image_id}
GET    /api/v1/avatars/{filename}
POST   /api/v1/gists/{gist_id}/revisions/{revision_number}/narration
GET    /api/v1/gists/{gist_id}/revisions/{revision_number}/narration
GET    /api/v1/gists/{gist_id}/revisions/{revision_number}/narration/audio
GET    /api/v1/gists/{gist_id}/revisions/{revision_number}/narration/file?ticket=…
```

Bearer-authenticated routes (`Authorization: Bearer <api_key>`):

```text
GET    /api/v1/gists
POST   /api/v1/gists
GET    /api/v1/gists/{gist_id}
PATCH  /api/v1/gists/{gist_id}
DELETE /api/v1/gists/{gist_id}
POST   /api/v1/images
```

Session routes are listed under [Auth Routes](#auth-routes). Mutating routes
return `404` for gists the key does not own.

## Migrations

Run migrations during app startup with the configured `SQLITE_DB_PATH`. Back up
the SQLite database before upgrading.

For an existing installation upgrading from schema 13, import every `ready`
narration file into the narration service with its existing `service_job_id`,
`text_sha256`, engine fingerprint, and duration. Wait until every imported job
reports `ready`, then deploy this release and allow migration 14 to run. The
migration permanently removes local audio filenames and the old publication
state; there is no runtime fallback to product-owned audio.

## API Keys

Create gist API keys from this directory with `SQLITE_DB_PATH` set:

```sh
uv run admin keys create --name <name> --github-login <github_login>
uv run admin keys create --name <name> --avatar-file <path_to_image>
uv run admin keys update <key_prefix_or_id> --avatar-file <path_to_image>
uv run admin keys rotate <key_prefix_or_id> --github-login <github_login>
uv run admin keys rotate <key_prefix_or_id> --avatar-url <https_url>
```

A gist API key can create gists and update/delete gists owned by that key. The
`github_login` value can derive a browser avatar
URL for key-backed web sessions. `--avatar-url` or `--avatar-file` stores an
explicit avatar for the account and public gist bylines. Rotation changes the
secret in place, preserves gist ownership, and revokes existing web sessions.
Use `keys update` to change account metadata without rotating the key or
revoking sessions.

## Auth Routes

The browser login flow mints an HttpOnly `wg_session` cookie from an existing
gist API key. Authenticated session responses include the current cleartext key
so the frontend account page can display it:

```text
POST   /api/v1/auth/session
GET    /api/v1/auth/session
DELETE /api/v1/auth/session
GET    /api/v1/me/gists
GET    /api/v1/me/offline-manifest
GET    /api/v1/me/listen-queue
PUT    /api/v1/me/listen-queue
GET    /api/v1/me/gists/export
DELETE /api/v1/me/gists/{gist_id}
GET    /api/v1/me/notification-settings
PUT    /api/v1/me/notification-settings
PUT    /api/v1/me/push-subscriptions
DELETE /api/v1/me/push-subscriptions
```

The listen queue is an ordered list of gists per key. `PUT` replaces the order
with `{"gist_ids": [...]}` (unknown or deleted gists are dropped). Each item
resolves to the newest revision with ready audio, so a recording for a newer
revision always supersedes older ones; `updating` is true while a newer
revision's audio is still generating. Requesting narration while signed in appends the gist.

`/api/v1/me/gists` returns gists owned by the logged-in key plus aggregate
active-gist statistics. It supports the same search and pagination parameters
as the bearer-authenticated collection route described below. It does not
include file content or rendered HTML.
`/api/v1/me/gists/export` returns a ZIP containing a versioned JSON manifest
and every file from each active gist's latest snapshot.

## Owned Gist Search

Agents can browse or search gists owned by an API key:

```text
GET /api/v1/gists?q=<query>&limit=20&offset=0&sort=relevance
Authorization: Bearer <gist API key>
```

`q` is optional and limited to 200 characters. Its whitespace-separated terms
are Unicode case-insensitive literal AND terms matched against each active
gist's id, explicit title, filenames, and latest file contents. Historical
revisions and deleted or differently owned gists are never searched.

`limit` defaults to 20 and is capped at 100. `offset` defaults to zero. `sort`
accepts `relevance`, `updated`, or `created`; the default is `relevance` when
searching and `updated` when browsing. The response contains the existing
compact `gists` summaries, the normalized `query`, account-wide `stats`, and:

```json
{
  "pagination": {
    "limit": 20,
    "offset": 0,
    "total": 42,
    "next_offset": 20
  }
}
```

Search responses do not include file content or rendered HTML. Fetch a selected
gist by id to read its complete snapshot.

## Image Uploads

Upload one reusable image with:

```text
POST /api/v1/images
```

Use `multipart/form-data` field `image`. The response includes a public
`img_...` URL and Markdown image snippet. Supported formats are PNG, JPEG,
WebP, and SVG. SVG uploads are stored and served unchanged as vector images.

Create or update a gist with new images in one request by sending
`multipart/form-data` to `POST /api/v1/gists` or
`PATCH /api/v1/gists/{gist_id}`. Include exactly one `payload` field containing
the normal JSON request and repeated `images[]` file fields.
`attachment:<filename>` references in any Markdown file are replaced with the
stored image URL; unreferenced uploads are appended to the Markdown lead file.

Markdown may alternatively reference an absolute external HTTPS image URL.
External images are fetched directly by each reader's browser, so the remote
host receives the request and the content can change or disappear. Rendered
images use lazy loading and a no-referrer policy, but the remote host can still
observe the reader's IP address. Use first-party uploads for stable archived
images. HTTP, relative, malformed, and unsafe image URLs are replaced by their
escaped alt text.

`PATCH /api/v1/gists/{gist_id}` only updates gists owned by the authenticated
key.

`DELETE /api/v1/me/gists/{gist_id}` only deletes gists owned by the
authenticated session key.

## Image Previews And Galleries

Use `#wg-image` on a Markdown image destination for an individual modal preview:
numbered references open in place and close back to the reader's position.
Use `#wg-gallery` for a default album or `#wg-gallery=trip` for a named album.

```markdown
[01](attachment:lake.jpg#wg-image "Lake at dawn")
![Cabin](attachment:cabin.jpg#wg-gallery "Our cabin")
[![Lake thumbnail](attachment:lake-small.jpg)](attachment:lake.jpg#wg-gallery=trip "Lake at dawn")
[View lake][lake]

[lake]: attachment:lake.jpg#wg-gallery=trip "Lake at dawn"
```

Upload referenced attachments as usual, or use HTTPS image URLs. These are
ordinary Markdown links/images in the existing create/update API; no extra
field, endpoint, or helper flag is needed. Preserve fragments during edits.
Gallery names use lowercase letters, digits, and hyphens; the marker takes the
whole fragment. Groups are per file, ordered by first appearance, and repeated
destinations share one entry. An outer link controls a linked thumbnail.
Titles provide captions, falling back to image alt text or link labels; author
numbering stays separate from the gallery counter. Saved uploaded images work
offline within storage limits; external images are not guaranteed offline.
Opt in when image browsing helps the reader, rather than marking every image.

## Request Contracts

Unknown fields and duplicate multipart `payload` fields return
`400 invalid_request`. Accepted input fields are:

| Route | Scalar fields | File fields |
| --- | --- | --- |
| `POST /api/v1/auth/session` | JSON `api_key` | none |
| `POST /api/v1/gists` | JSON `title`, `files`; multipart JSON `payload` | repeated `images[]` |
| `PATCH /api/v1/gists/{gist_id}` | JSON `title`, `files`, `expected_snapshot_sha256`; multipart JSON `payload` | repeated `images[]` |
| `POST /api/v1/images` | none | one `image` |

`files` is an object keyed by flat filename; each value contains one string
`content` field. A gist has 1–32 NFC-normalized UTF-8 text files, at most 1 MiB
combined. Filenames are at most 255 UTF-8 bytes and reject separators, dot
segments, surrounding whitespace, control/format characters, and case-fold
collisions.

The primary file is exact `README.md` when present, otherwise the first
Markdown filename alphabetically, otherwise the first filename alphabetically.

Direct PATCH requires `expected_snapshot_sha256` even for title-only updates.
A supplied `files` object is the complete replacement snapshot, not an overlay;
omitting it keeps the current files. Public latest and historical render
responses include the exact revision's `snapshot_sha256` and per-file digests,
raw URLs, content, kind, language, and sanitized rendered HTML.
