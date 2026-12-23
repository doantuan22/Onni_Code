# Thiết kế bộ MCP Server mở rộng cho Agent trong OnniCode

- **Trạng thái**: Design only (không sửa code trong phạm vi order này)
- **Mục tiêu**: Mở rộng năng lực agent qua per-run MCP server nội bộ của OnniCode, chỉ giải quyết các điểm nghẽn có bằng chứng trong codebase, giữ nguyên Guard (`ONNI:ASK`), các hàng rào unattended, và cơ chế zero-config.

## 1. Các vấn đề đã xác minh và ánh xạ sang giải pháp

| ID | Vấn đề thực tế & bằng chứng (`file:line`) | Giải pháp thiết kế |
|---|---|---|
| **(a)** | Worker báo cáo & trao đổi qua shell `node "$ONNI_BIN" task ...` (`dispatch/prompts.ts:15-33`, `dispatch/task-cli.ts:1-9`, `orchestration/render.ts:127-129`), dễ lỗi quote/env trên Windows. `antigravity` không chạy được CLI này (`render.ts:116-129`), nên `reportSettledChildToParent` dùng `finalAssistantText(readEventsTail(runId, 100))` (`workflows/run/dispatch.ts:27-37,742-745`) và `childSettleReport` tổng hợp báo cáo với `evidence: []`, `checks: []` (`dispatch/engine.ts:313-355`). | `dispatch_report` + `dispatch_ask_manager` thay thế CLI shell cho các runner hỗ trợ MCP. **Lưu ý trung thực**: `antigravity` chưa có kênh MCP nên vẫn giữ fallback `childSettleReport` cho tới khi `agy` hỗ trợ MCP. |
| **(b)** | Flag của 19 lệnh `TASK_COMMANDS` (`dispatch/commands.ts:10-241`) chiếm `MANAGER_COMMANDS_MAX_CHARS = 2_600` (+`350` exchange + `300` assist) trong `PROMPT_MAX_CHARS` (`dispatch/prompt-budget.ts:13-44`). Vượt trần sẽ bị `clampLines` cắt thầm lặng (`commands.ts:253-264`, `prompt-budget.ts:17-18`), và `DISPATCH_PROMPT` lặp lại cú pháp flag (`prompts.ts:15-34`). | Chuyển tham số các lệnh tần suất cao/cấu trúc phức tạp sang JSON Schema của MCP `tools/list`, cắt phần mô tả flag trong system prompt để chỉ giữ luật điều phối (`AGENTS.md`). |
| **(c)** | Báo cáo dài bị cắt: `dispatchReportSchema.result` giới hạn `4_000` ký tự (`packages/contract/src/dispatch.ts:514`), `reportSettledChildToParent` cắt `result` ở `4_000` và `settle.text` ở `6_000` (`workflows/run/dispatch.ts:778,789`, `dispatch/engine.ts:365,372`) trước khi ghi `units/<id8>/report.md` (`dispatch.ts:848`). Nội dung gốc chỉ còn trong `<dataDir>/runs/<runId>.ndjson` (`runs/store.ts:70-76`) hoặc đọc từng trang 8 KB qua `peek --transcript`. | `dispatch_report` tự động lưu bản đầy đủ vào `units/<id8>/report-full.md` (khi vượt 4 KB) bên cạnh tóm tắt 4 KB; `dispatch_inspect` (`mode: "read_full_report"` & `"search_transcript"`) truy xuất trực tiếp có phân đoạn/lọc từ `.ndjson` đã redact. |
| **(d)** | `runVerify` chạy tuần tự từng lệnh trong `for (const command of resolved.commands)` (`workflows/run/verify.ts:227-279`), chung trần `VERIFY_TOTAL_TIMEOUT_MS = 280_000`, `VERIFY_MAX_COMMANDS = 10`, `VERIFY_COMMAND_TIMEOUT_MS = 120_000`, `VERIFY_MAX_RUNS_PER_WORKER = 3` (`packages/contract/src/dispatch.ts:101-103`). Chế độ `--baseline` cũng chạy tuần tự trên detached worktree (`verify.ts:399-417`). | `dispatch_verify` bổ sung tùy chọn chạy song song các check độc lập (`parallel: true`, worker pool giới hạn) và cache kết quả passing theo `(headSha, command)` trong `VERIFY_MAX_RUNS_PER_WORKER`, vẫn giữ nguyên `resolveVerifyCommands` & `buildVerifyEnv` (`dispatch/verify.ts:46-115`). |
| **(e)** | Trước đây manager chỉ thấy tail ngắn (`peekTail`), **nhưng nhánh này đã có `onni task peek --transcript [--page N]` (8 KB/trang, entry 2 KB) và `--diff [<path>]` (16 KB)** (`workflows/run/manager-controls.ts:415-505`, `dispatch/peek.ts:305-341`, `packages/contract/src/dispatch.ts:78-80,138-206`). | **Không nhân bản** `peek` cơ bản, `--transcript --page`, hay `--diff`. Chỉ bổ sung đúng phần còn thiếu qua `dispatch_inspect`: tìm kiếm/lọc theo regex hoặc loại event (`error`, `tool-error`, `tool`) không cần lật từng trang 8 KB, và đọc `report-full.md`. |
| **(f)** | `createAiderRepoMap` / `workerRepoMap` (`dispatch/repo-map.ts:116-198`, `dispatch/worker-context.ts:53-67`) chỉ chạy cho roster worker ở step đầu (`manager-controls.ts:241-251`), bỏ qua manager, continuation, non-roster, worktree dirty (`repo-map.ts:137`), `--scope` free-text (`repo-map.ts:118`), hoặc khi `building >= 1` (`repo-map.ts:154`), và bị khóa ở `TOKEN_BUDGET = 560` / `MAX_OUTPUT_BYTES = 2_400` (`repo-map.ts:14-16`). | Cung cấp tool `repo_map` on-demand dùng chung engine Tree-sitter + lock hàng đợi nối tiếp và cache theo `(repoRoot, headTreeSha, paths)`, phục vụ cả manager, worker và session resume mà không nhét vào opening prompt. |

