# Việc còn lại sau đợt audit và tối ưu (2026-11-27)

Đã làm: P1, P2, P3, P4, P5, P7, P8, cảnh nền A1–A5, chat jank (delta), Meetings U1–U3, WS revision.
Báo cáo gốc: flows.md, chat-jank.md, ui-bg.md, perf.md (cùng thư mục).

## Chưa làm / làm một phần
1. **P6 – polling Changes (làm một phần):** mới dedupe các lần đọc giống nhau đang chạy và chuyển AbortSignal. Còn lại: lấy summary trước, patch theo file hoặc ngân sách byte, cache/publisher theo worktree, publish khi đổi (watcher/mtime + polling backstop). Files: `packages/work/src/server/git-changes.ts`, `packages/web/src/api/queries.ts`.
2. **Guard `scrollTop` virtualizer khi chạm:** đã sửa ref churn trong `thread-scroller.tsx`, mới có bằng chứng JSDOM. Cần thử Safari/iOS và Chrome thật.
3. **Fallback lịch sử web (P7):** khi endpoint lịch sử không dùng được, nội dung live giữ lossless, không có trần cứng. Cần chính sách lưu trữ/UX rõ ràng nếu muốn cắt cứng.
4. **P4/P8 ngân sách bổ sung:** từng dòng NDJSON và metadata pair giữ lại chưa có ngân sách riêng.
5. **U4 – segmented controls:** nhiều chassis/spacing khác nhau, chưa thống nhất (low).
6. **Ghost backdrop:** đã giảm remount khi ẩn, chưa đo trên trình duyệt thật.
7. **Chat jank:** chưa profile FPS trên trình duyệt thật; ngưỡng virtualization 300 row cố định chưa tính độ nặng row.

## Cần xác nhận ngoài môi trường worker
- `packages/work/src/server/git-changes.test.ts`: 4 test fixture push bị pre-push fence chặn. Chạy ngoài worker.
- `npm run typecheck`: lỗi có từ trước `webhooks/transport.ts` (undici `maxRedirections`). Chạy `npm install` sạch trước, vì worktree resolve dep từ checkout cha (có thể gây lỗi giả `wsEventFrameSchema`).
- Trước PR: `typecheck`, `test`, `test:unit`, `build`, `test:package`. Đợt này chỉ chạy test từng file liên quan.
