import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import express, { type Request, type Response } from 'express'
import { config } from './config.ts'
import { clearSession, readSession, writeSession } from './session.ts'
import { adminToken, demoTokenFor, startSpotterDemoSweep } from './spotterDemo.ts'
import { ClusterIdleError, revokeToken, sessionUser, ThoughtSpotError, TOKEN_TTL_SECONDS } from './thoughtspot.ts'

/**
 * ThoughtSpot REST calls the browser may make through /api/ts, with the
 * signed-in user's token added here. Anything else is refused.
 */
const PROXY_ALLOWLIST: { method: string; path: RegExp }[] = [
  { method: 'POST', path: /^\/searchdata$/ },
  { method: 'GET', path: /^\/auth\/session\/user$/ },
  { method: 'POST', path: /^\/ai\/agent\/conversation\/create$/ },
  { method: 'POST', path: /^\/ai\/agent\/conversation\/[\w-]+\/send\/stream$/ },
  { method: 'POST', path: /^\/ai\/agent\/conversation\/[\w-]+\/stop-response$/ },
  // Shuttle's history: conversations saved in ThoughtSpot (src/shuttleHistory.ts).
  { method: 'GET', path: /^\/ai\/agent\/conversations$/ },
  { method: 'GET', path: /^\/ai\/agent\/conversations\/[\w-]+\/messages$/ },
  { method: 'GET', path: /^\/ai\/agent\/conversations\/[\w-]+\/answers\/[\w-]+\/details$/ },
  { method: 'DELETE', path: /^\/ai\/agent\/conversations\/[\w-]+\/delete$/ },
  // Dashboard Lab (src/dashboards.ts): list, delete, and edit dashboards through their TML.
  { method: 'POST', path: /^\/metadata\/search$/ },
  { method: 'POST', path: /^\/metadata\/delete$/ },
  { method: 'POST', path: /^\/metadata\/tml\/export$/ },
  { method: 'POST', path: /^\/metadata\/tml\/import$/ },
  // Spotter usage pools (src/spotterUsage.ts): a user's own standing, and the admin calls that provision them.
  { method: 'GET', path: /^\/ai\/usage-data\/user$/ },
  { method: 'POST', path: /^\/ai\/usage-data\/(search|update|delete)$/ },
]

/** The usage-data calls that need cluster-level ADMINISTRATION. */
const USAGE_ADMIN_PATH = /^\/ai\/usage-data\/(search|update|delete)$/

/**
 * Token for the usage-data admin calls. A real product runs these from its
 * backend with an admin's token, never from the browser: THOUGHTSPOT_ADMIN_USERNAME
 * (with THOUGHTSPOT_ADMIN_PASSWORD) does that here. Without it the signed-in user's own token is used (which works
 * when that user is a cluster administrator).
 */
async function usageAdminToken(sessionToken: string): Promise<string> {
  return (await adminToken().catch(() => undefined)) ?? sessionToken
}

/** Request marker (header, or ?as=) for the Spotter usage limits demo page: it runs as the person's own throwaway test user (server/spotterDemo.ts), not the signed-in one. */
const DEMO_PERSONA = 'spotter-demo'

/** ThoughtSpot's Spotter MCP Server, for Dashboard Lab's ShuttleViz (src/tsMcp.ts). */
const MCP_URL = 'https://agent.thoughtspot.app/token/mcp'
/** Request headers passed through to the MCP server; it answers with mcp-session-id. */
const MCP_REQUEST_HEADERS = ['accept', 'content-type', 'mcp-session-id', 'mcp-protocol-version']

const noStore = (res: Response) => res.set('Cache-Control', 'no-store')

/**
 * Streams an upstream body to the browser. When the browser stops reading early
 * (Spotter's Stop, or the MCP client once it has its reply), the upstream request
 * is aborted and the stream errors: expected, so it must not take the server down.
 */
async function relay(body: ReadableStream<Uint8Array>, res: Response, signal: AbortSignal) {
  try {
    await pipeline(Readable.fromWeb(body as import('node:stream/web').ReadableStream), res)
  } catch (err) {
    if (!signal.aborted) console.error('ThoughtSpot response stream failed', err)
  }
}

