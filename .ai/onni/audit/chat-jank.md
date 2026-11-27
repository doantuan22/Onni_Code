# Đánh giá giật/khựng màn hình chat

Phạm vi: đọc mã nguồn và một phép đo nhỏ bằng React/JSDOM; không sửa mã nguồn, không chạy full test hay build.

## Nguyên nhân, xếp hạng

### 1. Cao — Gấp lại và dựng mô hình gần như toàn bộ transcript theo mỗi nhịp stream

- **Vị trí:** `packages/web/src/api/run-history.ts:13,294-305`; `packages/web/src/routes/task-thread/task-thread.tsx:89-95,304-306`; `packages/web/src/routes/task-thread/thread-state.ts:456,537`; `packages/web/src/routes/task-thread/session-transcript.tsx:263-276,327-334`.
- **Bằng chứng:** SSE được gom lô 50 ms, rồi lịch sử phát lại thay đổi tối đa khoảng mỗi 120 ms. Mỗi lần thay đổi, route chạy lại `reduceThread` cho cả `visibleEvents` và `currentEvents`; reducer duyệt lại danh sách event. Tiếp theo, route dựng lại sections/rows, `SessionTranscript` tạo descriptor cho mọi row; memo row phải so sánh dữ liệu để bỏ qua row không đổi.
- **Nguyên nhân gốc:** batch/throttle đã ngăn render cho từng frame thô, nhưng không ngăn phép gấp toàn lịch sử lặp lại (~8 lần/giây); cấu trúc sự kiện và row mới còn khiến memo tốn thêm so sánh. Đây là tải CPU/layout tiềm năng, không phải bằng chứng độc lập rằng DOM đang chớp.
- **Cách sửa:** cập nhật state transcript theo delta, giữ nguyên identity của turn/item/row không đổi và chỉ thay item đang nhận delta; tránh gấp lại hai lịch sử gần trùng nhau ở mỗi tick. Đo thời gian reducer, dựng rows và React commit trên transcript dài trước/sau.

### 2. Trung bình — Hiệu chỉnh `scrollTop` của virtualizer có thể cạnh tranh với cử chỉ chạm

- **Vị trí:** `packages/web/src/routes/task-thread/thread-scroller.tsx:252-275,377-400,448-467,596-605`.
- **Bằng chứng:** hook chỉ chặn việc tự ghim cuối danh sách trong `ResizeObserver` khi ngón tay đang chạm. Chế độ ảo hóa lại giao scroller trực tiếp cho `Virtualizer`, vốn tự ghi offset khi hiệu chỉnh vị trí. Phép đo nhỏ với 400 row, mock `ResizeObserver` và sự kiện `touchstart`: rerender khi chạm tạo một lần gán `scrollTop` ở chế độ ảo hóa, không có lần gán ở chế độ phẳng; stack ghi nhận nguồn gọi trong `virtua`.
- **Nguyên nhân gốc:** hàng rào cử chỉ của hook không bao phủ đường hiệu chỉnh nội bộ của virtualizer. Phép đo dùng JSDOM và hình học giả lập, chỉ xác nhận có lần ghi — **không chứng minh** lần ghi đó gây dịch chuyển nhìn thấy trên thiết bị thật.
- **Cách sửa:** kiểm tra trên Safari/iOS và Chrome thật khi stream làm đổi chiều cao row; nếu tái hiện, đồng bộ trạng thái cử chỉ/anchor với cơ chế hiệu chỉnh virtualizer, giữ nguyên vị trí đọc khi ngón tay đang kéo và chỉ bù offset sau khi cử chỉ kết thúc. Tránh thêm một writer cạnh tranh trực tiếp với virtualizer.

### 3. Thấp–trung bình — Hàng phẳng vẫn tạo lại phần tử React ngoài viewport

- **Vị trí:** `packages/web/src/routes/task-thread/thread-scroll.ts:7-18`; `packages/web/src/routes/task-thread/session-transcript.tsx:263-276`; `packages/web/src/routes/task-thread/thread-scroller.tsx:515-526`.
- **Bằng chứng:** virtual hóa chỉ bật trên 300 row. Bên dưới ngưỡng, `ThreadRows` map toàn bộ row; `content-visibility` chỉ giúp trình duyệt bỏ qua phần hiển thị/layout ngoài viewport, không loại bỏ công việc dựng cây React. Cây row vẫn được tính lại theo các nhịp cập nhật ở nguyên nhân 1.
- **Nguyên nhân gốc:** ngưỡng cố định không tính độ nặng của message, Markdown hoặc diff; transcript ngắn theo số row vẫn có thể đắt.
- **Cách sửa:** profile theo số row và loại nội dung trên thiết bị chậm; cân nhắc hạ ngưỡng hoặc chuyển sang virtual hóa theo chi phí đo được, có hysteresis để tránh đổi chế độ liên tục và kiểm thử phục hồi scroll.

## Các nghi vấn không được xác nhận

- **Bắn render theo từng event thô:** không đúng với đường tối ưu hiện tại; `useRunEvents` batch ở 50 ms và `useRunHistory` throttle ở 120 ms. Fallback vẫn cần đo riêng.
- **Memo/virtual hóa hoàn toàn vắng mặt:** không đúng; row và Markdown đã memo, còn transcript lớn dùng `virtua`. Memo row không loại bỏ công việc reducer/dựng danh sách ở nguyên nhân 1.
- **Composer/Markdown là nguyên nhân hàng đầu:** chưa có bằng chứng. Markdown có memo/stable-block; chỉ nội dung message đang stream buộc phải cập nhật. Composer lưu vị trí scroll khi tự co giãn textarea (`packages/web/src/components/composer/composer.tsx:357-366`).
- **Giới hạn phép đo:** không chạy test, build hoặc trình duyệt thật; JSDOM không xác nhận jank hình ảnh, FPS hay hành vi iOS.
