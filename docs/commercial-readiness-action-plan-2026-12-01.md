# Kế Hoạch Xử Lý & Chỉnh Sửa Chuẩn Bị Thương Mại Hóa — OnniCode (`v0.1.0`)

- **Ngày lập:** 2026-12-01
- **Commit tham chiếu ban đầu:** `ecacc4a`
- **Trạng thái hiện tại:** **Đang triển khai (Đã hoàn tất toàn bộ nhóm P0 kỹ thuật trong mã nguồn; còn lại các hạng mục hạ tầng/quyết định chủ sở hữu: ký số, bundle identifier, CI E2E/macOS)**
- **Phạm vi kiểm toán:** Backend/API (`packages/work`, `packages/contract`, `packages/api-client`), Cockpit SPA (`packages/web`), Desktop Shell (`packages/desktop`), CI/CD & tài liệu phát hành (`.github/workflows/`, `docs/`, `SECURITY.md`).

---

## Nhật Ký Tiến Độ Thực Hiện (2026-12-01)

- **Typecheck toàn bộ 4 workspace (`@onni/contract`, `@onni/api-client`, `@onni/work`, `@onni/web`):** **PASS** (`0` lỗi).
- **Build production Cockpit SPA (`npm run build:web`):** **PASS**, chunk chính `index-*.js` giảm từ **`657.68 kB` (`184.32 kB` gzip)** xuống còn **`401.37 kB` (`116.54 kB` gzip)** (**giảm 39%**, sạch hoàn toàn cảnh báo `> 500 kB` của Vite).
- **Test tự động đã chạy và PASS sau chỉnh sửa:**
  - `route-parity.test.ts` (9/9 PASS, **0 stderr / 0 lỗi 500**)
  - `store.test.ts` (184 passed), `fs-browse.test.ts` (21/21), `manager-merge.test.ts` (13/13)
  - `app-error-boundary.test.tsx` (2/2 — test mới), `tasks-overview.test.tsx` (86/86), `secrets-section.test.tsx` (8/8), `skills-section.test.tsx` (1/1), `keyboard-section.test.tsx` (8/8), `scheduled-tasks.test.tsx` (8/8), `toaster.test.tsx` (16/16), `ws.test.ts` (web, 14/14), `global-events.test.tsx` (89/89).

---

## 1. Nhóm P0 — Blockers (Bắt Buộc Xử Lý Trước Khi Phát Hành)

### 1.1. Bảo mật & Pháp lý
- [x] **Cập nhật thông tin báo cáo lỗ hổng bảo mật trong `SECURITY.md`**
  - **Đã xử lý (2026-12-01):** Cập nhật bảng Supported Versions từ `0.15.x` → `0.1.x` / `< 0.1`, thay `security@openmercato.com` bằng liên kết GitHub Private Vulnerability Reporting của repo (`SECURITY.md:8-18`).

- [x] **Bọc `try/catch` cho `new URL(req.url)` trong WebSocket `upgrade` handler**
  - **Đã xử lý (2026-12-01):** Bọc `try/catch` quanh `new URL(req.url ?? '', 'http://localhost')` ở `packages/work/src/server/ws.ts:267-278`, gọi `socket.destroy(); return;` khi URL lỗi định dạng. Đã thêm regression test trong `packages/work/src/server/ws.test.ts` (PASS).

- [x] **Bật Content Security Policy (CSP) cho Tauri Desktop** *(cần đồng bộ thêm header CSP phía Hono nếu chạy thuần browser)*
  - **Đã xử lý (2026-12-01):** Thay `"csp": null` trong `packages/desktop/src-tauri/tauri.conf.json:12` bằng chính sách CSP tường minh (giới hạn `'self'` và loopback HTTP/WS, cho phép `frame-src http: https:` cho Preview).

- [x] **Chốt vĩnh viễn định danh ứng dụng (Bundle Identifier) & tên thương hiệu**
  - **Đã xử lý (2026-12-01):** Chủ sở hữu chốt `com.onnicode.app`; đã đổi `identifier` trong `tauri.conf.json`. *(Tên hiển thị `Onni Work` trong `NOTICE`/`lib.rs` giữ nguyên, chưa quyết đổi.)*
  - **Vị trí:** `packages/desktop/src-tauri/tauri.conf.json:5`, `packages/desktop/src-tauri/src/lib.rs:1270`, `NOTICE`, `package.json:4`, `packages/desktop/src-tauri/Cargo.toml`
  - **Ghi chú:** Cần chủ sở hữu chốt permanent reverse-DNS identifier (ví dụ `com.onnicode.app` thay cho `com.onni.work`) trước khi phát hành bản đầu tiên để không làm đứt keychain/notification/upgrade sau này.

