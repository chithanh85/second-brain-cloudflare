# 🧠 Second Brain v2.2 — Multilingual AI Memory Graph trên Cloudflare Workers

![Second Brain v2.2](repo_banner.png)

> Fork từ [rahilp/second-brain-cloudflare](https://github.com/rahilp/second-brain-cloudflare) — nâng cấp cho **tiếng Việt & đa ngôn ngữ**, **Memory Graph**, **Local ↔ Cloud Sync** và tích hợp chuẩn **OAuth 2.1 (Gemini Web)** cùng **Antigravity / Codex / Claude**.

---

## Có gì mới & Thay đổi so với bản gốc

| Thành phần | Bản gốc (v1.0) | Bản hiện tại (v2.2) |
|---|---|---|
| Embedding Model | `@cf/baai/bge-small-en-v1.5` | **`@cf/qwen/qwen3-embedding-0.6b`** |
| Vector Dimensions | 384 | **1024** |
| Context Window | 512 tokens | **32K tokens** |
| Ngôn ngữ | Chỉ English | **100+ ngôn ngữ** (hỗ trợ tốt tiếng Việt) |
| Memory Graph | ❌ | ✅ Auto-link (`>60%`), `link`, `connections`, multi-hop `recall` |
| Graceful Degradation | ❌ | ✅ Vectorize lỗi → tự động fallback `LIKE` trên D1 |
| Advanced Recall | Basic | ✅ Time-decay (`recency_weight`), MMR (`diversity`), `min_score`, snippet budget + `get(id)` |
| MCP Tool Hints | ❌ | ✅ `readOnlyHint` / `destructiveHint` / `openWorldHint` |
| Local ↔ Cloud Replica | ❌ | ✅ Đồng bộ 2 chiều idempotent (`local/local_brain.py`, `/sync/*`) |
| Gemini Web Auth | ❌ | ✅ **OAuth 2.1 + PKCE S256** tại `/mcp/oauth` (90d sliding TTL, tách biệt `/mcp`) |
| Phiên bản | 1.0.0 | **2.2.0** |

---

## Kiến trúc hệ thống (v2.2)

```text
AI Clients & Local Replica
├── Gemini Web ───────────────► /mcp/oauth  (OAuth 2.1 + PKCE S256 · 7 tools, không có forget)
│                               ├── /.well-known/oauth-authorization-server
│                               ├── /.well-known/oauth-protected-resource/mcp/oauth
│                               └── /oauth/{register,authorize,token} (KV + Rate Limit)
├── Antigravity / Codex / Claude ► /mcp     (Bearer AUTH_TOKEN · đủ 8 MCP tools)
├── Scripts / CI ───────────────► /capture, /list  (Bearer AUTH_TOKEN)
├── Local Brain (local_brain.py)► /sync/changes, /sync/upsert (Bearer AUTH_TOKEN)
└── Monitoring ─────────────────► /health   (Public · D1 + Graph + Vectorize status)
                                    │
                                    ▼
┌───────────────────────────────────────────────────────────────────────────┐
│ Cloudflare Worker (second-brain)                                          │
│ ├── Workers AI (@cf/qwen/qwen3-embedding-0.6b) → 1024-dim embeddings      │
│ ├── Cloudflare D1 (SQLite) → entries, edges (graph), sync_meta            │
│ ├── Cloudflare Vectorize   → semantic search (fallback SQL LIKE nếu lỗi)  │
│ └── Cloudflare KV + Rate Limiter → OAuth grants, tokens, 30 req/60s       │
└───────────────────────────────────────────────────────────────────────────┘
```

---

## Tính năng chính

### 🔐 Gemini Web OAuth 2.1 (`/mcp/oauth`)
- Tuân thủ MCP OAuth 2.1: Dynamic Client Registration (DCR), PKCE `S256`, audience-bound access token (1 giờ), refresh token (90 ngày sliding idle TTL tự gia hạn mỗi lần refresh) và tự gia hạn DCR registration (180 ngày, tự renew qua mốc nửa hạn 90 ngày khi vẫn hoạt động) qua `@cloudflare/workers-oauth-provider`.
- Chỉ chấp nhận callback URI chính thức của Google (`oauth-redirect*.googleusercontent.com` đường dẫn `/r/*` hoặc `/a/*`), xác thực bằng **Owner Secret** riêng trên trang consent do Worker host (có cookie `__Host-oauth-consent-*`, kiểm tra `Origin` nghiêm ngặt, giới hạn body form 4 KB và rate limiting 30 req/60s).
- **Safe mode theo thiết kế:** Client OAuth dùng được `remember`, `recall`, `get`, `append`, `list_recent`, `link`, `connections`; tool xóa `forget` bị vô hiệu hóa trên `/mcp/oauth` và chỉ mở ở `/mcp` Bearer legacy. Các tool đều gắn MCP annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`).
- Nếu chưa cấu hình đủ `OAUTH_KV`, `OAUTH_RATE_LIMITER`, `OAUTH_OWNER_SECRET` và `OAUTH_RESOURCE_URL`, nhánh `/mcp/oauth` tự fail-closed trả HTTP `503`. Xem hướng dẫn chi tiết tại [docs/GEMINI_OAUTH.md](docs/GEMINI_OAUTH.md).

### 🔄 Đồng bộ 2 chiều Local ↔ Cloud (`v2.1`)
- Đồng bộ các memory global giữa kho local và Cloudflare D1 theo cơ chế incremental/idempotent qua `sync_meta` (`updated_at`, `origin`, `deleted_at` tombstones).
- Kho local là bản chính; các ghi chú theo scope repo riêng chỉ lưu ở local, không tự đẩy lên cloud chung.
- Khi cả hai phía cùng sửa một ID, bản local thắng và được đẩy lên với timestamp mới hơn.
- Lệnh CLI:
  - Đồng bộ 2 chiều: `python local/local_brain.py sync`
  - Chỉ kéo từ cloud: `python local/local_brain.py sync --pull-only`
  - Chỉ đẩy lên cloud: `python local/local_brain.py sync --push-only`
  - Runner Windows: [local/sync-second-brain.ps1](local/sync-second-brain.ps1) đọc `SECOND_BRAIN_TOKEN` và `SECOND_BRAIN_REMOTE_URL` từ environment và ghi log gọn tại `%LOCALAPPDATA%\SecondBrain\sync.log`.

### 🕸️ Memory Graph & Advanced Recall (`v2.0`)
- Tự động tạo edge 2 chiều giữa entry mới và các entry tương đồng (`score >= 0.6`, tối đa 3 liên kết).
- `recall` hỗ trợ `hops` (`0–3` tầng đồ thị), `recency_weight` (time-decay theo nhóm tag `task`/`work`/`context`), `diversity` (MMR), và `min_score`.
- Nếu Vectorize gặp sự cố, `recall` tự động fallback sang tìm kiếm từ khóa SQL `LIKE` trên D1 mà không làm gián đoạn luồng làm việc.

---

## Cài đặt & Deploy

### Yêu cầu
- Node.js 18+
- Tài khoản Cloudflare (Free tier đáp ứng tốt cho sử dụng cá nhân)
- Python 3.10+ (tùy chọn cho `local/local_brain.py` và regression test trình duyệt)

### Các bước triển khai cơ bản

```bash
# 1. Clone repo & cài dependencies
git clone https://github.com/chithanh85/second-brain-cloudflare.git
cd second-brain-cloudflare
npm install

# 2. Đăng nhập Cloudflare
npx wrangler login

# 3. Tạo database D1 & Vectorize index (1024 dimensions cho qwen3-embedding-0.6b)
npm run db:create
npm run vectors:create
# → Cập nhật database_id của bạn vào wrangler.toml

# 4. Migrate schema lên D1 remote
npm run db:migrate:remote

# 5. Đặt token cho legacy /mcp, REST API và Local Sync
npx wrangler secret put AUTH_TOKEN

# 6. Cấu hình OAuth trong wrangler.toml:
#    - Chỉ dùng legacy (/mcp, REST, Sync): xóa các block [vars] (OAUTH_RESOURCE_URL),
#      [[kv_namespaces]] (OAUTH_KV) và [[ratelimits]] (OAUTH_RATE_LIMITER) khỏi wrangler.toml.
#    - Nếu bật Gemini Web OAuth: tạo OAUTH_KV riêng, cập nhật id + OAUTH_RESOURCE_URL của bạn và đặt secret:
npx wrangler secret put OAUTH_OWNER_SECRET

# 7. Deploy Worker (hoặc copy ra wrangler.local.toml đã gitignore và chạy npm run deploy:local)
npm run deploy
```

URL sau khi deploy có dạng `https://second-brain.<your-subdomain>.workers.dev`. Xem thêm runbook kích hoạt OAuth đầy đủ trong [docs/GEMINI_OAUTH.md](docs/GEMINI_OAUTH.md).

---

## Tích hợp với AI Client

### Gemini Web (OAuth 2.1 — không dùng Bearer token tĩnh)
1. Trong Gemini Web (Connected Apps / Custom MCP), nhập URL:
   `https://second-brain.<your-subdomain>.workers.dev/mcp/oauth`
2. Để trống **OAuth Client ID** và **Client Secret** để Gemini tự đăng ký qua DCR.
3. Trình duyệt chuyển tới trang consent của Worker — kiểm tra đúng domain Worker của bạn, nhập `OAUTH_OWNER_SECRET` và bấm **Authorize**.

Chi tiết bảo mật, xử lý lỗi consent (`OAUTH_BROWSER_SESSION`, `OAUTH_CONSENT_EXPIRED`) và quy trình kiểm chứng xem tại [docs/GEMINI_OAUTH.md](docs/GEMINI_OAUTH.md).

### Antigravity / Codex / Claude Desktop (Legacy Bearer `/mcp`)

- **Antigravity (`~/.gemini/antigravity/mcp_config.json`)** hoặc **Claude Desktop (`claude_desktop_config.json`)**:
  ```json
  {
    "mcpServers": {
      "second-brain": {
        "command": "npx",
        "args": [
          "-y",
          "mcp-remote",
          "https://second-brain.<your-subdomain>.workers.dev/mcp",
          "--header",
          "Authorization:Bearer <your-auth-token>"
        ]
      }
    }
  }
  ```
- **Codex CLI (`~/.codex/config.toml`)**:
  ```toml
  [mcp_servers.second-brain]
  command = "npx"
  args = [
    "-y",
    "mcp-remote",
    "https://second-brain.<your-subdomain>.workers.dev/mcp",
    "--header",
    "Authorization:Bearer <your-auth-token>"
  ]
  ```

Có thể tham khảo thêm mẫu system prompt cho agent tại [CLAUDE_INSTRUCTIONS.md](CLAUDE_INSTRUCTIONS.md).

---

## MCP Tools & REST API

### MCP Tools

| Tool | Tham số chính | OAuth (`/mcp/oauth`) | Legacy (`/mcp`) | Annotations | Mô tả |
|---|---|---|---|---|---|
| `remember` | `content`, `tags?`, `source?` | ✅ | ✅ | `readOnlyHint: false`, `destructiveHint: false` | Lưu ghi chú mới, chặn trùng lặp (`>=95%`), cảnh báo (`>=85%`), auto-link (`>=60%`) |
| `recall` | `query`, `topK?`, `tag?`, `hops?`, `recency_weight?`, `diversity?`, `min_score?` | ✅ | ✅ | `readOnlyHint: true` | Tìm kiếm ngữ nghĩa + duyệt đồ thị + MMR + fallback SQL (snippet `<=1500`, tổng `<=12000` ký tự) |
| `get` | `id` | ✅ | ✅ | `readOnlyHint: true` | Đọc toàn bộ nội dung gốc không cắt ngắn của 1 ghi chú theo ID |
| `append` | `id`, `addition` | ✅ | ✅ | `readOnlyHint: false`, `destructiveHint: false` | Nối cập nhật có timestamp vào ghi chú đã có |
| `list_recent` | `n?`, `tag?` | ✅ | ✅ | `readOnlyHint: true` | Liệt kê ghi chú mới nhất (snippet `<=1500`, tổng `<=12000` ký tự) |
| `link` | `source_id`, `target_id`, `relation?` | ✅ | ✅ | `readOnlyHint: false` | Tạo cạnh đồ thị (`related`, `extends`, `contradicts`, `depends_on`) |
| `connections` | `id`, `depth?` (`1–3`) | ✅ | ✅ | `readOnlyHint: true` | Xem các ghi chú liên kết quanh một node |
| `forget` | `id` | ❌ | ✅ | `readOnlyHint: false`, `destructiveHint: true` | Xóa ghi chú, vector và edges (khóa trên OAuth) |

### REST & Sync Endpoints

```bash
# Lưu ghi chú qua REST
curl -X POST https://second-brain.<your-subdomain>.workers.dev/capture \
  -H "Authorization: Bearer <your-auth-token>" \
  -H "Content-Type: application/json" \
  -d '{"content": "Nội dung ghi chú", "tags": ["tag1"], "source": "api"}'

# Liệt kê ghi chú gần nhất
curl "https://second-brain.<your-subdomain>.workers.dev/list?n=10" \
  -H "Authorization: Bearer <your-auth-token>"

# Health check (không cần auth)
curl https://second-brain.<your-subdomain>.workers.dev/health
```

Ví dụ output `/health`:

```json
{
  "version": "2.2.0",
  "timestamp": "2026-12-13T10:00:00.000Z",
  "database": { "ok": true, "entries_count": 42 },
  "graph": { "ok": true, "edges_count": 15 },
  "vectorize": { "ok": true },
  "status": "healthy"
}
```

---

## Kiểm thử & Phát triển local

### Bộ test tự động (offline, cô lập, không chạm dữ liệu production)

```powershell
# TypeScript typecheck
npm run check

# Regression test cho Local Brain & bidirectional sync
npm run test:local

# OAuth integration tests trên Miniflare (DCR, PKCE, consent, token, isolation, rate limit)
npm run test:oauth

# Real-browser Microsoft Edge regression test (kiểm tra đa hop redirect & CSP)
# Yêu cầu Python: pip install playwright cryptography (và đã cài Microsoft Edge)
npm run test:oauth:browser
```

### Chạy dev server với Wrangler

```powershell
# Tạo .dev.vars với AUTH_TOKEN=test-token-local (và các biến OAuth test nếu cần)
npm run db:migrate
npx wrangler dev --experimental-vectorize-bind-to-prod
```

---

## Stack

| Service / Thư viện | Vai trò |
|---|---|
| Cloudflare Workers | Runtime serverless |
| Cloudflare D1 | SQLite (`entries`, `edges`, `sync_meta`) |
| Cloudflare Vectorize | Vector search index (1024-dim, cosine) |
| Workers AI (`@cf/qwen/qwen3-embedding-0.6b`) | Text → Embedding đa ngôn ngữ (32K context) |
| Cloudflare KV (`OAUTH_KV`) | Lưu client DCR, consent transaction, grant & token |
| Workers Rate Limiting | Giới hạn 30 req/60s theo IP và route trên endpoint OAuth |
| `@cloudflare/workers-oauth-provider` + MCP SDK | OAuth 2.1 Server + MCP HTTP/SSE handler |

---

## License

[MIT](LICENSE)
