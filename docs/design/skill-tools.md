# Skill tools — bộ công cụ kỹ năng (`onni-skills`)

## Vì sao

Skill dạng văn bản chỉ có tác dụng khi người dùng tự chọn nó, và phần lớn người dùng không chọn. Phần
có ích của skill lập trình (soát diff, tìm ảnh hưởng, truy nguồn lỗi) là việc máy làm được chính xác,
nên chuyển thành tool: agent tự gọi khi cần, nhận kết quả thật thay vì nhận lời khuyên.

## Tách khỏi MCP của quy trình

| Server | Thuộc về | Ai nhận | Công tắc |
| --- | --- | --- | --- |
| `onni-dispatch`, `onni-workspace` | quy trình Manager–Worker | manager, worker | Tích hợp sẵn (luôn bật; tắt cùng `ONNI_DISPATCH=0`) |
| `onni-skills` | kỹ năng | mọi nhiệm vụ | trang Skills → Công cụ skill (chung và từng tool) |

Mặc định bật. Tắt một tool có hiệu lực ngay với phiên đang mở; tắt công tắc chung giữ nguyên lựa chọn từng tool.
Lưu ở `skillTools` trong `~/.onni/config.json`; thiếu khóa nghĩa là bật.

## Các tool (đều chỉ đọc, không chạy lệnh của dự án)

| Tool | Làm gì | Thay cho |
| --- | --- | --- |
| `review_changes` | Soát toàn bộ diff của nhiệm vụ: dấu xung đột, lộ khóa (không in giá trị), code debug, test bị `only`/`skip`, mất assertion, export đã xóa mà nơi khác còn dùng | `onni-review`, một phần `onni-verify` |
| `find_impact` | File nào import file này, đúng những test nào phủ nó, kèm lệnh chạy | phần tìm test của `onni-tdd`, `onni-design` |
| `trace_history` | Commit nào đã thêm hoặc sửa một đoạn dòng hay một chuỗi | phần truy vết của `onni-debug` |
| `use_skill` | Tìm và nạp đúng một skill trong thư viện (dự án, toàn cục, team, có sẵn) | việc người dùng phải tự chọn skill |

`run_checks` cố ý không có: lệnh trong `package.json` do agent sửa được, chạy chúng từ server sẽ vượt rào
quyền của phiên. `find_impact` trả lệnh để agent tự chạy bằng quyền của nó.

## Kênh

- Claude, Codex, OpenCode, Copilot, Command Code: MCP HTTP, token riêng từng phiên (`mcp/servers.ts`).
  Nhiệm vụ ngoài cây manager nhận vai trò `solo`, chỉ gọi được `onni-skills`.
- Cursor, Cline và backend khác không nhận MCP lúc khởi chạy: vài dòng trong prompt chỉ tới
  `node "$ONNI_BIN" skill <tool> key=value` (`mcp/skill-cli.ts`).
- Antigravity: chưa có. Quyền của nó chỉ cho git và lệnh kiểm tra của repo.
- Cuộc họp: chưa có, vì token gắn với một lượt chạy nhiệm vụ.

## Giới hạn

`find_impact` chỉ theo import tĩnh; import qua tên package (`@onni/contract`) dừng ở file barrel. `review_changes`
bắt lỗi cơ học, không chứng minh hành vi đúng. Chưa đo hiệu quả bằng benchmark nhiều lượt.
