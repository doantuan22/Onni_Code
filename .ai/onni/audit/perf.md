# Audit hiệu năng và ràng buộc — 2026-11-27

Phạm vi: server/state IO, subprocess/Git, luồng sự kiện, lịch sử lớn, bundle/cache web và giới hạn worker. Chỉ đọc mã, chỉ thêm báo cáo. Nền mã: commit 4a2548a, nhánh onni/c4939638. Không chạy full test, typecheck hay build; không chạy app/browser. Rủi ro chưa tái hiện bằng tải thật được ghi rõ là suy luận từ mã.

## Ưu tiên

Sửa khóa index chặn event loop, giới hạn hàng đợi SSE live và timeout cho Git; sau đó tối ưu lịch sử một lượt dài, đọc toàn transcript và polling diff. Đây là các cơ chế có thể góp phần làm giật chat khi nhiều task hoạt động; chưa xác nhận chúng là nguyên nhân duy nhất của triệu chứng UI thực tế.

## Phép đo nhỏ trên mã hiện tại

Windows, Node v24.21.0; một lần chạy, không phải SLO hay benchmark trình duyệt. Chạy stdin bằng node --import tsx --input-type=module (node tại C:/Program Files/nodejs/node.exe), import trực tiếp packages/work/src/runs/event-history.ts; gọi readRunHistoryPage(path, undefined, onRead). Fixture duy nhất trong thư mục audit đã xóa ở finally; watchdog 45 giây. Mỗi lượt gồm user-message, turn.started, các item.completed (tool, output ASCII 1.024 ký tự), turn.completed; seq tăng, stepId=s1, item id duy nhất. Sau mỗi lần, đo chuỗi readFileSync/split/filter/map(JSON.parse) tương đương store.ts:2091 và độ trễ timer 1 ms. Không để lại server/tiến trình nền.

| Tool / số lượt | NDJSON (byte) | API đọc (byte) | Event giữ khi quét | Event trả trang | Trang | Đọc+parse sync | Timer thực tế |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 2.000 / 1 | 2.390.027 | 2.455.563 | 2.003 | 102 | 26,67 ms | 6,17 ms | 6,29 ms |
| 8.000 / 1 | 9.566.027 | 9.631.563 | 8.003 | 102 | 52,82 ms | 19,31 ms | 19,45 ms |
| 8.000 / 80 | 9.576.753 | 196.608 | 113 | 102 | 3,05 ms | 20,04 ms | 20,10 ms |

API đọc gồm high-water 64 KiB nên có thể vượt kích thước file. Trang giới hạn theo item, không phải số event; 102 event không phải lỗi vượt giới hạn. Đọc/parse sync là mô phỏng đúng chuỗi thao tác, không benchmark toàn RunStore. Không suy rộng tuyến tính số ms sang production; cache đĩa, GC và output thực tế khác nhau.

Đối chiếu docs/design/perf-baseline-2026-11-21.md:28: baseline cũ 20 run/400 append báo append p95 0,388 ms, flush 7,792 ms, lag 15,105 ms. Chưa đủ bằng chứng thay toàn bộ sync append chỉ vì dùng fs sync; trường hợp contention/lịch sử lớn dưới đây khác baseline đó.

## Phát hiện

### P1 — high — Khóa index đồng bộ làm đứng server khi tranh chấp

- **Vị trí:** packages/work/src/runs/store.ts:1137, :1201-1204, :2322-2325, :2337-2355, :2382-2403.
- **Bằng chứng:** save debounce 1 giây; saveNow lấy bakery lock, đọc/parse/validate toàn runs.json, so sánh JSON từng field rồi serialize toàn index và từng run. Chờ ticket dùng Atomics.wait(10 ms) trên main thread, deadline chờ 2.000 ms. Đây là giới hạn đọc từ mã, chưa tái hiện contention; không phải số đo 2 giây thực tế.
- **Nguyên nhân/tác động:** write ordering/chống lost update gắn vào khóa blocking. CLI/cockpit khác giữ ticket khiến HTTP, chat stream và timer giới hạn cùng bị trì hoãn; index lớn tăng critical section và chi phí O(tổng index) mỗi đợt ghi.
- **Sửa đề xuất:** giữ atomicity, chống lost update và strict durable acknowledgement; chuyển chờ lock sang async hoặc worker ghi, gom dirty updates và tránh serialize record không đổi. Đo contention/lag trước khi thay cơ chế; không bỏ khóa hay ghi fire-and-forget.

