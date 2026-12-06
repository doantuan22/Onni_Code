# Chế độ làm việc `@nhanh` và `@chuyensau` cho manager–worker

Ngày: 2026-12-06. Trạng thái: **đợt 1–4 đã triển khai (xem §12); đợt 5 chưa làm**. Mọi điểm bám trong code bên dưới đã được
đọc trong repo; chưa có phép đo chất lượng hay chi phí nào.

## 1. Mục tiêu

Thêm hai chế độ làm việc, kích hoạt bằng cách gõ vào chat đầu ở `/new`:

| Chế độ | Ý định |
| --- | --- |
| `@nhanh` | Manager dồn công sức vào **lập plan và chia việc**, đẩy nhiều worker chạy song song để xong sớm. |
| `@chuyensau` | Làm **chuyên sâu**: manager và worker trao đổi thường xuyên, kênh giao tiếp được nâng cấp để không nghẽn, manager can thiệp sâu hơn. |

Không gõ gì thì làm việc **đúng như hiện tại**, cho cả manager–worker (fan-out) lẫn One & One.

Ngoài phạm vi: đổi mặc định của người không gõ `@`, nới trần chi phí/an toàn, thêm backend manager mới.

## 2. Hạ tầng hiện có

| Cần cho tính năng | Đã có | Chỗ nằm |
| --- | --- | --- |
| Nhiều worker song song | Roster `fanout`: tối đa 6 worker, `maxConcurrent` mỗi worker tới 50 | `packages/contract/src/roster.ts` |
| Mode của roster | `fanout` và `one-and-one` (cấu trúc, không phải cường độ) | `roster.ts` (`ROSTER_MODES`) |
| Trần phân chia | `dispatch.intent`: `maxSubtasks` (≤100), `inFlight` (≤50) | `packages/contract/src/dispatch.ts` |
| Plan của manager | `onni task plan set`; part có `assumptions`, `risks`, `after` | `workflows/manager-worker.ts` (`planBlock`) |
| Chính sách "việc phức tạp thì chia" | `COMPLEXITY`, `managerDoingComplexAlone`: chỉ cảnh báo mềm | `workflows/manager-worker.ts` |
| Order chỉ đọc | `--kind investigate`, `--kind review` | prompt manager |
| Kênh worker → manager | Exchange `question`/`objection`/`proposal`; 3 mục mỗi order; hết hạn 20/30 phút; mặc định bật | `orchestration/exchange.ts`, `contract/src/assist.ts`, `workflows/run/assist.ts` |
| Gate và playbook theo sự kiện | Có | `orchestration/gates.ts`, `playbooks.ts` |
| Roster lưu trên run gốc | `roster` trong `POST /runs` | `server/routes/runs.ts` (`startRunSchema`) |

Hai nhận xét nền:

1. **Chưa có khái niệm cường độ.** `fanout` / `one-and-one` nói về cấu trúc roster. Chế độ mới là
   một trục **độc lập** (`intensity`), không thêm vào `ROSTER_MODES`.
2. **Composer chưa có cú pháp `@`.** `packages/web/src/routes/new-task-form.ts` chỉ có "source"
   (skill hoặc workflow) và gửi `task` nguyên văn. `/skill` được server mở rộng riêng; `@` còn trống.

## 3. Nguyên tắc

1. **Mỗi luật chỉ ở một chỗ** (orchestration-core §3): thứ engine cưỡng chế được thì để engine cưỡng
   chế, prompt chỉ nêu sự thật một dòng.
2. **Không nới rào.** Roster, trần chi phí/token/thời gian, unattended, push guard,
   `managerFullAccess` giữ nguyên ở cả hai chế độ.
3. **Zero config** (AGENTS.md): chế độ đến từ token ở chat, không phải setting. Gate hay cờ `ONNI_*`
   mới nào cũng phải vào `.env.example` cùng commit.
4. **Không có `@` = không có trường nào.** Run cũ và run không gõ `@` đọc/ghi y như trước.
5. **Field mới phải optional** để file cũ vẫn parse.

## 4. Kích hoạt

### 4.1 Cú pháp

- Chỉ xét ở **chat đầu của `/new`**. Dòng đầu của `task` khớp `^\s*@(nhanh|chuyensau)\b`
  (không phân biệt hoa thường).
- Composer **tách token** khỏi `task`: agent không thấy `@nhanh` trong đề bài.
- Giá trị gửi lên là `intensity: 'fast' | 'deep'`.
- Câu hỏi mở: có chấp nhận biến thể có dấu (`@chuyênsâu`) không. Xem §9.

### 4.2 Hợp đồng

