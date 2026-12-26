# Lõi điều phối giữa người dùng và agent CLI

Ngày: 2026-12-06. Trạng thái: **đã triển khai đợt 0–4**; brief ngắn của đợt 2 nằm sau cờ
`ONNI_COMPACT_BRIEF=1` (mặc định tắt) cho tới khi đo được trên việc thật (§6). Phần 1–8 là đề xuất
gốc, §9 ghi cái đã làm và chỗ khác đề xuất.

## 1. Kết luận ngắn

- Nên có lõi trung gian, viết bằng code thuần, **không gọi model nào**.
- Lõi này không tự làm agent suy luận giỏi hơn. Nó làm ba việc: giữ luật bằng engine, đưa đúng
  ngữ cảnh đúng lúc, và mở kênh hai chiều để agent được phản biện và phải được trả lời.
- Chỗ cứng nhắc không chỉ nằm ở prompt. Một phần nằm ở **cổng của engine** được thiết kế cho
  "một việc code", trong khi người dùng đang trò chuyện, nhờ chạy app hoặc sửa tài liệu.

## 2. Bằng chứng

Đo bằng cách render prompt thật (roster mẫu 2 worker, không giới hạn, chưa có memory/plan):

| Prompt | Ký tự | Từ | Số lần `never/not/only/do not/must` |
| --- | --- | --- | --- |
| Manager | 12 540 | 2 088 | 44 |
| Worker (codex) | 1 354 | 221 | 4 |
| Dispatch thường | 6 083 | 1 020 | 15 |

Manager nhận một khối trộn vai trò, quyền, cú pháp CLI, quy trình 6 bước, chính sách và số liệu.
Worker gần như chỉ được dạy "làm đúng đề, commit, báo cáo".

Quan sát từ run thật (đọc `.ai/onni/` của 3 dự án):

| # | Hiện tượng | Nguồn gốc |
| --- | --- | --- |
| E1 | One & One: sau khi user nhờ mở lại app, manager tạo order giả (`cargo fmt --check`, chỉ đọc) và tự nói là để sau đó accept. | Engine. `openNextTask` đưa pair về `planning`; `parkPairManager` từ chối đóng lượt nếu chưa có order được accept. |
| E2 | Run `423e67cc`: nhiều lượt manager chỉ để nói "gợi ý này đã có trong kế hoạch". | Engine. `suggestions` của worker đến như tin nhắn inbox riêng, sau báo cáo. |
| E3 | Cùng run: `verify` trả `unavailable` (repo tài liệu), cả 7 lần accept đều `--manual`; ghi chú phần lớn dựa trên số dòng thêm, phạm vi tệp, một phép kiểm tự động và "đọc mẫu". | Engine chỉ biết nghiệm thu code. Cổng bắt ghi quyết định, không bắt đối chiếu từng tiêu chí. |
| E4 | User hay hỏi giữa chừng ("làm tới đâu rồi", "chạy app cho tôi"). | Brief viết cho giao việc; ngoại lệ duy nhất là `MANAGER_INTENT_GATE`. |
| E5 | Worker không có đường chuẩn để nói "đề bài sai" trước khi làm. `ask-manager` chỉ có khi `ONNI_MANAGER_ASSIST=1`, và không có cho agy. | Giao thức một chiều: order xuống, report lên. |

Không phải lỗi do prompt (lõi mới **không** sửa nhóm này), đã kiểm trên `D:\Pixel_Metrix`:

- `repository lease was lost` (13): đều trước commit `18bd03f1` (2026-11-25 20:03 +07), sau đó
  không còn trong log.
- `stopped before … checkpointed` (5): **đã sửa 2026-12-06**. Nguyên nhân: `appendTurnText` chèn
  xuống dòng giữa các mẩu text stream của agy nên `ONNI:DONE` bị cắt đôi, còn đường dự phòng
  `isPairWorkerHandoffTurn` lại bị chặn bởi một `ONNI:MONITORING` ở giữa lượt.
