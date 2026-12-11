# Trạng Thái & Các Vấn Đề Tồn Đọng Của Dự Án OnniCode (2026-12-11)

Tài liệu tổng hợp trước khi reset máy: trạng thái Git/build hiện tại, các phần công việc cục bộ chưa merge, danh sách các vấn đề còn tồn đọng của dự án, và hướng dẫn khôi phục sau khi cài lại máy.

---

## 1. Trạng thái hiện tại của mã nguồn

- **Nhánh chính đang phát triển:** `dev` (đồng bộ sang `main` tại đợt bàn giao này).
- **Phiên bản Desktop Shell:** `0.9.0` (`packages/desktop/src-tauri/tauri.conf.json`).
- **Kiểm tra trước khi bàn giao (2026-12-11):**
  - `npm run typecheck` (cả 4 workspace `@onni/contract`, `@onni/api-client`, `@onni/work`, `@onni/web`): **PASS** (`0` lỗi).
  - Build gần nhất trên máy (`.tmp-build.log` & `.tmp-desk.log`): `check:pack ok` và build installer Windows NSIS `OnniCode_0.9.0_x64-setup.exe` thành công.
- **Working tree gốc (`D:\OnniCode`):** không có file tracked nào bị sửa chưa commit; chỉ có 3 mục tạm/rác không commit (`.tmp-build.log`, `.tmp-desk.log`, `Microsoft/` — PowerShell `ModuleAnalysisCache`).
- **Các nhánh feature cũ (`feat/one-and-one`, `feat/safe-context-mode`):** đã được merge đầy đủ vào `dev` (`0` commit đi trước `dev`).

### Công việc dở dang trong Worktree (đã trích xuất patch vào thư mục backup)

