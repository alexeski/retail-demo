// Server configuration, read from the environment on each use so the dev server
// (which loads .env.local) and Coolify's runtime variables both apply.
// Passwords are secrets: runtime only, never build args.
//
// This branch (manual-signin) has no trusted authentication: people sign in to
// the cluster themselves, in another tab, and the app picks up that session.

const DEFAULT_HOST = 'https://thoughtspotpmm.thoughtspot.cloud'

export const SERVER_ENV_KEYS = [
  'THOUGHTSPOT_HOST',
  'VITE_TS_HOST',
  'THOUGHTSPOT_ORG_ID',
] as const

/** A variable's value; blank (or a stray "undefined" string) counts as unset. */
function read(name: (typeof SERVER_ENV_KEYS)[number]): string | undefined {
  const v = process.env[name]?.trim()
  return v && v !== 'undefined' ? v : undefined
}

export function config() {
  const orgId = read('THOUGHTSPOT_ORG_ID')
  return {
    /** Server-side host; falls back to the client build's VITE_TS_HOST so both point at one cluster. */
    host: (read('THOUGHTSPOT_HOST') ?? read('VITE_TS_HOST') ?? DEFAULT_HOST).replace(/\/+$/, ''),
    /** The org the demo's content is in (0 is the Primary org): sign-in asks people to switch to it. Unset: any org. */
    orgId: orgId !== undefined ? Number(orgId) : undefined,
  }
}