### P2 — high — SSE live thiếu giới hạn byte/backpressure ở producer

- **Vị trí:** packages/work/src/server/routes/sse.ts:16, :59-75, :85-100; packages/work/src/server/routes/workspace-events.ts:47-49, :122.
- **Bằng chứng:** replay có buffer tối đa 1.000 event và await writeEvent, nhưng sau replay dùng void writeEvent(event); run/workspace frames cũng void writeSSE. Các producer không có cap byte hay chính sách đóng slow client. WS đã có cap bufferedAmount 1 MiB tại server/ws.ts:140-146.
- **Nguyên nhân/tác động:** EventEmitter vẫn sản xuất trong khi write promise chờ consumer; client đọc chậm chưa abort có thể tích lũy pending writes/buffer. Ước lượng: producer 1 MiB/s, consumer 0,1 MiB/s tạo chênh 54 MiB/phút/connection, chưa tính overhead. Chưa đo RSS thực tế.
- **Sửa đề xuất:** queue theo connection giới hạn byte/event, gửi tuần tự; quá ngưỡng đóng và reconnect bằng cursor. Chỉ coalesce ephemeral frame an toàn; giữ thứ tự durable và khả năng replay.

### P3 — med — Phân trang vẫn quét trọn lượt dài, không nhận hủy request

- **Vị trí:** packages/work/src/runs/event-history.ts:256-305, :436-455; packages/work/src/server/routes/runs.ts:555-556.
- **Bằng chứng đo:** 8.000 tool/một lượt giữ 8.003 event, đọc 9.631.563 byte/52,82 ms để trả 102 event; 8.000 tool/80 lượt chỉ đọc 196.608 byte/3,05 ms. reverseEventsUntil chỉ kiểm tra đủ wantedItems sau khi gặp user-message/turn.started; mỗi lần bắt đầu ở EOF. readRunHistoryPage và route không chuyển AbortSignal.
- **Nguyên nhân/tác động:** fold cần trọn lượt để loại trùng v1/v2; wantedItems không chặn bytes/raw events trong lượt. Trang sâu đọc lại đuôi trước cursor. Hủy fetch không dừng scan server; nhiều người xem nhân lượng I/O/object tạm.
- **Sửa đề xuất:** index offset theo lượt/item hoặc checkpoint canonical, cache theo file identity/high-water, shared in-flight read và AbortSignal. Thêm budget bytes/line với cursor tiếp diễn, giữ canonical hóa và đầy đủ item v1/v2.

### P4 — med — Continuation/settlement đọc toàn NDJSON đồng bộ

- **Vị trí:** packages/work/src/runs/store.ts:2087-2102; packages/work/src/workflows/run/continuation.ts:369-372; packages/work/src/workflows/run/settlement.ts:415-420.
- **Bằng chứng:** latestRequest chỉ tìm user-message cuối nhưng gọi readEvents toàn file; đổi provider/compact continuation cũng vậy. Đo chuỗi read/split/parse sync trên fixture 9,57 MB mất 19,31–20,04 ms, timer 1 ms dời tới 19,45–20,10 ms. Chưa tính dựng prompt/context.
- **Nguyên nhân/tác động:** O(file), nhiều bản sao string/object cùng event loop. Nhiều worker kết thúc gần nhau hoặc transcript lớn tạo pause nối tiếp.
- **Sửa đề xuất:** latestRequest dùng tail scan có cursor hoặc metadata lưu sẵn; không cắt cứng vài dòng làm mất câu hỏi nằm xa. Continuation stream/fold async vào context có budget, giữ redaction/thứ tự/ngữ cảnh.