- `startRunSchema` (`runs.ts`): thêm `intensity: z.enum(['fast','deep']).optional()`.
- `RunRecord` (`packages/contract`): thêm `intensity` optional, ghi trên **run gốc**, không đổi sau
  khi tạo (giống `managerFullAccess`). Child kế thừa từ root, không bao giờ tự đặt.
- Phải qua `contract-parity*.test.ts`, `typed-bodies.test.ts`, `route-parity.test.ts`.
  Lưu ý lỗi quen thuộc: `key: maybeUndefined` phải spread có điều kiện.

### 4.3 Khi không có roster

`@nhanh`/`@chuyensau` chỉ có nghĩa với manager–worker. Nếu `/new` không có roster, composer hiện một
dòng báo chế độ này cần manager–worker và **không** tự bật roster (tự bật là đổi chi phí âm thầm).
Server bỏ qua `intensity` khi không có roster; không trả lỗi để client cũ/script không vỡ.

### 4.4 One & One

Roster `one-and-one` đã có kênh message/proposal riêng cho cặp. Hai chế độ áp dụng ở đây theo nghĩa
hẹp hơn (xem §5.4 và §6.5). Cần chủ dự án chốt (§9).

## 5. `@nhanh` (fast)

Quan sát: engine không đo được "nhanh". Nó đo được **số part chạy đồng thời** và **thời gian manager
mất để có plan**. Thiết kế nhắm vào hai đại lượng đó.

### 5.1 Ép lập plan trước khi giao (gate)

`dispatch()` từ chối order **đầu tiên** của root `fast` (409, nêu bước tiếp theo) cho tới khi có
`onni task plan set` với tối thiểu N part (đề xuất N = 2; một việc thật sự không chia được thì
manager nêu lý do trong plan thay vì bị kẹt). Làm trong `orchestration/gates.ts`: đầu vào là sự việc
(root có `intensity: fast`, chưa có plan), đầu ra là cho qua hoặc từ chối kèm lệnh cần chạy.

### 5.2 Chia thật sự song song

- Mỗi part phải có `scope` (đã là tham số của order); engine cảnh báo khi hai part cùng chạy có scope
  chồng nhau (`onni task conflicts` đã có sẵn dữ liệu).
- `--after` chỉ hợp lệ khi plan ghi phụ thuộc tương ứng; phụ thuộc không có lý do bị gắn cảnh báo.
- `COMPLEXITY` hiện là hằng số. Tách thành bảng theo chế độ: `fast` hạ `complexMinFiles` và nâng
  cảnh báo "manager tự làm việc phức tạp" từ mềm thành **chặn mềm** (manager phải nêu lý do một câu).

### 5.3 Lấp đầy slot

- Mặc định `dispatch.intent.inFlight` cao hơn cho root `fast` (vẫn không vượt `DISPATCH_MAX_IN_FLIGHT`).
- Thực tế bị chặn bởi `maxParallel` của workspace/dự án. **Cần kiểm giá trị thực tế** trước khi hứa
  tốc độ; nếu `maxParallel` thấp, worker xếp hàng và chế độ không nhanh hơn.

### 5.4 Giảm chờ đợi

- Mục exchange của worker coi như **không chặn**; hết hạn ngắn (đề xuất 5 phút). Hết hạn thì worker
  làm theo khuyến nghị của mình và ghi vào báo cáo (đã là hành vi của mục không chặn).
- Nghiệm thu giữ `verify` trước `accept`; bỏ gợi ý review độc lập tự động.
- One & One: chỉ áp phần lập plan kỹ hơn (§5.1); không có song song để lấy.

### 5.5 Đánh đổi cần nói rõ trong UI

Worker ít được hỏi lại thì dễ tự quyết sai hơn; nhiều worker song song đốt token nhanh hơn. Trần chi
phí và trần subtask vẫn áp dụng.

## 6. `@chuyensau` (deep)

### 6.1 Điểm nghẽn của kênh hiện tại

Đọc từ `exchange.ts`, `assist.ts` (contract và run), `manager-worker.ts`:

| # | Điểm nghẽn | Bằng chứng |
| --- | --- | --- |
| N1 | Worker hết lượt hỏi sớm: 3 mục mỗi order, tối đa 3 mục mở mỗi worker | `EXCHANGE_PER_ORDER_MAX`, `ASSIST_OPEN_PER_WORKER_MAX` |
| N2 | Chỉ một chiều: manager không chủ động nói với worker đang chạy, chỉ trả lời request | `handBack` là đường duy nhất tới worker |
| N3 | Chờ bằng thăm dò: `waitAssistFor` lặp `setTimeout` (`POLL_MS`, tối đa 100 giây mỗi lần gọi); nhiều worker hỏi cùng lúc thì mỗi cái một vòng | `workflows/run/assist.ts` |
| N4 | Một session manager nhận tất cả: 6 worker hỏi cùng lúc thì manager xử lý tuần tự | inbox một manager |
| N5 | Hạn chờ cố định 20/30 phút, quá dài cho chế độ trao đổi dày | `EXCHANGE_OPEN_TTL_MS`, `EXCHANGE_BLOCKING_TTL_MS` |

### 6.2 Nâng cấp kênh (giữ trần cứng, không bỏ trần)

1. **Trần theo chế độ.** Root `deep` nâng trần mục exchange mỗi order (đề xuất 8) và số mục mở mỗi
   worker; vẫn là hằng số có trần, vẫn tính cả mục đã trả lời (giới hạn qua lại, không giới hạn tồn).
2. **Chờ theo sự kiện.** Thay vòng thăm dò bằng sự kiện trên bus WebSocket hiện có (AGENTS.md: dùng
   bus, không `refetchInterval`, không `new WebSocket`). Thêm topic, không thêm timer.
3. **Gộp tin cho manager.** Nhiều request đến trong cùng một cửa sổ ngắn được gộp thành **một lượt**
   manager, sắp xếp `blocking` lên trước. Giảm số lượt manager chỉ để đọc tin.
4. **Hạn chờ ngắn hơn, manager có thể gia hạn.** Hết hạn vẫn có lối ra như cũ
   (`endAnswer`): không chặn thì tự quyết, chặn thì báo `blocked`.
5. **Giữ nguyên bất biến:** mọi mục mở đều kết thúc bằng trả lời, hết hạn, hoặc đóng khi worker hay
   manager kết thúc; `ONNI:DONE` vẫn bị giữ khi còn mục mở của worker còn sống.

### 6.3 Kênh chiều ngược: `directive` (manager → worker)

Loại tin mới để manager chỉnh hướng worker **đang chạy** (đổi phạm vi, báo điều mới phát hiện, yêu
cầu báo trạng thái). Đi theo `deliverToWorker`, cùng đường với `handBack`.

- Không phải câu trả lời cho Guard (`ONNI:ASK` vẫn chỉ người dùng trả lời).
- Có trần số `directive` mỗi order và ghi vào log để truy vết.
- **agy** không dùng CLI nên không nhận được giữa chừng: chỉ nhận qua báo cáo cuối, ghi rõ giới hạn
  này trong UI và brief.
- Worker nhận `directive` phải xác nhận trong báo cáo (đã nhận, đã áp dụng hay không và vì sao).

### 6.4 Chia việc và nghiệm thu chặt hơn

- Plan **bắt buộc** `assumptions` và `risks` cho mỗi part (hiện tùy chọn).
- Plan còn điều chưa biết thì order `implement` đầu tiên bị hoãn cho tới khi có `--kind investigate`
  tương ứng (gate, không phải chữ trong prompt).
- Diff lớn chỉ nghiệm thu thủ công: tự dispatch `--kind review` độc lập (hiện chỉ gợi ý).
- `accept` đã yêu cầu `--criterion` cho từng tiêu chí; giữ nguyên.

### 6.5 One & One

Trong cặp, `deep` nâng số vòng trao đổi và thêm `directive` cho manager; `fast` không có "song song"
nên chỉ lấy §5.1. Chi tiết phụ thuộc `pair-coordinator.ts` và `pair-reconcile.ts`, chưa đọc kỹ.

## 7. Prompt và render

- Chế độ không được thêm một khối luôn có vào brief manager (hiện khoảng 12 500 ký tự; mục tiêu
  của orchestration-core đợt 2 là 4 000–5 000).
- Đưa vào **thẻ vai trò** (`orchestration/contract.ts`) như một trường dữ liệu, và vào `render.ts`
  dưới dạng đoạn ngắn theo sự kiện (playbook): ví dụ khi gate §5.1 từ chối, lời từ chối dạy cách làm.
- Cả hai đường prompt (dài mặc định và `ONNI_COMPACT_BRIEF=1`) phải hiểu `intensity`; không vá
  `managerPrompt` bằng nối chuỗi. Snapshot trong `orchestration/render.golden.test.ts` phải cập nhật
  và có bản chứng minh run không gõ `@` render **y hệt** trước.

## 8. Rủi ro

