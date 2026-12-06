// bini-server/src/index.ts
//
// Production Node server for a bini-router (+ bini-ssg) build.
//   /api/*  -> dist/api/index.mjs   (fetch handler compiled by bini-router)
//   others  -> dist/                (static files written by vite + bini-ssg)
//
// Page resolution mirrors `vite preview` and a standard static host:
//   1. a real file                  (assets, public/)
//   2. a prerendered page           (about/index.html, about.html)
//   3. any other page URL           (200.html, status 200: the client router renders the page or its not-found page)
//   4. no 200.html                  (404.html, status 404)
//   5. plain SPA, no bini-ssg       (index.html, status 200)

import http from 'http';
import fs, { createReadStream } from 'fs';
import path from 'path';
import os from 'os';
import net from 'net';
import crypto from 'crypto';
import readline from 'readline';
import zlib from 'zlib';
import { spawn } from 'child_process';
import { pathToFileURL } from 'url';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { loadEnvFiles, envFilesFor } from 'bini-env/node';
import { toApiPath as runtimeToApiPath } from 'bini-router/runtime';

type Middleware = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  next: () => void,
) => void | Promise<void>;

type ApiFetch = (
  request: Request,
  env?: Record<string, unknown>,
  ctx?: { waitUntil(p: Promise<unknown>): void },
) => Promise<Response>;

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// ─── Env ─────────────────────────────────────────────────────────────────────

function getEnvVar(key: string, defaultValue?: string): string | undefined {
  return (
    process.env[`BINI_${key}`] ??
    process.env[`VITE_${key}`] ??
    process.env[key] ??
    defaultValue
  );
}

function getEnvVarNumber(key: string, defaultValue: number): number {
  const raw = getEnvVar(key);
  if (raw === undefined) return defaultValue;
  const n = parseInt(raw, 10);
  return isNaN(n) ? defaultValue : n;
}

/** BINI_-prefixed only. Bare names like HOST are set by other tools. */
function getBiniFlag(name: string): boolean {
  const v = process.env[`BINI_${name}`]?.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

// ─── Config ──────────────────────────────────────────────────────────────────

interface Config {
  defaultPort: number;
  portExplicit: boolean;
  host: string;
  trustProxy: boolean;
  compress: boolean;
  bodyTimeout: number;
  handlerTimeout: number;
  bodySizeLimit: number;
  distDir: string;
  apiDir: string;
  apiEntry: string;
  base: string;
  legacyBase: boolean;
  isProd: boolean;
}

function readConfig(): Config {
  const distDir = path.resolve(process.cwd(), getEnvVar('DIST_DIR') ?? 'dist');
  const apiDir = path.join(distDir, 'api');

  // BINI_BASE (or VITE_BASE) first. Bare BASE is a legacy fallback.
  const prefixedBase = process.env.BINI_BASE ?? process.env.VITE_BASE;
  const legacyBase = prefixedBase === undefined && process.env.BASE !== undefined;
  const rawBase = (prefixedBase ?? process.env.BASE ?? '').trim();
  const base =
    !rawBase || rawBase === '/' || rawBase === '.' || rawBase === './'
      ? ''
      : '/' + trimSlashes(rawBase);

  return {
    defaultPort: getEnvVarNumber('PORT', 3000),
    portExplicit: getEnvVar('PORT') !== undefined,
    host: process.env.BINI_HOST?.trim() || '0.0.0.0',
    trustProxy: getBiniFlag('TRUST_PROXY'),
    compress: getBiniFlag('COMPRESS'),
    bodyTimeout: getEnvVarNumber('BODY_TIMEOUT_SECS', 30) * 1000,
    handlerTimeout: getEnvVarNumber('HANDLER_TIMEOUT_SECS', 30) * 1000,
    bodySizeLimit: getEnvVarNumber('BODY_SIZE_LIMIT', 10 * 1024 * 1024),
    distDir,
    apiDir,
    apiEntry: path.join(apiDir, 'index.mjs'),
    base,
    legacyBase,
    isProd: process.env.NODE_ENV === 'production',
  };
}

let config: Config = readConfig();

function refreshConfig(): void {
  config = readConfig();
}

// ─── ANSI colours ────────────────────────────────────────────────────────────

const C = {
  CYAN: '\x1b[36m',
  RESET: '\x1b[0m',
  GREEN: '\x1b[32m',
  RED: '\x1b[31m',
  YELLOW: '\x1b[33m',
  DIM: '\x1b[2m',
} as const;

function warnTag(): string {
  return process.stdout.isTTY ? `\x1b[33m[WARN]\x1b[0m` : `[WARN]`;
}

// ─── Path helpers ────────────────────────────────────────────────────────────

function trimSlashes(s: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && s[a] === '/') a++;
  while (b > a && s[b - 1] === '/') b--;
  return s.slice(a, b);
}