---

## 2. Khả năng inject MCP theo từng runner (đã kiểm chứng)

Nguồn sự thật danh sách runner: `RUNNER_IDS` (`packages/work/src/core/agent-runner.ts:29`) và `PRIVATE_MCP_RUNNERS` (`packages/work/src/core/private-mcp.ts:49`). Cả hai điểm khởi tạo session (`workflows/run/agent-step.ts:478` và `workflows/run/continuation.ts:815`) đều gọi `privateMcpForLaunch` (`workflows/run/start.ts:157-170`).

| Runner | Inject per-run? | Cơ chế & Transport hỗ trợ | Bằng chứng (`file:line`) |
|---|---|---|---|
| `claude` | **Có** | `--mcp-config <0600 temp file>` + tự thêm `mcp__<server>` vào `--allowedTools` cho chế độ `dontAsk`. Hỗ trợ `stdio`, `http`, `sse`. | `core/claude-cli-runner.ts:446-450,475-486`; `core/private-mcp.ts:49,142-160` |
| `codex` | **Có (không `sse`)** | `thread/start\|resume` truyền `config` overrides dạng `mcp_servers.<name>`. Hỗ trợ `stdio` và streamable `http`; `sse` bị bỏ qua (`skipped`). | `core/codex-app-server-runner.ts:513,829-836`; `core/private-mcp.ts:49,167-184` |
| `opencode` | **Có** | Env `OPENCODE_CONFIG_CONTENT` merge qua `opencodeConfigContent`. Hỗ trợ `stdio` (`local`) và `http`/`sse` (`remote`). | `core/opencode-acp-runner.ts:118-121`; `core/private-mcp.ts:49,187-220` |
| `copilot` | **Có** | ACP `session/new\|load` truyền `mcpServers` dựa theo `agentCapabilities.mcpCapabilities`. Fixture xác nhận `http: true, sse: true`, `stdio` mặc định. | `core/copilot-acp-runner.ts:140`; `core/acp-session.ts:258-266`; `core/__fixtures__/copilot/tool-lifecycle.ndjson:3` |
| `commandcode` | **Có (không `sse`)** | ACP `session/new\|load` truyền `mcpServers`. Live capture xác nhận `mcpCapabilities: { http: true, sse: false }` (`stdio` và `http` chạy được). | `core/commandcode-acp-runner.ts:112`; `core/acp-session.ts:258-266`; `core/__fixtures__/commandcode/tool-lifecycle.ndjson:3` |
| `cursor` | **Không** | Không có flag/env inject MCP khi spawn (`-p --force --trust --output-format stream-json`). `supportsPrivateMcp('cursor') === false`. | `core/private-mcp.ts:20,49`; `core/private-mcp.test.ts:162-169`; `core/cursor-agent-runner.ts:89-96` |
| `cline` | **Chưa wire & chưa kiểm chứng** | `clineProfile` đã đặt `mcp: 'acp'` (`acp-session.ts:259` sẵn sàng), nhưng `'cline'` chưa có trong `PRIVATE_MCP_RUNNERS`. Live capture không quảng bá `mcpCapabilities`, nên nếu mở chỉ có `stdio` khả dĩ, chưa test thực tế. | `core/cline-acp-runner.ts:122`; `core/private-mcp.ts:49`; `core/__fixtures__/cline/tool-lifecycle.ndjson:3` |
| `antigravity` | **Chưa wire & chưa kiểm chứng** | Không có trong `PRIVATE_MCP_RUNNERS`. `buildAntigravityArgs` chỉ truyền `-p`, `--output-format`, `--model`, `--conversation`, `--settings`; chạy headless sandboxed với giới hạn argv Windows (`24_000` chars). | `core/private-mcp.ts:49`; `core/antigravity-runner.ts:52,74-86`; `core/antigravity-permissions.ts:1-20` |