### 1.2. Độ ổn định & An toàn dữ liệu trên Giao diện (`packages/web`)
- [x] **Thêm Root `ErrorBoundary` và Route `ErrorBoundary`**
  - **Đã xử lý (2026-12-01):** Tạo mới `packages/web/src/components/app-error-boundary.tsx` (`AppErrorBoundary` + `RouteErrorBoundary` tự reset khi đổi `location.pathname`), tích hợp vào `packages/web/src/app.tsx`, kèm unit test `packages/web/src/components/app-error-boundary.test.tsx` (2/2 PASS).

- [x] **Xử lý trạng thái Loading & Error cho `TasksOverviewRoute`**
  - **Đã xử lý (2026-12-01):** Thêm props `isLoading`, `error`, `onRetry` vào `TasksOverview` (`packages/web/src/routes/tasks-overview.tsx`) và truyền từ `TasksOverviewRoute`: hiển thị skeleton khi `runs.isPending` và khung lỗi `role="alert"` kèm nút Retry khi `runs.isError` thay vì màn hình trắng. Đã kiểm chứng `tasks-overview.test.tsx` (86/86 PASS).

- [x] **Thêm `ConfirmDialog` cho các thao tác xóa không thể hoàn tác**
  - **Đã xử lý (2026-12-01):** Đã bọc `ConfirmDialog` (`danger`) cho:
    - Xóa Project/Workspace Secrets (`packages/web/src/routes/settings/secrets-section.tsx`) + bọc `t(nameIssue)`.
    - Hủy/Dismiss Scheduled Tasks (`packages/web/src/components/scheduled-tasks.tsx`) + bỏ hardcode locale `'en-GB'`.
    - Gỡ Org Skills Repos (`packages/web/src/routes/settings/skills-section.tsx`).
    - Reset all keyboard shortcuts (`packages/web/src/routes/settings/keyboard-section.tsx`) + bọc `t(group)`.
  - Đã cập nhật và chạy PASS toàn bộ 4 bộ test tương ứng.

### 1.3. Quy trình Phát hành, Đóng gói & Cổng QA
- [ ] **Tách cơ chế đánh phiên bản (SemVer) khỏi lệnh build local & xây pipeline phát hành ký số đa nền tảng** *(Cần chứng thư ký số & CI secrets)*
  - **Vị trí:** `packages/desktop/scripts/build-version.mjs`, `packages/desktop/scripts/build-windows.mjs`, `packages/desktop/src-tauri/tauri.conf.json:16-36`, `packages/desktop/scripts/stage-engine.mjs:92-98`
  - **Còn lại:** Bỏ tự mutate version khi build local; tạo script đóng gói đa nền tảng (`nsis`, `dmg`, `appimage`/`deb`) pin Node LTS + SHA-256; cấu hình Authenticode (Windows) và Developer ID + Notarization (macOS).

- [x] **Sửa lỗi False-Green ở `route-parity.test.ts`** *(phần CI E2E xem mục riêng bên dưới)*
  - **Đã xử lý (2026-12-01):** Bổ sung đầy đủ stub methods cho `manager` (`assistListFor`, `assistWaitFor`, `dispatchBudgetFor`, `readTreePlan`, `peekFor`, `conflictsFor`, `readManagerMemory`) và thêm assertion `expect(unprefixed.status).toBeLessThan(500)` trong `packages/work/src/server/route-parity.test.ts` — đã chạy PASS 9/9 với 0 stderr.

- [ ] **Đưa bộ test E2E trình duyệt lên CI**
  - **Vị trí:** `.github/workflows/ci.yml`, `.ai/scripts/e2e.sh:18-34`
  - **Còn lại:** Thêm job CI chạy `npm run test:e2e` với điều kiện bắt buộc `TEST_E2E_STATUS=passed` (không chấp nhận `skipped`).

---

