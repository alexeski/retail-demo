import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom'
import { signedOutHere, SignInFailed, THOUGHTSPOT_SIGN_IN_URL, useAuth, type SignInError } from '../auth'
import { Brand } from '../components/Brand'
import './Login.css'

type Mode = 'office' | 'register'

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '⌫']

const SIGN_IN_ERRORS: Record<SignInError, string> = {
  'no-cluster-session':
    'No analytics session found. Sign in on ThoughtSpot in the other tab, then come back. Already signed in there? Allow third-party cookies for this site in Chrome.',
  'cluster-unreachable':
    'Could not reach your analytics workspace from this page. It may be waking up, or this site is missing from its CORS allowlist.',
  'wrong-org': 'Your ThoughtSpot tab is in another org. Switch it to the demo’s org with the org menu at the top of ThoughtSpot, then come back.',
  'cluster-idle': 'Your analytics workspace is waking up after a period of inactivity. This takes a few minutes, try again shortly.',
  unavailable: 'Could not reach the sign-in service. Check your connection and try again.',
}

function errorText(err: unknown): string {
  if (!(err instanceof SignInFailed)) return SIGN_IN_ERRORS.unavailable
  if (err.code === 'wrong-org' && err.orgs?.current) {
    const wanted = err.orgs.wanted === 0 ? 'Primary' : `org ${err.orgs.wanted}`
    return `Your ThoughtSpot tab is in the “${err.orgs.current}” org. Switch it to ${wanted} with the org menu at the top of ThoughtSpot, then come back.`
  }
  return SIGN_IN_ERRORS[err.code]
}

/**
 * Sign-in without trusted authentication: the person signs in on the ThoughtSpot
 * cluster in another tab, and Storeloom picks up that session (src/auth.tsx). It
 * checks on its own when the page opens and each time the tab comes back into
 * view, so coming back from the ThoughtSpot tab is usually enough. Both modes sign
 * in as the cluster's user; the store code and PIN are for show.
 */
export function Login() {
  const { user, signIn } = useAuth()
  const navigate = useNavigate()
  const from = (useLocation().state as { from?: string } | null)?.from ?? '/home'

  const [mode, setMode] = useState<Mode>('office')
  const [keep, setKeep] = useState(true)
  const [store, setStore] = useState('')
  const [pin, setPin] = useState('')
  const [error, setError] = useState<{ text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [opened, setOpened] = useState(false)
  const office = mode === 'office'
  const trying = useRef(false)

  const attempt = useCallback(
    async (quiet: boolean) => {
      if (trying.current) return
      trying.current = true
      if (!quiet) setBusy(true)
      try {
        await signIn({ keep })
        navigate(from, { replace: true })
      } catch (err) {
        const code = err instanceof SignInFailed ? err.code : 'unavailable'
        // A quiet check (page open, tab back in view) finding no session is expected until the person has signed in.
        if (!quiet || opened || code !== 'no-cluster-session') setError({ text: errorText(err) })
      } finally {
        trying.current = false
        setBusy(false)
      }
    },
    [signIn, keep, navigate, from, opened],
  )

  // Already signed in on the cluster: go straight in (unless the person just signed out here).
  useEffect(() => {
    if (!signedOutHere()) void attempt(true)
    // Once, on arrival.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Back from the ThoughtSpot tab (signed in, or switched org): check again.
  useEffect(() => {
    const onBack = () => {
      if (document.visibilityState === 'visible') void attempt(true)
    }
    window.addEventListener('focus', onBack)
    document.addEventListener('visibilitychange', onBack)
    return () => {
      window.removeEventListener('focus', onBack)
      document.removeEventListener('visibilitychange', onBack)
    }
  }, [attempt])

  if (user) return <Navigate to={from} replace />

  const press = (k: string) => {
    setError(null)
    setPin((p) => (k === '⌫' ? p.slice(0, -1) : k === 'C' ? '' : p.length < 4 ? p + k : p))
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!office && (!store.trim() || pin.length < 4)) {
      setError({ text: 'Enter a store code and 4-digit PIN.' })
      return
    }
    setError(null)
    void attempt(false)
  }

  const signInLink = (
    <a
      className="login-ts-link"
      href={THOUGHTSPOT_SIGN_IN_URL}
      target="storeloom-thoughtspot"
      rel="noopener"
      onClick={() => (setOpened(true), setError(null))}
    >
      <span>
        <span className="login-step">1</span> Sign in on ThoughtSpot
      </span>
      <span aria-hidden>↗</span>
    </a>
  )

  return (
    <div className="login">
      <header className="site-header">
        <Brand to="/" large />
        <Link to="/" className="mono-link">
          ← Back to site
        </Link>
      </header>

      <main className="login-main">
        <div className="login-intro">
          <span className="eyebrow">
            <span className="tag">Sign in</span>
            <span>Back office &amp; registers</span>
          </span>
          <h1 className="display login-h1">
            Open the <span className="highlight">doors.</span>
          </h1>
          <p className="login-lede">Sign in to manage every location, or clock a register in with your store code and PIN.</p>
        </div>

        <div className="login-card-wrap">
          <form onSubmit={submit} className="login-card" noValidate>
            <div className="login-modes">
              <button type="button" className={office ? 'is-active' : ''} onClick={() => (setMode('office'), setError(null))}>
                Back office
              </button>
              <button type="button" className={!office ? 'is-active' : ''} onClick={() => (setMode('register'), setError(null))}>
                Register
              </button>
            </div>

            <div className="login-body">
              {office ? (
                <>
                  <p className="login-how">
                    Your analytics workspace signs you in. Open it in a new tab, sign in there, then come back to this tab.
                  </p>
                  {signInLink}
                  <label className="keep">
                    <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} />
                    <span className="keep-box" aria-hidden />
                    <span>Keep me signed in on this device</span>
                  </label>
                </>
              ) : (
                <>
                  <label className="field">
                    Store code
                    <input className="store-code" value={store} onChange={(e) => setStore(e.target.value)} placeholder="#014" />
                  </label>
                  <div className="field">
                    <span>Associate PIN</span>
                    <div className="pin-dots" aria-label={`${pin.length} of 4 digits entered`}>
                      {[0, 1, 2, 3].map((i) => (
                        <span key={i} className={i < pin.length ? 'is-filled' : ''} />
                      ))}
                    </div>
                    <div className="pin-pad">
                      {KEYS.map((k) => (
                        <button key={k} type="button" onClick={() => press(k)} aria-label={k === '⌫' ? 'Delete' : k === 'C' ? 'Clear' : k}>
                          {k}
                        </button>
                      ))}
                    </div>
                  </div>
                </>
              )}

              {!office && signInLink}

              <button type="submit" className="login-submit" disabled={busy}>
                <span>
                  <span className="login-step">2</span> {busy ? 'Signing in…' : office ? 'Continue' : 'Open register'}
                </span>
                <span>→</span>
              </button>

              {error && (
                <div className="login-error" role="alert">
                  {error.text}
                </div>
              )}
            </div>

            <div className="login-foot">
              <span>194 / 194 stores online</span>
              <Link to="/#demo">New to Storeloom?</Link>
            </div>

            <div className="login-badge">{office ? 'Secure sign-in' : 'Till mode'}</div>
          </form>
        </div>
      </main>

      <footer className="site-footer">
        <span>© 2026 Storeloom · Demo brand</span>
        <div>
          <span>Status</span>
          <span>Privacy</span>
          <span>Help</span>
        </div>
      </footer>
    </div>
  )
}
