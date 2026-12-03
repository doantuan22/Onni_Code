# Báo Cáo Kiểm Tra & Đánh Giá Bộ Chức Năng Hệ Thống OnniCode

> **Vai trò thực hiện:** Kiểm tra & Đánh giá hệ thống (System Auditor & Product Evaluator)
> **Ngày thực hiện:** 2026-12-03, **cập nhật 2026-12-04** sau đợt gỡ tính năng (mục 4)
> **Phạm vi khảo sát:** Toàn bộ monorepo OnniCode (`packages/work`, `packages/web`, `packages/contract`, `packages/api-client`, `packages/desktop`)
> **Mục tiêu:** Phân loại toàn bộ tính năng thành 3 nhóm hành động rõ ràng: **Cần tối ưu**, **Bảo trì & Nâng cấp**, và **Đánh giá & Loại bỏ** — dựa trên giá trị sử dụng thực tế, chi phí bảo trì mã nguồn và mức độ phù hợp thương mại (local-first AI coding cockpit).

> **Cách đo:** số dòng trong báo cáo là số dòng **không trống**, không tính file test (ví dụ `run.ts`: 3.421 dòng không trống, 3.709 dòng cả file).
> **Giới hạn bằng chứng:** dự án không có telemetry, nên mọi nhận định về mức độ sử dụng ("ít dùng", tỷ lệ người dùng) là **giả định chưa được kiểm chứng**. Desktop shell, GitHub/Jira/Linear và phần lớn Nhóm 2 chưa được kiểm chứng kỹ.

---

## 1. Tổng Quan Hiện Trạng Hệ Thống

OnniCode có kiến trúc lõi rất tốt: **local-first**, **zero-config**, chạy mỗi task trong một **git worktree độc lập**, hợp đồng API chuẩn hóa bằng Zod (`@onni/contract`) và realtime bằng SSE + 1 WebSocket bus. Đợt gỡ tính năng đã giảm đáng kể **phình tính năng**; phần còn lại chủ yếu là **độ phức tạp tập trung cục bộ**.

| Chỉ số đo thực tế từ mã nguồn | Giá trị | Nhận xét đánh giá |
| --- | --- | --- |
| Số module backend (`packages/work/src/*`) | 11 thư mục (~83.600 dòng; cả `src` ~89.600) | Tập trung ở `server` (22.7k), `workflows` (20.0k), `core` (16.2k) |
| File đơn lớn nhất | [`run.ts`](../packages/work/src/workflows/run.ts) (**3.397 dòng**), [`server.ts`](../packages/work/src/server/server.ts) (**2.470 dòng**) | Điểm nghẽn bảo trì & rủi ro regression cao |
| Số màn hình Settings | **20 mục** (9 project + 11 global, **8.746 dòng**) | Vẫn nhiều so với triết lý "zero-config" |
| Số view trong Task Workspace | **12 `ViewId`** (9 tab deep-link) | Nhiều tab ít dùng gây phân tán giao diện chính |
| Số Agent Backend hỗ trợ | **7 runner** (`claude`, `codex`, `opencode`, `cursor`, `copilot`, `cline`, `antigravity`) | 3 runner ACP (`cline`, `copilot`, `opencode`) trùng phần lớn mã nguồn (~555–558 dòng/file) |
| Đợt gỡ tính năng | 552 file thay đổi, **+1.690 / −37.808 dòng** (theo git, gồm cả test và tài liệu) | Chi tiết ở mục 4 |

```mermaid
flowchart LR
    A["Toàn bộ bộ chức năng OnniCode"] --> B["NHÓM 1: CẦN TỐI ƯU<br/>(Giữ lại, tinh gọn & tái cấu trúc)"]
    A --> C["NHÓM 2: BẢO TRÌ & NÂNG CẤP<br/>(Lõi thương mại & lợi thế cạnh tranh)"]
    A --> D["NHÓM 3: ĐÁNH GIÁ & LOẠI BỎ<br/>(Đã thực hiện, còn 1 mục)"]

    B --> B1["20 mục Settings & Task Workspace 12 views"]
    B --> B2["File lớn run.ts / server.ts & 3 ACP runners trùng lặp"]
    B --> B3["Dashboard 4.9k dòng, Design Mode, Meetings"]

    C --> C1["Git Worktree + Diff/PR + Review Gate"]
    C --> C2["Task Thread, Multi-Project, Desktop Shell"]
    C --> C3["Manager-Worker, Automations, Security/Limits"]

    D --> D1["Đã gỡ: manager-eval, TesterArmy, Inbox, Compare Variants, webhooks, server-install, trình sửa đồ thị, pi/junie"]
    D --> D2["Giữ theo quyết định: Bookmarklets"]
```

