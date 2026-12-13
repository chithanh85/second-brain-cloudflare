# Gemini Web OAuth Integration

## Architecture

- **Legacy clients:** `/mcp` and REST/sync endpoints (`/capture`, `/list`, `/sync/changes`, `/sync/upsert`) continue to use static Bearer `AUTH_TOKEN`.
- **Gemini Web (`/mcp/oauth`):** Uses `@cloudflare/workers-oauth-provider` (`1.4.2`) with Authorization Code + PKCE (`S256`), Dynamic Client Registration (DCR, 180-day TTL auto-renewed past its 90-day half-life on active token exchanges), audience-bound access tokens (1h TTL), and rotating refresh tokens (90-day initial TTL + 90-day sliding idle TTL).
- **Scoped permissions:** OAuth clients share the existing D1, Vectorize, Workers AI, and sync storage and can call `recall`, `get`, `remember`, `append`, `link`, `connections`, and `list_recent` (with MCP `readOnlyHint`/`destructiveHint` annotations). Destructive deletion (`forget`) is intentionally disabled for OAuth clients.
- **Strict callback & consent policy:** Only Google's documented HTTPS OAuth redirect hosts (`oauth-redirect.googleusercontent.com`, `oauth-redirect-sandbox.googleusercontent.com`, `oauth-redirect-test.googleusercontent.com`) on `/r/*` or `/a/*` paths are accepted. Approval requires an independent `OAUTH_OWNER_SECRET` (43–128 base64url chars, distinct from `AUTH_TOKEN`) on the Worker-hosted consent page. No Google password is requested.
- **Fail-closed activation & rate limiting:** `/mcp/oauth` and `/oauth/*` return `503` unless `OAUTH_KV`, `OAUTH_RATE_LIMITER`, `OAUTH_RESOURCE_URL`, and a valid `OAUTH_OWNER_SECRET` are configured. `/oauth/authorize`, `/oauth/token`, and `/oauth/register` are rate-limited (30 requests / 60 seconds per IP and globally per Cloudflare location; approximate).

## Security & Browser Redirect Design

- **Consent form origin (`Referrer-Policy: same-origin`):** Browser form submissions under `Referrer-Policy: no-referrer` serialize `Origin` as `null`. `GET /oauth/authorize` sends `Referrer-Policy: same-origin` so the browser sends a valid same-origin `Origin` header on `POST /oauth/authorize` without disclosing referrers to Google (`POST` responses reset `Referrer-Policy: no-referrer`). Foreign and `null` origins remain rejected (`403`).
- **Multi-hop redirect CSP (`default-src 'none'; frame-ancestors 'none'; base-uri 'none'`):** Chromium-based browsers enforce CSP `form-action` across *every* hop in a post-POST redirect chain (`Worker 303 → oauth-redirect.googleusercontent.com 302 → gemini.google.com`). Restricting `form-action` causes Chromium to silently abort the downstream Google redirect (`net::ERR_ABORTED`) and leave the consent page stuck. Omitting `form-action` resolves the browser hang while keeping strict `Origin` checking, HTML escaping, anti-framing (`frame-ancestors 'none'`), `__Host-oauth-consent-*` browser-bound cookies, one-time KV transactions, and the `isGoogleRedirect` allowlist intact.
- **Safe diagnostic codes:** Rejected consent requests log only safe diagnostic tags (never secrets, cookies, or OAuth state):
  - `OAUTH_BROWSER_SESSION`: missing or mismatched `__Host-oauth-consent-*` browser cookie. Start a fresh connection in the same browser with cookies enabled.
  - `OAUTH_CONSENT_EXPIRED`: transaction TTL (600s) elapsed or handle was already consumed. Start a new connection in Gemini rather than resubmitting an old tab.
  - `OAUTH_MISSING_HANDLE`: missing transaction handle in form submission.

## Local Verification

Run from the repository root (all suites are isolated and never read or write production data):

```powershell
npm install
npm run check
npm run test:local
npm run test:oauth

# Real-browser multi-hop CSP & OAuth regression test
# Prerequisites: Microsoft Edge installed + Python packages:
pip install playwright cryptography
npm run test:oauth:browser
```

- `npm run test:oauth` builds the Worker with `wrangler deploy --dry-run` and runs Miniflare integration tests covering discovery, DCR allowlist enforcement, consent CSRF/cookie/replay checks, PKCE `S256`, token issuance/refresh, OAuth vs. legacy isolation, `forget` exclusion, rate limiting, and fail-closed config.
- `npm run test:oauth:browser` launches headless Microsoft Edge through a local TLS + `CONNECT` proxy backed by the Wrangler-built Worker in Miniflare and verifies the full multi-hop redirect chain (`303 → oauth-redirect.googleusercontent.com → 302 → gemini.google.com`), token exchange, MCP `tools/list`, `Deny`, and wrong-secret `403`.

## Production Activation Runbook

1. Create a dedicated KV namespace:
   ```powershell
   npx wrangler kv namespace create OAUTH_KV
   ```
   Do not reuse an unrelated KV namespace or memory store.
2. Configure `wrangler.toml` with your KV namespace ID, rate limiter binding, and canonical HTTPS resource URL:
   ```toml
   [vars]
   OAUTH_RESOURCE_URL = "https://second-brain.<your-subdomain>.workers.dev/mcp/oauth"

   [[kv_namespaces]]
   binding = "OAUTH_KV"
   id = "<actual-kv-namespace-id>"

   [[ratelimits]]
   name = "OAUTH_RATE_LIMITER"
   namespace_id = "78361213"
   simple = { limit = 30, period = 60 }
   ```
3. Generate an independent cryptographically random secret (43–128 base64url chars, never equal to `AUTH_TOKEN`), store it in your password manager or OS-encrypted store, and upload it:
   ```powershell
   npx wrangler secret put OAUTH_OWNER_SECRET
   ```
4. Run `npm run check`, `npm run test:local`, `npm run test:oauth`, and `npm run test:oauth:browser`, then deploy with `npm run deploy`.

## Connecting Gemini Web

1. In Gemini Web, add your deployed MCP URL: `https://second-brain.<your-subdomain>.workers.dev/mcp/oauth`.
2. Leave **OAuth Client ID** and **Client Secret** empty initially so Gemini uses DCR.
3. Verify the consent page URL matches your Worker HTTPS origin, enter `OAUTH_OWNER_SECRET` (never paste it into chat or Gemini's Client Secret field), and click **Authorize**.
4. Test read-only `list_recent` or `recall`, then optionally test a uniquely tagged `remember` entry and verify local sync.

## Operational Notes

- Access tokens expire after 1 hour; refresh grants have a 90-day initial TTL and a 90-day sliding idle TTL (`refreshTokenIdleTTL`). DCR client registrations carry a 180-day TTL (`clientRegistrationTTL = 2 * refreshTokenIdleTTL`), renewed automatically past their 90-day half-life during active token refreshes so registrations never expire before an active 90-day grant. Inactive grants expire after 90 days of disuse, and inactive registrations expire after 180 days.
- This integration is designed for a single-owner personal Second Brain, not a multi-tenant IdP.
- Changing `OAUTH_OWNER_SECRET` blocks future approvals with the old secret but does not revoke existing grants. Clients can revoke tokens via RFC 7009 (`POST /oauth/token` with `token=...`); for immediate administrative revocation, list and delete `grant:` / `token:` / `client:` keys in `OAUTH_KV` using `npx wrangler kv key list` / `npx wrangler kv key delete` (or retire/replace the KV namespace).

## References

- https://developers.google.com/connected-apps/mcp/oauth
- https://github.com/cloudflare/workers-oauth-provider