**Hệ quả kiến trúc**: Dùng **Streamable HTTP** (`http`) làm transport chính (hỗ trợ đồng bộ cả 5 runner đã wire mà không dùng `sse`), kèm **stdio shim** (`node "$ONNI_BIN" mcp-stdio`) dự phòng cho ACP runner chỉ nhận `stdio` (như `cline` khi được kích hoạt).

---

## 3. Kiến trúc server & Danh sách MCP tools

Tách thành **2 logical MCP server** (hoặc 2 route group trên Hono server nội bộ, gom chung qua `onni-dispatch` và `onni-workspace`), nhưng **lọc danh sách tool theo role của session token** tại `tools/list` để worker không mang schema của manager:

- **`onni-dispatch`** (điều phối, báo cáo, kiểm tra chuyên sâu):
  - Worker thấy: `dispatch_report`, `dispatch_ask_manager`
  - Manager thấy: `dispatch_create`, `dispatch_inspect`, `dispatch_verify`, `dispatch_decide`
- **`onni-workspace`** (tri thức repo dùng chung):
  - Cả Manager & Worker thấy: `repo_map`

### 3.1 Schema tóm tắt cho từng tool

#### 1. `dispatch_report` (Worker — giải quyết a, b, c)
- **Input**: `{ status: 'done'|'partial'|'failed'|'blocked', result: string (<=4000, tóm tắt gửi parent), full_details?: string (<=65536, lưu ra report-full.md), evidence?: string[] (max 12), checks?: { command: string, exitCode: number }[] (max 10), verdict?: 'approve'|'changes'|'reject', suggestions?: string[] (max 8), side_effects?: string[], errors?: string[], confidence?: number, recommended_next_action?: string }`
- **Output**: `{ recorded: true, status, full_report_bytes?: number, truncated_for_parent: boolean }`
- **Luật bảo toàn**: Vẫn giữ ràng buộc `investigate` khi `status === 'done'` bắt buộc có `evidence.length > 0` (`workflows/run/dispatch.ts:624-626`).

