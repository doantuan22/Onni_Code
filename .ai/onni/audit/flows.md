# Kiểm toán các luồng chính

## Đánh giá
Đã rà soát run lifecycle/store, dispatch/roster/merge, worktree, limits/unattended, review gate, WS và API parity. Các phần đọc được nhìn chung nhất quán với invariant: dispatch qua điểm kiểm tra dùng chung; manager merge cần quyền tường minh; run index ghi dưới khóa qua tệp tạm quyền `0600`; limits được sweep; unattended không tự landing; review gate mặc định tắt. Có test WS và parity liên quan nhưng không chạy được do thiếu Vitest tại `packages/work/node_modules`.

## Phát hiện

### Snapshot WS có thể đến sau event mới và làm lùi trạng thái
- **Vị trí:** `packages/work/src/server/ws.ts:167-180`
- **Mức độ:** med (trung bình)
- **Bằng chứng:** Subscribe thêm socket rồi bắt đầu publisher (`167-173`), sau đó gửi snapshot khi Promise hoàn tất (`177-180`). Nếu publisher phát event trong lúc snapshot đang chờ, client có thể nhận event mới rồi snapshot cũ. Client `packages/web/src/api/ws.ts:133-145` chuyển frame đến listener mà không kiểm tra revision; nếu không có event tiếp, cache có thể giữ trạng thái cũ.
- **Nguyên nhân gốc:** snapshot bất đồng bộ và event stream cùng hoạt động nhưng giao thức không có revision/thứ tự để loại dữ liệu cũ.
- **Khuyến nghị:** gắn revision đơn điệu vào snapshot/event và bỏ frame cũ ở client, hoặc bỏ snapshot nếu một event mới đã đến trong lúc chờ. Thêm test trì hoãn snapshot, xen event để tái hiện race.

## Kiểm thử
Không chạy test/build theo phạm vi và do Vitest không có trong worktree. Đây là phát hiện tĩnh; các luồng còn lại không có vi phạm cụ thể được xác nhận trong lượt rà soát này.