## 2. Nhóm P1 — High (Độ Tin Cậy, Bảo Mật Nâng Cao & Trải Nghiệm Thương Mại)

### 2.1. Backend, Tiến trình & Khôi phục sự cố (`packages/work`)
- [x] **Đóng sạch PTY Terminals & Design Proxies khi Graceful Shutdown**
  - **Đã xử lý (2026-12-01):** Chuyển `appCleanups` sang idempotent (`runAppCleanups`), gọi `server.closeAllConnections()`, `runAppCleanups()`, và `closeAllTerminals()` ngay trong `shutdownLifecycle()` (`packages/work/src/server/server.ts:2511-2538`). Dọn `registries.delete(this)` trong `TerminalSessions.closeAll()` và re-register trong `create()` (`packages/work/src/server/terminal/sessions.ts`).

- [x] **Reap tiến trình cũ của task `running` trước khi `continueRun()` khi khởi động lại sau crash**
  - **Đã xử lý (2026-12-01):** Thêm bước `await reapTaskProcesses({ match: (id) => id === run.id, stillSettled: () => true })` ngay trước `context.continueRun(...)` trong `packages/work/src/workflows/run/lifecycle.ts:202-212`.

- [x] **Parse `runs.json` theo từng bản ghi khi khởi động (tránh mất toàn bộ lịch sử vì 1 record lỗi)**
  - **Đã xử lý (2026-12-01):** `RunStore.open()` (`packages/work/src/runs/store.ts:1282-1315`) giờ parse từng entry riêng lẻ bằng `runRecordSchema.safeParse(entry)`, nạp toàn bộ run hợp lệ và chỉ ghi nhận số lượng record bị bỏ qua vào `indexReadHealth` (không chạy `pruneOrphanLayouts` khi có record lỗi). Đã kiểm chứng `store.test.ts` (184 passed).

- [x] **Bổ sung cơ chế xác thực Bearer Token cho chế độ Hosted / Remote**
  - **Đã xử lý (2026-12-01):** Chính sách đã chốt: opt-in, chỉ bật khi đặt `ONNI_AUTH_TOKEN`. Thêm `server/auth-token.ts` (so khớp timing-safe), áp cho `/api/*` (trừ `/health`) và WS upgrade, các CLI `onni task|runs|stop|automation` tự gửi Bearer, ghi vào `.env.example`. Chưa làm cờ `--trust-proxy-auth`; trình duyệt cockpit không tự gửi được header nên cần proxy chèn header.
  - **Vị trí:** `packages/work/src/server/server.ts:1189-1202`, `packages/work/src/index.ts:387-393`, `.env.example`

### 2.2. Desktop Shell Tauri (`packages/desktop`)
- [x] **Xử lý Sidecar chết do signal (`status.code() == None`) & reset `shell.port = 0` trong `supervise`**
  - **Đã xử lý (2026-12-01):** `packages/desktop/src-tauri/src/lib.rs:836-860` đã reset `shell.port.store(0, Ordering::SeqCst)` khi sidecar thoát, dùng `.unwrap_or_else(|e| e.into_inner())` chống mutex poisoning ở `supervise`, và gọi `fail(...)` cho nhánh `None` thay vì treo UI im lặng.
  - **Đã xử lý thêm (2026-12-01):** graceful shutdown bằng SIGTERM trên mọi `unix` (trước chỉ macOS; Linux mới biên dịch trên Windows nên chưa kiểm chứng), tự khởi động lại sidecar khi chết bất ngờ (tối đa 3 lần, backoff 1s/2s/4s, ngân sách reset sau 60s ổn định) và thông báo desktop khi cửa sổ đang ẩn/thu nhỏ. **Còn lại:** Windows vẫn dùng hard kill (không có SIGTERM; cần endpoint shutdown phía engine).

- [x] **Xây dựng hệ thống Diagnostic Log đa nền tảng & nút "Export Support Bundle"** 
  - **Đã xử lý (2026-12-01):** log xoay vòng giờ chạy trên Windows/macOS/Linux, `panic::set_hook` ghi vào cùng log, thêm lệnh Tauri `export_support_bundle` (chép log đã lọc secret + `about.txt` vào `<onni home>/support-bundles/<ts>/`). `cargo test` PASS. Nút **Export support bundle** nằm ở Settings → Resources (chỉ hiện trong vỏ desktop, `routes/settings/support-bundle.tsx`).
  - **Vị trí:** `packages/desktop/src-tauri/src/lib.rs:1255-1271`