#### 2. `dispatch_ask_manager` (Worker — giải quyết a, b)
- **Input**: `{ action: 'send'|'check', text?: string, kind?: 'question'|'objection'|'proposal', blocking?: boolean, evidence?: string[], options?: { id: string, title: string }[], recommend?: string, run_command?: string (chỉ bật khi ONNI_MANAGER_ASSIST=1), request_id?: string, wait_seconds?: number (<= ASSIST_WAIT_MAX_SECONDS) }`
- **Output**: `{ request_id: string, state: 'open'|'answered'|'declined'|'expired', answer?: string, chosen_option?: string, command_output?: { exitCode: number|null, tail: string[] } }`

#### 3. `dispatch_create` (Manager — giải quyết b)
- **Input**: ánh xạ thẳng `dispatchInputSchema` (`objective`, `title?`, `kind?: 'implement'|'review'|'investigate'`, `review_of?`, `scope?`, `max_cost?`, `success_criteria?`, `required_evidence?`, `allowed_tools?`, `backend?`, `model?`, `retry_limit?`, `after?`, `partId?`).
- **Output**: `{ id: string, id8: string, branch?: string, status: 'queued'|'running', pair?: { workerRunId: string, orderId: string, revision: number } }` (lỗi trả `isError: true` với lý do 409 từ `dispatchFromAgent` — commit WIP, cap, depth, budget, roster).

#### 4. `dispatch_inspect` (Manager — giải quyết c, e; bổ trợ chứ không lặp `onni task peek`)
- **Input**: `{ target: string (runId hoặc id8), mode: 'search_transcript'|'read_full_report', query?: string, kinds?: ('message'|'tool'|'error')[], cursor?: number (index event), offset?: number, max_bytes?: number (<= 8192) }`
- **Output**:
  - `search_transcript`: `{ targetId: string, matches: { seq: number, kind: string, snippet: string }[], next_cursor: number|null, total_events: number }` (đọc `resolveRunEventsPath`, chạy `redactRunText` trước khi cắt).
  - `read_full_report`: `{ targetId: string, source: 'report-full.md'|'last-assistant-message', text: string, bytes: number, total_bytes: number, next_offset: number|null }`.

#### 5. `dispatch_verify` (Manager — giải quyết d)
- **Input**: `{ target: string, only?: string[] (tối đa VERIFY_MAX_COMMANDS), baseline?: boolean, parallel?: boolean (default true với các lệnh đọc/kiểm tra an toàn hoặc cấu hình), use_cache?: boolean (default true) }`
- **Output**: `{ state: 'passed'|'failed'|'unavailable', source, headCommit?: string, durationMs: number, cached_hits: number, results: DispatchVerifyCommandResult[], baseline?: DispatchVerifyBaseline, runsUsed: number, runsMax: number, warnings: string[] }`
- **Ràng buộc an toàn**: Không có trường `command` tự do (`packages/contract/src/dispatch.ts:189-196`); chỉ chọn từ `resolveVerifyCommands`, giữ nguyên `buildVerifyEnv`, `VERIFY_MAX_RUNS_PER_WORKER = 3`, và `ONNI_DRY_RUN=1 -> unavailable`. Cache key là `(repoRoot, headSha, command, envHash)` (chỉ cache kết quả `passed` tại chính xác `headSha`, chỉ lưu in-memory/`.ai/onni/cache/`, xóa dễ dàng).

#### 6. `dispatch_decide` (Manager — giải quyết b)
- **Input**: `{ target: string, decision: 'accept'|'leave-out', note: string (3..1000 chars), criteria?: { n: number, state: 'met'|'not-met'|'unchecked', how?: string }[], manual?: boolean }`
- **Output**: `{ targetId: string, decision: 'accept'|'leave-out', verifiedAtHead?: string }` (từ chối nếu `accept` thiếu `verify` passing ở `HEAD` hiện tại mà không đặt `manual: true`, hoặc thiếu đánh giá từng `success_criteria`).

