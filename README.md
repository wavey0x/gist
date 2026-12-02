# Wavey Gist

[![CI](https://github.com/wavey0x/gist/actions/workflows/ci.yml/badge.svg)](https://github.com/wavey0x/gist/actions/workflows/ci.yml)

A small self-hosted text gist renderer. API keys create and update multi-file
gists; anyone with a random gist URL can read the rendered files and raw text.

![Wavey Gist Markdown demo](docs/hello-markdown-demo.png)

## Features

- Server-rendered public gist pages.
- GitHub-like multi-file presentation for Markdown, source code, and plain text.
- GitHub-flavored Markdown rendering, including the documented GitHub footnote
  extension (`[^label]` references and `[^label]: ...` definitions).
- GitHub-style inline, block, and fenced mathematical expressions.
- GitHub-style Mermaid diagram rendering for Markdown fences.
- Sanitized stored HTML.
- Immutable revision and revision-diff URLs.
- Read-only rendered/raw browser views.
- A home page with an ordered, account-synced audio queue (Up next) and a
  library of the logged-in key's gists and browser-local reading history.
- Owner-scoped title, filename, and latest-file-content search.
- Account settings for browser Web Push enrollment and publication alerts.
- On-demand, session-authenticated Markdown article audio with completion push.
- Gist API keys with owner-scoped mutation.
- SQLite persistence by default.

## Architecture

This repository has two deployable apps:

- `ui/`: Next.js frontend for public gist pages.
- `api/`: Flask backend for persistence, API keys, rendering, sanitization, and
  gist API routes.

The frontend fetches rendered gist payloads from the backend. The backend stores
complete immutable file snapshots, sanitized rendered HTML, API keys, web
sessions, and rate-limit events in a dedicated SQLite database.

## Local Development

Requirements:

- Node.js and npm.
- Python 3.10+.
- `uv`.

Install backend dependencies:

```sh
cd api
uv sync
npm ci
cp .env.example .env
```

Run the backend:

```sh
cd api
SQLITE_DB_PATH=.local/gists.sqlite3 \
PUBLIC_GIST_BASE_URL=http://localhost:3000 \
uv run flask --app 'gist_api.app:create_app' run --port 3001
```

Install frontend dependencies:

```sh
cd ui
npm ci
cp .env.example .env
```

Run the frontend:

```sh
cd ui
GIST_API_BASE_URL=http://localhost:3001 \
GIST_SITE_BASE_URL=http://localhost:3000 \
npm run dev
```

Open `http://localhost:3000`.

## Create An API Key

In another terminal, create a gist API key:

```sh
cd api
SQLITE_DB_PATH=.local/gists.sqlite3 uv run admin keys create \
  --name <name> \
  --github-login <github_login>
```

Save the printed key securely. Logged-in users can also view their current key
from the account page.

## Create A Gist

The repository helper is the recommended interface for text and image
publishing. It reads UTF-8 text from files or stdin and has no third-party
Python dependencies:

```sh
export WAVEY_GIST_API_KEY=<api_key>
scripts/publish-gist create README.md example.py
```

After installing the helper as `publish-gist`, publish clipboard text or another
command's output directly:

```sh
pbpaste | publish-gist
pbpaste | publish-gist --filename example.py
git diff | publish-gist --filename changes.patch
```

Piped input defaults to `README.md` and renders as Markdown. `--filename` names
the published file; its extension selects syntax highlighting, or use `.txt`
for plain text. `--title` sets the gist's display title independently. `pbpaste`
is the macOS clipboard command; any command producing UTF-8 text can be piped
into the helper on other platforms. Input redirection also works:

```sh
scripts/publish-gist create - --filename notes.md < notes.txt
```

Stdin publishes one file and cannot be combined with local text file paths.
`--filename` applies only to stdin. Empty input is rejected, and running without
files or piped input prints a usage hint. Text whitespace is preserved and line
endings are normalized to LF, just as for local files. Updates continue to use
local files. Help, read, and credential-check commands never publish stdin.

Attach stable first-party images with `--image`. Reference an upload from
Markdown as `attachment:<basename>`. PNG, JPEG, WebP, and SVG are supported;
SVG uploads remain vector images and are not rasterized:

```sh
scripts/publish-gist create README.md --image chart.png
```

Read a public gist as compact JSON containing its metadata and every file:

```sh
scripts/publish-gist read <url-or-id>
```

Update an owned gist. Named files replace files with the same basenames; all
other files remain unchanged:

```sh
scripts/publish-gist update <url-or-id> README.md example.py
```

Use `--delete <filename>` to remove a file. Use `--title <title>` to set a
title, or `--title ""` to clear one. Create and update print only the public
URL. Updates use optimistic concurrency and never retry writes blindly.

`scripts/publish-gist check` verifies that write credentials are available
without publishing. Credential lookup checks `WAVEY_GIST_API_KEY`, then the
file named by `WAVEY_GIST_ENV_FILE` (default `~/.config/wavey/gist.env`), then
the existing macOS Keychain service. Public reads do not discover credentials.
Set `WAVEY_GIST_API_BASE_URL` only to use a non-production API origin.

The underlying API remains available for direct integrations:

```sh
curl -sS http://localhost:3001/api/v1/gists \
  -H "Authorization: Bearer $WAVEY_GIST_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"title":"Hello","files":{"README.md":{"content":"# Hello\n\nThis is a gist."},"example.py":{"content":"print(42)\n"}}}'
```

Open the returned `url` in the browser.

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

For an album with a single visible cover, follow the cover image with empty
links to the other photos in the same group. Up to two of those photos peek out
behind the cover. Clicking any part of the stack opens the gallery. [Gallery examples](https://gist.wavey.info/llms.txt)

## List Your Gists

Visit `/` to see recently viewed gists stored in this browser. Log in at
`http://localhost:3000/login` with an API key to use the `MY GISTS` home-page
tab and search across the current title, filenames, and text of every owned
gist. The browser stores an HttpOnly `wg_session` cookie. The linked account
page at `/me` contains collapsed notification settings, account stats, a ZIP
export, and API-key and logout actions.

Agents can browse or search the same owner-scoped collection with bearer
authentication:

```sh
curl -sSG http://localhost:3001/api/v1/gists \
  -H "Authorization: Bearer $WAVEY_GIST_API_KEY" \
  --data-urlencode "q=vault fees"
```

The response contains compact summaries and offset pagination, never gist file
content. Search covers active gists' latest revisions only.

## Article Audio

Logged-in accounts can request MP3 audio for an immutable Markdown revision.
Wavey Gist derives final plaintext and submits it to the private narration
service, which owns canonical publication and storage. The push worker performs
bounded status reconciliation, deletion delivery, and ready notifications.
The authenticated playback URL redirects to a five-minute link on the public
API. Browsers stream or save the MP3 directly from that origin with byte-range
support. Offline libraries use the stable playback URL as their cache key.

## Configuration

Backend environment variables:

| Name | Default | Description |
| --- | --- | --- |
| `SQLITE_DB_PATH` | required | Path to the dedicated SQLite database. |
| `PUBLIC_GIST_BASE_URL` | deployment-specific | Public frontend base URL used in API responses. |
| `PUBLIC_API_BASE_URL` | `http://localhost:3001` | Public backend base URL used when generating stored avatar and image URLs. |
| `AVATAR_STORAGE_DIR` | sibling `avatars/` directory next to the SQLite database | Directory for avatar images saved by the admin CLI. |
| `GIST_IMAGE_STORAGE_DIR` | sibling `images/` directory next to the SQLite database | Directory for uploaded gist image files. |
| `GIST_IMAGE_STORAGE_LIMIT_BYTES` | `5368709120` | Global image storage cap. |
| `GIST_IMAGE_MAX_BYTES` | `20971520` | Maximum size for one uploaded image. |
| `GIST_IMAGE_MAX_DIMENSION` | `4096` | Maximum image width or height. |
| `GIST_IMAGE_MAX_PER_REQUEST` | `10` | Maximum images accepted in one multipart request. |
| `GIST_NARRATION_FILE_LIMIT_BYTES` | `134217728` | Maximum size for one narration MP3. |
| `GIST_NARRATION_TEXT_LIMIT_CHARS` | `100000` | Maximum normalized narration characters. |
| `AUDIO_LINKS_PER_HOUR` | 180 | Maximum playback links issued per account in a UTC clock hour. |
| `NARRATION_SERVICE_ORIGIN` | required by the worker | HTTPS origin of the private narration service. |
| `NARRATION_SERVICE_TOKEN` | required by the worker | Raw Wavey Gist tenant credential for the narration service. |
| `MAX_MULTIPART_REQUEST_BYTES` | text plus image upload limits | Maximum multipart request body size accepted by Flask. |
| `MAX_GIST_TEXT_BYTES` | `1048576` | Maximum aggregate UTF-8 bytes across a gist snapshot. |
| `MAX_GIST_FILES` | `32` | Maximum files in one gist snapshot. |
| `MAX_REQUEST_BYTES` | `MAX_GIST_TEXT_BYTES + 65536` | Maximum JSON body or multipart `payload` field accepted by Flask. |
| `GIST_EXTERNAL_ID_LENGTH` | `16` | Length for newly generated random gist IDs. Must be between 16 and 64. |
| `SQLITE_BUSY_TIMEOUT_MS` | `5000` | SQLite busy timeout. |
| `API_WRITE_LIMIT_PER_24H` | `150` | Write limit per key and source IP. |
| `API_AUTH_FAILURE_LIMIT_PER_MINUTE` | `20` | Auth failure limit per source IP. |
| `GIST_HIGHLIGHT_TIMEOUT_SECONDS` | `8` | Total syntax-highlighting time budget for one gist snapshot. |
| `GIST_MAX_HIGHLIGHT_BLOCK_BYTES` | `204800` | Maximum bytes for one highlighted code block. |
| `GIST_MAX_HIGHLIGHT_BLOCKS` | `64` | Maximum highlighted code blocks per render. |
| `GIST_MAX_HIGHLIGHT_TOTAL_BYTES` | `524288` | Maximum total highlighted code bytes per render. |

For public deployments, set `PUBLIC_API_BASE_URL` to the externally reachable
backend origin, for example `https://api.wavey.info`. Image URL generation and
the Markdown image sanitizer use this value; a localhost API base is rejected
when `PUBLIC_GIST_BASE_URL` is public.

Frontend environment variables:

| Name | Default | Description |
| --- | --- | --- |
| `GIST_API_BASE_URL` | `http://localhost:3001` | Backend base URL used by server-rendered pages. Set this explicitly in production. |
| `GIST_SITE_BASE_URL` | `https://gist.wavey.info` in production; `http://localhost:3000` otherwise | Public frontend base URL used for absolute social-preview metadata. Set this for self-hosted production deployments. |
| `GIST_BRAND_NAME` | `wavey` | Brand name shown before `gist` in the compact gist-page brand mark. |
| `GIST_SHOW_BRANDING` | `false` | Show the compact gist-page brand mark. Use `true`, `1`, `yes`, or `on` to enable it. |

## Admin CLI

Run admin commands from `api/` with `SQLITE_DB_PATH` set.

```sh
uv run admin keys create --name <name>
uv run admin keys create --name <name> --github-login <github_login>
uv run admin keys create --name <name> --avatar-file <path_to_image>
uv run admin keys list
uv run admin keys revoke <key_prefix_or_id>
uv run admin keys update <key_prefix_or_id> --avatar-file <path_to_image>
uv run admin keys rotate <key_prefix_or_id> --name <new_name>
uv run admin keys rotate <key_prefix_or_id> --github-login <github_login>
uv run admin keys rotate <key_prefix_or_id> --avatar-url <https_url>
uv run admin keys audio-limit <key_prefix_or_id> unlimited
uv run admin keys audio-limit <key_prefix_or_id> 0
uv run admin gists rerender --all
```

A gist API key can create gists, read authenticated API metadata, and
update/delete only gists originally created by that key.

## API

Base path:

```text
/api/v1
```

Routes:

```text
GET    /api/v1/healthz
POST   /api/v1/auth/session
GET    /api/v1/auth/session
DELETE /api/v1/auth/session
GET    /api/v1/me/gists
GET    /api/v1/me/gists/export
DELETE /api/v1/me/gists/{gist_id}
POST   /api/v1/images
GET    /api/v1/images/{image_id}
POST   /api/v1/gists
GET    /api/v1/gists/{gist_id}
GET    /api/v1/gists/{gist_id}/render
GET    /api/v1/gists/{gist_id}/revisions/{revision_number}/render
POST   /api/v1/gists/{gist_id}/revisions/{revision_number}/narration
GET    /api/v1/gists/{gist_id}/revisions/{revision_number}/narration
GET    /api/v1/gists/{gist_id}/revisions/{revision_number}/narration/audio
PATCH  /api/v1/gists/{gist_id}
DELETE /api/v1/gists/{gist_id}
```

Protected routes use:

```text
Authorization: Bearer <api_key>
```

`POST /api/v1/images` accepts multipart form field `image` and returns an
`img_...` URL plus ready-to-paste Markdown.

`POST /api/v1/gists` and `PATCH /api/v1/gists/{gist_id}` accept JSON with a
`files` object keyed by flat filename. Each value is an object containing
`content`.

**Important:** Direct API PATCH and helper updates intentionally differ. A
direct PATCH treats a supplied `files` object as the complete replacement
snapshot and requires the current `expected_snapshot_sha256`. The helper first
reads the latest snapshot, overlays supplied basenames, and then submits the
resolved complete snapshot.

For image uploads, send `multipart/form-data` with exactly one `payload` field
containing that JSON object plus repeated `images[]` file fields. Markdown
references like `attachment:chart.png` are replaced with the stored image URL.
Unreferenced images are appended to the Markdown lead file.

Markdown can also embed absolute external HTTPS image URLs. External images
load directly in each reader's browser: their host receives the reader's
network request, and the image can change or disappear later. The renderer
does not send a referrer and lazy-loads images, but this does not hide the
reader's IP address from the image host. Use a Wavey Gist image upload when the
image should be archived with stable first-party hosting. HTTP, relative,
malformed, and unsafe image URLs are rendered as their escaped alt text.

Requests reject unknown fields. The accepted fields are:

- auth session create: JSON `api_key`;
- gist create: JSON `title` and `files`, or multipart `payload` plus `images[]`;
- gist update: JSON `title`, `files`, and required
  `expected_snapshot_sha256`, or multipart `payload` plus `images[]`;
- standalone image upload: multipart `image`.

The web-session routes use the `wg_session` HttpOnly cookie minted from a gist
API key.

Update and delete routes only mutate gists owned by the authenticated key. A
non-owned gist returns `404`.

Public render routes do not require auth because anyone with the random gist
URL can view every rendered and raw file. Their JSON payloads include the exact
revision's `snapshot_sha256` plus per-file content digests.

## Deployment

For a small self-hosted deployment, run:

- the backend with Gunicorn or another WSGI server;
- the frontend with a Next.js host;
- a dedicated SQLite database path on persistent storage;
- a reverse proxy or platform routing rule that exposes the backend API and the
  frontend on your chosen domains.

Back up the SQLite database before upgrades. If the database uses WAL mode,
include the database, WAL, and shared-memory files or use SQLite's online
backup tooling.

Run the backend service with `umask 077` and keep the SQLite database directory
owned by the service user. If the backend sits behind a reverse proxy, configure
that proxy to append or overwrite `X-Forwarded-For`; the API only trusts
forwarded client IPs from loopback proxy remotes and uses the rightmost valid
forwarded IP for rate limits.

## Security Model

Gist URLs are bearer-capability URLs: anyone with the URL can read that gist.
The home page stores recently viewed gists only in browser `localStorage`.
When authenticated, the home page lists only gists created by that key. `/me`
can copy the current API key, manage notification settings, show account stats,
and export current owned gists. There is no public listing, account system,
editor, comments, analytics, or social graph.

The backend sanitizes rendered HTML before storage. API keys are stored in
cleartext for account-page disclosure; web session tokens are stored only as
hashes. Do not log Markdown bodies, rendered HTML, authorization headers,
session cookies, or raw API keys in production.

## License

MIT
