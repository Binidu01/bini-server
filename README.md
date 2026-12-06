# bini-server

[![npm version](https://img.shields.io/npm/v/bini-server?style=flat-square&logo=npm&logoColor=white&label=npm&color=CB3837&labelColor=0a0a0a)](https://www.npmjs.com/package/bini-server)
[![license](https://img.shields.io/badge/license-MIT-green?style=flat-square&logo=opensourceinitiative&logoColor=white&labelColor=0a0a0a)](./LICENSE)
[![bundle size](https://img.shields.io/bundlephobia/min/bini-server?style=flat-square&logo=npm&labelColor=0a0a0a)](https://bundlephobia.com/package/bini-server)
[![downloads](https://img.shields.io/npm/dt/bini-server?style=flat-square&logo=npm&labelColor=0a0a0a)](https://www.npmjs.com/package/bini-server)

Production server for Bini.js apps.
It serves the output of your build from `dist/`: static files, pre-rendered pages, the SPA shell, and the compiled API bundle at `dist/api/index.mjs`. Besides Node.js built-in modules, it imports [bini-env](https://www.npmjs.com/package/bini-env) (for `.env` loading) and the `toApiPath` helper from `bini-router/runtime`, so API paths are matched by the same rules as in development.

---

## Table of Contents

- [Features](#features)
- [Requirements](#requirements)
- [Install](#install)
- [Usage](#usage)
- [Keyboard Shortcuts](#keyboard-shortcuts)
- [Environment Variables](#environment-variables)
- [Expected Build Output](#expected-build-output)
- [API Routes](#api-routes)
- [Static File Serving](#static-file-serving)
- [Deployment Notes](#deployment-notes)
- [Security](#security)
- [Verifying the Server](#verifying-the-server)
- [Configuration Examples](#configuration-examples)
- [API Reference](#api-reference)
- [Contributing](#contributing)
- [License](#license)

---

## Features

### Core

- **Static file serving.** Streams files from `dist/` with MIME types, an `ETag`, and `Cache-Control` headers.
- **API routes.** Forwards `<base>/api` and `<base>/api/...` requests to the `fetch` export of `dist/api/index.mjs`.
- **Standard page fallbacks.** The same order as `vite preview` and a typical static host: a real file, then a pre-rendered page, then the SPA shell `200.html` (status 200), then `404.html` (status 404), then a plain SPA `index.html`.
- **ETag support.** Responds `304 Not Modified` when `If-None-Match` matches the file's ETag.
- **Sub-path deployments.** Serve the app under a base path with `BINI_BASE`.
- **Optional compression.** Brotli and gzip for text files, enabled with `BINI_COMPRESS`.

### Security and Reliability

- **Body limits.** Configurable request body size limit for API requests (default 10 MB).
- **Timeouts.** Configurable body read and handler timeouts (default 30 s each).
- **Path safety.** Paths with a `..` segment, a backslash, or a null byte are rejected, and `dist/api/` and dotfolders such as `.bini` are never served.
- **Error hiding in production.** With `NODE_ENV=production`, `500` responses contain only `Internal server error`.
- **Proxy-aware URLs.** With `BINI_TRUST_PROXY`, the API `Request` URL uses `X-Forwarded-Proto` and `X-Forwarded-Host`.
- **Health check.** `GET /__health` returns `ok`.

### Operations

- **Env file loading.** Environment files are loaded through bini-env at startup, and the banner lists the files bini-env reports.
- **Interactive shortcuts.** `h` for help, `o` to open the browser, `q` to quit (only when stdin is a terminal).
- **Graceful shutdown.** Handles `SIGTERM` and `SIGINT`, with a 10 second fallback.
- **Flexible config.** Most settings accept `BINI_*`, `VITE_*`, or unprefixed environment variables.

---

## Requirements

- A recent Node.js. The server uses the global `Request` and `Response` classes, `Readable.fromWeb`, and `server.closeAllConnections()`.
- A finished build in `dist/` (relative to the working directory):
  - `dist/` (required; the server exits with code 1 if it is missing)
  - `dist/api/index.mjs` (the compiled API bundle; it must export a function named `fetch`)
  - Pre-rendered pages, `200.html`, `404.html`, and `index.html` (whichever your build produces)

---

## Install

```bash
npm install bini-server
# or
pnpm add bini-server
# or
yarn add bini-server
```

---

## Usage

### 1. Add to `package.json`

```json
{
  "scripts": {
    "build": "vite build",
    "start": "bini-server"
  }
}
```

### 2. Build and Start

```bash
npm run build   # Build your app
npm start       # Serve in production
```

### 3. Terminal Output

```text
  ß Bini.js (production)
  ➜  Environments: .env
  ➜  Local:   http://localhost:3000/
  ➜  Network: http://192.168.1.5:3000/
  ➜  press h + enter to show help
```

- `(production)` is always printed.
- `Environments` lists the env files reported by bini-env, relative to the working directory. It is omitted when there are none.
- `Local` and `Network` show the port that was actually bound and include the base path when one is set (for example `http://localhost:3000/app/`).
- `Local` uses `localhost` when the server listens on `0.0.0.0`, `::`, or a loopback address, and the configured host otherwise.
- `Network` appears only when the server listens on `0.0.0.0` or `::`. It is the first private IPv4 address (`10.x.x.x`, `172.16-31.x.x`, `192.168.x.x`) of a non-internal interface. If there is none, it falls back to the first other non-internal IPv4 address (link-local `169.254.x.x` addresses are skipped). Interfaces whose names start with `veth`, `br-`, `utun`, `tun`, or `tap`, or contain `docker`, `vmnet`, or `vbox` (case-insensitive), are ignored. The line is omitted when no address is found.
- `Base` appears as an extra line when a base path is set.

### Programmatic start

The module exports a single function:

```js
import { start } from 'bini-server'

await start()
```

### What `start()` does

1. Loads env files with bini-env (mode is `NODE_ENV`, or `production` when it is not set), then re-reads the configuration.
2. Prints a warning if the base path came from the unprefixed `BASE` variable (see [Environment Variables](#environment-variables)).
3. Prints an error and exits with code 1 when the `dist` directory does not exist.
4. Chooses the port (see [Port selection](#port-selection)).
5. Creates the HTTP server, starts the keyboard shortcuts (if stdin is a terminal), listens, and prints the banner once listening.
6. Registers `SIGTERM`, `SIGINT`, `unhandledRejection`, and `uncaughtException` handlers.

`dist/api/index.mjs` is not loaded at startup. It is loaded on the first API request (see [API Routes](#api-routes)).

---

## Keyboard Shortcuts

While the server is running, type a key and press `enter`:

| Key | Action |
| --- | --- |
| `h` | Show available shortcuts |
| `o` | Open `http://localhost:<port><base>/` in the default browser |
| `q` | Quit the server |

> Keyboard shortcuts are only enabled when stdin is a terminal. While they are active, closing stdin exits the process.

---

## Environment Variables

### `.env` Files

At startup, bini-server calls bini-env's `loadEnvFiles` for the working directory, using `NODE_ENV` as the mode (or `production` when it is not set), and then re-reads its own configuration. Which files are loaded and in what priority is defined by bini-env; see its documentation.

### Server Configuration

These settings support three naming conventions:

| Convention | Example | Priority |
| --- | --- | --- |
| `BINI_*` | `BINI_PORT=3000` | Highest |
| `VITE_*` | `VITE_PORT=3000` | Medium |
| No prefix | `PORT=3000` | Lowest |

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | Port to listen on (see [Port selection](#port-selection)) |
| `DIST_DIR` | `dist` | Build output folder, relative to the working directory |
| `BODY_TIMEOUT_SECS` | `30` | Max seconds to read an API request body |
| `HANDLER_TIMEOUT_SECS` | `30` | Max seconds for the API handler to respond |
| `BODY_SIZE_LIMIT` | `10485760` | Max API request body size in bytes (10 MB) |

Numeric values are parsed with `parseInt`; a value that cannot be parsed as an integer falls back to the default. Setting a limit or timeout to `0` does not disable it: a body limit of `0` rejects any non-empty request body.

These settings are read in a fixed form:

| Variable | Default | Description |
| --- | --- | --- |
| `BINI_BASE` (or `VITE_BASE`) | *(empty)* | Sub-path the app is served under. `''`, `/`, `.`, and `./` mean no base; any other value is normalized to a leading slash with no trailing slash (`app/` becomes `/app`). The unprefixed `BASE` is still read as a fallback, with a warning, because other tools also set it |
| `BINI_HOST` | `0.0.0.0` | Address to listen on. Only the `BINI_` name is read, because bare names like `HOST` are set by other tools |
| `BINI_TRUST_PROXY` | off | Trust `X-Forwarded-Proto` and `X-Forwarded-Host` when building the API request URL |
| `BINI_COMPRESS` | off | Compress text responses with Brotli or gzip |

`BINI_TRUST_PROXY` and `BINI_COMPRESS` are on when set to `1`, `true`, `yes`, or `on` (case-insensitive).

The server also reads `NODE_ENV`. Only when it is exactly `production` do `500` responses hide the underlying error message; otherwise the message is included.

### Port selection

- **`PORT` is set** (in any of the three forms): the server uses exactly that port. A value that is not an integer from 1 to 65535 stops the server with `invalid port`, and a port that is already in use stops it with `port <n> is already in use on <host>`. Both exit with code 1.
- **`PORT` is not set:** the server starts at `3000` and tries the next port while one is busy. It logs one line for every busy port it skips:

```text
Port 3000 is in use, trying another one...
```

The search covers 100 ports (`3000` through `3099`) on the configured host; if none is free, `start()` rejects with `No free port found in range <start>–<end>`. The banner shows the port that was actually used.

### Examples

```bash
# Inline
PORT=3001 bini-server

# With the BINI prefix (takes precedence over PORT)
BINI_PORT=3002 bini-server

# Only reachable from this machine
BINI_HOST=127.0.0.1 bini-server
```

---

## Expected Build Output

bini-server serves whatever is in `dist/` (or `DIST_DIR`). It does not read your source files at runtime.

```text
dist/
├── index.html
├── about/index.html          # Pre-rendered page
├── about.html                # Same page, file form
├── 200.html                  # SPA shell (bini-ssg), used for every other page URL
├── 404.html
├── assets/
└── api/
    └── index.mjs             # API bundle (never served as a file)
```

---

## API Routes

Requests to `<base>/api` and `<base>/api/...` are passed to the `fetch` export of `dist/api/index.mjs`. The bundle is imported once, lazily, when the first API request arrives, and the result is reused for all later requests. API requests are handled before the method check, so every HTTP method reaches the bundle.

### What the bundle receives

```ts
fetch(request: Request, env: NodeJS.ProcessEnv, ctx: { waitUntil(p: Promise<unknown>): void })
```

- `request`: a standard `Request` whose URL is `<proto>://<host><original request URL>`. The protocol is `http` and the host is the `Host` header (`localhost` when there is none). With `BINI_TRUST_PROXY`, the first value of `X-Forwarded-Proto` (`http` or `https`) and `X-Forwarded-Host` (letters, digits, `.`, `-`, `:`, `[`, `]` only) are used instead. The URL keeps the original path, including the base and `/api`. Header arrays are joined with `,` (the `cookie` header with `;`). The body is read for every method except `GET` and `HEAD`.
- `env`: `process.env`.
- `ctx.waitUntil`: accepts a promise and swallows its rejection; the server does not wait for it.

The response status and headers (including every `Set-Cookie`) are copied, and the body is streamed to the client. `HEAD` requests receive headers only.

### CORS

bini-server does not add CORS headers or answer preflight requests. Any CORS handling has to come from the API bundle.

### Base path

When a base path is set, only requests under it are treated as API requests (`<base>/api/...`). The `Request` passed to the bundle keeps the full original URL, including the base.

### Request limits

`BODY_SIZE_LIMIT` and `BODY_TIMEOUT_SECS` apply while the body is read, and `HANDLER_TIMEOUT_SECS` applies while waiting for the handler. The handler is not cancelled when the timeout fires. A request whose `Content-Length` is already above the limit is rejected with `413` before the body is read.

### When the bundle is missing or broken

If `dist/api/index.mjs` does not exist, fails to import, or does not export a `fetch` function, the server prints a `[WARN] failed to load handler for <path>:` message with the underlying error, and the request returns `503` with a body like this:

```json
{ "error": "failed to load handler", "path": "/api/hello", "detail": "<error message>" }
```

The load is attempted again on the next API request, so a bundle that appears later (or is fixed) is picked up without a restart.

---

## Static File Serving

### Lookup order

A request is served from `dist/` in this order. The first step that applies wins:

| Order | Looks for | Status |
| --- | --- | --- |
| 1 | The file itself, or `<path>/index.html` when the path is a folder (a pre-rendered page) | 200 |
| 2 | `<path>.html`, for paths without an extension (the file form of a pre-rendered page) | 200 |
| 3 | Nothing, when the path ends in a known asset extension (`.js`, `.css`, `.png`, ...): plain-text `Not found` | 404 |
| 4 | `dist/200.html`, the SPA shell. Your client router renders the matching page or its not-found page | 200 |
| 5 | `dist/404.html`, when there is no `200.html` | 404 |
| 6 | `dist/index.html`, for a plain SPA build without `bini-ssg` | 200 |
| 7 | Nothing found: plain-text `Not found` | 404 |

Known asset extensions: `.js`, `.mjs`, `.css`, `.map`, `.json`, `.txt`, `.xml`, `.webmanifest`, `.png`, `.jpg`, `.jpeg`, `.gif`, `.svg`, `.ico`, `.webp`, `.avif`, `.woff`, `.woff2`, `.ttf`, `.otf`, `.eot`, `.pdf`, `.wasm`, `.mp4`, `.webm`, `.mp3`. Any other dotted path, such as `/blog/v1.2`, is treated as a page URL.

This means a dynamic route that was not pre-rendered (for example a `/blog/<slug>` that is not in your static params) gets the `200.html` shell and is rendered by the client.

When a base path is set, only paths under it are served; other paths get the plain-text `404 Not found`.

### Paths that are never served

- `dist/api/` (the compiled API code) and anything else whose first segment is `api`.
- Any path with a segment that starts with `.` (such as `.bini`), except `.well-known`. These return `404`.
- Paths with a `..` segment, a backslash, or a null byte, or that resolve outside `dist/`, and URLs with invalid percent-encoding, return `400 Bad request`.

### Supported MIME Types

| Extensions | Content-Type |
| --- | --- |
| `.html` | `text/html; charset=utf-8` |
| `.js`, `.mjs` | `text/javascript; charset=utf-8` |
| `.css` | `text/css; charset=utf-8` |
| `.json`, `.map` | `application/json; charset=utf-8` |
| `.png` | `image/png` |
| `.jpg`, `.jpeg` | `image/jpeg` |
| `.gif` | `image/gif` |
| `.svg` | `image/svg+xml; charset=utf-8` |
| `.ico` | `image/x-icon` |
| `.webp` | `image/webp` |
| `.avif` | `image/avif` |
| `.woff` | `font/woff` |
| `.woff2` | `font/woff2` |
| `.ttf` | `font/ttf` |
| `.otf` | `font/otf` |
| `.eot` | `application/vnd.ms-fontobject` |
| `.txt` | `text/plain; charset=utf-8` |
| `.xml` | `application/xml; charset=utf-8` |
| `.webmanifest` | `application/manifest+json; charset=utf-8` |
| `.pdf` | `application/pdf` |
| `.wasm` | `application/wasm` |
| `.mp4` | `video/mp4` |
| `.webm` | `video/webm` |
| `.mp3` | `audio/mpeg` |

Any other extension is served as `application/octet-stream`. Every file response also carries `ETag`, `Cache-Control`, and `X-Content-Type-Options: nosniff`, plus `Content-Length` when the response is not compressed.

### Cache Headers

| File | Cache policy |
| --- | --- |
| A hashed file under `assets/` | `public, max-age=31536000, immutable` (1 year) |
| Everything else | `no-cache` |

A file counts as hashed when it is inside `dist/assets/` and its name ends with a separator (`-` or `.`) followed by 8 characters from `A-Z`, `a-z`, `0-9`, `_`, and `-`, at least one of them a digit (for example `assets/index-Bx3k9a2q.js`). Other files in `assets/` get `no-cache`.

### ETag Support

- An `ETag` header is sent on every file response. It is the first 16 characters of an MD5 hex digest of the file's size and modified time, in quotes. For compressed responses, `-br` or `-gzip` is added inside the quotes.
- A request whose `If-None-Match` matches the ETag (a list of tags, weak `W/` tags, and `*` are understood) receives `304 Not Modified`. This check is skipped when the response is `404.html`, so a missing URL is never reported as unchanged.

### Compression

Compression is off by default. With `BINI_COMPRESS` on, `.html`, `.js`, `.mjs`, `.css`, `.json`, `.svg`, `.txt`, `.xml`, `.webmanifest`, and `.map` files of at least 1 KB are compressed with Brotli (quality 4) or gzip, whichever the client accepts, preferring Brotli. Those responses carry `Vary: Accept-Encoding` and `Content-Encoding`, and no `Content-Length`.

---

## Deployment Notes

- The server resolves `dist` (or `DIST_DIR`) against the process's current working directory, so start it from your project root.
- It listens on `0.0.0.0` unless `BINI_HOST` says otherwise.
- Set `PORT` (or `BINI_PORT` / `VITE_PORT`) to choose the port. When it is set, the server does not look for another port.
- Behind a reverse proxy, set `BINI_TRUST_PROXY=1` if your API code needs the original protocol and host in `request.url`.
- On `SIGTERM` or `SIGINT` it stops accepting connections, closes idle connections, and exits with code 0 once the server has closed. After 10 seconds it closes the remaining connections and exits with code 1. A second signal exits immediately with code 1.
- An unhandled promise rejection or uncaught exception is logged and exits with code 1.
- Keyboard shortcuts are disabled when stdin is not a terminal.
- Fixed (not configurable) server settings: keep-alive timeout 65 s, headers timeout 66 s, and max 2000 headers.

---

## Security

| Feature | Default | Configured with |
| --- | --- | --- |
| Body size limit (API) | 10 MB | `BODY_SIZE_LIMIT` |
| Body read timeout (API) | 30 s | `BODY_TIMEOUT_SECS` |
| Handler timeout (API) | 30 s | `HANDLER_TIMEOUT_SECS` |
| Path traversal | `..` segments, backslashes, and null bytes are rejected with `400` | Not configurable |
| Compiled API files and dotfolders | `dist/api/` and dot-prefixed paths (except `.well-known`) are never served | Not configurable |
| Static methods | Only `GET` and `HEAD`; others get `405` | Not configurable |
| Forwarded headers | Ignored | `BINI_TRUST_PROXY` |
| Error messages | `500` responses hide the message when `NODE_ENV=production` | `NODE_ENV` |
| CORS | Not handled by bini-server | n/a |

---

## Verifying the Server

```bash
# Check static files
curl http://localhost:3000/

# Check the health endpoint
curl http://localhost:3000/__health

# Check an API route (if your API bundle handles it)
curl http://localhost:3000/api/hello

# Check an unknown page URL: 200 with the SPA shell (404 only without 200.html)
curl -I http://localhost:3000/not-a-real-page

# Check a missing file: 404
curl -I http://localhost:3000/missing.js

# Check ETag (use a file that exists in dist/)
curl -I http://localhost:3000/assets/app.js

# Test 304 Not Modified
curl -I http://localhost:3000/assets/app.js \
  -H "If-None-Match: [etag_from_previous_request]"
```

---

## Configuration Examples

### Production

```bash
NODE_ENV=production
PORT=3000
BODY_TIMEOUT_SECS=30
HANDLER_TIMEOUT_SECS=30
BODY_SIZE_LIMIT=10485760
```

### Served under a sub-path

```bash
BINI_BASE=/app
```

### Behind a reverse proxy with compression

```bash
BINI_TRUST_PROXY=1
BINI_COMPRESS=1
```

### Smaller request bodies

```bash
BODY_SIZE_LIMIT=1048576  # 1MB
```

### Larger uploads

```bash
BODY_SIZE_LIMIT=104857600  # 100MB
BODY_TIMEOUT_SECS=300      # 5 minutes
```

---

## API Reference

### Environment Variables Priority

For `PORT`, `DIST_DIR`, `BODY_TIMEOUT_SECS`, `HANDLER_TIMEOUT_SECS`, and `BODY_SIZE_LIMIT`:

1. `BINI_*` (highest)
2. `VITE_*` (medium)
3. No prefix (lowest)

`BASE` follows `BINI_BASE`, then `VITE_BASE`, then the unprefixed `BASE`. `BINI_HOST`, `BINI_TRUST_PROXY`, and `BINI_COMPRESS` are read only with the `BINI_` prefix.

### HTTP Status Codes Produced by bini-server

API handlers may return any status.

| Code | Description |
| --- | --- |
| `200` | Success, including the `200.html` shell for page URLs and `/__health` |
| `304` | Not Modified (ETag match) |
| `400` | Bad request: unsafe or malformed path, invalid percent-encoding, bad API request URL, or an error while reading the API request body |
| `404` | Missing file, denied path, or unknown path (plain-text `Not found`), or `404.html` for a page URL when there is no `200.html` |
| `405` | A non-API request with a method other than `GET` or `HEAD` (`Allow: GET, HEAD`) |
| `408` | API request body not received within `BODY_TIMEOUT_SECS` |
| `413` | API request body larger than `BODY_SIZE_LIMIT` |
| `500` | API handler error or handler timeout, or an error in a request middleware |
| `503` | The API bundle could not be loaded (`failed to load handler`) |

The `408` and `413` responses are sent with `Connection: close`.

With `NODE_ENV=production` the message in `500` responses from handler errors is always `Internal server error`.

### Supported HTTP Methods

API requests accept every method; the bundle decides which it handles. All other requests accept only `GET` and `HEAD`, and `HEAD` receives headers only.

---

## Contributing

1. Fork the repository
2. Create your feature branch
3. Commit your changes
4. Push to the branch
5. Open a Pull Request

---

## License

MIT © [Binidu Ranasinghe](https://bini.js.org)

---

## Links

- [GitHub](https://github.com/Binidu01/bini-server)
- [npm](https://www.npmjs.com/package/bini-server)
- [Bini.js](https://bini.js.org)
- [Issues](https://github.com/Binidu01/bini-server/issues)

---

Maintained by [Binidu Ranasinghe](https://github.com/Binidu01)