function stripQuery(s: string): string {
  const q = s.indexOf('?');
  const h = s.indexOf('#');
  const i = q === -1 ? h : h === -1 ? q : Math.min(q, h);
  return i === -1 ? s : s.slice(0, i);
}

function getRawPath(url: string): string {
  return stripQuery(url);
}

function stripBase(pathname: string): string | null {
  const { base } = config;
  if (!base) return pathname || '/';
  if (pathname === base || pathname === base + '/') return '/';
  if (pathname.startsWith(base + '/')) return pathname.slice(base.length) || '/';
  return null;
}

/** Strip router base, then `/api` prefix — shared rules via bini-router/runtime. */
function toApiPath(pathname: string): string | null {
  return runtimeToApiPath(pathname, config.base);
}

/**
 * Maps a (decoded) URL pathname to an absolute path inside dist, or null if unsafe.
 */
function resolveInDist(pathname: string): string | null {
  if (pathname.includes('\0') || pathname.includes('\\')) return null;
  if (pathname.split('/').some((s) => s === '..')) return null;

  const root = path.resolve(config.distDir);
  const abs = path.resolve(root, '.' + pathname);
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  return abs;
}

/** Paths that must never be served from dist, even if the file exists. */
function isDenied(pathname: string): boolean {
  const segs = pathname.split('/').filter(Boolean);
  const first = segs[0]?.toLowerCase();
  // The compiled API tree (dist/api) is code, not a static asset.
  if (first === 'api') return true;
  // Build internals (.bini) and dotfiles, except .well-known.
  return segs.some((s) => s.startsWith('.') && s !== '.well-known');
}

// ─── Network ─────────────────────────────────────────────────────────────────

const SKIP_IFACE_PREFIXES = ['veth', 'br-', 'utun', 'tun', 'tap'];
const SKIP_IFACE_PARTS = ['docker', 'vmnet', 'vbox'];

function isVirtualInterface(name: string): boolean {
  const n = name.toLowerCase();
  return (
    SKIP_IFACE_PREFIXES.some((p) => n.startsWith(p)) ||
    SKIP_IFACE_PARTS.some((p) => n.includes(p))
  );
}

function getNetworkIp(): string | null {
  const ifaces = os.networkInterfaces();

  const candidates: string[] = [];
  for (const name in ifaces) {
    if (isVirtualInterface(name)) continue;
    for (const iface of ifaces[name] ?? []) {
      if (iface.internal || iface.family !== 'IPv4') continue;
      const [a, b] = iface.address.split('.').map(Number);
      if (a === 169 && b === 254) continue;
      const isPrivate =
        a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
      if (isPrivate) return iface.address;
      candidates.push(iface.address);
    }
  }

  return candidates[0] ?? null;
}

// ─── Banner ──────────────────────────────────────────────────────────────────