#### 7. `repo_map` (Manager & Worker — giải quyết f)
- **Input**: `{ paths?: string[] (thư mục/glob hoặc file tâm điểm), focus_symbols?: string[], max_tokens?: number (default 560, max 1200) }`
- **Output**: `{ state: 'ready'|'unavailable', tree_sha?: string, dirty_files_skipped?: number, bytes: number, map: string }`
- **Cải tiến so với `repo-map.ts`**:
  - Cho phép chạy trên worktree đang dirty bằng cách map các file tracked từ `HEAD^{tree}` (hoặc ghi rõ `dirty_files_skipped`), không trả `undefined` cứng như `repo-map.ts:137`.
  - Thay `if (building >= 1) return undefined` (`repo-map.ts:154`) bằng mutex promise queue (`await parserQueue`) để nhiều worker đồng thời vẫn nhận được map.
  - Vẫn giữ `trackedSourcePath` chống symlink/traversal (`repo-map.ts:73-93`) và loại bỏ source line/comment (`repo-map.ts:165`).

---

## 4. Transport, Lifecycle và Cấp phát Session Token

### 4.1 Transport & Lifecycle
- **Endpoint chính**: Mount Streamable HTTP MCP tại `/api/v1/mcp/:server` (`onni-dispatch`, `onni-workspace`) trên Hono server hiện tại (`packages/work/src/server/server.ts`), lắng nghe loopback và đi qua cùng lớp kiểm tra `Host` header (`server.ts:1148-1158`). Lý do không tạo daemon riêng: cần truy cập trực tiếp `RunManager`, `store`, `active`, `verifyFor`, và cache `repo-map` trong RAM, đồng thời không vi phạm "local cockpit, no extra process leak".
- **Stdio shim**: Lệnh `node "$ONNI_BIN" mcp-stdio --server <name>` đọc `ONNI_MCP_URL` + `ONNI_MCP_TOKEN` và chuyển tiếp JSON-RPC qua HTTP nội bộ (chỉ dùng cho runner ACP không hỗ trợ `http`, như `cline` khi được bật).
- **Lifecycle gắn với `ActiveRun`**:
  1. Trước khi spawn ở cả `agent-step.ts:478` và `continuation.ts:815`, engine tạo session token nếu `supportsAgentMcp(backend)` và `ONNI_AGENT_MCP=1` (hoặc default-on sau giai đoạn thử nghiệm).
  2. Cấu hình MCP server được gắn nối tiếp vào danh sách `PrivateMcpServer[]` truyền cho runner (ưu tiên không cho `.ai/onni/mcp.local.json` ghi đè tên `onni-dispatch` / `onni-workspace`).
  3. Với `claude`, token đi qua header trong temp file `0600` (`writeClaudeMcpConfig`, `claude-cli-runner.ts:479-485`) và xóa ngay khi process thoát; không truyền token qua `argv`.
  4. Khi `dropActive` hoặc run chuyển sang `TERMINAL_STATUSES`, token bị thu hồi ngay lập tức; `ONNI_MCP_TOKEN` được đăng ký vào `StreamRedaction` để không bao giờ rò ra `.ndjson` hay transcript UI.

### 4.2 Phân quyền (Manager vs Worker) & Bảo toàn hàng rào
- **Session Token**: 32-byte random CSPRNG (`crypto.randomBytes(32).toString('hex')`), map in-memory `tokenHash -> { runId, rootRunId, role: 'manager' | 'worker', treeDir }`. Khác biệt hoàn toàn với `ONNI_AUTH_TOKEN` (`server/auth-token.ts:4-7` vốn dùng để bảo vệ HTTP server từ bên ngoài; không chia sẻ `ONNI_AUTH_TOKEN` cho agent nếu không cần).
- **Kiểm tra hai lớp**:
  1. Token validation: `bearerMatches` (`auth-token.ts:21-28`, `timingSafeEqual` trên SHA-256). Từ chối `401` nếu thiếu/hết hạn (run đã settle).
  2. Role & Tree guard: Mọi tool của manager đều gọi lại `requireRootManager(caller)` và `requireSameTree(caller, target)` (`dispatch/access.ts:21-49`). Worker gọi tool của manager nhận lỗi `403`; manager đọc/verify run ở tree khác nhận `409`.
