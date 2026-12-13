import base64
import datetime
import hashlib
import http.client
import json
import os
import queue
import select
import shutil
import socket
import socketserver
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
WORKER_ORIGIN = "https://second-brain.example.test"
RESOURCE_URL = WORKER_ORIGIN + "/mcp/oauth"
GOOGLE_REDIRECT_URI = "https://oauth-redirect.googleusercontent.com/r/browser-test"
GEMINI_COMPLETE_PREFIX = "https://gemini.google.com/oauth/complete"
TEST_OWNER_SECRET = "b" * 43  # Isolated test-only credential
TEST_LEGACY_TOKEN = "legacy-browser-test-only"
PKCE_VERIFIER = "v" * 64
PKCE_CHALLENGE = base64.urlsafe_b64encode(
    hashlib.sha256(PKCE_VERIFIER.encode("ascii")).digest()
).rstrip(b"=").decode("ascii")

BRIDGE_SCRIPT = r"""
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { Miniflare } from "miniflare";

copyFileSync(".wrangler/oauth-build/index.js", ".wrangler/oauth-build/worker.mjs");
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
  const OAUTH_RATE_LIMITER = {async limit() {return {success: true};}};
  return worker.fetch(request, {...env, AI, VECTORIZE, OAUTH_RATE_LIMITER}, ctx);
}};
`);

const mf = new Miniflare({
  modules: true,
  scriptPath: ".wrangler/oauth-build/test-entry.mjs",
  compatibilityDate: "2024-11-01",
  compatibilityFlags: ["nodejs_compat"],
  kvNamespaces: ["OAUTH_KV"],
  d1Databases: ["DB"],
  bindings: {
    AUTH_TOKEN: process.env.TEST_LEGACY_TOKEN,
    OAUTH_RESOURCE_URL: process.env.TEST_RESOURCE_URL,
    OAUTH_OWNER_SECRET: process.env.TEST_OWNER_SECRET,
  },
});

const recordedHops = [];

async function dispatchToWorker(req, res) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  const headers = new Headers();
  for (const [key, val] of Object.entries(req.headers)) {
    if (val === undefined) continue;
    if (Array.isArray(val)) {
      for (const v of val) headers.append(key, v);
    } else {
      headers.set(key, val);
    }
  }
  const targetUrl = "https://second-brain.example.test" + (req.url || "/");
  const response = await mf.dispatchFetch(targetUrl, {
    method: req.method,
    headers,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
    redirect: "manual",
  });
  const outHeaders = {};
  for (const [key, val] of response.headers.entries()) {
    if (key.toLowerCase() === "set-cookie") continue;
    outHeaders[key] = val;
  }
  const setCookies = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
  if (setCookies.length) outHeaders["set-cookie"] = setCookies;
  const buf = Buffer.from(await response.arrayBuffer());
  res.writeHead(response.status, outHeaders);
  res.end(buf);
}

const tlsServer = https.createServer(
  {
    key: readFileSync(process.env.TEST_TLS_KEY),
    cert: readFileSync(process.env.TEST_TLS_CERT),
  },
  async (req, res) => {
    try {
      const host = String(req.headers.host || "").split(":")[0].toLowerCase();
      if (host === "oauth-redirect.googleusercontent.com") {
        recordedHops.push([host, req.url || "/"]);
        const qIdx = (req.url || "").indexOf("?");
        const query = qIdx >= 0 ? req.url.slice(qIdx) : "";
        res.writeHead(302, {
          Location: "https://gemini.google.com/oauth/complete" + query,
          "Cache-Control": "no-store",
        });
        res.end();
        return;
      }
      if (host === "gemini.google.com") {
        if ((req.url || "").startsWith("/oauth/complete")) {
          recordedHops.push([host, req.url || "/"]);
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<!doctype html><html><title>Gemini Linked</title><h1>Gemini Linked</h1></html>");
        return;
      }
      if (host === "second-brain.example.test") {
        await dispatchToWorker(req, res);
        return;
      }
      res.writeHead(404);
      res.end();
    } catch (err) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(String(err));
    }
  }
);

const controlServer = http.createServer(async (req, res) => {
  try {
    if (req.url === "/__test/hops" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(recordedHops));
      return;
    }
    if (req.url === "/__test/hops" && req.method === "DELETE") {
      recordedHops.length = 0;
      res.writeHead(200, { "content-type": "application/json" });
      res.end("[]");
      return;
    }
    await dispatchToWorker(req, res);
  } catch (err) {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end(String(err));
  }
});

await new Promise((resolve) => tlsServer.listen(0, "127.0.0.1", resolve));
await new Promise((resolve) => controlServer.listen(0, "127.0.0.1", resolve));
process.stdout.write(`READY ${controlServer.address().port} ${tlsServer.address().port}\n`);

process.on("SIGTERM", async () => {
  tlsServer.close();
  controlServer.close();
  await mf.dispose();
  process.exit(0);
});
"""