---

## 2. Nhóm 1: Các Chức Năng CẦN TỐI ƯU (Optimize)

Đây là các chức năng **có giá trị thực tế** cho sản phẩm hoặc cho vận hành kỹ thuật, nhưng hiện tại đang bị **phình to, trùng lặp mã nguồn, trải nghiệm rườm rà hoặc thiếu ổn định**. Cần giữ lại nhưng phải tái cấu trúc và tinh gọn.

### 2.1. Bảng Settings còn nhiều mục (20 phân mục — 8.746 dòng)
- **Vị trí:** [`registry.tsx`](../packages/web/src/routes/settings/registry.tsx), `packages/web/src/routes/settings/`
- **Vấn đề:** Còn 9 mục Project Settings và 11 mục Global Settings (từ `bookmarklets`, `agent-permissions` riêng cho Antigravity, `manager-memory`, `secrets` vs `workspace-secrets`, `instructions` vs `global-instructions`...). Điều này mâu thuẫn với định vị **zero-config**.
- **Hướng tối ưu:**
  - Hợp nhất các cặp trùng ngữ cảnh: gộp `Project instructions` + `Global instructions` thành tab trong 1 mục `Instructions`; gộp `Project secrets` + `Workspace secrets` thành 1 mục `Secrets`; gộp `Agent permissions` (hiện chỉ phục vụ Antigravity) vào `Agents`.
  - Rút gọn từ 20 mục xuống khoảng **8–10 mục lõi** trực quan.

### 2.2. Kiến trúc lõi đơn khối (`run.ts`, `server.ts`, `task-thread/`)
- **Vị trí:**
  - [`run.ts`](../packages/work/src/workflows/run.ts) (**3.397 dòng**)
  - [`server.ts`](../packages/work/src/server/server.ts) (**2.470 dòng**)
  - [`git-changes.ts`](../packages/work/src/server/git-changes.ts) (**1.074 dòng**)
  - `packages/web/src/routes/task-thread/` (**11.702 dòng**, 46 file)
- **Vấn đề:** `run.ts` vẫn rất lớn dù đã tách nhiều module sang `workflows/run/` (`execute.ts`, `continuation.ts`, `dispatch.ts`, `settlement.ts`, `monitoring.ts`…, ~13.800 dòng). `task-thread` là bề mặt quan trọng nhất nhưng quá dày đặc logic.
- **Hướng tối ưu:** Tiếp tục chuyển phần logic còn lại trong `run.ts` vào các module đã có trong `workflows/run/`. Chuẩn hóa tách biệt state machine và I/O để giảm lỗi hồi quy.

### 2.3. Trùng lặp mã nguồn ở nhóm Agent Runner chuẩn ACP
- **Vị trí:**
  - [`cline-acp-runner.ts`](../packages/work/src/core/cline-acp-runner.ts) (558 dòng)
  - [`copilot-acp-runner.ts`](../packages/work/src/core/copilot-acp-runner.ts) (558 dòng)
  - [`opencode-acp-runner.ts`](../packages/work/src/core/opencode-acp-runner.ts) (555 dòng)
- **Vấn đề:** `cline`, `copilot` và `opencode` lặp lại phần lớn boilerplate quản lý tiến trình ACP, mapping sự kiện và xử lý lỗi.
- **Hướng tối ưu:** Trích xuất `BaseAcpRunner` cho 3 runner này (`acp-client.ts` + `acp-ui-mapper.ts` đã có sẵn); mỗi backend chỉ khai báo cấu hình spawn, auth probe và flag đặc thù.

