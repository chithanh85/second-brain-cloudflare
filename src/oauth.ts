import { OAuthProvider, AuthorizationError, CimdFetchError, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { Env } from "./index";

export interface OAuthBindings {
  OAUTH_KV?: KVNamespace;
  OAUTH_RESOURCE_URL?: string;
  OAUTH_OWNER_SECRET?: string;
  OAUTH_RATE_LIMITER?: { limit(input: { key: string }): Promise<{ success: boolean }> };
}

const RESOURCE_PATH = "/mcp/oauth";
const SCOPE = "mcp";
const AUTHORIZE = "/oauth/authorize";
const OAUTH_ACCESS_TOKEN_TTL_SECONDS = 3600;
const OAUTH_IDLE_TTL_SECONDS = 90 * 86400;
// Keep DCR registration TTL >= 2 * idle TTL so half-life renewal always precedes grant expiry.
const OAUTH_CLIENT_REGISTRATION_TTL_SECONDS = 2 * OAUTH_IDLE_TTL_SECONDS;
const paths = new Set([
  RESOURCE_PATH, AUTHORIZE, "/oauth/token", "/oauth/register",
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource" + RESOURCE_PATH,
]);

export function isOAuthRoute(path: string): boolean {
  return paths.has(path);
}

export function isGoogleRedirect(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const u = new URL(value);
    return u.protocol === "https:" && !u.username && !u.password && !u.port && !u.hash &&
      ["oauth-redirect.googleusercontent.com", "oauth-redirect-sandbox.googleusercontent.com",
        "oauth-redirect-test.googleusercontent.com"].includes(u.hostname) &&
      /^\/(r|a)\/.+/.test(u.pathname);
  } catch { return false; }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, c => "&#" + c.charCodeAt(0) + ";");
}