def generate_self_signed_cert(cert_dir: Path) -> tuple[Path, Path, str]:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    subject = issuer = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "second-brain.example.test")])
    now = datetime.datetime.now(datetime.timezone.utc)
    san = x509.SubjectAlternativeName([
        x509.DNSName("second-brain.example.test"),
        x509.DNSName("oauth-redirect.googleusercontent.com"),
        x509.DNSName("gemini.google.com"),
    ])
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(minutes=5))
        .not_valid_after(now + datetime.timedelta(days=1))
        .add_extension(san, critical=False)
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True,
                key_encipherment=True,
                content_commitment=False,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=False,
                crl_sign=False,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
        .sign(key, hashes.SHA256())
    )
    spki_der = key.public_key().public_bytes(
        serialization.Encoding.DER,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    spki_b64 = base64.b64encode(hashlib.sha256(spki_der).digest()).decode("ascii")
    cert_path = cert_dir / "cert.pem"
    key_path = cert_dir / "key.pem"
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.TraditionalOpenSSL,
            serialization.NoEncryption(),
        )
    )
    return cert_path, key_path, spki_b64


class ThreadingTCPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    daemon_threads = True
    allow_reuse_address = True


def make_proxy_handler(tls_port: int):
    allowed_hosts = {
        "second-brain.example.test",
        "oauth-redirect.googleusercontent.com",
        "gemini.google.com",
    }

    class ConnectProxyHandler(socketserver.BaseRequestHandler):
        def handle(self):
            upstream = None
            try:
                self.request.settimeout(5)
                data = b""
                while b"\r\n\r\n" not in data and len(data) < 8192:
                    chunk = self.request.recv(4096)
                    if not chunk:
                        return
                    data += chunk
                first_line = data.split(b"\r\n", 1)[0].decode("ascii", errors="replace")
                parts = first_line.split(" ")
                if len(parts) < 2 or parts[0].upper() != "CONNECT":
                    self.request.sendall(b"HTTP/1.1 405 Method Not Allowed\r\n\r\n")
                    return
                host, _, port_str = parts[1].partition(":")
                if host.lower() not in allowed_hosts or port_str != "443":
                    self.request.sendall(b"HTTP/1.1 403 Forbidden\r\n\r\n")
                    return
                upstream = socket.create_connection(("127.0.0.1", tls_port), timeout=5)
                upstream.settimeout(5)
                self.request.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                sockets = [self.request, upstream]
                while True:
                    readable, _, _ = select.select(sockets, [], [], 5)
                    if not readable:
                        break
                    for sock in readable:
                        buf = sock.recv(65536)
                        if not buf:
                            return
                        other = upstream if sock is self.request else self.request
                        other.sendall(buf)
            except OSError:
                pass
            finally:
                if upstream is not None:
                    try:
                        upstream.close()
                    except OSError:
                        pass
                try:
                    self.request.close()
                except OSError:
                    pass

    return ConnectProxyHandler


def bridge_request(mf_port: int, method: str, path: str, headers: dict[str, str], body: bytes | None = None):
    conn = http.client.HTTPConnection("127.0.0.1", mf_port, timeout=15)
    conn.request(method, path, body=body, headers=headers)
    resp = conn.getresponse()
    raw = resp.read()
    conn.close()
    return resp.status, dict(resp.getheaders()), raw


def get_recorded_hops(mf_port: int) -> list[list[str]]:
    _, _, raw = bridge_request(mf_port, "GET", "/__test/hops", {})
    return json.loads(raw)


def clear_recorded_hops(mf_port: int) -> None:
    bridge_request(mf_port, "DELETE", "/__test/hops", {})


def parse_mcp_payload(headers: dict[str, str], raw: bytes) -> dict:
    ct = ""
    for k, v in headers.items():
        if k.lower() == "content-type":
            ct = v
            break
    text = raw.decode("utf-8")
    if "text/event-stream" in ct:
        for line in text.splitlines():
            if line.startswith("data: "):
                return json.loads(line[6:])
        raise AssertionError(f"Missing SSE data line: {text}")
    return json.loads(text)