### 2.4. Task Workspace quá nhiều View/Tab (12 `ViewId`, 5.728 dòng)
- **Vị trí:** [`layout-state.ts`](../packages/web/src/routes/task-workspace/layout-state.ts) (993 dòng)
- **Vấn đề:** Một task đang gánh tới 12 loại view (`session`, `changes`, `commits`, `files`, `files-tree`, `editor`, `browser`, `tree`, `graph`, `notes`, `pair`, `terminal`). Hệ thống lưu layout đa cột phức tạp (`layout-state.ts` gần 1.000 dòng) cho một tác vụ vốn xoay quanh **Chat + Changes + Terminal**.
- **Hiện đã có:** `Graph` chỉ hiện khi task có workflow, `One & One` chỉ hiện khi có pair, `Terminal` chỉ hiện khi được phép (`taskStripViews`).
- **Hướng tối ưu:** Tinh gọn thanh tab mặc định về 4–5 bề mặt cốt lõi (`Chat`, `Changes`, `Files`, `Preview`, `Terminal drawer`). Gộp `Commits` vào `Changes`, đưa `Notes` vào menu phụ hoặc chỉ hiện khi có dữ liệu.

### 2.5. Dashboard quá nặng cho cockpit local (4.941 dòng UI + backend riêng)
- **Vị trí:** `packages/web/src/routes/dashboard/` (22 file), `packages/work/src/workspace/dashboard*.ts`, `packages/work/src/server/dashboard.ts`
- **Vấn đề:** Gồm quá nhiều phân mảnh (overview, trends, costs, cost-visuals, insights, feed, queue, automations, export-menu/rows) gần giống một sản phẩm BI/Analytics doanh nghiệp, trong khi OnniCode là công cụ local của lập trình viên.
- **Hướng tối ưu:** Cắt giảm các biểu đồ/xu hướng ít giá trị hành động; giữ lại đúng **3 khối có ích thực tế**: (1) Trạng thái hàng đợi & task đang chạy/cần chú ý, (2) Chi phí & Token theo ngày/project/backend, (3) Tỷ lệ thành công & thời gian chạy.

### 2.6. Design Mode / Task Preview (2.321 dòng)
- **Vị trí:** `packages/web/src/routes/task-preview/`, [`preview.ts`](../packages/work/src/server/routes/preview.ts)
- **Vấn đề:** Tính năng chọn phần tử UI trên trang web đang chạy để gửi prompt cho agent có **giá trị thương mại & demo cao** (giả định). Reverse proxy chỉ nhận địa chỉ `http://` loopback (chủ đích: không tự bỏ qua xác thực chứng chỉ). WebSocket HMR đã được chuyển tiếp; chưa thấy proxy xử lý riêng header CSP, nên trang có CSP nghiêm ngặt có thể chặn script được chèn (chưa chạy thử).
- **Hiện đã có:** URL dev server in ra terminal được tự nhận diện và liệt kê.
- **Hướng tối ưu:** Kiểm thử và xử lý CSP, làm rõ trạng thái lỗi, nối URL đã nhận diện vào Design Mode thuận tiện hơn.

### 2.7. Meetings — Phòng họp đa Agent (886 dòng BE + 412 dòng FE)
- **Vị trí:** [`orchestrator.ts`](../packages/work/src/meetings/orchestrator.ts), `packages/web/src/routes/meetings/`
- **Vấn đề:** Là tính năng mới (cho phép nhiều agent tranh luận, `@tag`, ghi chú và chốt quyết định). Hiện đứng tách rời, **chồng chéo về khái niệm** với *Manager–Worker* và *One & One* (`pair`); chưa thấy luồng chuyển quyết định thành task.
- **Hiện đã có:** giới hạn số lượt tự động (`maxAutoTurns`, mặc định 4).
- **Hướng tối ưu:** Thêm luồng *Meeting Decisions → Create Task / Roster Plan*; cân nhắc thêm ngân sách token/chi phí mỗi phiên.

---

## 3. Nhóm 2: Chức Năng ĐÃ PHÙ HỢP — Đưa Vào Nhóm BẢO TRÌ & NÂNG CẤP (Maintain & Upgrade)

Đây là **bộ xương sống tạo nên giá trị thực và lợi thế cạnh tranh thương mại** của OnniCode. Các chức năng này đã được thiết kế đúng triết lý, cần duy trì ổn định, bảo trì định kỳ và đầu tư nâng cấp chất lượng (UX, độ tin cậy, hiệu năng).