Hai worktree cũ dưới `.ai/onni/worktrees/` có thay đổi chưa đưa vào `dev` (không tự ý merge để giữ `dev`/`main` sạch và ổn định; đã lưu thành file `.patch` trong `D:\OnniCode-Backup-2026-12-11\unmerged-worktree-patches\`):

1. **`onni/75b9ca01`** (commit `2ffc230a`, 2026-11-28): `fix(history): bound oversized transcript entries` — sửa 6 file trong `packages/work/src/runs/` (`event-history.ts`, `ndjson.ts`, `store.ts` và tests).
2. **`onni/a4ef94a0`** (chưa commit trong worktree): đang làm dở phần P6 Changes polling — sửa 4 file (`packages/web/src/api/queries.ts`, `queries.test.tsx`, `packages/work/src/server/git-changes.ts`, `git-changes.test.ts`).

---

## 2. Các vấn đề & hạng mục tồn đọng của dự án

### 2.1. Phát hành, đóng gói & CI/CD (ưu tiên cao trước khi release rộng)

1. **Tách đánh phiên bản (SemVer) khỏi build local & ký số đa nền tảng:**
   - Hiện lệnh build desktop local vẫn gắn với luồng cập nhật version; chưa có pipeline phát hành ký số Authenticode (Windows) và Developer ID + Notarization (macOS).
   - Xem chi tiết tại `docs/commercial-readiness-action-plan-2026-12-01.md` (mục 1.3).
2. **Đưa E2E trình duyệt lên CI:**
   - Cần thêm job CI chạy `npm run test:e2e` với điều kiện bắt buộc `TEST_E2E_STATUS=passed` (không chấp nhận `skipped`).
3. **Mở rộng CI đa nền tảng & bảo mật Rust:**
   - Thiếu `macos-latest`, `cargo clippy --locked -- -D warnings`, `cargo audit`, smoke packaging (`verify:engine` + unsigned `tauri build`) và chạy `test:unit` trên Windows/macOS.
4. **Cảnh báo biên dịch Rust (`onni-desktop`):**
   - `STATIC_VCRUNTIME is deprecated`: cần chuyển sang `build.windows.staticVCRuntime` trong `tauri.conf.json` hoặc `tauri_build::WindowsAttributes::static_vc_runtime`.

### 2.2. Hiệu năng, UX & Kiểm chứng trên trình duyệt thật (từ đợt audit 2026-11-27)

1. **P6 – Polling Changes (mới làm một phần):**
   - Hiện mới dedupe các lần đọc trùng và truyền `AbortSignal`. Còn lại: lấy summary trước, tải patch theo file hoặc theo ngân sách byte, cache/publisher theo worktree và publish khi đổi (watcher/mtime + polling backstop). File liên quan: `packages/work/src/server/git-changes.ts`, `packages/web/src/api/queries.ts` (có bản làm dở ở patch `onni-a4ef94a0`).
2. **Kiểm chứng trên trình duyệt thật (Safari/iOS & Chrome):**
   - Guard `scrollTop` của virtualizer khi chạm (`thread-scroller.tsx`) mới kiểm trên JSDOM.
   - Ghost backdrop và chat jank chưa profile FPS thật; ngưỡng virtualization cố định 300 row chưa tính trọng số từng row.
3. **Chính sách lịch sử & ngân sách bộ nhớ (P4/P7/P8):**
   - P7: khi endpoint lịch sử không dùng được, live buffer vẫn lossless không có trần cứng.
   - P4/P8: từng dòng NDJSON và metadata pair giữ lại chưa có ngân sách byte riêng (có bản sửa một phần ở patch `onni-75b9ca01`).
4. **UI/UX nhỏ & bản địa hóa:**
   - U4: đồng bộ chassis/spacing cho các segmented controls.
   - Còn khoảng **43 khóa tiếng Việt** chưa dịch hết (`untranslated-keys.json`).

### 2.3. Desktop Shell & Backend (độ tin cậy & bảo mật nâng cao)

1. **Graceful shutdown sidecar trên Windows:**
   - Unix đã dùng SIGTERM, nhưng Windows vẫn hard-kill sidecar khi tắt app; cần endpoint shutdown phía engine.
2. **Điểm hở nhỏ ở Desktop & Credentials:**
   - Cân nhắc mã hóa token Jira/Linear bằng OS keychain thay vì lưu file thuần dưới `~/.onni/tracker-connections/`.
   - Xử lý port TOCTOU race và truyền crash log qua Tauri command trong `packages/desktop/src-tauri/src/lib.rs`.
3. **RTK OSS & Repo Map:**
   - Mới xác minh thực tế trên Windows x64; chưa chạy executable/installer trên macOS và Linux.
   - Chưa chạy benchmark 4 cấu hình (baseline, RTK, Repo Map, cả hai) với model thật.
   - Hook Codex tự động rewrite lệnh vẫn chưa bật (giữ guidance + PATH).

### 2.4. Lưu ý vận hành trên Windows & Nợ kỹ thuật sau GA

1. **Test suite trên Windows host:**
   - `npm test` và `npm run test:unit` toàn bộ đôi khi gặp lỗi phụ thuộc môi trường Windows (EBUSY/EPERM khi dọn temp, thiếu POSIX `mkdir`/`/bin/sh`). CI/Linux vẫn là cổng quyết định.
   - Khi chạy worker song song trên máy Windows, chỉ nên chạy tối đa 2 worker chạy test cùng lúc và chạy từng file test cụ thể (xem thêm `.ai/onni/manager-memory.md`).
2. **Tái cấu trúc các "God Modules" (sau GA):**
   - Backend: `packages/work/src/workflows/run.ts`, `packages/work/src/server/forge/github.ts`, `packages/work/src/server/server.ts`, `packages/work/src/runs/store.ts`.
   - Frontend: `packages/web/src/api/client.ts`, `packages/web/src/api/queries.ts`, `packages/web/src/routes/github/github.tsx`, `packages/web/src/routes/new-task-surface.tsx`.

---

## 3. Hướng dẫn khôi phục nhanh sau khi reset máy

1. **Cấu hình Windows dev machine (theo `AGENTS.md`):**
   - Tắt **Smart App Control**, bật **Developer Mode**.
   - Cài Node 20+, Git (Git Bash), Rust toolchain (nếu build `packages/desktop`), `gh` CLI và các agent CLI bạn dùng.
2. **Clone lại repo & cài đặt:**
   ```bash
   git clone https://github.com/doantuan22/Onni_Code.git D:\OnniCode
   cd D:\OnniCode
   npm install
   ```
3. **Khôi phục dữ liệu cục bộ từ `D:\OnniCode-Backup-2026-12-11\`:**
   - Copy `repo-ai-onni/*` → `D:\OnniCode\.ai\onni\` (cấu hình dự án, `manager-memory.md`, lịch sử runs, workflows, hooks, layouts).
   - Copy `user-home-onni/*` → `%USERPROFILE%\.onni\` (registry dự án, cấu hình toàn cục, lịch sử meetings).
   - Copy `claude-local/settings.local.json` → `D:\OnniCode\.claude\settings.local.json`.
   - Copy `agents-skills/*` → `D:\OnniCode\.agents\`.
   - Nếu muốn cài ngay bản desktop `0.9.0`: chạy `desktop-installer-latest\OnniCode_0.9.0_x64-setup.exe`.
   - Nếu muốn tiếp tục 2 nhánh worktree dở dang: áp dụng các file trong `unmerged-worktree-patches\` bằng `git apply` hoặc `git am`.