/**
 * Storeloom's API, mounted at /api (by server/index.ts in production and by the
 * Vite dev server in development):
 * - POST /login, POST /logout, GET /session: sign-in with a token the cluster issued from the
 *   person's own ThoughtSpot browser session (no trusted authentication on this branch);
 * - GET /thoughtspot/token: the token for the SDK's cookieless embeds;
 * - /ts/*: ThoughtSpot REST v2 (Search Data, Spotter, Dashboard Lab) as the signed-in user;
 * - POST /ts-mcp: ThoughtSpot's Spotter MCP Server (Dashboard Lab's ShuttleViz).
 */
export function createApi() {
  startSpotterDemoSweep()
  const api = express()
  api.disable('x-powered-by')
  // Behind Coolify's proxy: req.secure reflects the browser's HTTPS.
  api.set('trust proxy', true)
  // A dashboard's TML (Dashboard Lab's edits) can run to a few hundred kB.
  api.use(express.json({ limit: '4mb' }))

  // The browser signs in to ThoughtSpot itself (in another tab), then asks the cluster for a
  // bearer token from that session (GET /auth/session/token, with its cookies) and hands it
  // over here. It is checked with the cluster and kept like a minted one: from then on the
  // embeds, the REST proxy and the MCP proxy work exactly as with trusted authentication.
  api.post('/login', async (req: Request, res: Response) => {
    noStore(res)
    const { token, expiresAt, keep } = (req.body ?? {}) as { token?: string; expiresAt?: number; keep?: boolean }
    if (!token || typeof token !== 'string') return res.status(400).json({ error: 'token-required' })
    try {
      const user = await sessionUser(token)
      // The token belongs to the org the person's ThoughtSpot tab is in; the demo's content lives in one org
      // (THOUGHTSPOT_ORG_ID). The browser switches its session and asks again (src/auth.tsx).
      const wanted = config().orgId
      if (wanted !== undefined && user.org && user.org.id !== wanted) {
        return res.status(409).json({ error: 'wrong-org', orgId: wanted, currentOrg: user.org.name })
      }
      // The cluster says when the token ends (24 hours); never keep it longer than that.
      const latest = Date.now() + TOKEN_TTL_SECONDS * 1000
      const ends = typeof expiresAt === 'number' && expiresAt > Date.now() ? Math.min(expiresAt, latest) : latest
      writeSession(req, res, { token, username: user.name, expiresAt: ends }, keep !== false)
      res.json({ user })
    } catch (err) {
      if (err instanceof ClusterIdleError) {
        console.warn('Sign-in deferred: the ThoughtSpot cluster is idle and resuming')
        return res.status(503).json({ error: 'cluster-idle' })
      }
      if (err instanceof ThoughtSpotError && err.status < 500) {
        console.warn(`Sign-in refused: the cluster did not accept the session token (${err.status}): ${err.message}`)
        return res.status(401).json({ error: 'no-cluster-session' })
      }
      console.error('Sign-in failed', err)
      res.status(502).json({ error: 'unavailable' })
    }
  })

  api.post('/logout', async (req: Request, res: Response) => {
    const session = readSession(req)
    clearSession(req, res)
    if (session) await revokeToken(session.token)
    res.status(204).end()
  })

  api.get('/session', async (req: Request, res: Response) => {
    noStore(res)
    const session = readSession(req)
    if (!session) return res.status(401).json({ error: 'signed-out' })
    try {
      res.json({ user: await sessionUser(session.token), expiresAt: session.expiresAt })
    } catch (err) {
      if (err instanceof ThoughtSpotError && (err.status === 401 || err.status === 403)) {
        clearSession(req, res)
        return res.status(401).json({ error: 'signed-out' })
      }
      if (err instanceof ClusterIdleError) return res.status(503).json({ error: 'cluster-idle' })
      console.error('Session check failed', err)
      res.status(502).json({ error: 'unavailable' })
    }
  })

  // The Visual Embed SDK's getAuthToken (cookieless trusted auth).
  api.get('/thoughtspot/token', async (req: Request, res: Response) => {
    noStore(res)
    const session = readSession(req)
    if (!session) return res.status(401).json({ error: 'signed-out' })
    if (req.query.as === DEMO_PERSONA) {
      try {
        const t = await demoTokenFor(session)
        return res.json({ token: t.token, expiresAt: t.expiresAt })
      } catch (err) {
        console.error('Spotter demo user token failed', err)
        return res.status(502).json({ error: 'demo-user-unavailable' })
      }
    }
    res.json({ token: session.token, expiresAt: session.expiresAt })
  })

  // ThoughtSpot's Spotter MCP Server sends no CORS headers, so the browser reaches
  // it through here. Each request is signed with the signed-in user's token; the
  // MCP server keeps a conversation's state under that token, which lasts the session.
  api.post('/ts-mcp', async (req: Request, res: Response) => {
    const session = readSession(req)
    if (!session) return res.status(401).json({ error: 'signed-out' })

    const upstreamAbort = new AbortController()
    res.on('close', () => upstreamAbort.abort())

    const headers: Record<string, string> = { Authorization: `Bearer ${session.token}`, 'x-ts-host': config().host }
    for (const name of MCP_REQUEST_HEADERS) {
      const value = req.get(name)
      if (value) headers[name] = value
    }
    const query = req.originalUrl.split('?')[1]
    try {
      const upstream = await fetch(`${MCP_URL}${query ? `?${query}` : ''}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(req.body ?? {}),
        signal: upstreamAbort.signal,
      })
      res.status(upstream.status)
      for (const name of ['content-type', 'mcp-session-id']) {
        const value = upstream.headers.get(name)
        if (value) res.set(name, value)
      }
      if (upstream.headers.get('content-type')?.includes('text/event-stream')) {
        res.set({ 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' })
        res.flushHeaders()
      }
      if (!upstream.body) return res.end()
      await relay(upstream.body, res, upstreamAbort.signal)
    } catch (err) {
      if (upstreamAbort.signal.aborted) return
      console.error('ThoughtSpot MCP request failed', err)
      if (!res.headersSent) res.status(502).json({ error: 'unavailable' })
      else res.end()
    }
  })

  api.use('/ts', async (req: Request, res: Response) => {
    const session = readSession(req)
    if (!session) return res.status(401).json({ error: 'signed-out' })
    if (!PROXY_ALLOWLIST.some((r) => r.method === req.method && r.path.test(req.path))) {
      return res.status(404).json({ error: 'not-allowed' })
    }

    // Stop the upstream request (e.g. a Spotter stream) if the browser goes away.
    const upstreamAbort = new AbortController()
    res.on('close', () => upstreamAbort.abort())

    try {
      const asDemo = req.get('x-storeloom-as') === DEMO_PERSONA
      const token = USAGE_ADMIN_PATH.test(req.path)
        ? await usageAdminToken(session.token)
        : asDemo
          ? (await demoTokenFor(session)).token
          : session.token
      // req.url: the path with its query string (e.g. ?limit=50).
      const upstream = await fetch(`${config().host}/api/rest/2.0${req.url}`, {
        method: req.method,
        headers: {
          'Content-Type': 'application/json',
          Accept: req.get('accept') ?? 'application/json',
          'X-Requested-By': 'ThoughtSpot',
          Authorization: `Bearer ${token}`,
        },
        body: req.method === 'GET' || req.method === 'DELETE' ? undefined : JSON.stringify(req.body ?? {}),
        signal: upstreamAbort.signal,
      })
      res.status(upstream.status)
      const type = upstream.headers.get('content-type')
      if (type) res.set('Content-Type', type)
      if (type?.includes('text/event-stream')) {
        // Let each event through as it arrives.
        res.set({ 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' })
        res.flushHeaders()
      }
      if (!upstream.body) return res.end()
      await relay(upstream.body, res, upstreamAbort.signal)
    } catch (err) {
      if (upstreamAbort.signal.aborted) return
      console.error(`ThoughtSpot ${req.method} ${req.path} failed`, err)
      if (!res.headersSent) res.status(502).json({ error: 'unavailable' })
      else res.end()
    }
  })

  return api
}