### 2.3. Giao diện, Hiệu năng Frontend & CI Đa Nền Tảng
- [x] **Thêm thanh banner toàn cục báo trạng thái mất kết nối / đang kết nối lại server**
  - **Đã xử lý (2026-12-01):** Bổ sung `ConnectionStore` + `useServerConnection()` trong `packages/web/src/api/global-events.tsx` (có độ trễ 2s tránh nhấp nháy lúc khởi động, nút Retry mở lại kết nối ngay) và gắn `<ServerConnectionBanner />` trong `packages/web/src/components/app-shell-container.tsx`. Đã kiểm chứng `global-events.test.tsx` (89/89 PASS).

- [x] **Giảm kích thước Main Bundle (từ `657.68 kB` → `401.37 kB`) & chuẩn hóa `lazyRoute`**
  - **Đã xử lý (2026-12-01):** Chuyển toàn bộ 22 mục trong `packages/web/src/routes/settings/registry.tsx` và `GlobalTasksRoute` (`packages/web/src/routes.tsx`) sang `lazyRoute()`, bọc `<Suspense>` trong `settings-shell.tsx`; thay toàn bộ `React.lazy` còn lại (`ProjectTerminalRoute`, `TerminalDrawer`, `GraphColumn`) sang `lazyRoute()`.

- [ ] **Mở rộng CI đa nền tảng & bảo mật Rust**
  - **Vị trí:** `.github/workflows/desktop-check.yml`, `.github/workflows/ci.yml`
  - **Còn lại:** Thêm `macos-latest`, `cargo clippy --locked -- -D warnings`, `cargo audit`, smoke packaging (`verify:engine` + unsigned `tauri build`) và chạy `test:unit` trên Windows/macOS.

---

## 3. Nhóm P2 / P3 — Medium & Low (Tinh Chỉnh Thương Mại & Giảm Nợ Kỹ Thuật)

### 3.1. Sửa lỗi nhỏ nhưng ảnh hưởng trực tiếp người dùng
- [x] **Sửa bug logic Taskbar Badge trong Rust (`count == 0` / `> 99`)**
  - **Đã xử lý (2026-12-01):** Tách hàm `badge_count_value(count)` = `(count > 0).then_some(count.min(99) as i64)` trong `packages/desktop/src-tauri/src/lib.rs:1819-1829`.

- [x] **Sửa lỗi phân biệt hoa/thường đường dẫn Windows trong `fs-browse.ts`**
  - **Đã xử lý (2026-12-01):** Chuẩn hóa `.toLowerCase()` trên `win32` trong `contains()` (`packages/work/src/server/fs-browse.ts:99-104`). Đã kiểm chứng `fs-browse.test.ts` (21/21 PASS).

- [x] **Tăng độ bền ghi file & bộ nhớ của `RunStore`**
  - **Đã xử lý (2026-12-01):** Thêm backoff (tối đa 30s) cho `scheduleSave()`, chỉ bắt đầu sau 3 lần lỗi liên tiếp (lỗi ngắn vẫn thử mỗi giây); KHÔNG dùng `renameSyncWithRetry` ở đây vì nó chặn đồng bộ bằng `Atomics.wait`, xóa `this.seqs.delete(id)` trong `forget(id)` (`packages/work/src/runs/store.ts`). Tombstones giờ bị chặn ở 5.000 mục (`compactRunIndexTombstones`, bỏ mục cũ nhất).

- [x] **Sửa các điểm hở nhỏ khác ở Backend & Desktop:**
  - [x] `packages/work/src/workflows/manager-merge.ts`: thêm `timeout: 120_000` + `GIT_TERMINAL_PROMPT: '0'`, tách dòng porcelain bằng `/\r?\n/` (`manager-merge.test.ts` 13/13 PASS).
  - [x] `packages/work/src/server/server.ts:2575`: truyền `deps.env` vào `verifyWsUpgrade`.
  - [x] `packages/work/src/server/routes/runs.ts:1051-1080`: chặn `file === '.' || file === '..'`, kiểm tra `statSync(path).isFile()`, luôn gắn `x-content-type-options: nosniff`.
  - [x] `packages/desktop/src-tauri/src/lib.rs:144-155`: bỏ `innerHTML` ở `INIT_SCRIPT`, tạo DOM nodes an toàn bằng `textContent`.
  - [x] `routes/github.ts` (`/github/comments/...`) đã chuyển sang `paramZodValidator`. `projects.ts:201, 278` giữ nguyên có chủ đích: chúng trả 404 `unknown project` (không phải 400) và phải chạy sau kiểm tra single-project 409.
  - [ ] Còn lại: cân nhắc mã hóa token Jira/Linear qua OS keychain; xử lý port TOCTOU race & truyền crash log qua Tauri command trong `lib.rs`.

