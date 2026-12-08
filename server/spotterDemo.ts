import { createHmac, randomUUID } from 'node:crypto'
import { config } from './config.ts'
import type { Session } from './session.ts'
import { passwordToken, type MintedToken } from './thoughtspot.ts'

// The Spotter usage limits demo runs as a throwaway ThoughtSpot user per signed-in
// person, so two people demoing at once never share a pool (the cluster's limit
// belongs to a user). Nothing here needs a database or a scheduler outside this
// process: the cluster is the state.
//
// - Name:  spotter_monetization_TSE_tmp_<owner>, where <owner> is a short HMAC of the
//   signed-in user's name (no email in the name). One fixed name per person, so a
//   person can never end up with two (an older `_<random>` suffix is still recognised).
// - Reuse: coming back within the TTL finds the same user, so its pool is as it was.
// - Sweep: users idle for the TTL are deleted (pool first), at server start and hourly.
//   "Idle" is the later of creation and last use (a use touches the user).
//
// No trusted authentication on this branch: the server gets a test user's token with
// a password. A new user is created with a random one; an existing user gets a fresh
// random one (an admin reset) each time the server needs a token. Passwords live only
// in this process. The admin calls use THOUGHTSPOT_ADMIN_USERNAME/_PASSWORD if set,
// otherwise the signed-in person's own token (they must be a cluster admin).

const PREFIX = 'spotter_monetization_TSE_tmp_'
/** The whole name must match this, so no real user or the permanent test user can be picked up. */
const NAME = /^spotter_monetization_TSE_tmp_([0-9a-f]{8})(_[0-9a-f]{6})?$/

const ttlMs = () => config().spotterDemoTtlHours * 60 * 60 * 1000
const TOUCH_EVERY_MS = 30 * 60 * 1000
const SWEEP_EVERY_MS = 60 * 60 * 1000
const MAX_DELETIONS_PER_SWEEP = 25

const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Requested-By': 'ThoughtSpot' }

type Demo = { username: string; token: string; expiresAt: number; touchedAt: number }

const cache = new Map<string, Demo>()
const pending = new Map<string, Promise<Demo>>()

let adminCache: { token: string; expiresAt: number } | undefined
/** The last signed-in person's token that managed a demo user: lets the hourly sweep run without a configured admin. */
let lastAdminToken: string | undefined

/** Token for the administrator (THOUGHTSPOT_ADMIN_USERNAME + THOUGHTSPOT_ADMIN_PASSWORD), cached until close to expiry. */
export async function adminToken(): Promise<string | undefined> {
  const { adminUsername, adminPassword } = config()
  if (!adminUsername || !adminPassword) return undefined
  if (!adminCache || adminCache.expiresAt - Date.now() < 60_000) adminCache = await passwordToken(adminUsername, adminPassword)
  return adminCache.token
}

type Admin = <T = unknown>(method: 'GET' | 'POST', path: string, body?: unknown) => Promise<{ status: number; body: T }>