- `upstream_error` (4): đã xếp lại thành `transient` (trước là `other`).

Giới hạn bằng chứng: tôi đọc một run manager-worker chi tiết và hai run One & One một phần;
các run khác chỉ đếm số liệu. Chưa có phép đo chất lượng trước/sau.

## 3. Nguyên tắc thiết kế

1. **Mỗi luật chỉ ở một chỗ.** Engine cưỡng chế được thì prompt chỉ nêu sự thật một dòng, còn lời
   từ chối dạy cách làm đúng. Prompt dành cho phán đoán, kèm lý do.
2. **Cổng kích hoạt theo sự việc, không theo cuộc trò chuyện.** Không có order, không đổi tệp thì
   không có gì để nghiệm thu. Không dùng regex đoán ý người dùng.
3. **Đúng lúc mới đưa.** Quy trình tích hợp đi kèm báo cáo worker; quy tắc merge đi kèm lệnh merge.
4. **Quyền đi kèm nghĩa vụ trả lời.** Ai được phản biện thì bên kia phải đáp, có trần số vòng.
5. **Không nới rào.** Roster, trần chi phí, unattended, `managerFullAccess` giữ nguyên.

## 4. Kiến trúc

Module mới `packages/work/src/orchestration/`, hàm thuần, engine gọi:

```
người dùng ─► engine (RunManager) ─► lõi điều phối ─► runner ─► agent CLI
                    ▲                    │
                    └── lệnh onni task ──┘
```

| Thành phần | Nhiệm vụ | Thay cho |
| --- | --- | --- |
| `contract.ts` | Tính **thẻ vai trò** từ roster, limits, quyền backend, độ sâu | chuỗi ghép trong `managerPrompt`, `antigravityWorkerPrompt` (replace chuỗi) |
| `render.ts` | Dựng prompt từ thẻ, theo năng lực từng backend, trong ngân sách ký tự | `prompt-budget.ts` + nối chuỗi rải rác |
| `playbooks.ts` | Đoạn hướng dẫn gắn vào sự kiện (báo cáo đến, bị từ chối, xin merge, vượt ngưỡng phức tạp) | các khối luôn nằm trong system prompt |
| `gates.ts` | Mọi cổng ở một nơi: đầu vào là sự việc, đầu ra là cho qua / từ chối kèm bước tiếp theo | logic rải ở `settlement`, `manager-state`, `worker-decision`, `pair-coordinator` |
| `exchange.ts` | Giao thức hai chiều: question, objection, proposal, decision | pair messages/proposals (đã có) mở rộng cho roster |

### 4.1 Thẻ vai trò

Mỗi phiên nhận cùng một khung, sinh từ dữ liệu:

- **Bạn là ai**: manager / worker / pair, đang ở trong Onni, cây task nào.
- **Việc của bạn**: mục tiêu, vì sao, lời yêu cầu gốc của user (trích nguyên văn).
- **Bạn tự quyết được**: ví dụ cách làm trong scope; chia việc thế nào, giao worker nào, kiểm gì (không còn tự quyết làm trọn việc lớn trong roster có bật chính sách cỡ việc).
- **Bạn phải hỏi**: ai, bằng lệnh nào, trong lúc chờ làm gì.
- **Engine sẽ chặn**: danh sách ngắn, đúng với quyền thật của run này.
- **Bạn phải trả về**: hình dạng báo cáo hoặc quyết định.
- **Còn lại bao nhiêu**: tiền, token, thời gian, số subtask.

### 4.2 Luật nào ở đâu

