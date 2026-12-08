import { useState, type FormEvent, type ReactNode } from 'react'
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom'
import { SignInFailed, THOUGHTSPOT_SIGN_IN_URL, useAuth, type SignInError } from '../auth'
import { Brand } from '../components/Brand'
import './Login.css'

const openThoughtSpot = (
  <a href={THOUGHTSPOT_SIGN_IN_URL} target="storeloom-thoughtspot" rel="noopener">
    Open ThoughtSpot
  </a>
)

const SIGN_IN_ERRORS: Record<SignInError, ReactNode> = {
  'username-required': 'Enter your username.',
  'username-mismatch': 'That username doesn’t match the account signed in to ThoughtSpot in this browser.',
  'no-cluster-session': (
    <>
      Sign in to ThoughtSpot in another tab first ({openThoughtSpot}), then sign in here with the same username. Already
      signed in there? Allow third-party cookies for this site in Chrome.
    </>
  ),
  'cluster-unreachable':
    'Could not reach your analytics workspace from this page. It may be waking up, or this site is missing from its CORS allowlist.',
  'wrong-org': 'Your ThoughtSpot tab is in another org. Switch it to the demo’s org with the org menu at the top of ThoughtSpot, then try again.',
  'cluster-idle': 'Your analytics workspace is waking up after a period of inactivity. This takes a few minutes, try again shortly.',
  unavailable: 'Could not reach the sign-in service. Check your connection and try again.',
}

function errorText(err: unknown): ReactNode {
  if (!(err instanceof SignInFailed)) return SIGN_IN_ERRORS.unavailable
  if (err.code === 'wrong-org' && err.orgs?.current) {
    const wanted = err.orgs.wanted === 0 ? 'Primary' : `org ${err.orgs.wanted}`
    return `Your ThoughtSpot tab is in the “${err.orgs.current}” org. Switch it to ${wanted} with the org menu at the top of ThoughtSpot, then try again.`
  }
  if (err.code === 'username-mismatch' && err.signedInAs) {
    return `That username doesn’t match ThoughtSpot: this browser is signed in there as ${err.signedInAs}. Use that username.`
  }
  return SIGN_IN_ERRORS[err.code]
}

/**
 * Sign-in without trusted authentication (branch manual-signin). It looks like
 * main's, but the person must already be signed in to the ThoughtSpot cluster in
 * another tab of this browser: the username typed here has to be that account's
 * (src/auth.tsx, checked by the server). The password is not checked or sent.
 */
export function Login() {
  const { user, signIn } = useAuth()
  const navigate = useNavigate()
  const from = (useLocation().state as { from?: string } | null)?.from ?? '/home'

  const [username, setUsername] = useState('')
  const [showPw, setShowPw] = useState(false)
  const [keep, setKeep] = useState(true)
  const [error, setError] = useState<{ text: ReactNode } | null>(null)
  const [busy, setBusy] = useState(false)

  if (user) return <Navigate to={from} replace />

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (!username.trim()) {
      setError({ text: SIGN_IN_ERRORS['username-required'] })
      return
    }
    setBusy(true)
    setError(null)
    try {
      await signIn({ username, keep })
      navigate(from, { replace: true })
    } catch (err) {
      setError({ text: errorText(err) })
    } finally {
      setBusy(false)
    }
  }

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
            <span>Back office</span>
          </span>
          <h1 className="display login-h1">
            Open the <span className="highlight">doors.</span>
          </h1>
          <p className="login-lede">Sign in to manage every location.</p>
        </div>

        <div className="login-card-wrap">
          <form onSubmit={submit} className="login-card" noValidate>
            <div className="login-body">
              <label className="field">
                Username
                <input
                  type="text"
                  required
                  autoComplete="username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="you@company.com"
                />
              </label>
              <label className="field">
                Password
                <span className="field-pw">
                  <input type={showPw ? 'text' : 'password'} autoComplete="off" placeholder="••••••••" />
                  <button type="button" onClick={() => setShowPw((v) => !v)}>
                    {showPw ? 'Hide' : 'Show'}
                  </button>
                </span>
              </label>
              <label className="keep">
                <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} />
                <span className="keep-box" aria-hidden />
                <span>Keep me signed in on this device</span>
              </label>

              <button type="submit" className="login-submit" disabled={busy}>
                <span>{busy ? 'Signing in…' : 'Sign in'}</span>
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

            <div className="login-badge">Secure sign-in</div>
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
