import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import { Navigate, useLocation } from 'react-router-dom'
import { actionTracker } from './actionTracker'
import { SIGNED_OUT_EVENT } from './tsApi'
import { THOUGHTSPOT_HOST } from './thoughtspot'
import { forgetMcpSession } from './tsMcp'

// Sign-in without trusted authentication (this branch, manual-signin): the person
// signs in to the ThoughtSpot cluster themselves, in another tab, then types that
// account's username on Storeloom's login page (any password). The browser then
// asks the cluster for a bearer token from that session (a cross-site request with
// the cluster's cookies, so Chrome must allow third-party cookies for it) and hands
// it to Storeloom's server (server/api.ts) with the username, which checks both and keeps it in an
// httpOnly cookie. From there everything works as with trusted authentication.

export type StoreloomUser = { name: string; displayName: string; email?: string }

export type SignInError =
  | 'username-required'
  /** The username typed isn't the account signed in to ThoughtSpot in this browser. */
  | 'username-mismatch'
  /** The cluster answered, but this browser has no session there (or its cookies weren't sent). */
  | 'no-cluster-session'
  /** The request to the cluster failed outright: CORS, network, or the cluster's idle page. */
  | 'cluster-unreachable'
  /** The ThoughtSpot session is in another org than the demo's (the person switches it in ThoughtSpot). */
  | 'wrong-org'
  | 'cluster-idle'
  | 'unavailable'

export class SignInFailed extends Error {
  code: SignInError
  /** For wrong-org: the org the ThoughtSpot session is in, and the one the demo needs. */
  orgs?: { current?: string; wanted?: number }
  /** For username-mismatch: who this browser is signed in to ThoughtSpot as. */
  signedInAs?: string

  constructor(code: SignInError, details: { orgs?: SignInFailed['orgs']; signedInAs?: string } = {}) {
    super(code)
    this.code = code
    this.orgs = details.orgs
    this.signedInAs = details.signedInAs
  }
}

/** The ThoughtSpot sign-in page, for the "sign in on ThoughtSpot" tab. */
export const THOUGHTSPOT_SIGN_IN_URL = `${THOUGHTSPOT_HOST}/`

/** A bearer token from this browser's ThoughtSpot session (the cluster must list this origin in its CORS allowlist). */
async function clusterSessionToken(): Promise<{ token: string; expiresAt: number }> {
  let res: Response
  try {
    res = await fetch(`${THOUGHTSPOT_HOST}/api/rest/2.0/auth/session/token`, {
      credentials: 'include',
      headers: { Accept: 'application/json', 'X-Requested-By': 'ThoughtSpot' },
    })
  } catch {
    throw new SignInFailed('cluster-unreachable')
  }
  if (res.status === 401 || res.status === 403) throw new SignInFailed('no-cluster-session')
  if (!res.ok) throw new SignInFailed('unavailable')
  if (!res.headers.get('content-type')?.includes('json')) {
    const text = await res.text().catch(() => '')
    throw new SignInFailed(/idle screen|back up momentarily/i.test(text) ? 'cluster-idle' : 'unavailable')
  }
  const body = (await res.json()) as { token: string; expiration_time_in_millis: number }
  return { token: body.token, expiresAt: body.expiration_time_in_millis }
}

async function postJson(path: string, body?: unknown) {
  return fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

type AuthContextValue = {
  user: StoreloomUser | null
  /** False until the first session check has answered. */
  ready: boolean
  /** Signs in as the account signed in to ThoughtSpot in this browser, which `username` must name. */
  signIn: (params: { username: string; keep: boolean }) => Promise<StoreloomUser>
  signOut: () => Promise<void>
}

const AuthContext = createContext<AuthContextValue | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<StoreloomUser | null>(null)
  const [ready, setReady] = useState(false)

  // Resume an existing session (the cookie survives reloads).
  useEffect(() => {
    let cancelled = false
    fetch('/api/session', { headers: { Accept: 'application/json' } })
      .then(async (res) => (res.ok ? ((await res.json()) as { user: StoreloomUser }).user : null))
      .catch(() => null)
      .then((u) => {
        if (cancelled) return
        setUser(u)
        setReady(true)
      })
    return () => {
      cancelled = true
    }
  }, [])

  // The server reports an expired or revoked token on any ThoughtSpot call.
  useEffect(() => {
    const onSignedOut = () => setUser(null)
    window.addEventListener(SIGNED_OUT_EVENT, onSignedOut)
    return () => window.removeEventListener(SIGNED_OUT_EVENT, onSignedOut)
  }, [])

  const signIn = useCallback<AuthContextValue['signIn']>(async ({ username, keep }) => {
    const { token, expiresAt } = await clusterSessionToken()
    let res: Response
    try {
      res = await postJson('/api/login', { token, expiresAt, keep, username: username.trim() })
    } catch {
      throw new SignInFailed('unavailable')
    }
    const body = (await res.json().catch(() => ({}))) as {
      user?: StoreloomUser
      error?: SignInError
      orgId?: number
      currentOrg?: string
      signedInAs?: string
    }
    if (!res.ok || !body.user) {
      throw new SignInFailed(body.error ?? 'unavailable', {
        orgs: { current: body.currentOrg, wanted: body.orgId },
        signedInAs: body.signedInAs,
      })
    }
    // Tracked actions last one signed-in session: each sign-in starts a fresh demo.
    actionTracker.reset()
    forgetMcpSession()
    setUser(body.user)
    return body.user
  }, [])

  const signOut = useCallback(async () => {
    await postJson('/api/logout').catch(() => {})
    actionTracker.reset()
    forgetMcpSession()
    setUser(null)
  }, [])

  return <AuthContext.Provider value={{ user, ready, signIn, signOut }}>{children}</AuthContext.Provider>
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>')
  return ctx
}

export function RequireAuth({ children }: { children: ReactNode }) {
  const { user, ready } = useAuth()
  const location = useLocation()
  if (!ready) return null
  if (!user) return <Navigate to="/login" replace state={{ from: location.pathname }} />
  return <>{children}</>
}

export const initials = (name: string) =>
  name
    .split(/[\s@._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]!.toUpperCase())
    .join('')

// Display names can be login-style ("first.last"), so split on separators too.
export const firstName = (user: StoreloomUser) => {
  const first = (user.displayName || user.name).split(/[\s@._-]+/).find(Boolean) ?? user.name
  return first[0]!.toUpperCase() + first.slice(1)
}