| Luật | Hiện tại | Đề xuất |
| --- | --- | --- |
| Roster, độ sâu, trần subtask, retry, ngân sách | Engine + nhắc dài trong prompt | Engine; prompt một dòng số liệu |
| Merge, push | Engine (`managerFullAccess`, push guard) + khối prompt | Engine; playbook khi xin merge |
| Mỗi worker xong phải có quyết định | Engine (giữ DONE tối đa 2 lần) + quy trình 6 bước | Engine; quy trình đi kèm báo cáo |
| Việc phức tạp phải giao, có plan | Phần lớn là chữ cấm trong prompt; engine cảnh báo khi manager tự đổi nhiều mà chưa giao | **Siết lại (2026-12-26)**: chủ dự án đảo ngược hướng nới; manager chỉ tự làm việc nhỏ, sửa xung đột/lỗi cuối sau khi worker giao, hoặc việc không worker nào nhận được (qua `onni task solo`); engine giữ cảnh báo và chặn `ONNI:DONE`/merge khi tự làm việc lớn |
| Không poll, chờ bằng `ONNI:MONITORING` | Prompt | Prompt, ngắn |
| Viết đề bài tốt | Một gạch đầu dòng dài | Engine bắt đủ `scope/success/evidence` với `implement`; phần còn lại là ví dụ |
| Phản biện, nghiên cứu, đề xuất | Gần như không có | Quyền ghi trong thẻ + kênh ở 4.3 |

### 4.3 Giao thức hai chiều

- Worker, trước hoặc trong khi làm: `question` (thiếu thông tin), `objection` (đề bài sai, kèm bằng
  chứng), `proposal` (2–4 phương án, có khuyến nghị). Mỗi cái đánh dấu chặn hay không chặn.
- Manager phải trả lời. Engine giữ `ONNI:DONE` khi còn mục mở.
- Mọi trạng thái chờ có lối ra: hết hạn thì worker nhận "tự quyết theo khuyến nghị của mình và ghi
  rõ" (không chặn) hoặc báo `blocked` (chặn); worker/manager chết thì mục tự đóng.
- Trần: 3 mục mỗi order.
- agy không dùng CLI: đọc mục `Objections / Proposals` trong báo cáo cuối của nó.
- `suggestions` gộp vào cùng tin báo cáo (sửa E2).

### 4.4 Nghiên cứu và nghiệm thu

- Thêm loại order `investigate`: chỉ đọc, trả phát hiện kèm bằng chứng, không cần merge hay quyết
  định. Manager dùng nó trước khi lập plan khi còn điều chưa biết.
- Plan thêm `assumptions` và `risks` cho mỗi phần (tùy chọn).
- `task decide accept` ghi kết quả **từng tiêu chí** của order: đạt / không / chưa kiểm + cách kiểm.
  Code thuần không biết câu trả lời có đúng không; nó chỉ làm chỗ bỏ qua lộ ra trong báo cáo cuối.
- Diff lớn mà chỉ nghiệm thu thủ công: engine gợi ý một worker review độc lập (không bắt buộc).

## 5. Lộ trình

| Đợt | Nội dung | Đổi hành vi mặc định |
| --- | --- | --- |
| 0 | Sửa E1: pair được park khi lượt đó không có order và không đổi tệp. Sửa E2: gộp suggestions. | Có, hẹp |
| 1 | Dựng `orchestration/` (thẻ vai trò, render, gates) giữ nguyên hành vi; snapshot prompt làm mốc. | Không |
| 2 | Prompt mới ngắn + playbook theo sự kiện; thẻ worker có quyền tự quyết. Chạy so sánh rồi mới đổi mặc định, gỡ đường cũ. | Có |
| 3 | Giao thức hai chiều cho roster, bật sẵn, có trần và hết hạn; thay `ONNI_MANAGER_ASSIST`. | Có |
| 4 | `investigate`, plan có giả định/rủi ro, nghiệm thu theo tiêu chí. | Có |

Mục tiêu đợt 2: brief manager còn khoảng 4 000–5 000 ký tự.

## 6. Cách biết là tốt hơn

Dry-run với CLI giả kiểm được cổng và giao thức, **không** đo được chất lượng suy luận. Cần một bộ
nhỏ việc thật (sửa code, tài liệu, câu hỏi trạng thái, nhờ chạy app, đề bài có chỗ sai cài sẵn),
chạy trước và sau:

- số lượt manager không tạo ra tác động nào;
- số order tạo ra chỉ để qua cổng;
- đề bài sai có bị worker phản biện không;
- số vòng làm lại sau khi accept; lỗi user phải tự phát hiện;
- token mỗi việc.

## 7. Rủi ro

- Prompt ngắn hơn có thể làm mất một bảo đảm chưa ai ghi ra (AGENTS.md, "Changing a mechanism that
  already works"). Đợt 2 phải liệt kê từng câu bị bỏ: chuyển vào engine, playbook, hay bỏ hẳn.
- Playbook trong tool result có thể bị model xem nhẹ hơn system prompt. Cần đo.
- Phản biện tốn lượt và token; có thể thành hình thức. Trần 3 mục.
- Giá trị enum mới (`investigate`) có thể làm bản Onni cũ không đọc được `runs.json`. Phải kiểm
  tương thích trước đợt 4.
- Trước đây nới "việc phức tạp phải giao" khiến manager có thể tự làm hết (đã bị chủ dự án đảo ngược ngày 2026-12-26; thay bằng cổng chặn `ONNI:DONE` và `--to-base` khi tự làm việc lớn vượt phần worker giao). Cảnh báo theo diff và cờ
  `managerDidNotDelegate` vẫn còn.

## 8. Cần chủ dự án quyết

1. Manager có được tự chọn làm trực tiếp một việc phức tạp (nêu lý do) không? Đề xuất cũ: được.
2. One & One: lượt chỉ hỏi đáp hoặc vận hành có được kết thúc không cần order không? Đề xuất: được,
   khi không có order và không đổi tệp.
3. Giao thức hai chiều bật mặc định? Đề xuất: bật, với trần ở 4.3 (tốn thêm token).

Chủ dự án đã chốt ban đầu: cả ba câu trên là **được**.

**Đảo ngược quyết định mục 1 (2026-12-26):** chủ dự án đã đảo ngược quyết định cho phép manager tự chọn làm trực tiếp việc lớn. Trong task có roster, manager lãnh đạo (lập plan, giao việc, kiểm tra, quyết định, sửa cuối) và worker làm phần chính; manager chỉ tự triển khai việc nhỏ (`simpleMaxFiles`/`simpleMaxLines`), xử lý xung đột và sửa cuối sau khi worker giao, hoặc việc không worker nào nhận được (mọi worker không khả dụng/hết lượt, hoặc người dùng duyệt qua `onni task solo "<lý do>"`). Lý do "tự thấy làm tốt hơn" không được chấp nhận.

## 9. Đã triển khai

| Đợt | Trong code |
| --- | --- |
| 0 | `orchestration/gates.ts` (`pairIdleGate`), `parkIdlePair`; gợi ý của worker đi cùng báo cáo (`withNoteSuggestions`) |
| 1 | `orchestration/{gates,render}.ts`; brief đầy đủ được chốt bằng snapshot trong `orchestration/__fixtures__/` |
| 2 | `orchestration/{contract,playbooks,mode}.ts`; cổng `implementOrderGate` (chỉ khi bật brief ngắn) |
| 3 | `orchestration/exchange.ts`, `workflows/run/assist.ts`; bật sẵn, `ONNI_EXCHANGE=0` để tắt |
| 4 | `--kind investigate`, `assumptions`/`risks`, `--criterion`, gợi ý review (`reviewAdvice`) |

Khác với đề xuất gốc:

- `ONNI_MANAGER_ASSIST` **không bị thay hẳn**: hỏi/phản biện/đề xuất bật sẵn, còn việc manager chạy
  hộ lệnh vẫn phải bật cờ, vì nó mở rộng quyền (nguyên tắc 5).
- `investigate` chỉ là giá trị **đầu vào**. Bản ghi lưu `kind: implement` kèm
  `dispatch.investigate: true`, nên bản Onni cũ vẫn đọc được `runs.json` (rủi ro §7).
- Trần 3 mục tính trên mỗi worker run (một order), kể cả mục đã trả lời. Hết hạn: 20 phút, 30 phút
  nếu chặn.
- One & One giữ kênh `onni task pair` của nó.

Rút gọn brief mặc định (2026-12-19): `orchestration/__fixtures__/manager.txt` còn 11 032 ký tự,
trước 13 850 (−20,35%). Luật, lệnh, cờ, marker và con số giữ nguyên; chỉ gộp các luật đã nói hai lần
(giao đủ phần rảnh, chờ bằng `ONNI:MONITORING`, verify trước khi merge) và bỏ ví dụ minh hoạ.
`MANAGER_PROMPT_BASE_MAX_CHARS` hạ 8 050 → 7 750 (đo 7 680 trên fixture, chưa tính dòng worker,
bảng lệnh và hạn mức). Brief ngắn sau cờ vẫn tắt mặc định.

Chưa làm: đo trước/sau trên việc thật (§6), đổi mặc định sang brief ngắn và gỡ đường cũ.

## 10. Phụ lục: brief manager đầy đủ → brief ngắn

| Khối trong brief đầy đủ | Trong brief ngắn |
| --- | --- |
| Vai trò, "bạn không phải worker" | Thẻ: `Your role` |
| Cổng ý định (chỉ làm khi được nhờ; không chắc thì hỏi) | Thẻ: `Your job` |
| Danh sách worker, rào 409, năng lực lệnh | `Your workers`, `Onni refuses` |
| Giải thích đổi roster trực tiếp | Một dòng "live roster is authoritative" và cú pháp `roster add/remove`; thông báo đổi roster do engine gửi |
| Chính sách cỡ việc (simple/complex, cách chia plan) | Một dòng trong `You decide` (việc lớn giao worker, lập plan trước; tự làm chỉ trong các ngoại lệ) và dòng chặn trong `Onni refuses` (`ONNI:DONE`/merge khi tự làm việc lớn; `onni task solo` xin ngoại lệ); ngưỡng cảnh báo/chặn vẫn ở engine. **Bỏ**: định nghĩa "simple", ví dụ API/UI/fixtures, câu nhắc "Unlimited worker calls" (engine nói khi từ chối) |
| Cú pháp lệnh kèm mô tả | `Commands` (chỉ cú pháp; `--help` có đủ); `merge` chỉ hiện khi được cấp quyền |
| `--after`, đề bài là toàn bộ việc, phạm vi rời nhau, không `--budget` | `Orders and waiting`; `scope/success/evidence` do engine bắt buộc |
| Gợi ý skill `/onni-*` | **Bỏ** (tùy chọn; skill vẫn dùng được) |
| Ghép tier/"suits", gán theo nhóm cho slot rảnh | Một dòng tier trong `Your workers`. **Bỏ**: hướng dẫn gán theo nhóm |
| Engine tự commit WIP trước khi fork | `Orders and waiting` |
| Không gửi trùng order | Engine từ chối |
| Worker chạm giới hạn provider / lỗi quyền | Lời khuyên đi kèm báo cáo lỗi của engine; `redirect --backend` trong `Commands` |
| Hỏi user, chỉ user làm được thì `ONNI:ASK`, Guard | `You must ask` |
| Chờ bằng `ONNI:MONITORING`, không poll | `Orders and waiting` |
| Quy trình tích hợp 6 bước | Playbook đi kèm báo cáo worker; cổng `ONNI:DONE` ở engine |
| Khối "Full manager access" | `Onni refuses` + playbook trong kết quả merge; **bỏ** liệt kê cấm xóa branch/force (công cụ merge không làm được) |
| Memory, plan, câu hỏi hết hạn, scorecard, hạn mức | Giữ nguyên; hạn mức ở `What is left` |