def main() -> int:
    if not (ROOT / ".wrangler/oauth-build/index.js").exists():
        print("Missing .wrangler/oauth-build/index.js. Run wrangler deploy --dry-run first.", file=sys.stderr)
        return 1

    tmp_root = Path(tempfile.mkdtemp(prefix="sb-oauth-browser-"))
    bridge_proc = None
    bridge_err_file = None
    proxy_server = None
    try:
        cert_path, key_path, spki_b64 = generate_self_signed_cert(tmp_root)

        env = os.environ.copy()
        env["TEST_OWNER_SECRET"] = TEST_OWNER_SECRET
        env["TEST_LEGACY_TOKEN"] = TEST_LEGACY_TOKEN
        env["TEST_RESOURCE_URL"] = RESOURCE_URL
        env["TEST_TLS_CERT"] = str(cert_path)
        env["TEST_TLS_KEY"] = str(key_path)

        bridge_err_path = tmp_root / "bridge.err.log"
        bridge_err_file = open(bridge_err_path, "w", encoding="utf-8")
        bridge_proc = subprocess.Popen(
            ["node", "--input-type=module", "-e", BRIDGE_SCRIPT],
            cwd=str(ROOT),
            env=env,
            stdout=subprocess.PIPE,
            stderr=bridge_err_file,
            text=True,
        )

        ready_queue: queue.Queue[str | None] = queue.Queue()

        def _drain_stdout() -> None:
            assert bridge_proc is not None and bridge_proc.stdout is not None
            try:
                for line in bridge_proc.stdout:
                    ready_queue.put(line)
            finally:
                ready_queue.put(None)

        threading.Thread(target=_drain_stdout, daemon=True).start()

        deadline = time.monotonic() + 15.0
        mf_port = None
        tls_port = None
        while time.monotonic() < deadline:
            remaining = max(0.01, deadline - time.monotonic())
            try:
                line = ready_queue.get(timeout=min(0.25, remaining))
            except queue.Empty:
                if bridge_proc.poll() is not None:
                    break
                continue
            if line is None:
                break
            stripped = line.strip()
            if stripped.startswith("READY "):
                parts = stripped.split()
                mf_port = int(parts[1])
                tls_port = int(parts[2])
                break
        if mf_port is None or tls_port is None:
            bridge_err_file.flush()
            err_text = bridge_err_path.read_text(encoding="utf-8", errors="replace")
            raise RuntimeError(f"Miniflare bridge failed to start within 15s.\n{err_text}")

        proxy_server = ThreadingTCPServer(("127.0.0.1", 0), make_proxy_handler(tls_port))
        proxy_port = proxy_server.server_address[1]
        threading.Thread(target=proxy_server.serve_forever, daemon=True).start()

        # 1. DCR client registration
        dcr_status, _, dcr_raw = bridge_request(
            mf_port,
            "POST",
            "/oauth/register",
            {"Content-Type": "application/json"},
            json.dumps({
                "client_name": "Gemini browser test",
                "redirect_uris": [GOOGLE_REDIRECT_URI],
                "token_endpoint_auth_method": "none",
                "grant_types": ["authorization_code", "refresh_token"],
                "response_types": ["code"],
            }).encode("utf-8"),
        )
        assert dcr_status == 201, f"DCR failed: {dcr_status} {dcr_raw!r}"
        client_id = json.loads(dcr_raw)["client_id"]

        def build_auth_url(state: str) -> str:
            q = urllib.parse.urlencode({
                "response_type": "code",
                "client_id": client_id,
                "redirect_uri": GOOGLE_REDIRECT_URI,
                "code_challenge": PKCE_CHALLENGE,
                "code_challenge_method": "S256",
                "state": state,
                "scope": "mcp",
                "resource": RESOURCE_URL,
            })
            return f"{WORKER_ORIGIN}/oauth/authorize?{q}"

        profile_dir = tmp_root / "edge-profile"
        profile_dir.mkdir()

        with sync_playwright() as p:
            # Isolated browser profile via --user-data-dir equivalent (user_data_dir)
            ctx = p.chromium.launch_persistent_context(
                user_data_dir=str(profile_dir),
                channel="msedge",
                headless=True,
                ignore_https_errors=True,
                proxy={"server": f"http://127.0.0.1:{proxy_port}"},
                args=[f"--ignore-certificate-errors-spki-list={spki_b64}"],
            )
            page = ctx.new_page()
            console_errors: list[str] = []
            failed_requests: list[tuple[str, str]] = []
            page.on("console", lambda m: console_errors.append(m.text) if m.type == "error" else None)
            page.on("requestfailed", lambda r: failed_requests.append((r.url, str(r.failure))))

            # Case 1: Full Approve + Multi-Hop Redirect Chain (Worker 303 -> Google 302 -> Gemini 200)
            clear_recorded_hops(mf_port)
            console_errors.clear()
            failed_requests.clear()

            page.goto(build_auth_url("browser-state-approve"), wait_until="domcontentloaded")
            cookies = ctx.cookies(WORKER_ORIGIN)
            assert any(c["name"].startswith("__Host-oauth-consent-") for c in cookies), (
                f"Expected __Host-oauth-consent-* cookie, got {[c['name'] for c in cookies]}"
            )

            page.fill('input[name="owner_secret"]', TEST_OWNER_SECRET)
            page.click('button[value="approve"]')
            try:
                page.wait_for_url(lambda u: u.startswith(GEMINI_COMPLETE_PREFIX), timeout=5000)
            except Exception as exc:
                hops = get_recorded_hops(mf_port)
                raise AssertionError(
                    f"Approve redirect failed! current_url={page.url} "
                    f"hops={hops} console_errors={console_errors} "
                    f"failed_requests={failed_requests}"
                ) from exc

            hops = get_recorded_hops(mf_port)
            assert not console_errors, f"Unexpected console errors: {console_errors}"
            assert not failed_requests, f"Unexpected failed requests: {failed_requests}"
            assert [h[0] for h in hops] == [
                "oauth-redirect.googleusercontent.com",
                "gemini.google.com",
            ], f"Unexpected redirect hops: {hops}"

            final_params = urllib.parse.parse_qs(urllib.parse.urlsplit(page.url).query)
            assert final_params.get("state") == ["browser-state-approve"], final_params
            auth_code = final_params.get("code", [""])[0]
            assert auth_code, f"Missing authorization code in final URL: {page.url}"

            # Exchange code for token + call MCP tools/list
            tok_status, _, tok_raw = bridge_request(
                mf_port,
                "POST",
                "/oauth/token",
                {"Content-Type": "application/x-www-form-urlencoded"},
                urllib.parse.urlencode({
                    "grant_type": "authorization_code",
                    "client_id": client_id,
                    "redirect_uri": GOOGLE_REDIRECT_URI,
                    "code": auth_code,
                    "code_verifier": PKCE_VERIFIER,
                    "resource": RESOURCE_URL,
                }).encode("utf-8"),
            )
            assert tok_status == 200, f"Token exchange failed: {tok_status} {tok_raw!r}"
            tok_data = json.loads(tok_raw)
            assert tok_data.get("access_token") and tok_data.get("refresh_token"), tok_data

            mcp_status, mcp_headers, mcp_raw = bridge_request(
                mf_port,
                "POST",
                "/mcp/oauth",
                {
                    "Content-Type": "application/json",
                    "Accept": "application/json, text/event-stream",
                    "Authorization": f"Bearer {tok_data['access_token']}",
                },
                json.dumps({"jsonrpc": "2.0", "method": "tools/list", "params": {}, "id": 1}).encode("utf-8"),
            )
            assert mcp_status == 200, f"MCP tools/list failed: {mcp_status} {mcp_raw!r}"
            tools = [t["name"] for t in parse_mcp_payload(mcp_headers, mcp_raw)["result"]["tools"]]
            assert sorted(tools) == ["append", "connections", "get", "link", "list_recent", "recall", "remember"], tools

            # Case 2: Deny + Multi-Hop Redirect Chain
            clear_recorded_hops(mf_port)
            console_errors.clear()
            failed_requests.clear()

            page.goto(build_auth_url("browser-state-deny"), wait_until="domcontentloaded")
            page.click('button[value="deny"]')
            page.wait_for_url(lambda u: u.startswith(GEMINI_COMPLETE_PREFIX), timeout=5000)
            assert not console_errors, f"Unexpected console errors on deny: {console_errors}"
            deny_params = urllib.parse.parse_qs(urllib.parse.urlsplit(page.url).query)
            assert deny_params.get("error") == ["access_denied"], deny_params
            assert deny_params.get("state") == ["browser-state-deny"], deny_params

            # Case 3: Wrong owner secret rejected with 403
            page.goto(build_auth_url("browser-state-bad-secret"), wait_until="domcontentloaded")
            page.fill('input[name="owner_secret"]', "wrong-secret")
            with page.expect_response(lambda r: r.url.startswith(WORKER_ORIGIN + "/oauth/authorize") and r.request.method == "POST") as post_resp_info:
                page.click('button[value="approve"]')
            post_resp = post_resp_info.value
            assert post_resp.status == 403, f"Expected 403, got {post_resp.status}"
            assert "Authorization denied" in page.inner_text("body")

            ctx.close()

        print("PASS: Real Microsoft Edge OAuth multi-hop browser test passed (approve, token+MCP, deny, wrong-secret)")
        return 0
    finally:
        if proxy_server:
            proxy_server.shutdown()
            proxy_server.server_close()
        if bridge_proc:
            bridge_proc.terminate()
            try:
                bridge_proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                bridge_proc.kill()
        if bridge_err_file:
            bridge_err_file.close()
        shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