### P5 — med — Git trên đường đọc Changes thiếu timeout/hủy

- **Vị trí:** packages/work/src/server/git-changes.ts:34-47, :641; packages/work/src/server/routes/runs.ts:1079-1092.
- **Bằng chứng:** execFile có maxBuffer=32 MiB nhưng không timeout/signal; đọc blob cũng vậy. maxBuffer không chặn subprocess im lặng/chờ I/O/filter. Route không truyền signal request. Chưa tái hiện Git treo.
- **Nguyên nhân/tác động:** Git kẹt giữ request/process vô hạn; timeout của agent không bao phủ helper HTTP sinh ra. Nhiều cửa sổ tạo nhiều lời gọi độc lập.
- **Sửa đề xuất:** deadline hữu hạn mặc định, AbortSignal, cleanup theo PID/process tree do mình tạo và degradation một dòng. Dedupe in-flight theo worktree/ref. Không kill theo pattern. Sampler đã có watchdog 5 giây tại core/process-usage.ts:235-254, có thể theo nguyên tắc đó.

### P6 — med — Polling Changes dựng full patch trước khi truncate

- **Vị trí:** packages/web/src/api/queries.ts:1211-1226, :1233-1241, :1284-1290; packages/work/src/server/git-changes.ts:302-333, :370-380.
- **Bằng chứng:** active Changes poll 4 giây, status 10 giây, commits 5 giây. collectChanges có add -N, resolve base, update-index rồi 4 Git read song song, gồm --patch toàn bộ; cap mỗi file chỉ áp sau nhận/split patch. Route gọi trực tiếp, không cache result tại đây.
- **Nguyên nhân/tác động:** cap response không giới hạn chi phí dựng full diff. Ước lượng riêng 4 read cuối: 20 view Changes hoạt động = 20 Git read/s (20 × 4 / 4), chưa kể bước trước. Đây là nhiều pane/tab/viewer, không khẳng định mặc định mount 20 view. Diff vượt maxBuffer có thể lỗi dù UI chỉ cần patch ngắn.
- **Sửa đề xuất:** shared publisher/cache theo worktree, publish khi đổi; watcher/mtime + polling backstop cho file ngoài agent. Lấy summary trước, patch theo file/nhu cầu/byte budget, dedupe đa client. Chỉ bỏ polling khi tín hiệu thay thế giữ được final writes và file người dùng sửa.

### P7 — med — Fallback web bỏ giới hạn window/coalescing lịch sử

- **Vị trí:** packages/web/src/api/run-history.ts:174-179, :294-305, :330-334; packages/web/src/api/run-events.ts:201-215; packages/work/src/server/routes/sse.ts:82-89.
- **Bằng chứng:** lỗi initial page/context chuyển sang useRunEvents không onCompact/compactAt. Hook nối [...current, ...batch] mỗi 50 ms, giữ mọi frame; SSE không cursor replay từ đầu file. maxPages=5 chỉ áp nhánh useInfiniteQuery, không phải fallback.
- **Nguyên nhân/tác động:** degradation khôi phục đọc bằng full replay nhưng không cap memory; O(N) lưu trữ, tổng copy array gần bậc hai theo số batch. Tab mở lâu/nhiều task tăng GC; DOM virtualization không giải quyết phần dữ liệu này. Chưa đo React/RSS browser.
- **Sửa đề xuất:** fallback vẫn cần window/durable compaction/cursor; retry có backoff quay lại optimized path; giới hạn cả byte. Không truncate tùy tiện làm mất nội dung đang stream.

### P8 — med — Pair One & One lịch sử được pin vô thời hạn