| Rủi ro | Hậu quả | Cách chặn |
| --- | --- | --- |
| Biến chế độ thành knob | Vi phạm "never trade a working default for a knob" | Chỉ token `@` ở chat; cờ `ONNI_*` mới (nếu có) vào `.env.example` |
| Chi phí tăng | Fast nhiều worker; deep nhiều lượt manager | `limits` snapshot và trần subtask giữ nguyên; hiện cảnh báo trong UI |
| `maxParallel` thấp | `@nhanh` không nhanh hơn | Kiểm giá trị thực tế; UI nói rõ khi slot bị giới hạn |
| Gate §5.1 kẹt việc không chia được | Manager bị chặn không lối ra | Cho phép plan N part với lý do không chia; gate luôn kèm bước tiếp theo |
| Chờ theo sự kiện bỏ sót tin | Worker chờ mãi | Giữ hạn chờ và `sweepAssist` làm lưới an toàn; test có tin đến trước khi đăng ký |
| `directive` lạm dụng | Manager chen vào làm worker mất mạch | Trần số lượng, log, worker phải xác nhận |
| Mất bảo đảm nhưng chưa ai ghi | Thay cơ chế đang chạy (AGENTS.md) | Với mỗi thay đổi, ghi "cơ chế cũ giữ bảo đảm gì" và chứng minh đường mặc định không đổi |
| Dry-run không đo được chất lượng suy luận | Không biết có tốt hơn | Đo trước/sau trên tác vụ thật (§10) |
| agy không giao tiếp mid-task | Deep kém hiệu quả với agy | Chỉ làm worker; nhận qua báo cáo cuối; nói rõ trong UI |

## 9. Câu hỏi cần chốt

1. **Tên token:** `@nhanh` và `@chuyensau` (không dấu) làm chuẩn? Có thêm biến thể có dấu không?
2. **Không có roster:** báo nhẹ (đề xuất) hay gợi ý bật manager–worker?
3. **One & One:** áp dụng cả hai chế độ hay chỉ `@chuyensau`?
4. **Trần của deep:** 8 mục mỗi order là hợp lý? Chấp nhận mức tăng token tương ứng?
5. **N tối thiểu của plan fast:** 2 part có đủ, hay cho manager tự khai báo "không chia được"?

## 10. Lộ trình và cách kiểm

| Đợt | Nội dung | Đổi hành vi run không gõ `@` |
| --- | --- | --- |
| 1 | Cú pháp `@` ở composer; `intensity` trong contract và `RunRecord`; parity tests | Không |
| 2 | `fast`: gate plan-trước-khi-giao, `COMPLEXITY` theo chế độ, mặc định `inFlight` | Không |
| 3 | `deep` phần kênh: trần theo chế độ, chờ theo sự kiện, gộp tin, hạn chờ | Không |
| 4 | `deep` chiều ngược: `directive`, gate investigate-trước, review tự động | Không |
| 5 | Đo trước/sau; chỉ khi đó mới bàn mặc định | — |

Mỗi đợt tách commit riêng, lùi được độc lập. Quy tắc từ AGENTS.md áp dụng: chứng minh test hồi quy
đỏ khi bỏ bản sửa (`git stash push -- <source>`), và đọc lại các hàm tạo `ActiveRun`
(`execute`, `runContinuation`) cùng hai handler kết thúc lượt gần song sinh trong `workflows/run.ts`
khi chạm vào trạng thái dùng chung.

**Cách đo** (dùng bộ việc thật của orchestration-core §6, thêm các số sau):

- thời gian từ lúc bắt đầu đến khi có plan; số part chạy đồng thời tối đa; tỉ lệ slot bỏ trống;
- số lượt manager không tạo tác động; thời gian trung bình một request chờ trả lời;
- số vòng làm lại sau accept; lỗi người dùng tự phát hiện; token mỗi việc.

Dry-run (`ONNI_DRY_RUN=1`) kiểm được gate và giao thức, **không** đo được chất lượng suy luận.

## 11. Phạm vi kiểm thử đề xuất

- Contract: `intensity` optional, run cũ parse được, parity hai chiều.
- Composer: tách token, không gửi token vào `task`, không roster thì không gửi trường.
- Gate fast: từ chối kèm bước tiếp theo, cho qua khi có plan.
- Exchange: trần theo chế độ, hết hạn, gộp tin, `blocking` ưu tiên, mục mở luôn kết thúc.
- `directive`: worker sống nhận được, worker agy chỉ qua báo cáo, trần số lượng.
- Render golden: run không gõ `@` giống hệt snapshot hiện tại.

## 12. Đã triển khai và chỗ lệch so với đề xuất

