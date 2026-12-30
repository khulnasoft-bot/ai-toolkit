import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { CONSOLE_PAGE } from './page';

export interface ConsoleServerOptions {
  /** Base URL of the platform API (default http://127.0.0.1:8787). */
  apiUrl?: string;
  /** Bearer token forwarded to the API; the browser never sees it. */
  token?: string;
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
]);

function send(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
  res.end(body);
}

async function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

/**
 * Forwards a request to the platform API and streams the response back —
 * including `text/event-stream` bodies (task event streams pass through
 * unbuffered).
 */
async function proxy(
  req: IncomingMessage,
  res: ServerResponse,
  apiUrl: string,
  token: string | undefined,
): Promise<void> {
  const target = new URL(req.url ?? '/', 'http://localhost');
  const upstream = `${apiUrl}${target.pathname}${target.search}`;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const key = k.toLowerCase();
    if (HOP_BY_HOP.has(key) || key === 'host' || key === 'authorization') {
      continue;
    }
    if (typeof v === 'string') headers[key] = v;
  }
  if (token) headers.authorization = `Bearer ${token}`;

  const body =
    req.method === 'GET' || req.method === 'HEAD'
      ? undefined
      : await readBody(req);

  const upstreamRes = await fetch(upstream, {
    method: req.method,
    headers,
    body,
    // @ts-expect-error Node fetch supports duplex for streamed bodies
    duplex: body ? 'half' : undefined,
  });

  const outHeaders: Record<string, string> = {};
  upstreamRes.headers.forEach((value, key) => {
    if (!HOP_BY_HOP.has(key.toLowerCase())) outHeaders[key] = value;
  });
  res.writeHead(upstreamRes.status, outHeaders);
  if (!upstreamRes.body) {
    res.end();
    return;
  }
  const reader = upstreamRes.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
    }
  } finally {
    res.end();
  }
}

/**
 * Developer workbench console (roadmap Phase 6): serves the single-page UI
 * and proxies `/v1/*` + `/healthz` to the platform API so the browser needs
 * no CORS setup and the API token stays server-side.
 */
export function createConsoleServer(
  options: ConsoleServerOptions = {},
): Server {
  const apiUrl = (options.apiUrl ?? 'http://127.0.0.1:8787').replace(/\/$/, '');
  const token = options.token;

  return createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
      return send(res, 200, CONSOLE_PAGE);
    }
    if (path === '/v1' || path.startsWith('/v1/') || path === '/healthz') {
      return void proxy(req, res, apiUrl, token).catch(() => {
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'application/json' });
        }
        res.end(
          JSON.stringify({
            error: { code: 'bad_gateway', message: 'API unreachable' },
          }),
        );
      });
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        error: { code: 'not_found', message: 'unknown route' },
      }),
    );
  });
}

export async function main(): Promise<void> {
  const port = Number(
    process.env.AITK_CONSOLE_PORT ?? process.env.PORT ?? 8080,
  );
  const server = createConsoleServer({
    apiUrl: process.env.AITK_API_URL,
    token: process.env.AITK_API_TOKEN,
  });
  server.listen(port, () => {
    // eslint-disable-next-line no-console
    console.log(`aitk console listening on http://localhost:${port}`);
  });
}