async function sameSecret(input: string, expected: string): Promise<boolean> {
  if (input.length > 256) return false;
  const digest = (s: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  const [a, b] = await Promise.all([digest(input), digest(expected)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

async function readLimitedText(request: Request, maxBytes: number): Promise<string | null> {
  const contentLength = request.headers.get("Content-Length");
  if (contentLength) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) return null;
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

function message(text: string, status: number): Response {
  return new Response(text, { status, headers: {
    "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
  } });
}

type ProviderEnv = Env & { OAUTH_PROVIDER: OAuthHelpers; OAUTH_KV: KVNamespace; OAUTH_OWNER_SECRET: string };
type McpFetch = (request: Request, env: Env, ctx: ExecutionContext) => Promise<Response>;

async function authorize(request: Request, env: ProviderEnv): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  try {
    if (request.method === "GET") {
      const auth = await oauth.parseAuthRequest(request);
      if (!isGoogleRedirect(auth.redirectUri) || auth.codeChallengeMethod !== "S256" || !auth.codeChallenge ||
          auth.scope.some(s => s !== SCOPE)) return message("Unsupported authorization request.", 400);
      const details = await oauth.describeConsent(auth);
      const consent = await oauth.beginConsent(auth);
      consent.headers.set("Content-Type", "text/html; charset=utf-8");
      consent.headers.set("Cache-Control", "no-store");
      // no-referrer makes browser form POSTs send Origin: null.
      // same-origin preserves the CSRF origin check without leaking referrers to Google.
      consent.headers.set("Referrer-Policy", "same-origin");
      // Omit form-action: Chromium enforces form-action across every hop in a
      // post-POST redirect chain, silently aborting Google's downstream redirect
      // after oauth-redirect.googleusercontent.com and leaving the consent page stuck.
      consent.headers.set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
      consent.headers.set("X-Content-Type-Options", "nosniff");
      return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Second Brain authorization</title>
<h1>Authorize Second Brain</h1><p>Client: ${escapeHtml(details.clientName)} (self-registered).</p>
<p>Redirect: ${escapeHtml(details.redirectHost)}. Permission: read and add/update memories; deletion is disabled.</p>
<p>Only approve if this connection was initiated in Gemini. Enter the dedicated Second Brain owner secret, not a Google password or legacy token.</p>
<form method="post" action="${AUTHORIZE}"><input type="hidden" name="handle" value="${escapeHtml(consent.handle)}">
<label>Owner secret <input type="password" name="owner_secret" autocomplete="off" maxlength="256"></label>
<button name="decision" value="approve">Authorize</button><button name="decision" value="deny">Deny</button></form></html>`, { headers: consent.headers });
    }
    if (request.method !== "POST") return message("Method not allowed.", 405);
    if (request.headers.get("Origin") !== new URL(request.url).origin) return message("Invalid origin.", 403);
    if (!request.headers.get("Content-Type")?.startsWith("application/x-www-form-urlencoded")) return message("Invalid form.", 400);
    const raw = await readLimitedText(request, 4096);
    if (raw === null) return message("Form too large.", 413);
    const form = new URLSearchParams(raw);
    const handle = form.get("handle") || "";
    if (!handle || handle.length > 512) return message("Invalid consent.", 400);
    if (form.get("decision") === "deny") {
      const denied = await oauth.denyConsent(request, handle);
      denied.headers.set("Referrer-Policy", "no-referrer");
      return new Response(null, { status: 303, headers: denied.headers });
    }
    if (form.get("decision") !== "approve" || !await sameSecret(form.get("owner_secret") || "", env.OAUTH_OWNER_SECRET)) {
      return message("Authorization denied. Restart the connection.", 403);
    }
    const approved = await oauth.approveConsent(request, handle, { scope: [SCOPE] });
    if (!isGoogleRedirect(approved.request.redirectUri) || approved.request.codeChallengeMethod !== "S256") {
      return message("Unsupported authorization request.", 400);
    }
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request, userId: "second-brain-owner",
      metadata: {}, scope: [SCOPE], props: { userId: "second-brain-owner" },
    });
    approved.headers.set("Location", redirectTo);
    approved.headers.set("Cache-Control", "no-store");
    approved.headers.set("Referrer-Policy", "no-referrer");
    return new Response(null, { status: 303, headers: approved.headers });
  } catch (error) {
    if (error instanceof AuthorizationError) {
      // Only map known library errors; never print client state, cookies or secrets.
      const reason = error.description || "";
      let diagnostic = "OAUTH_INVALID_REQUEST";
      let guidance = "Restart the connection from Gemini.";
      if (reason.includes("not started in this browser") || reason.includes("different browser session")) {
        diagnostic = "OAUTH_BROWSER_SESSION";
        guidance = "The consent cookie is missing or mismatched. Start again in the same browser with cookies enabled.";
      } else if (reason.includes("expired or was already used")) {
        diagnostic = "OAUTH_CONSENT_EXPIRED";
        guidance = "The consent was expired or already used. Start a new connection in Gemini; do not resubmit this page.";
      } else if (reason.includes("Missing transaction handle")) {
        diagnostic = "OAUTH_MISSING_HANDLE";
      }
      console.warn("Second Brain consent rejected:", request.method, diagnostic);
      return message(diagnostic + ": " + guidance, 400);
    }
    if (error instanceof CimdFetchError) {
      console.warn("Second Brain consent rejected:", request.method, "OAUTH_CLIENT_METADATA");
      return message("OAUTH_CLIENT_METADATA: Client metadata could not be verified. Restart the connection.", 400);
    }
    throw error;
  }
}

export async function handleOAuth(request: Request, env: Env, ctx: ExecutionContext, serveMcp: McpFetch): Promise<Response> {
  // Explicit opt-in: missing/weak configuration never exposes the memory API.
  if (!env.OAUTH_KV || !env.OAUTH_RATE_LIMITER || !env.OAUTH_OWNER_SECRET || !/^[A-Za-z0-9_-]{43,128}$/.test(env.OAUTH_OWNER_SECRET) ||
      env.OAUTH_OWNER_SECRET === env.AUTH_TOKEN || !env.OAUTH_RESOURCE_URL) return message("OAuth not configured.", 503);
  let resource: URL;
  try { resource = new URL(env.OAUTH_RESOURCE_URL); } catch { return message("OAuth not configured.", 503); }
  if (resource.protocol !== "https:" || resource.pathname !== RESOURCE_PATH || resource.search || resource.hash ||
      resource.username || resource.password || new URL(request.url).origin !== resource.origin) {
    return message("Invalid OAuth origin.", 400);
  }
  const path = new URL(request.url).pathname;
  if ([AUTHORIZE, "/oauth/token", "/oauth/register"].includes(path)) {
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    // Per-IP and per-route limits, approximate and per Cloudflare location.
    const perIp = await env.OAUTH_RATE_LIMITER.limit({key: "sb-oauth:" + path + ":" + ip});
    const overall = await env.OAUTH_RATE_LIMITER.limit({key: "sb-oauth:" + path + ":global"});
    if (!perIp.success || !overall.success) {
      return new Response("Too many requests. Try again later.", {
        status: 429, headers: {"Retry-After":"60", "Cache-Control":"no-store"},
      });
    }
  }
  const provider = new OAuthProvider<ProviderEnv>({
    apiRoute: RESOURCE_PATH,
    apiHandler: {
      async fetch(req, bindings, context) {
        if (new URL(req.url).pathname !== RESOURCE_PATH) return message("Not found.", 404);
        const auth = context as ExecutionContext & { props?: { userId?: string }; auth?: { scope?: string[] } };
        if (auth.props?.userId !== "second-brain-owner" || !auth.auth?.scope?.includes(SCOPE)) return message("Forbidden.", 403);
        return serveMcp(req, bindings, context);
      },
    },
    defaultHandler: { fetch: (req, bindings) => new URL(req.url).pathname === AUTHORIZE
      ? authorize(req, bindings) : message("Not found.", 404) },
    authorizeEndpoint: AUTHORIZE,
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    scopesSupported: [SCOPE],
    requiredScopes: [SCOPE],
    resourceMetadata: { resource: resource.href, authorization_servers: [resource.origin] },
    accessTokenTTL: OAUTH_ACCESS_TOKEN_TTL_SECONDS,
    clientRegistrationTTL: OAUTH_CLIENT_REGISTRATION_TTL_SECONDS,
    refreshTokenTTL: OAUTH_IDLE_TTL_SECONDS,
    refreshTokenIdleTTL: OAUTH_IDLE_TTL_SECONDS,
    clientRegistrationCallback: ({ clientMetadata }) => {
      const uris = clientMetadata.redirect_uris;
      if (!Array.isArray(uris) || !uris.length || !uris.every(isGoogleRedirect)) {
        return { description: "Only official Gemini redirect URIs are allowed." };
      }
    },
  });
  return provider.fetch(request, env as ProviderEnv, ctx);
}
