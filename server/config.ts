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
  'THOUGHTSPOT_SECRET_KEY',
  'THOUGHTSPOT_ORG_ID',
  'THOUGHTSPOT_ADMIN_USERNAME',
  'THOUGHTSPOT_ADMIN_PASSWORD',
  'THOUGHTSPOT_SPOTTER_DEMO_USERNAME',
  'THOUGHTSPOT_SPOTTER_DEMO_PASSWORD',
  'THOUGHTSPOT_SPOTTER_DEMO_TTL_HOURS',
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
    /**
     * Not used to sign in on this branch. If set, it only keeps the Spotter demo's per-person user names the same as on
     * main (they are an HMAC keyed with it), so people find their existing test users again.
     */
    secretKey: read('THOUGHTSPOT_SECRET_KEY'),
    /** Org for the server's own password tokens (0 is the Primary org). Unset: the user's default org. */
    orgId: orgId !== undefined ? Number(orgId) : undefined,
    /**
     * A cluster administrator (both must be set), for the Spotter usage pools and the demo's test users (those calls
     * need ADMINISTRATION). Unset: the signed-in person's own token, which works when they are a cluster admin.
     */
    adminUsername: read('THOUGHTSPOT_ADMIN_USERNAME'),
    adminPassword: read('THOUGHTSPOT_ADMIN_PASSWORD'),
    /** Password of the permanent test user: only for the fallback when a per-person demo user can't be made. */
    spotterDemoPassword: read('THOUGHTSPOT_SPOTTER_DEMO_PASSWORD'),
    /** The permanent test user: the template for each person's throwaway Spotter demo user (same groups), and the fallback if one can't be created. */
    /** Hours a per-person Spotter demo user is kept after its last use before the sweep deletes it. */
    spotterDemoTtlHours: Number(read('THOUGHTSPOT_SPOTTER_DEMO_TTL_HOURS')) > 0 ? Number(read('THOUGHTSPOT_SPOTTER_DEMO_TTL_HOURS')) : 24,
    spotterDemoUsername: read('THOUGHTSPOT_SPOTTER_DEMO_USERNAME') ?? 'spotter_monetization_TSE_do_not_delete',
  }
}