| STT | Chức năng / Phân hệ | Vị trí chính | Lý do giữ vững & Hướng nâng cấp |
| --- | --- | --- | --- |
| 1 | **Git Worktree Isolation & Diff Engine** | [`git-worktree.ts`](../packages/work/src/git-worktree.ts), [`git-diff-base.ts`](../packages/work/src/git-diff-base.ts), `worktree-lifecycle/` | **Giá trị cốt lõi số 1** của sản phẩm: chạy song song nhiều agent không đụng nhánh làm việc. Nâng cấp: tối ưu tốc độ tạo/dọn worktree trên Windows và chuẩn hóa template setup script. |
| 2 | **Task Execution, Live Stream (SSE/WS) & Review/PR Flow** | `runs/`, `server/ws.ts`, `task-thread/`, `task-git/` | Trải nghiệm trực quan theo dõi bước chạy, tool call, token, diff và mở Draft PR qua `gh` (không tự merge). Nâng cấp: tối ưu hiệu năng render thread dài và trải nghiệm review inline. |
| 3 | **Multi-Agent Core Seam (Top Tier Backends)** | `core/agent-runner.ts`, `claude-cli-runner.ts`, `codex-app-server-runner.ts`, `antigravity-runner.ts`, `cursor-agent-runner.ts` | Không khóa chặt người dùng vào 1 nhà cung cấp AI là điểm bán hàng mạnh nhất. Nâng cấp: hoàn thiện cơ chế tự động failover & context compaction (`ONNI_FAILOVER`, `ONNI_CONTEXT_COMPACTION`) để mở mặc định có kiểm soát trong Settings. |
| 4 | **Manager–Worker & Task Dispatch (Live Roster)** | `dispatch/`, [`manager-worker.ts`](../packages/work/src/workflows/manager-worker.ts), `runs/worker-branch-cleanup.ts` | Điểm khác biệt thương mại lớn so với các coding agent đơn lẻ: 1 manager điều phối nhiều worker theo scope, có budget/depth cap và tự dọn nhánh đã merge. Nâng cấp: làm trực quan hơn giao diện theo dõi cây task (`task-tree`) và tiến độ từng worker. |
| 5 | **Multi-Project Registry & Global Tasks** | `workspace/projects.ts`, [`global-tasks.tsx`](../packages/web/src/routes/global-tasks.tsx) | Rất thực tế cho lập trình viên làm nhiều repo cùng lúc. Đã có `Cmd/Ctrl+K` tìm xuyên repo (gồm transcript). Nâng cấp: cải thiện kết quả tìm kiếm và cân nhắc nhóm dự án do người dùng đặt. |
| 6 | **Desktop Shell (Tauri 2) & Local Version Layout** | `packages/desktop/`, [`self-update/`](../packages/work/src/self-update/) *(nên đổi tên thư mục thành `versions/`)* | Đóng gói sản phẩm thương mại hoàn chỉnh (tray, single-instance, sidecar auto-restart, support bundle, Windows NSIS installer). Nâng cấp: hoàn thiện ký số (code signing) cho Windows/macOS và trải nghiệm onboarding lần đầu. |
| 7 | **GitHub & Issue Tracker Integration (Jira / Linear)** | `routes/github/`, `routes/tracker/`, `server/routes/github.ts`, `tracker.ts` | Kết nối trực tiếp quy trình làm việc của team phần mềm (nhận issue → giao agent → tạo PR). Nâng cấp: lưu credential tracker mã hóa vào OS Keychain thay vì file `.env` plaintext trong `tracker-connections/`. |
| 8 | **Automations (GitHub Events & Cron Schedule)** | `automations/`, `routes/automations/` | Rất hữu ích cho review PR tự động, triage issue, chạy tác vụ định kỳ local. Đã có 6 template (gồm dependency bump, security advisories). Nâng cấp: bổ sung PR Review và Failing CI Fix. |
| 9 | **Skills, Agent Config & Prompt Templates** | `skills*.ts`, `agent-config/`, `routes/skills.tsx` | Tái sử dụng quy trình chuẩn của cá nhân/đội nhóm và quản lý file config gốc của từng agent tại 1 nơi. |
| 10 | **Run Limits, Unattended Safety, Secret Store & Loopback Security** | `workflows/limits.ts`, `push-guard.ts`, `workspace/secrets.ts`, `server/` guards | Hàng rào an toàn bắt buộc để sản phẩm đủ chuẩn thương mại (chống vượt chi phí, chống tự push, lọc secret khỏi log, mã hóa keychain). |
| 11 | **Integrated Task/Project Terminal** | `routes/terminal/`, `task-workspace/terminal-drawer.tsx` | Rất tiện khi cần chạy lệnh kiểm tra hoặc gỡ rối trực tiếp ngay trong worktree của task. |

