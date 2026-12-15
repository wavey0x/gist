# Wavey Gist

[![CI](https://github.com/wavey0x/gist/actions/workflows/ci.yml/badge.svg)](https://github.com/wavey0x/gist/actions/workflows/ci.yml)

A small self-hosted gist renderer built for agents. API keys create and update
multi-file gists; anyone with a gist's random URL can read the rendered files
and raw text.

![Wavey Gist Markdown demo](docs/hello-markdown-demo.png)

## Features

- GitHub-flavored Markdown with footnotes, math, and Mermaid diagrams, plus
  syntax-highlighted source and plain text.
- Immutable revisions, revision diffs, and raw views.
- First-party image uploads, plus opt-in image previews and galleries.
- A home page with an account-synced listening queue and a library of your
  gists and browser-local reading history, with owner-scoped search.
- On-demand article audio without login, Web Push alerts, and an installable offline reader.
- Owner-scoped API keys, sanitized stored HTML, and SQLite persistence.

## Architecture

- `ui/`: Next.js frontend for gist pages, the home library, and `/me`.
- `api/`: Flask backend for persistence, API keys, Markdown rendering,
  sanitization, and the `/api/v1` routes. See [api/README.md](api/README.md)
  for routes, request contracts, and configuration.

The backend stores immutable file snapshots and sanitized rendered HTML in a
dedicated SQLite database. The frontend fetches rendered payloads from it.

## Local Development

Requires Node.js, Python 3.10+, and `uv`.

```sh
cd api
uv sync && npm ci && cp .env.example .env
uv run flask --app 'gist_api.app:create_app' run --port 3001
```

```sh
cd ui
npm ci && cp .env.example .env
npm run dev
```

Open `http://localhost:3000`. Create an API key, then log in with it at
`/login`:

```sh
cd api
SQLITE_DB_PATH=.local/gists.sqlite3 uv run admin keys create \
  --name <name> --github-login <github_login>
```

Tests:

```sh
(cd api && uv run pytest)
(cd ui && npm run typecheck && npm run build)
```

## Publishing

[`scripts/publish-gist`](scripts/publish-gist) is the recommended client. It
has no third-party dependencies and reads the key from `WAVEY_GIST_API_KEY`,
then `~/.config/wavey/gist.env`, then the macOS Keychain.

```sh
scripts/publish-gist create README.md example.py --image chart.png
pbpaste | scripts/publish-gist --filename notes.md --title "Notes"
scripts/publish-gist read <url-or-id>
scripts/publish-gist update <url-or-id> README.md --delete old.py
scripts/publish-gist check
```

Stdin publishes one file (default `README.md`); `--filename` sets its name and
syntax. Updates replace only the named files. Reference uploaded images from
Markdown as `attachment:<basename>`. Set `WAVEY_GIST_API_BASE_URL` to target a
non-production API.

Agents should start with [`/llms.txt`](https://gist.wavey.info/llms.txt), the
public guide to publishing, image galleries, and raw routes. The underlying
API is documented in [api/README.md](api/README.md):

```sh
curl -sS http://localhost:3001/api/v1/gists \
  -H "Authorization: Bearer $WAVEY_GIST_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"title":"Hello","files":{"README.md":{"content":"# Hello"}}}'
```

## Frontend Configuration

| Name | Default | Description |
| --- | --- | --- |
| `GIST_API_BASE_URL` | `http://localhost:3001` | Backend base URL. Set explicitly in production. |
| `GIST_SITE_BASE_URL` | `https://gist.wavey.info` in production | Public frontend URL for social-preview metadata. |
| `GIST_BRAND_NAME` | `wavey` | Name shown before `gist` in the gist-page brand mark. |
| `GIST_SHOW_BRANDING` | `false` | Show the gist-page brand mark. |

Backend settings are listed in [api/README.md](api/README.md#configuration) and
[api/.env.example](api/.env.example).

## Deployment

Run the backend under Gunicorn with `uv run push-worker` beside it, the
frontend on any Next.js host, and the SQLite database on persistent storage.
Route the API and frontend through a reverse proxy that overwrites
`X-Forwarded-For`. Run the backend with `umask 077`, and back up the database
(including WAL files) before upgrades; migrations run on startup.

## Security Model

Gist URLs are bearer capabilities: anyone with the URL can read that gist.
There is no public listing, editor, comments, or analytics. Recently viewed
gists live only in browser `localStorage`. API keys can mutate only gists they
created; other gists return `404`. Rendered HTML is sanitized before storage.
API keys are stored in cleartext so `/me` can copy them; session tokens are
stored only as hashes. Do not log gist bodies, authorization headers, cookies,
or keys in production.

## License

MIT
