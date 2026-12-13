import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { Miniflare } from "miniflare";
import { copyFileSync, writeFileSync } from "node:fs";
copyFileSync(".wrangler/oauth-build/index.js", ".wrangler/oauth-build/worker.mjs");
// Use deterministic local AI and vector stubs; never invoke remote Workers AI.
writeFileSync(".wrangler/oauth-build/test-entry.mjs", `
import worker from "./worker.mjs";
export default { fetch(request, env, ctx) {
  const AI = { async run(model, input) {
    if (Array.isArray(input.text)) return {data: input.text.map(() => [1, ...Array(1023).fill(0)])};
    return {response: "[]"};
  }};
  const VECTORIZE = {
    async query() { throw new Error("Vectorize unavailable (test fixture)"); },
    async insert() { throw new Error("Vectorize unavailable (test fixture)"); },
    async upsert() { throw new Error("Vectorize unavailable (test fixture)"); }
  };
  const OAUTH_RATE_LIMITER = {async limit() {return {success: env.TEST_RATE_DENY !== "yes"};}};
  return worker.fetch(request, {...env, AI, VECTORIZE, OAUTH_RATE_LIMITER}, ctx);
}};
`);

const origin = "https://second-brain.example.test";
const resource = origin + "/mcp/oauth";
const redirect = "https://oauth-redirect.googleusercontent.com/r/second-brain-test";
const owner = "a".repeat(43); // TEST ONLY
const legacy = "legacy-test-only";
const verifier = "v".repeat(64);
const challenge = createHash("sha256").update(verifier).digest("base64url");
const config = {
  modules: true, scriptPath: ".wrangler/oauth-build/test-entry.mjs",
  compatibilityDate: "2024-11-01", compatibilityFlags: ["nodejs_compat"],
  kvNamespaces: ["OAUTH_KV"], d1Databases: ["DB"],
  bindings: { AUTH_TOKEN: legacy, OAUTH_RESOURCE_URL: resource, OAUTH_OWNER_SECRET: owner },
};
const form = obj => new URLSearchParams(obj);
const json = obj => JSON.stringify(obj);
const rpc = (method, params = {}, id = 1) => json({ jsonrpc: "2.0", method, params, id });
const rpcHeaders = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
async function payload(r) {
  const body = await r.text();
  if (r.headers.get("content-type")?.includes("text/event-stream")) {
    const line = body.split(/\r?\n/).find(l => l.startsWith("data: "));
    assert.ok(line, body);
    return JSON.parse(line.slice(6));
  }
  return JSON.parse(body);
}
test("OAuth end-to-end, rejection, and legacy isolation", async () => {
  const mf = new Miniflare(config);
  const request = (path, init) => mf.dispatchFetch(origin + path, {redirect:'manual', ...init});
  try {
    const unauthorized = await request("/mcp/oauth", {method:"POST", headers:rpcHeaders, body:rpc("tools/list")});
    assert.equal(unauthorized.status, 401);
    assert.match(unauthorized.headers.get("www-authenticate"), /resource_metadata/);
    const metadata = await (await request("/.well-known/oauth-protected-resource/mcp/oauth")).json();
    assert.equal(metadata.resource, resource);
    const discovery = await (await request("/.well-known/oauth-authorization-server")).json();
    assert.ok(discovery.response_types_supported.includes("code"));
    assert.ok(discovery.code_challenge_methods_supported.includes("S256"));
    assert.equal(discovery.registration_endpoint, origin + "/oauth/register");

    const register = uri => request("/oauth/register", {method:"POST", headers:{"Content-Type":"application/json"}, body:json({client_name:"Gemini test", redirect_uris:[uri], token_endpoint_auth_method:"none", grant_types:["authorization_code","refresh_token"], response_types:["code"]})});
    assert.equal((await register("https://evil.example/callback")).status, 400);
    const registered = await register(redirect);
    assert.equal(registered.status, 201, await registered.clone().text());
    const { client_id } = await registered.json();
    assert.ok(client_id);
    const query = form({response_type:"code", client_id, redirect_uri:redirect, code_challenge:challenge, code_challenge_method:"S256", state:"test-state", scope:"mcp", resource});
    const getConsent = async () => {
      const page = await request("/oauth/authorize?" + query);
      assert.equal(page.status, 200, await page.clone().text());
      assert.equal(page.headers.get("referrer-policy"), "same-origin");
      assert.equal(page.headers.get("content-security-policy"), "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
      const html = await page.text();
      const handle = html.match(/name="handle" value="([^"]+)"/)?.[1];
      const cookie = page.headers.get("set-cookie")?.split(";")[0];
      assert.ok(handle && cookie);
      return {handle, cookie};
    };
    const consent = await getConsent();
    const approve = (secret, cookie, handle = consent.handle, requestOrigin = origin) => request("/oauth/authorize", {method:"POST", headers:{"Content-Type":"application/x-www-form-urlencoded",Origin:requestOrigin,...(cookie?{Cookie:cookie}:{})}, body:form({handle,owner_secret:secret,decision:"approve"})});
    assert.equal((await approve(owner, consent.cookie, consent.handle, "null")).status, 403);
    assert.equal((await approve(owner, consent.cookie, consent.handle, "https://evil.example")).status, 403);
    assert.equal((await request("/oauth/authorize", {method:"POST", headers:{"Content-Type":"application/x-www-form-urlencoded", Origin:origin, Cookie:consent.cookie}, body:"handle=" + "x".repeat(4100)})).status, 413);
    const streamBody = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("handle=" + "y".repeat(3000)));
        controller.enqueue(new TextEncoder().encode("z".repeat(2000)));
        controller.close();
      },
    });
    assert.equal((await request("/oauth/authorize", {method:"POST", headers:{"Content-Type":"application/x-www-form-urlencoded", Origin:origin, Cookie:consent.cookie}, body:streamBody, duplex:"half"})).status, 413);
    assert.equal((await approve("wrong", consent.cookie)).status, 403);
    const missingCookie = await approve(owner, undefined);
    assert.equal(missingCookie.status, 400);
    assert.match(await missingCookie.text(), /OAUTH_BROWSER_SESSION/);
    const validConsent = await getConsent();
    const approval = await approve(owner, validConsent.cookie, validConsent.handle);
    assert.equal(approval.status, 303, await approval.clone().text());
    assert.equal(approval.headers.get("referrer-policy"), "no-referrer");
    const replayedConsent = await approve(owner, validConsent.cookie, validConsent.handle);
    assert.equal(replayedConsent.status, 400);
    assert.match(await replayedConsent.text(), /OAUTH_CONSENT_EXPIRED/);
    const returned = new URL(approval.headers.get("location"));
    assert.equal(returned.searchParams.get("state"), "test-state");
    const code = returned.searchParams.get("code");
    assert.ok(code);
    const exchange = params => request("/oauth/token", {method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:form(params)});
    const params = {grant_type:"authorization_code",client_id,redirect_uri:redirect,code,code_verifier:verifier,resource};
    const issued = await exchange(params);
    assert.equal(issued.status, 200, await issued.clone().text());
    const token = await issued.json();
    assert.ok(token.access_token && token.refresh_token);
    const call = (path, method, bearer) => request(path,{method:"POST",headers:{...rpcHeaders,Authorization:"Bearer "+bearer},body:rpc(method,method==="initialize"?{protocolVersion:"2025-03-26",capabilities:{},clientInfo:{name:"test",version:"1"}}:{})});
    const init = await call("/mcp/oauth","initialize",token.access_token);
    assert.equal(init.status,200,await init.clone().text());
    assert.ok((await payload(init)).result.protocolVersion);
    const listed = await call("/mcp/oauth","tools/list",token.access_token);
    assert.equal(listed.status,200,await listed.clone().text());
    const names = (await payload(listed)).result.tools.map(t=>t.name);
    assert.deepEqual([...names].sort(), ["append", "connections", "link", "list_recent", "recall", "remember"]);
    const runTool = (name, args) => request("/mcp/oauth",{method:"POST",headers:{...rpcHeaders,Authorization:"Bearer "+token.access_token},body:rpc("tools/call",{name,arguments:args})});
    const saved = await payload(await runTool("remember",{content:"Isolated OAuth test memory",tags:["oauth-test"],source:"gemini-test"}));
    assert.ok(!saved.error && !saved.result.isError, JSON.stringify(saved));
    const recent = await payload(await runTool("list_recent",{n:5,tag:"oauth-test"}));
    assert.match(recent.result.content[0].text,/Isolated OAuth test memory/);
    const recalled = await payload(await runTool("recall",{query:"Isolated OAuth test memory"}));
    assert.ok(!recalled.error && !recalled.result.isError, JSON.stringify(recalled));
    assert.match(recalled.result.content[0].text,/Isolated OAuth test memory/);
    const forbidden = await payload(await runTool("forget",{id:"test"}));
    assert.ok(forbidden.error || forbidden.result?.isError);
    assert.equal((await call("/mcp","tools/list",token.access_token)).status,401);
    assert.equal((await call("/mcp/oauth","tools/list",legacy)).status,401);
    const old = await call("/mcp","tools/list",legacy);
    assert.equal(old.status,200,await old.clone().text());
    const oldNames = (await payload(old)).result.tools.map(t=>t.name);
    assert.deepEqual([...oldNames].sort(), ["append", "connections", "forget", "link", "list_recent", "recall", "remember"]);
    const refresh = await exchange({grant_type:"refresh_token",client_id,refresh_token:token.refresh_token,resource});
    assert.equal(refresh.status,200,await refresh.clone().text());
    const rotated1 = await refresh.json();
    assert.ok(rotated1.access_token && rotated1.refresh_token);
    assert.notEqual(rotated1.refresh_token, token.refresh_token);
    const refresh2 = await exchange({grant_type:"refresh_token",client_id,refresh_token:rotated1.refresh_token,resource});
    assert.equal(refresh2.status,200,await refresh2.clone().text());
    const rotated2 = await refresh2.json();
    assert.ok(rotated2.access_token && rotated2.refresh_token);
    assert.notEqual(rotated2.refresh_token, rotated1.refresh_token);
    assert.equal((await exchange({grant_type:"refresh_token",client_id,refresh_token:token.refresh_token,resource})).status, 400);
    assert.equal((await exchange(params)).status, 400);
    const another = await getConsent();
    const approvedAgain = await approve(owner, another.cookie, another.handle);
    assert.equal(approvedAgain.status,303);
    const secondCode = new URL(approvedAgain.headers.get("location")).searchParams.get("code");
    assert.equal((await exchange({...params,code:secondCode,code_verifier:"x".repeat(64)})).status,400);
  } finally { await mf.dispose(); }
});
test("OAuth rate limiting rejects authorization endpoints", async () => {
  const mf = new Miniflare({...config, bindings:{...config.bindings,TEST_RATE_DENY:"yes"}});
  try {
    for (const path of ["/oauth/authorize","/oauth/token","/oauth/register"]) {
      const r = await mf.dispatchFetch(origin+path);
      assert.equal(r.status,429);
      assert.equal(r.headers.get("retry-after"),"60");
    }
    assert.equal((await mf.dispatchFetch(origin+"/.well-known/oauth-authorization-server")).status,200);
  } finally { await mf.dispose(); }
});
test("OAuth fails closed when not configured", async () => {
  const mf = new Miniflare({...config, bindings:{AUTH_TOKEN:legacy}});
  try {
    assert.equal((await mf.dispatchFetch(resource)).status,503);
    assert.equal((await mf.dispatchFetch(origin+"/mcp",{method:"POST",headers:rpcHeaders,body:rpc("tools/list")})).status,401);
  } finally { await mf.dispose(); }
});