- **Giữ nguyên các hàng rào cũ**:
  - **Guard (`ONNI:ASK`)**: Không có MCP tool nào trả lời `pendingAsk` của worker hoặc mở khóa `awaitingAnswerSince`.
  - **Unattended fences**: `workflows/unattended.ts` (không auto-land) và `workflows/push-guard.ts` không thay đổi.
  - **`managerFullAccess`**: Lệnh `merge` vẫn giữ nguyên kiểm tra server-side và không đưa vào MCP v1.

---

## 5. Ngân sách Context-Cost, Fallback và Lộ trình Triển khai

### 5.1 Context-cost budget
- **Hiện trạng**: `MANAGER_COMMANDS_MAX_CHARS = 2_600` (`prompt-budget.ts:17`) + `350` exchange + `300` assist = tối đa `3_250` chars (~800–900 tokens) chỉ riêng bảng lệnh trong system prompt, cộng thêm giải thích flag trong `DISPATCH_PROMPT` (`prompts.ts:15-34`).
- **Mục tiêu MCP**:
  - **Worker (`3` tools)**: tổng schema `tools/list` ≤ **450 tokens** (~1.8 KB). Đổi lại cắt bỏ cú pháp flag của `report` và `ask-manager` (~550 chars) và tránh tool retry do sai cú pháp shell.
  - **Manager (`5` tools)**: tổng schema ≤ **850 tokens** (~3.4 KB). Rút gọn `compactManagerCommands` / `managerCommandsBlock` cho `create`, `verify`, `decide` (giảm ~1_100–1_400 chars prompt tĩnh, không còn nguy cơ `clampLines` cắt mất dòng cuối).
  - **Trần output từng lần gọi**: `dispatch_inspect` ≤ `8_192` bytes/call (`PEEK_TRANSCRIPT_PAGE_MAX_BYTES`); `dispatch_verify` giữ nguyên `VERIFY_TAIL_TOTAL_MAX_CHARS = 8_000`; `repo_map` mặc định `560` tokens / `2_400` bytes (tối đa `1_200` tokens / `4_800` bytes khi caller chủ động xin).

### 5.2 Fallback khi không có MCP
- Áp dụng cho `cursor`, `antigravity`, `cline` (khi chưa wire), chế độ `ONNI_AGENT_MCP=0`, hoặc chạy `onni run` không có cockpit server (`!dispatchReachable`, `manager-controls.ts:199-201`):
  1. Hàm điều phối prompt (`orchestration/render.ts`) kiểm tra `agentMcpActive(backend, env)`:
     - `true`: gắn server `onni-*` qua kênh `private-mcp.ts`, phát system prompt tinh gọn (bỏ flag CLI của các lệnh đã có MCP tương đương).
     - `false`: giữ nguyên 100% `workerCommandsBlock()` / `compactManagerCommands()` hiện tại để agent dùng `node "$ONNI_BIN" task ...`.
  2. `antigravity` tiếp tục dùng cơ chế plain final text + `childSettleReport` (`render.ts:127`, `dispatch/engine.ts:313-355`).
  3. **Zero-config**: Nếu bind HTTP MCP lỗi hoặc runner từ chối nạp temp config, emit `note` và tự động rơi về prompt CLI đầy đủ, tuyệt đối không làm fail startup.

### 5.3 Lộ trình triển khai & Tiêu chí đo lường