function printBanner(port: number): void {
  const envFiles = envFilesFor(process.cwd(), process.env.NODE_ENV ?? 'production');
  const { host } = config;
  const wildcard = host === '0.0.0.0' || host === '::';
  const loopback = host === '127.0.0.1' || host === '::1' || host === 'localhost';
  const networkIp = wildcard ? getNetworkIp() : null;
  const localHost =
    wildcard || loopback ? 'localhost' : host.includes(':') ? `[${host}]` : host;

  console.log(`\n  ${C.CYAN}ß Bini.js${C.RESET} (production)`);

  if (envFiles.length > 0) {
    const rel = envFiles.map((f) => path.relative(process.cwd(), f));
    console.log(`  ${C.GREEN}➜${C.RESET}  Environments: ${rel.join(', ')}`);
  }

  console.log(
    `  ${C.GREEN}➜${C.RESET}  Local:   ${C.CYAN}http://${localHost}:${port}${config.base}/${C.RESET}`,
  );

  if (networkIp) {
    console.log(
      `  ${C.GREEN}➜${C.RESET}  Network: ${C.CYAN}http://${networkIp}:${port}${config.base}/${C.RESET}`,
    );
  }

  if (config.base) {
    console.log(`  ${C.GREEN}➜${C.RESET}  Base:    ${C.CYAN}${config.base}${C.RESET}`);
  }

  console.log(
    `  ${C.DIM}${C.GREEN}➜${C.RESET}  ${C.DIM}press ${C.RESET}h + enter${C.DIM} to show help${C.RESET}`,
  );
  console.log('');
}

// ─── Port helpers ────────────────────────────────────────────────────────────

function isPortFree(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, host);
  });
}

async function findFreePort(start: number, host: string): Promise<number> {
  for (let port = start; port < start + 100; port++) {
    if (await isPortFree(port, host)) return port;
    console.log(`Port ${port} is in use, trying another one...`);
  }
  throw new Error(`No free port found in range ${start}–${start + 99}`);
}

// ─── Keyboard loop ───────────────────────────────────────────────────────────

function openInBrowser(url: string): void {
  // Arguments are passed as an array (no shell), so a base or port value can never inject a command.
  const [bin, args]: [string, string[]] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(bin, args, { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    /* no browser available */
  }
}

function startKeyboardLoop(port: number): void {
  if (!process.stdin.isTTY) return;

  const rl = readline.createInterface({ input: process.stdin });

  rl.on('line', (line: string) => {
    switch (line.trim()) {
      case 'h':
        console.log('');
        console.log('  Shortcuts');
        console.log(
          `  ${C.DIM}press ${C.RESET}o + enter${C.DIM} to open in browser${C.RESET}`,
        );
        console.log(`  ${C.DIM}press ${C.RESET}q + enter${C.DIM} to quit${C.RESET}`);
        console.log('');
        break;
      case 'o':
        openInBrowser(`http://localhost:${port}${config.base}/`);
        break;
      case 'q':
        process.exit(0);
    }
  });

  rl.on('close', () => process.exit(0));
}

// ─── Body / headers ──────────────────────────────────────────────────────────

function readBody(req: http.IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;

    const stop = (): boolean => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      return true;
    };

    const onData = (chunk: Buffer): void => {
      size += chunk.byteLength;
      if (size > config.bodySizeLimit) {
        if (stop()) {
          req.pause();
          reject(new HttpError(413, 'Request body too large'));
        }
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = (): void => {
      if (stop()) resolve(chunks.length > 0 ? Buffer.concat(chunks) : undefined);
    };

    req.on('error', (err) => {
      if (stop()) reject(err);
    });

    timer = setTimeout(() => {
      if (stop()) {
        req.pause();
        reject(new HttpError(408, 'Request body timeout'));
      }
    }, config.bodyTimeout);

    req.on('data', onData);
    req.on('end', onEnd);
  });
}

function normalizeHeaders(raw: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    out[k] = Array.isArray(v)
      ? k.toLowerCase() === 'cookie'
        ? v.join('; ')
        : v.join(', ')
      : v;
  }
  return out;
}

function firstHeaderValue(v: string | string[] | undefined): string | undefined {
  const s = Array.isArray(v) ? v[0] : v;
  return s?.split(',')[0].trim().toLowerCase() || undefined;
}