Quyết định mặc định dùng cho §9: token không dấu; không roster thì báo nhẹ; One & One chưa áp dụng
(§4.4 và §6.5 để mở); `deep` 8 mục mỗi order; `fast` cần 2 part hoặc 1 part có `assumptions`.

| Đợt | Làm | Chỗ nằm |
| --- | --- | --- |
| 1 | `parseIntensityToken`, `intensity` trong `startRunSchema`/`RunRecord`/store, composer tách token, báo thiếu roster | `contract/src/roster.ts`, `runs.ts`, `server/routes/runs.ts`, `workflows/run/start.ts`, `web/src/routes/new-task-form.ts` |
| 2 | gate plan-trước-khi-giao (`fastPlanGate`), cảnh báo scope chồng và `--after` không có trong plan, `FAST_COMPLEXITY`, bỏ gợi ý review, hạn chờ exchange 5 phút không chặn | `orchestration/gates.ts`, `workflows/manager-worker.ts`, `workflows/run/dispatch.ts`, `orchestration/exchange.ts` |
| 3 | `exchangeRules` theo chế độ (deep: 8 mục/order, 5 mở/worker, 15/10 phút), chờ theo sự kiện, gộp tin trong cửa sổ 1,5 s với `blocking` lên trước | `orchestration/exchange.ts`, `dispatch/assist.ts`, `workflows/run/assist.ts`, `dispatch/tree-fs.ts` |
| 4 | plan deep bắt buộc `assumptions` và `risks`, gate investigate-trước (`deepInvestigateGate`), `directive` | `workflows/run/manager-state.ts`, `orchestration/gates.ts`, `workflows/run/manager-controls.ts` |

Lệch so với đề xuất, đã đọc lại code:

- **N2 sai một nửa.** `onni task message <worker> "<text>"` đã là đường manager → worker đang chạy
  (kể cả hàng đợi theo backend; cursor và antigravity trả `backend-unsupported`). `directive` vì vậy
  không phải loại tin mới: ở root `deep`, tin được đánh số, yêu cầu worker xác nhận trong báo cáo cuối
  và bị trần 12 mỗi worker. Root khác gửi nguyên văn như cũ.
- **§5.3:** `dispatch.intent.inFlight` mặc định đã là 50 (`DISPATCH_MAX_IN_FLIGHT`), nên không có gì để
  nâng. Chặn thật là `maxParallel` của workspace (mặc định 2); root `fast` ghi một note khi giá trị đó
  dưới 3 và worker đầu tiên sắp xếp hàng.
- **§6.2.2:** người chờ là long-poll phía server, nên dùng tín hiệu trong tiến trình
  (`waitForAssistChange`, đánh thức ở mỗi lần `saveAssist`) thay vì topic WebSocket; hạn chờ của chính
  mục và `sweepAssist` vẫn là lưới an toàn. Không còn vòng `setTimeout` 400 ms.
- **§6.2.4 gia hạn:** `onni task answer <id> --extend <phút>` (route `POST /runs/:id/assist/:requestId/extend`)
  dời hạn của một mục đang mở tối đa 2 lần, mỗi lần ≤ 15 phút, chỉ ở root `deep`; không trả lời gì.
  Chỉ dòng `usage` của lệnh đổi, `brief` và `compact` mặc định giữ nguyên.
- **§6.4 review tự động:** khi root `deep` accept `--manual` một diff lớn (đúng điều kiện `reviewAdvice`),
  engine dispatch một order `--kind review --review-of <nhánh>` cho một worker khác tác giả nếu roster có.
  Chạy một lần mỗi nhánh (có review rồi thì `reviewAdvice` im), bị từ chối thì giữ lời gợi ý cũ.
- **§7 prompt:** `orchestration/intensity.ts` cho vài dòng theo chế độ; brief compact mang chúng trong thẻ vai
  trò (mục "Work mode"), brief dài thêm một đoạn cuối. Không có `intensity` thì render y hệt trước
  (`intensity.test.ts` pin cả hai đường). `fast` hạ ngưỡng chia việc ở thẻ compact.
- **One & One (§4.4/§6.5):** chưa áp dụng. Server bỏ `intensity` của roster One & One, composer tách token nhưng
  không gửi và báo "chưa áp dụng". Đã đọc `pair-coordinator`: kênh `pair message` đã hai chiều, đẩy ngay và
  gần như không trần, nên phần nâng kênh của `deep` không có việc; còn lại là gate plan-note cho `fast` và
  `--criterion` ở `pair accept` cho `deep`, chưa làm.
- **Còn mở:** biến thể token có dấu.
- **Đợt 5 (đo trước/sau)** cần chạy trên tác vụ thật, không làm được bằng dry-run.