/** Admin calls signed with `token`. */
const adminWith = (token: string): Admin => async (method, path, body) => {
  const res = await fetch(`${config().host}/api/rest/2.0${path}`, {
    method,
    headers: { ...JSON_HEADERS, Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data: unknown = await res.json().catch(() => null)
  return { status: res.status, body: data as never }
}

/** The configured admin, else `fallback` (the signed-in person's token). */
async function adminFor(fallback?: string): Promise<Admin | undefined> {
  const token = (await adminToken().catch(() => undefined)) ?? fallback
  return token ? adminWith(token) : undefined
}

const newPassword = () => `${randomUUID()}aA1!`

type TsUser = {
  id: string
  name: string
  account_type?: string
  super_user?: boolean
  creation_time_in_millis?: number
  modification_time_in_millis?: number
  user_groups?: { id: string }[]
}

const lastActive = (u: TsUser) => Math.max(u.creation_time_in_millis ?? 0, u.modification_time_in_millis ?? 0)

/** A short, stable id for a person: an HMAC, so their name or email never appears in a username. */
function ownerOf(session: Session): string {
  return createHmac('sha256', config().secretKey ?? 'storeloom').update(session.username.toLowerCase()).digest('hex').slice(0, 8)
}

async function searchUsers(admin: Admin, pattern: string): Promise<TsUser[]> {
  const r = await admin<TsUser[]>('POST', '/users/search', { name_pattern: pattern, record_size: 500 })
  return r.status === 200 && Array.isArray(r.body) ? r.body : []
}

/** Marks the user as in use, so the sweep leaves it alone (an update moves its modification time). */
async function touch(admin: Admin, username: string, id: string) {
  await admin('POST', `/users/${id}/update`, { display_name: `Spotter monetization demo (TSE - temp, last used ${new Date().toISOString()})` })
  const d = cache.get(username)
  if (d) d.touchedAt = Date.now()
}

/** Creates the person's user, in the same groups as the permanent test user (that is what lets it use the retail model). */
async function create(admin: Admin, name: string, password: string): Promise<TsUser> {
  const template = (await searchUsers(admin, config().spotterDemoUsername)).find((u) => u.name === config().spotterDemoUsername)
  const groups = template?.user_groups?.map((g) => g.id) ?? []
  if (!groups.length) throw new Error(`Template user ${config().spotterDemoUsername} not found or has no groups`)
  const r = await admin<TsUser & { error?: unknown }>('POST', '/users/create', {
    name,
    display_name: 'Spotter monetization demo (TSE - temp)',
    account_type: 'LOCAL_USER',
    account_status: 'ACTIVE',
    password,
    email: `${name}@thoughtspot.com`,
    visibility: 'SHARABLE',
    group_identifiers: groups,
  })
  if (r.status !== 200 || !r.body?.id) throw new Error(`Could not create ${name} (${r.status})`)
  console.log(`Spotter demo: created ${name}`)
  return r.body
}

/** The person's existing user, if any: the fixed name first, else an older one with a random suffix (newest). */
async function find(admin: Admin, owner: string): Promise<TsUser | undefined> {
  const mine = (await searchUsers(admin, `${PREFIX}${owner}%`)).filter((u) => NAME.exec(u.name)?.[1] === owner)
  return mine.find((u) => u.name === `${PREFIX}${owner}`) ?? mine.sort((a, b) => lastActive(b) - lastActive(a))[0]
}

/** A token for an existing demo user: its password is set afresh (admin), then used once. */
async function tokenFor(admin: Admin, user: TsUser): Promise<MintedToken> {
  const password = newPassword()
  const r = await admin('POST', '/users/reset-password', { user_identifier: user.id, new_password: password })
  if (r.status !== 204 && r.status !== 200) throw new Error(`Could not set a password for ${user.name} (${r.status})`)
  return passwordToken(user.name, password)
}

async function resolve(owner: string, sessionToken: string): Promise<Demo> {
  try {
    const admin = await adminFor(sessionToken)
    if (!admin) throw new Error('No admin token')
    // An existing user is always reused, however old: the sweep, not this, retires idle ones.
    let user = await find(admin, owner)
    let t: MintedToken | undefined
    if (!user) {
      const password = newPassword()
      try {
        user = await create(admin, `${PREFIX}${owner}`, password)
        t = await passwordToken(user.name, password)
      } catch (err) {
        // Created a moment ago by another request (or another server): use that one.
        for (let i = 0; i < 5 && !user; i++) {
          await new Promise((r) => setTimeout(r, 600))
          user = await find(admin, owner)
        }
        if (!user) throw err
      }
    }
    lastAdminToken = sessionToken
    const found = user
    void touch(admin, found.name, found.id).catch(() => undefined)
    t ??= await tokenFor(admin, found)
    return { username: found.name, token: t.token, expiresAt: t.expiresAt, touchedAt: Date.now() }
  } catch (err) {
    // No admin, no template, cluster hiccup: the permanent test user still works for a single demo, given its password.
    console.error('Spotter demo: per-person user unavailable, using the shared test user.', err instanceof Error ? err.message : err)
    const { spotterDemoUsername, spotterDemoPassword } = config()
    if (!spotterDemoPassword) throw new Error('Spotter demo user unavailable (and THOUGHTSPOT_SPOTTER_DEMO_PASSWORD is not set)', { cause: err })
    const t = await passwordToken(spotterDemoUsername, spotterDemoPassword)
    // Short-lived in the cache, so the next visit tries the per-person user again.
    return { username: t.username, token: t.token, expiresAt: Math.min(t.expiresAt, Date.now() + 3 * 60_000), touchedAt: Date.now() }
  }
}

/** The token for the signed-in person's demo user, created on first use. */
export async function demoTokenFor(session: Session): Promise<{ token: string; expiresAt: number }> {
  const owner = ownerOf(session)
  const hit = cache.get(owner)
  if (hit && hit.expiresAt - Date.now() > 60_000) {
    if (Date.now() - hit.touchedAt > TOUCH_EVERY_MS && NAME.test(hit.username)) {
      hit.touchedAt = Date.now()
      void adminFor(session.token)
        .then(async (admin) => {
          if (!admin) return
          const us = await searchUsers(admin, hit.username)
          if (us[0]) await touch(admin, hit.username, us[0].id)
        })
        .catch(() => undefined)
    }
    return hit
  }
  let p = pending.get(owner)
  if (!p) {
    p = resolve(owner, session.token)
      .then((d) => (cache.set(owner, d), d))
      .finally(() => pending.delete(owner))
    pending.set(owner, p)
  }
  return p
}

/** Deletes demo users idle for the TTL: their pool first, then the user. Returns the names removed. */
export async function sweepSpotterDemoUsers(): Promise<string[]> {
  const admin = await adminFor(lastAdminToken)
  if (!admin) return []
  const removed: string[] = []
  const now = Date.now()
  for (const u of await searchUsers(admin, `${PREFIX}%`)) {
    if (removed.length >= MAX_DELETIONS_PER_SWEEP) break
    // Every guard must pass: the exact name, not a super user, and idle past the TTL.
    if (!NAME.test(u.name) || u.super_user || now - lastActive(u) < ttlMs()) continue
    await admin('POST', '/ai/usage-data/delete', { keys: [{ entity_type: 'USER', entity_identifier: u.id }] }).catch(() => undefined)
    const r = await admin('POST', `/users/${u.id}/delete`)
    if (r.status === 204 || r.status === 200) {
      removed.push(u.name)
      for (const [k, d] of cache) if (d.username === u.name) cache.delete(k)
    } else {
      console.error(`Spotter demo: could not delete ${u.name} (${r.status})`)
    }
  }
  if (removed.length) console.log(`Spotter demo: swept ${removed.length} idle user(s): ${removed.join(', ')}`)
  return removed
}

let sweeping = false

/** Sweep shortly after the server starts, then every hour. Runs in this process: nothing else to install. */
export function startSpotterDemoSweep() {
  if (sweeping) return
  sweeping = true
  const run = () => void sweepSpotterDemoUsers().catch((err) => console.error('Spotter demo sweep failed', err instanceof Error ? err.message : err))
  setTimeout(run, 15_000).unref()
  setInterval(run, SWEEP_EVERY_MS).unref()
}