| Pha | Phạm vi triển khai | Tiêu chí thành công đo lường được |
|---|---|---|
| **Phase 0** | Mount `/api/v1/mcp/*` (Streamable HTTP) + `ONNI_MCP_TOKEN` + cờ `ONNI_AGENT_MCP` (mặc định OFF, cập nhật `.env.example`) + `dispatch_report` & `dispatch_ask_manager`. | - `0` lỗi report do quote shell / thiếu `ONNI_BIN` trên 5 runner MCP.<br>- Test auth pass 100%: worker gọi tool manager bị `403`, cross-tree bị `409`, token bị redact khỏi `.ndjson`.<br>- `claude`, `codex`, `opencode`, `copilot`, `commandcode` đều gọi được `dispatch_report` trong `ONNI_DRY_RUN=0` smoke run. |
| **Phase 1** | Thêm `dispatch_create`, `dispatch_inspect`, `dispatch_decide`, `repo_map` + rút gọn `compactManagerCommands` khi MCP bật. | - `managerCommandsBlock` giảm **>= 40%** ký tự (`2_600` → ≤ `1_500`), **0** trường hợp `clampLines` cắt dòng.<br>- `dispatch_inspect` tìm thấy `[error]`/`[tool-error]` trong transcript lớn (≥ 100 KB) trong **≤ 2 tool calls** thay vì đọc tuần tự mọi trang.<br>- `repo_map` phục vụ thành công worktree dirty & manager với p95 **< 2s** (serial queue không drop request). |
| **Phase 2** | Nâng cấp `dispatch_verify` (parallel pool + cache theo `headSha`) + kiểm chứng live và wire `cline` ACP (`stdio` shim) nếu pass fixture + đánh giá bật mặc định `ONNI_AGENT_MCP`. | - `dispatch_verify` trên repo có ≥ 3 check độc lập giảm thời gian chạy **>= 35%** mà output parity 100% với `formatVerify` / `DispatchVerifyResult`.<br>- Cache hit bỏ qua re-run cùng `headSha` khi retry.<br>- Không tăng chi phí token trung bình trên task đơn giản. |

---

## 6. Những gì cố ý KHÔNG đưa vào thiết kế

1. **Không bọc `ONNI_TREE_DIR` (`brief.md`, `order.md`, `notes.md`, `inbox/`) thành MCP tool**: Các tool đọc/ghi file gốc của mọi agent làm việc này trực tiếp, zero token schema, và hoạt động cả trên `cursor` lẫn `antigravity` (`dispatch/tree-fs.ts:1-150`).
2. **Không nhân bản `onni task peek` (compact list, `--transcript --page`, `--diff`)**: Đã có sẵn và hoạt động tốt trên nhánh này (`manager-controls.ts:415-505`, `dispatch/peek.ts`).
3. **Không đưa các lệnh CLI tần suất thấp / rủi ro cao vào MCP v1**: `merge` (`managerFullAccess`), `roster`, `budget`, `memory`, `plan`, `conflicts`, `message`, `cancel`, `redirect`, `tree` giữ nguyên qua `onni task` CLI để giữ ngân sách context-cost của MCP ở mức tối thiểu.
4. **Không biến `ONNI:ASK` (Guard) hoặc `ONNI:MONITORING` thành MCP tool**: Đây là trạng thái vòng đời turn do `RunManager` điều khiển; cho agent tự gọi tool để vượt hoặc giả lập sẽ phá vỡ hợp đồng Guard.
5. **Không ghi `.mcp.json` vào worktree**: Giữ nguyên nguyên tắc của `core/private-mcp.ts:7-10` — cấu hình MCP chỉ truyền qua launch channel hoặc temp file `0600`, không bao giờ xuất hiện trong `git status` của worktree.
6. **Không mở `dispatch_verify` thành arbitrary shell exec và không ép MCP lên `cursor`/`antigravity`**: Không thêm trường `command` tự do; không gắn MCP vào `cursor` (thiếu channel) hay `antigravity` (chưa kiểm chứng và bị giới hạn sandbox/argv).