- **Vị trí:** packages/work/src/runs/store.ts:568, :2280-2304, :2337-2355.
- **Bằng chứng:** mọi record có dispatch.pair/pairMember đều vào pinned trước xét LIVE_STATUSES; pair đã done vẫn không prune. Cap mặc định 300 run thường/500 archived chỉ là soft bound. prune này không có giới hạn byte/tuổi NDJSON.
- **Nguyên nhân/tác động:** giữ hai nửa pair nhất quán khiến history loại này tăng theo tổng pair đã dùng; index/RAM/chi phí save tăng dù có count retention. Comment xác nhận hành vi chủ ý, không kết luận object leak ngoài ownership.
- **Sửa đề xuất:** retention theo nhóm pair: bảo vệ pair live, xóa/archive đồng thời hai record pair settled theo budget byte/count/tuổi; giữ đúng chính sách ref/branch và phục hồi.

## Kiểm tra ràng buộc và các điểm đã làm tốt

- **Không còn trần 20 worker trong contract hiện tại:** packages/contract/src/dispatch.ts:585 = 50; roster.ts:57-58 có ROSTER_MAX_WORKERS=6 và ROSTER_MAX_CONCURRENT=50/entry. Đây khác số process thực chạy. Workspace mặc định 2 active run, RAM cap mặc định null (workspace/semaphore.ts:122-129); maxParallel tới 50 hoặc Unlimited. Resume waiting được phép vượt cap tạm thời theo thiết kế (:16-22), không phải bảo đảm cứng 2 process.
- **Fan-out mặc định:** depth=1 (schema 1–3), 12 subtask/tree, retry=1; packages/contract/src/limits.ts:79-88; enforce ở workflows/run/dispatch.ts:247-289. Unlimited concurrent/subtasks là công tắc riêng; không nói cap tuyệt đối 50 khi mở Unlimited. One & One tách nhánh ở :238-240, dùng một worker tái sử dụng; không áp counter fan-out máy móc vào số order.
- **Budget:** mặc định USD10 / 10 triệu token / 240 phút active / 30 iteration (contract/src/limits.ts:30-35). Cost không áp cho codex/cursor/cline/copilot/antigravity; token không áp cline/cursor (:52-55). Cần time/iteration với backend không đo đủ; cost không phải hard USD cap chung.
- **Enforcement có overshoot:** tick 15 giây (workflows/run.ts:978), cộng thời gian/stop cả subtree (run/scheduling.ts:544-579). Độ vượt phụ thuộc event loop/tốc độ chi phí; P1 làm trễ thêm. Wait expiry unattended mặc định 30 phút, vẫn có khi idleTimeout=0 (run/monitoring.ts:222-241).
- **Bundle:** route nặng dashboard/task workspace/git/workflow graph/terminal đã lazy (web/src/routes.tsx:43-108); React runtime tách chunk (web/vite.config.ts:25-28,59-64); Shiki core/engine/grammar lazy singleton (web/src/lib/highlighter.ts:90-106,167-181); Pele lazy (routes/task-thread/markdown.tsx:47-56). Không có dist ở worktree, không build nên không kết luận KB thực hay duplicate vendor.
- **Cache/stream:** query mặc định stale 5 phút, GC 30 phút, không polling toàn cục (web/src/api/query-client.ts:30-40); history 5 page, live throttle 120 ms; server gom delta 40 ms (runs/ui-event-sink.ts:28-30). Context cache server 32 entry/8 MiB (runs/event-history.ts:700-702,812-817). WS demand-driven/cap outbound đã có; P2 là SSE, không gán sang WS.

## Hướng xử lý và giới hạn kết luận

1. Trước: test hẹp contention index, slow SSE consumer, Git timeout; sửa P1/P2/P5 kèm kiểm chứng không mất event/state, không orphan process.
2. Tiếp: fixture một lượt dài/nhiều lượt/output lớn cho P3/P4/P6; profile browser thật ở chat stream trước khi quy mọi giật cho React.
3. Sau: bounded fallback và pair-aware retention P7/P8; budget byte cho cache/window, không chỉ count.

Đã đọc brief/order/handoff/baseline; chạy đúng một tiny measurement script, không test/build, không sửa source/config. Chưa đo tải 20/50 process thật, đĩa chậm/AV, RSS slow client hoặc production bundle; các số tải ước lượng ở trên không phải kết quả load test.