/** `proto://host` for the incoming request. Honors X-Forwarded-* only with BINI_TRUST_PROXY. */
function requestOrigin(req: http.IncomingMessage): string {
  let proto = 'http';
  let host = req.headers.host ?? 'localhost';

  if (config.trustProxy) {
    const fp = firstHeaderValue(req.headers['x-forwarded-proto']);
    if (fp === 'http' || fp === 'https') proto = fp;
    const fh = firstHeaderValue(req.headers['x-forwarded-host']);
    if (fh && allHostChars(fh)) host = fh;
  }

  return `${proto}://${host}`;
}

function allHostChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const ok =
      (c >= 48 && c <= 57) || // 0-9
      (c >= 97 && c <= 122) || // a-z
      c === 46 || // .
      c === 45 || // -
      c === 58 || // :
      c === 91 || // [
      c === 93; // ]
    if (!ok) return false;
  }
  return s.length > 0;
}

async function toWebRequest(req: http.IncomingMessage, url: string): Promise<Request> {
  const method = (req.method ?? 'GET').toUpperCase();
  const body = method !== 'GET' && method !== 'HEAD' ? await readBody(req) : undefined;
  return new Request(url, {
    method,
    headers: normalizeHeaders(req.headers),
    body: body ? new Uint8Array(body) : null,
  });
}

// ─── API loader ──────────────────────────────────────────────────────────────

let apiFetch: ApiFetch | null = null;

/** Lazily load the API bundle on the first /api request. */
let apiLoadPromise: Promise<ApiFetch | null> | null = null;
let apiLoadError: unknown = null;

async function ensureApiFetch(): Promise<ApiFetch | null> {
  if (apiFetch) return apiFetch;
  if (apiLoadPromise) return apiLoadPromise;

  // Always attempt the import so Node produces a real ERR_MODULE_NOT_FOUND
  // (path, stack, url) when dist/api/index.mjs is missing.
  const entry = config.apiEntry;
  apiLoadPromise = (async () => {
    try {
      const mod = await import(pathToFileURL(entry).href);
      if (typeof mod.fetch !== 'function') {
        throw new Error(`${path.relative(process.cwd(), entry)} does not export a fetch function`);
      }
      apiFetch = mod.fetch as ApiFetch;
      apiLoadError = null;
      return apiFetch;
    } catch (e) {
      apiLoadError = e;
      apiLoadPromise = null;
      return null;
    }
  })();
  return apiLoadPromise;
}

// ─── Response helpers ────────────────────────────────────────────────────────

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extra: Record<string, string> = {},
): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
    ...extra,
  });
  res.end(JSON.stringify(body));
}

function sendText(
  res: http.ServerResponse,
  status: number,
  text: string,
  extra: Record<string, string> = {},
): void {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'x-content-type-options': 'nosniff',
    ...extra,
  });
  res.end(text);
}

