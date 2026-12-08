# Storeloom

Retail demo app (React + Vite) with ThoughtSpot embedded: dashboards via the Visual Embed SDK, live KPIs via the Search Data API, and the Shuttle assistant on headless Spotter (Spotter Agent API).

## Authentication (branch `manual-signin`: no trusted authentication)

> Temporary branch for when trusted authentication is unavailable. `main` and `trusted-auth` sign in with trusted auth; this one relies on each person signing in to the ThoughtSpot cluster themselves. It needs a browser that sends the cluster's cookies on cross-site requests (Chrome with third-party cookies allowed for the app's site).

1. `/login` has two steps: **Sign in on ThoughtSpot** opens the cluster in another tab, where the person signs in as usual; **Continue** (or simply coming back to the tab, or opening `/login` while already signed in there) picks up that session.
2. The browser calls the cluster's `GET /api/rest/2.0/auth/session/token` with its cookies (`credentials: 'include'`). The cluster issues a new 24-hour bearer token from the session, which the browser posts to `/api/login`. The server checks it (`/auth/session/user`) and keeps it in the httpOnly `sl_session` cookie, exactly where `main` keeps its minted token.
3. From there everything is as on `main`: cookieless embeds (`AuthType.TrustedAuthTokenCookieless`, token from `/api/thoughtspot/token`), the REST proxy `/api/ts/*`, and the MCP proxy `/api/ts-mcp`.
4. The token is scoped to the org the person's ThoughtSpot tab is in. If that isn't `THOUGHTSPOT_ORG_ID` (Primary by default), the login page says so and asks them to switch org in ThoughtSpot and come back.
5. The Spotter usage limits demo still runs as a per-person test user: the server creates or finds it with an admin token (`THOUGHTSPOT_ADMIN_USERNAME` + `THOUGHTSPOT_ADMIN_PASSWORD`, or else the signed-in person's own token, so they must be a cluster admin), sets it a fresh random password, and gets its token with that password. Passwords are never stored.

The Register (store code + PIN) sign-in uses the same ThoughtSpot session; the code and PIN are for show.

At the limit, Shuttle shows an upgrade flow: plan comparison (monthly or annual), booking a plan review with the rep (with a downloadable calendar invite), or a card checkout with proration. Everything is simulated: a "purchase" only changes the local plan settings, and card details stay in the page (pre-filled with the standard 4242 test card, autofill off, never stored or sent).

## Development

```bash
cp .env.example .env.local   # no secret needed on this branch; sign in on the cluster in Chrome
npm install
npm run dev                  # http://localhost:5173, app and API in one process
```

| Variable | Kind | Notes |
| --- | --- | --- |
| `THOUGHTSPOT_ORG_ID` | server | `0` is the Primary org. Sign-in asks the person to switch their ThoughtSpot tab to it. Unset: any org. |
| `THOUGHTSPOT_ADMIN_USERNAME` / `THOUGHTSPOT_ADMIN_PASSWORD` | server, **secret** | Optional. Admin for the Spotter demo's test users and usage pools. Unset: the signed-in person's token. |
| `THOUGHTSPOT_SPOTTER_DEMO_PASSWORD` | server, **secret** | Optional. Password of the permanent Spotter demo user, used only if a per-person one can't be made. |
| `THOUGHTSPOT_SECRET_KEY` | server, **secret** | Not used to sign in here. If set, keeps the Spotter demo's per-person user names the same as on `main`. |
| `THOUGHTSPOT_HOST` | server | Optional. Defaults to `VITE_TS_HOST`. |
| `VITE_TS_HOST` | build | Default `https://thoughtspotpmm.thoughtspot.cloud` |
| `VITE_INSIGHTS_LIVEBOARD_ID` | build | Default `1a387932-6c25-4e3d-a61a-62803d40ed71` |
| `VITE_REGION_LIVEBOARD_ID` | build | Default `0fc762ea-2a1e-4368-927c-a3caf6ed9d23` |

`VITE_*` values are inlined into the client bundle at build time. The server values are read at runtime.

`npm run build` type-checks the app and the server and builds the client into `dist/`. `npm start` runs the production server (`server/index.ts`, run directly by Node 22.18+/24 with native type stripping) on http://localhost:3000, serving the API and `dist/`. It loads `.env.local` when present; variables already set in the environment win. The Docker image runs the server directly and never reads an env file.

## Docker

`Dockerfile` is a multi-stage build on Node 24 Alpine. The builder runs `npm run build`; the runtime installs production dependencies only and runs `node server/index.ts` as the `node` user on port **3000**. `/healthz` returns 200 for the health check.

For local testing, `compose.yaml` and these scripts read everything from `.env.local`: build args for the `VITE_*` values and runtime variables for the server:

```bash
npm run docker:up     # build + run in the background on http://localhost:3100
npm run docker:logs   # tail its output
npm run docker:down   # stop and remove it
```

`compose.yaml` is local-only. Coolify builds the `Dockerfile` directly.

## Deploying with Coolify

1. **New Resource → Application**, pick the Git repository and branch, and set **Build Pack: Dockerfile**.
2. **Ports Exposes: `3000`** (the default). Set your domain under **Domains** (e.g. `https://storeloom.example.com`); Coolify provisions TLS.
3. **Environment variables**, split across two Coolify settings:
   - **Runtime only** (leave **"Build Variable?"** unticked): `THOUGHTSPOT_ORG_ID`, and optionally the admin and Spotter demo passwords above. These are never passed into the Docker build.
   - **Build-time** (tick **"Build Variable?"**, optional): any `VITE_*` overrides. Redeploy after changing one.

ThoughtSpot side (**Develop → Customizations → Security Settings**):

- Trusted authentication is not needed on this branch.
- The deployed domain in the **CSP visual embed hosts**, so the cluster can be iframed there, and in the **CORS whitelisted domains**, for the SDK's own calls and the sign-in's session-token request.
- Serve the app over **HTTPS**: the session cookie is marked `Secure` whenever the request arrives over HTTPS (Coolify's proxy forwards that).