---

## 4. Nhóm 3: Kết Quả ĐÁNH GIÁ & LOẠI BỎ

### 4.1. Đã gỡ (nhánh `dev`, chưa push)

| Tính năng | Commit | Ghi chú tương thích |
| --- | --- | --- |
| Tích hợp TesterArmy e2e và mục Settings `External integrations` | `b52b08a5` | Planner vẫn nhận diện file `e2e.config.*`. |
| Follow-up Inbox (`todos`, `ONNI_FOLLOWUPS`) | `b52b08a5` | `todos.json` cũ vẫn nằm trên đĩa; nhật ký handoff "Notes" giữ lại. |
| `manager-eval` | `7558607a` | Engine chưa từng import. |
| Parallel variants và Compare Variants | `5248a25f` | Run cũ hiện như task thường; client cũ gửi `variants` chỉ tạo 1 run. |
| Outbound webhooks | `114fc44b` | Node `notify.webhook` trong workflow giữ lại. |
| Bộ cài `server-install` | `777449e8` | Chế độ hosted (`ONNI_REMOTE`) giữ lại; người dùng tự dựng lớp xác thực phía trước. |
| Runner `pi` và `junie` | `139a003d` | Task đã xong vẫn còn, task dở dang thành thất bại, automation bị tắt. |
| Trình sửa đồ thị workflow, thay bằng trình sửa YAML | `eb714dba` | Mất kéo thả và mô phỏng; hai trình xem task/activity graph giữ lại. |
| Thao tác `discard-variant` (không còn nơi gọi) | `f30d98d9` | Thao tác dọn đã lưu bởi bản cũ vẫn được đọc và phục hồi. |
| Route `GET /workflows/nodes`, `POST /workflows/validate` | `1844b6c7` | `parse` và lưu workflow tự kiểm tra. |

**Mức kiểm tra:** sau đợt gỡ chính đã chạy typecheck, 119 file vitest liên quan, build và `test:package`. Hai commit cuối (`f30d98d9`, `1844b6c7`) **chỉ chạy typecheck**. Toàn bộ `npm test`, `test:unit`, `test:e2e` và phần desktop chưa chạy.

### 4.2. Giữ lại theo quyết định của chủ dự án

**Bookmarklets & `launch-key` (`javascript:` URL launcher)**
- **Vị trí:** [`bookmarklets-section.tsx`](../packages/web/src/routes/settings/bookmarklets-section.tsx), [`launch-key.ts`](../packages/work/src/server/routes/launch-key.ts)
- **Đánh đổi:** Bookmarklet gắn sẵn origin lúc tạo, đổi port thì bookmark đã lưu sẽ hỏng. Deep link `/new?skill=&auto=&key=&ref=` là hợp đồng được bảo vệ trong `BACKWARD_COMPATIBILITY.md`.

---

## 5. Lộ Trình Hành Động Đề Xuất

| Giai đoạn | Trọng tâm | Công việc cụ thể | Trạng thái |
| --- | --- | --- | --- |
| **Pha 1: Dọn sạch nhanh** | Cắt tính năng ít giá trị | `manager-eval`, TesterArmy e2e, Follow-up Inbox | Đã xong (giữ Bookmarklets; chưa đổi tên `self-update/` → `versions/`) |
| **Pha 2: Cắt giảm sâu** | Quyết định sản phẩm | `server-install`, webhooks, trình sửa workflow, Compare Variants, `pi`/`junie` | Đã xong |
| **Pha 3: Tối ưu lõi & Đóng gói thương mại** | Thực thi Nhóm 1 & nâng cấp Nhóm 2 | Gộp 3 ACP runner vào `BaseAcpRunner`; tách `run.ts` & `server.ts`; gộp 20 mục Settings xuống ~9 mục; tinh gọn Dashboard & Task Workspace; hoàn thiện Design Mode & luồng Meeting → Task. | Chưa làm |