async function sendWebResponse(
  res: http.ServerResponse,
  webRes: Response,
  method: string,
): Promise<void> {
  const headers: Record<string, string | string[]> = {};
  webRes.headers.forEach((v, k) => {
    if (k.toLowerCase() !== 'set-cookie') headers[k.toLowerCase()] = v;
  });

  const cookies = (webRes.headers as any).getSetCookie?.() as string[] | undefined;
  if (cookies && cookies.length > 0) headers['set-cookie'] = cookies;

  res.writeHead(webRes.status, headers);
  if (method === 'HEAD' || !webRes.body) {
    res.end();
    return;
  }

  try {
    await pipeline(Readable.fromWeb(webRes.body as any), res);
  } catch {
    // client disconnected mid-stream
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Handler timeout')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function publicErrorMessage(e: unknown): string {
  return config.isProd
    ? 'Internal server error'
    : e instanceof Error
      ? e.message
      : String(e);
}

// ─── API handler ─────────────────────────────────────────────────────────────

async function handleApiRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();

  const fetchFn = await ensureApiFetch();
  if (!fetchFn) {
    const pathLabel = (req.url ?? '/api').split('?')[0] || '/api';
    // Match Node's style: [WARN] failed to load handler for /api: Error [ERR_MODULE_NOT_FOUND]: ...
    console.error(`\n${warnTag()} failed to load handler for ${pathLabel}:`, apiLoadError);
    return sendJson(res, 503, {
      error: 'failed to load handler',
      path: pathLabel,
      detail: apiLoadError instanceof Error ? apiLoadError.message : String(apiLoadError ?? 'API bundle not found'),
    });
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(`${requestOrigin(req)}${req.url ?? '/'}`);
  } catch {
    return sendJson(res, 400, { error: 'Bad request URL' });
  }

  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > config.bodySizeLimit) {
    return sendJson(res, 413, { error: 'Request body too large' }, { connection: 'close' });
  }

  let webReq: Request;
  try {
    webReq = await toWebRequest(req, parsedUrl.href);
  } catch (e: any) {
    if (e instanceof HttpError) {
      return sendJson(res, e.status, { error: e.message }, { connection: 'close' });
    }
    return sendJson(res, 400, { error: e?.message ?? 'Bad request' });
  }

  const ctx = {
    waitUntil(p: Promise<unknown>): void {
      p.catch(() => {});
    },
  };

  try {
    const webRes = await withTimeout(
      fetchFn(webReq, process.env as Record<string, unknown>, ctx),
      config.handlerTimeout,
    );
    await sendWebResponse(res, webRes, method);
  } catch (e) {
    console.error(
      `\n${warnTag()} failed to handle ${method} ${parsedUrl.pathname}:`,
      e,
    );
    if (!res.headersSent) sendJson(res, 500, { error: publicErrorMessage(e) });
    else res.end();
  }
}

// ─── Static serving ──────────────────────────────────────────────────────────

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.pdf': 'application/pdf',
  '.wasm': 'application/wasm',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
};

/** A missing path with one of these extensions is a missing file (404), never a page route. */
const ASSET_EXTS = new Set([
  '.js',
  '.mjs',
  '.css',
  '.map',
  '.json',
  '.txt',
  '.xml',
  '.webmanifest',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.svg',
  '.ico',
  '.webp',
  '.avif',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.pdf',
  '.wasm',
  '.mp4',
  '.webm',
  '.mp3',
]);

const COMPRESSIBLE_EXTS = new Set([
  '.html',
  '.js',
  '.mjs',
  '.css',
  '.json',
  '.svg',
  '.txt',
  '.xml',
  '.webmanifest',
  '.map',
]);

function getETag(stat: fs.Stats): string {
  return crypto
    .createHash('md5')
    .update(`${stat.size}-${stat.mtimeMs}`)
    .digest('hex')
    .slice(0, 16);
}

function isHashedAsset(relPath: string): boolean {
  const HASH_LEN = 8;
  if (!relPath.startsWith('assets/')) return false;
  const stem = path.posix.basename(relPath, path.posix.extname(relPath));
  if (stem.length <= HASH_LEN + 1) return false;
  const sep = stem[stem.length - HASH_LEN - 1];
  if (sep !== '-' && sep !== '.') return false;
  let hasDigit = false;
  for (const ch of stem.slice(-HASH_LEN)) {
    const digit = ch >= '0' && ch <= '9';
    const ok =
      digit ||
      (ch >= 'a' && ch <= 'z') ||
      (ch >= 'A' && ch <= 'Z') ||
      ch === '_' ||
      ch === '-';
    if (!ok) return false;
    if (digit) hasDigit = true;
  }
  return hasDigit;
}

function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  if (header.trim() === '*') return true;
  const strip = (t: string): string => {
    const s = t.trim();
    return s.startsWith('W/') ? s.slice(2) : s;
  };
  const mine = strip(etag);
  return header.split(',').some((t) => strip(t) === mine);
}