### 3.2. Hoàn thiện UI/UX, Accessibility, Bản địa hóa & Tài liệu
- [x] **Sửa `api/ws.ts` tôn trọng `apiBaseUrl` và thêm exponential backoff** (`packages/web/src/api/ws.ts`, `ws.test.ts` 14/14 PASS).
- [x] **Nâng cấp `Toaster`:** thêm nút đóng (`×`), pause timer khi hover/focus, đổi `tone === 'danger'` sang `role="alert"`, bản địa hóa `UNREACHABLE_TOAST` (`packages/web/src/components/ui/toaster.tsx`, `toaster.test.tsx` 16/16 PASS).
- [x] **Cải thiện Information Architecture & Accessibility:**
  - [x] Đảo thứ tự Project Settings đưa `Agents`, `Tasks`, `Project instructions`, `Worktrees` lên đầu (`packages/web/src/routes/settings/registry.tsx`).
  - [x] Sửa mô tả cũ ở Global Settings → Skills (`registry.tsx:251`).
  - [x] Thêm link `Skip to main content` + `id="main-content"` trong `packages/web/src/components/app-shell.tsx`.
  - [x] Thêm tiêu đề trang `/terminal` trong `packages/web/src/routes.tsx:342`.
  - [x] Cập nhật `docs/project-overview.md` đủ 9 backend (bổ sung `antigravity`).
  - [x] `THIRD-PARTY-LICENSES.txt` (`npm run licenses`, 388 gói, 0 không rõ license) và hướng dẫn cài đặt người dùng cuối `docs/install.md`. SBOM CycloneDX chưa làm (`npm sbom` lỗi vì root không có version).
  - [x] Ô tìm kiếm nhanh trong Settings sidebar (`data-slot="settings-search"`) và thẻ Onboarding 3 bước trong trạng thái chưa có task (`OnboardingSteps`, bước đăng nhập agent tự tick khi có provider connected).
  - [ ] Còn lại: dịch nốt 43 khóa tiếng Việt trong `untranslated-keys.json`.

### 3.3. Tái cấu trúc giảm nợ kỹ thuật (Sau GA)
- [ ] Tách dần các module quá lớn ("God Modules") theo domain:
  - Backend: `packages/work/src/workflows/run.ts` (3,397 LOC), `server/forge/github.ts` (3,346 LOC), `server/server.ts` (2,567 LOC), `runs/store.ts` (2,500 LOC).
  - Frontend: `packages/web/src/api/client.ts` (3,101 LOC), `api/queries.ts` (2,467 LOC), `routes/github/github.tsx` (1,900 LOC), `routes/new-task-surface.tsx` (1,859 LOC).

---

## 4. Cổng Kiểm Chứng Trước Khi Chuyển Sang `GO` (Release Verification Gate)

1. [x] `npm run typecheck` — sạch lỗi kiểu trên cả 4 workspace *(Verified 2026-12-01)*.
2. [x] `npm run build:web` — main chunk `index-*.js` đã giảm từ `657.68 kB` xuống **`401.37 kB`** (`< 500 kB`, không còn cảnh báo) *(Verified 2026-12-01)*.
3. [ ] `npm test` (full suite) & `npm run test:unit` (trên cả Linux và Windows host).
4. [ ] `npm run test:package` — kiểm tra tarball đóng gói CLI.
5. [ ] `npm run test:e2e` — xác nhận `TEST_E2E_STATUS=passed` (không chấp nhận `skipped`).
6. [ ] `cargo clippy --locked -- -D warnings` và `cargo test` trên Windows, macOS và Linux; kiểm thử cài đặt thực tế bản cài đã ký số trên máy sạch.