function pickEncoding(req: http.IncomingMessage): 'br' | 'gzip' | null {
  const header = String(req.headers['accept-encoding'] ?? '');
  const accepted = new Map<string, number>();
  for (const part of header.split(',')) {
    const [name, ...params] = part.trim().split(';');
    if (!name) continue;
    const qp = params.map((s) => s.trim()).find((s) => s.startsWith('q='));
    const q = qp ? parseFloat(qp.slice(2)) : 1;
    accepted.set(name.trim().toLowerCase(), isNaN(q) ? 1 : q);
  }
  if ((accepted.get('br') ?? 0) > 0) return 'br';
  if ((accepted.get('gzip') ?? 0) > 0) return 'gzip';
  return null;
}

async function sendFile(
  filePath: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  status = 200,
): Promise<void> {
  const ext = path.extname(filePath).toLowerCase();

  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(filePath);
  } catch {
    sendText(res, 404, 'Not found');
    return;
  }

  const rel = path.relative(config.distDir, filePath).split(path.sep).join('/');
  const compressible = config.compress && COMPRESSIBLE_EXTS.has(ext);
  const encoding = compressible && stat.size >= 1024 ? pickEncoding(req) : null;

  const etag = `"${getETag(stat)}${encoding ? `-${encoding}` : ''}"`;
  const validators: http.OutgoingHttpHeaders = {
    'Cache-Control': isHashedAsset(rel)
      ? 'public, max-age=31536000, immutable'
      : 'no-cache',
    ETag: etag,
    'X-Content-Type-Options': 'nosniff',
  };
  if (compressible) validators['Vary'] = 'Accept-Encoding';

  // A 404 page must never turn into a 304, or caches would treat the missing URL as unchanged.
  if (status === 200 && etagMatches(req.headers['if-none-match'] as string | undefined, etag)) {
    res.writeHead(304, validators);
    res.end();
    return;
  }

  const headers: http.OutgoingHttpHeaders = {
    ...validators,
    'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
  };
  if (encoding) headers['Content-Encoding'] = encoding;
  else headers['Content-Length'] = stat.size;

  res.writeHead(status, headers);

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const source = createReadStream(filePath);
  try {
    if (encoding === 'br') {
      await pipeline(
        source,
        zlib.createBrotliCompress({
          params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
        }),
        res,
      );
    } else if (encoding === 'gzip') {
      await pipeline(source, zlib.createGzip(), res);
    } else {
      await pipeline(source, res);
    }
  } catch {
    /* client disconnected */
  }
}

async function trySendFile(
  filePath: string,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  status = 200,
): Promise<boolean> {
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) return false;
    await sendFile(filePath, req, res, status);
    return true;
  } catch {
    return false;
  }
}

async function serveStatic(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  next: () => void,
): Promise<void> {
  const rawPath = getRawPath(req.url ?? '/');

  const stripped = stripBase(rawPath);
  if (stripped === null) return next();

  let pathname: string;
  try {
    pathname = decodeURIComponent(stripped);
  } catch {
    return sendText(res, 400, 'Bad request');
  }

  const abs = resolveInDist(pathname);
  if (abs === null) return sendText(res, 400, 'Bad request');

  if (isDenied(pathname)) return sendText(res, 404, 'Not found');

  const ext = path.extname(pathname).toLowerCase();

  // 1. A real file, or a directory with a prerendered index.html.
  let stat: fs.Stats | null = null;
  try {
    stat = await fs.promises.stat(abs);
  } catch {
    /* not found */
  }

  if (stat?.isFile()) {
    if (await trySendFile(abs, req, res)) return;
  } else if (stat?.isDirectory()) {
    if (await trySendFile(path.join(abs, 'index.html'), req, res)) return;
  }

  // 2. The prerendered page's file twin: /about -> about.html (bini-ssg writes both forms).
  if (!ext && pathname !== '/' && (await trySendFile(`${abs.replace(/[\\/]+$/, '')}.html`, req, res))) return;

  // A missing path with an asset extension is a missing file, not a page. Other dotted routes such as
  // /blog/v1.2 are page routes and continue below.
  if (ASSET_EXTS.has(ext)) return sendText(res, 404, 'Not found');

  // 3. Any other page URL: the SPA shell with a 200, like a standard host's catch-all rule.
  //    The client router renders the matching route or its not-found page.
  if (await trySendFile(path.join(config.distDir, '200.html'), req, res)) return;

  // 4. No 200.html: the build's 404 page.
  if (await trySendFile(path.join(config.distDir, '404.html'), req, res, 404)) return;

  // 5. Plain SPA build (no bini-ssg): index.html handles every page URL.
  if (await trySendFile(path.join(config.distDir, 'index.html'), req, res)) return;

  return sendText(res, 404, 'Not found');
}

// ─── Gateway ─────────────────────────────────────────────────────────────────

async function gateway(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  next: () => void,
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  const rawPath = getRawPath(req.url ?? '/');

  if (toApiPath(rawPath) !== null) return handleApiRequest(req, res);

  if (method !== 'GET' && method !== 'HEAD') {
    return sendText(res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
  }

  if (rawPath === '/__health' || stripBase(rawPath) === '/__health') {
    return sendText(res, 200, 'ok', { 'Cache-Control': 'no-store' });
  }

  if (!rawPath.startsWith('/')) return sendText(res, 400, 'Bad request');

  next();
}

// ─── Composer ────────────────────────────────────────────────────────────────

function compose(middlewares: Middleware[]) {
  return async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    let idx = 0;
    const next = async (): Promise<void> => {
      if (idx >= middlewares.length) return;
      const fn = middlewares[idx++];
      try {
        await fn(req, res, next);
      } catch (e: any) {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: publicErrorMessage(e) }));
        }
      }
    };
    await next();
  };
}

// ─── Start ───────────────────────────────────────────────────────────────────

export async function start(): Promise<void> {
  loadEnvFiles(process.cwd(), process.env.NODE_ENV ?? 'production');
  refreshConfig();

  if (config.legacyBase) {
    console.warn(
      `\n${warnTag()} reading base from the unprefixed BASE variable. Other tools set it too; use BINI_BASE instead.`,
    );
  }

  if (!fs.existsSync(config.distDir)) {
    console.error(
      `\n  ${C.RED}✗${C.RESET}  dist/ not found at ${config.distDir}.\n      Run ${C.CYAN}npm run build${C.RESET} first.\n`,
    );
    process.exit(1);
  }

  let port: number;
  if (config.portExplicit) {
    port = config.defaultPort;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      console.error(`\n  ${C.RED}✗${C.RESET}  invalid port: ${getEnvVar('PORT')}\n`);
      process.exit(1);
    }
  } else {
    port = await findFreePort(config.defaultPort, config.host);
  }

  const handler = compose([
    gateway,
    serveStatic,
    (_req, res) => sendText(res, 404, 'Not found'),
  ]);

  const server = http.createServer((req, res) => {
    handler(req, res).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500);
        res.end('Internal Server Error');
      }
    });
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.maxHeadersCount = 2000;

  server.once('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(
        `\n  ${C.RED}✗${C.RESET}  port ${port} is already in use on ${config.host}.\n`,
      );
    } else {
      console.error(`\n  ${C.RED}✗${C.RESET}  server error:`, err);
    }
    process.exit(1);
  });

  startKeyboardLoop(port);

  server.listen(port, config.host, () => printBanner(port));

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) process.exit(1);
    shuttingDown = true;

    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setInterval(() => server.closeIdleConnections(), 1_000).unref();

    setTimeout(() => {
      server.closeAllConnections();
      setTimeout(() => process.exit(1), 1_000).unref();
    }, 10_000).unref();
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  process.on('unhandledRejection', (reason) => {
    console.error(`\n${warnTag()} unhandledRejection:`, reason);
    process.exit(1);
  });
  process.on('uncaughtException', (err) => {
    console.error(`\n${warnTag()} uncaughtException:`, err);
    process.exit(1);
  });
}