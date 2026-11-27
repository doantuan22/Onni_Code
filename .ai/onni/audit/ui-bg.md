# Audit UI và cảnh nền

Ngày: 27/11/2026. Nhánh: `onni/c140be74`; fork từ `onni/920ab793`. Chỉ đọc mã; không sửa nguồn.

## Kết luận và giới hạn

Phát hiện **10 vấn đề: 8 med, 2 low**. Ưu tiên sửa A1–A4: đổi theme/time source không cập nhật đúng renderer; đọc token trước khi theme được áp dụng; ghi appearance cạnh tranh và ghi từ mirror chưa đủ dữ liệu. Đây là các đường mã có thể giải thích cảnh nền đôi lúc sai/mất thiết lập. Chưa xác nhận tần suất ngoài ứng dụng thực tế.

Đọc components/routes/styles, provider, host/worker/renderer/loop và test liên quan; đối chiếu design `docs/design/pixel-scenes/06-data-contract.md` cùng lịch sử `f587431`. Chỉ chạy **một script đo nhỏ**, timeout 20 s, exit 0; không chạy test suite/build/dev server/browser. Kết quả đo dùng fixture và jsdom, không phải đánh giá FPS hoặc ảnh chụp UI thật.

## Phát hiện

### A1 — Palette và giờ theo theme giữ trạng thái cũ (med)

- **Vị trí:** `packages/web/src/lib/scenery/engine/host.ts:124`, `packages/web/src/lib/scenery/engine/worker-runtime.ts:38`, `packages/web/src/lib/scenery/engine/renderer.ts:49`, `packages/web/src/components/scene-backdrop.tsx:108`.
- **Bằng chứng:** Cả host/worker chỉ rebuild theo sceneId/size/seed; update theme gọi `setPalette`, nhưng hàm dùng `this.options.theme` từ constructor (:53). Script gọi host thật với fixture đỏ/light, xanh/dark: trước và sau update dark đều `[255,0,0,255]`; renderer mới dark cho `[0,0,255,255]`. Đổi fixed/clock → theme truyền time undefined; default parameter `time=this.time` giữ giờ trước, không chọn lại `themeDefaultTime`.
- **Nguyên nhân:** Theme/current time không có cơ chế cập nhật đầy đủ; undefined đang vừa mang nghĩa “theo theme” vừa mang nghĩa “giữ giờ hiện tại”. Resize/remount mới dựng renderer nên triệu chứng phụ thuộc thao tác.
- **Sửa:** Cập nhật theme và resolve lại giờ mặc định trong renderer, hoặc rebuild khi theme/time-source thay đổi; đồng bộ cả worker/main. Thêm regression light↔dark không resize và fixed-night→theme-light, kiểm tra pixel/giờ hiệu dụng thay vì chỉ kiểm tra options truyền tới mock.

### A2 — Token nền đọc trước khi class theme mới được áp dụng (med)

- **Vị trí:** `packages/web/src/components/scene-backdrop.tsx:109`, `packages/web/src/components/theme-provider.tsx:44`, `packages/web/src/app.tsx:51`.
- **Bằng chứng:** SceneCanvas đọc `getComputedStyle` trong layout effect con; ThemeProvider cha mới đổi class trong layout effect. Script React/jsdom với đúng quan hệ cha/con ghi nhận yêu cầu dark nhưng con đọc stamp light. Effect đọc nền chỉ phụ thuộc resolvedTheme nên sau khi cha đổi class không có lần đọc bù. Đây là bằng chứng thứ tự effect; chưa đo CSS computed thực trong browser.
- **Nguyên nhân:** Đồng bộ theme DOM và đọc token nằm trong hai layout effect có thứ tự ngược với giả định. Renderer có thể pha scene với nền theme trước trong suốt lần đổi đó.
- **Sửa:** Áp dụng class trước khi phát theme mới tới consumer, hoặc đọc token ở thời điểm đã hoàn tất layout effects của provider; tránh dựa vào re-render ngẫu nhiên. Test tích hợp đổi theme và kiểm tra background thực gửi host.

### A3 — Các PUT appearance cạnh tranh, phản hồi cũ ghi đè lựa chọn mới (med)

- **Vị trí:** `packages/web/src/components/appearance-provider.tsx:58`, `packages/web/src/components/appearance-provider.tsx:70`, `packages/web/src/components/scene-popover.tsx:81`.
- **Bằng chứng:** Mỗi bước kéo range gửi toàn bộ appearance ngay; mọi response đều `setQueryData` rồi effect áp lại. Không queue/debounce/revision/pending guard. Trace từ mã: chọn A→B, response B về trước A thì UI/mirror quay về A; nếu server xử lý A cuối thì bản lưu cũng là A. Các setter còn spread snapshot render hiện tại.
- **Nguyên nhân:** Không phân biệt server echo cũ với lựa chọn mới; ghi cả object làm phạm vi ghi đè gồm scene/density/width.
- **Sửa:** Dùng state cập nhật theo giá trị mới nhất, serialize/coalesce các PUT và chỉ áp response đúng revision; giữ latest pending intent khi refetch. Chỉ bỏ response cũ ở client chưa đủ bảo vệ thứ tự lưu server. Test deferred promises đảo response và hai thay đổi khác field liên tiếp. Đây là phân tích đường mã, chưa chạy tái hiện mạng.

### A4 — Thao tác trước GET có thể lưu đè scene bằng default của mirror (med)

- **Vị trí:** `packages/web/src/lib/appearance.ts:197`, `packages/web/src/components/appearance-provider.tsx:53`, `packages/web/src/components/appearance-provider.tsx:75`.
- **Bằng chứng:** Mirror cố ý chỉ giữ scene on/id, đúng design; provider lại dùng nó làm toàn bộ state ghi PUT, không kiểm tra đã có server data. Script round-trip thật: visibility 0.2→0.9, speed 0.5→1, motion false→true, fixed night→theme auto, chat false→true. Khi GET chậm/lỗi mà người dùng đổi density hoặc bật scene, PUT gửi các giá trị default này và có thể mất cấu hình server.
- **Nguyên nhân:** Mirror dành cho pre-paint được dùng như dữ liệu đầy đủ để read-modify-write.
- **Sửa:** Chờ lần hydrate đầu trước ghi hoặc lưu pending patch rồi rebase lên server appearance; GET lỗi cần trạng thái rõ ràng. Không chỉ mở rộng mirror rồi giả định mirror luôn mới. Test GET bị trì hoãn + đổi density, kiểm tra các preference scene cũ được giữ.

### A5 — Lỗi tạm thời bị giữ tới remount, không có đường thử lại tại chỗ (med)

- **Vị trí:** `packages/web/src/components/scene-backdrop.tsx:49`, `packages/web/src/components/scene-backdrop.tsx:86`, `packages/web/src/components/scene-backdrop.tsx:155`, `packages/web/src/components/scene-popover.tsx:27`.
- **Bằng chứng:** Import/load reject bị catch rỗng; effect chỉ chạy lại khi id/remount. Host error đặt failed=true, component trả null, đổi theme/size/preferences không reset failed. Thumbnail cũng giữ failed khi URL đổi theo theme, nên một lỗi ảnh light khiến ảnh dark không được thử. Không có retry/feedback ngoài fallback im lặng.
- **Nguyên nhân:** Failed là latch cấp component, không gắn với resource/request hiện tại.
- **Sửa:** Giữ fallback êm nhưng reset lỗi khi resource thay đổi, có retry có giới hạn hoặc nút thử lại; thumbnail reset theo URL. Test reject-once→resolve và lỗi ảnh light→dark. Không đổi fallback thành lỗi boot.

### U1 — Meetings trộn tiếng Anh trong giao diện tiếng Việt (med)

- **Vị trí:** `packages/web/src/routes/meetings/meetings-route.tsx:39`, `packages/web/src/routes/meetings/meetings-route.tsx:70`, `packages/web/src/routes/meetings/meeting-timeline.tsx:23`, `packages/web/src/routes/meetings/meetings-loading.tsx:2`; baseline `packages/web/src/lib/i18n/untranslated-keys.json:2`.
- **Bằng chứng:** New Meeting, Loading meetings…, Cancel, placeholder/aria-label, thinking…, tool calls là literal không qua t(). Trong khi nút Close của Dialog dùng i18n, cùng một dialog có thể trộn ngôn ngữ. Baseline còn cho phép Task tree/Context/Open threads… rơi về English. Coverage test (:21) chỉ thu lời gọi t(), nên không bắt literal JSX chưa bọc.
- **Nguyên nhân:** Đường UI mới bỏ qua quy ước dịch; coverage hiện chỉ bảo đảm dictionary cho key đã khai báo.
- **Sửa:** Bọc text/aria bằng t()/tn(), bổ sung dictionary; truyền locale khi format thời gian. Bổ sung kiểm tra literal JSX/aria và giảm baseline dần; không dịch nội dung người dùng/agent.

### U2 — Nút mở chi tiết Meetings không có tác dụng trên màn hình nhỏ (med)

- **Vị trí:** `packages/web/src/routes/meetings/meetings-route.tsx:106`, `packages/web/src/routes/meetings/meetings-route.tsx:113`.
- **Bằng chứng:** Toggle details đổi drawer nhưng MeetingDrawer luôn có `hidden ... lg:block`. Dưới lg, bật state chỉ mount một aside display:none; không có Sheet thay thế. Participants, quyết định Accept/Reject và Export summary chỉ nằm trong aside này.
- **Nguyên nhân:** State toggle không điều khiển responsive surface tương ứng.
- **Sửa:** Desktop giữ aside, mobile dùng Sheet/Dialog với title/focus trap và nút đóng; test dưới breakpoint mở chi tiết và truy cập quyết định.

### U3 — Lỗi thao tác Meetings im lặng, thiếu trạng thái bận ở nút điều khiển (med)

- **Vị trí:** `packages/web/src/routes/meetings/meetings-route.tsx:100`, `packages/web/src/routes/meetings/meetings-route.tsx:101`, `packages/web/src/routes/meetings/meetings-route.tsx:102`, `packages/web/src/routes/meetings/meetings-route.tsx:106`.
- **Bằng chứng:** send/control/decision useMutation chỉ onSuccess, không onError; JSX không đọc các error này. Send có disabled khi pending, nhưng Pause/Stop/End và Accept/Reject không chặn lặp. List/detail error dùng khối tự dựng, không đồng nhất CenteredState ở `packages/web/src/routes/inbox.tsx:110`.
- **Nguyên nhân:** Thiếu quy ước chung cho pending/error của mutation và route state.
- **Sửa:** Hiển thị/toast lỗi dịch được, giữ nội dung đang soạn, khóa nhóm hành động đang chạy; chuẩn hóa loading/empty/error qua LoadingSplash/CenteredState. Test API reject và double-click; không khẳng định server thực thi trùng vì chưa audit idempotency backend.

### U4 — Segmented có nhiều chassis và spacing/interaction khác nhau (low)

- **Vị trí:** `packages/web/src/routes/settings/appearance.tsx:64`, `packages/web/src/components/segmented.tsx:25`, `packages/web/src/components/facet-filter.tsx:207`.
- **Bằng chứng:** Appearance tự dựng radiogroup có phím mũi tên, rounded-md/border/bg-card; scene popover dùng shared Segmented với role group/aria-pressed, h-6/rounded-sm/bg-muted. FacetFilter đã tái sử dụng shared Segmented qua wrapper allowRelease. Hai chassis còn lại có spacing và focus khác nhau; không phải mọi khác biệt semantics đều sai.
- **Nguyên nhân:** Primitive bị sao chép, chưa có API chung cho appearance radio và filter toggle.
- **Sửa:** Gom token kích thước/spacing/focus và phần render dùng chung, giữ semantics radio/toggle theo mục đích; tránh ép filter có allowRelease thành radio. So sánh visual light/dark và mật độ compact.

### P1 — Ghost backdrop vẫn định kỳ remount khi bị ẩn (low)

- **Vị trí:** `packages/web/src/components/ghost-code-backdrop.tsx:229`, `packages/web/src/components/ghost-code-backdrop.tsx:240`, `packages/web/src/styles/index.css:503`, `packages/web/src/routes/new-task-surface.tsx:969`.
- **Bằng chứng:** Timer chỉ xét motionSafe; component vẫn mount khi max-xl:hidden hoặc scene đã ready và CSS giấu ghost. Không xét document.hidden/scene visibility; mỗi cycle đổi key và dựng lại các dòng/token dù không thể nhìn thấy.
- **Nguyên nhân:** Vòng đời JS không bám visibility thực của decoration.
- **Sửa:** Không mount hoặc pause timer khi scene thay thế, viewport hẹp hoặc tab ẩn; khi hiện lại khởi động cycle mới để CSS và timer khớp nhau. Chưa đo CPU/FPS; đây là churn nền dư thừa, chưa đủ kết luận là nguồn giật chat.

## Bằng chứng đo nhỏ và ưu tiên xác minh

Lệnh chạy qua Node cài sẵn: `node --import file:///D:/OnniCode/node_modules/tsx/dist/loader.mjs --input-type=module -e <inline audit fixture>`, cwd nhánh audit; timeout 20 s; exit 0, stderr rỗng. Script import trực tiếp host/renderer/appearance nguồn, dùng scene 1×1, canvas giả, motion:false và React/jsdom cho thứ tự layout effect. Kết quả:

~~~text
THEME_HOST initial=[255,0,0,255] afterDark=[255,0,0,255] freshDark=[0,0,255,255]
MIRROR visibility:0.2→0.9 speed:0.5→1 motion:false→true time:night→auto source:fixed→theme chat:false→true
LAYOUT_ORDER requested:dark observed:light
CLEANUP disposed
~~~

Không thấy thiếu cleanup hiển nhiên trong host: có dispose worker/timer/listener, generation guard khi scene load, signal tab ẩn/reduced-motion; SceneCanvas có ResizeObserver.disconnect, loader có cancelled flag. Ghost có clearTimeout và unsubscribe reduced-motion. Đây là kết quả đọc mã, **không** phải chứng nhận các đường này đã qua test. App hiện mount client bằng createRoot; không nâng các window hook thành lỗi SSR đang xảy ra khi chưa có đường SSR.

Ưu tiên xác minh khi sửa: A1/A2 bằng đổi theme/source không resize; A3/A4 bằng deferred GET/PUT; A5 bằng reject một lần; U2 ở viewport mobile; U3 bằng API reject. Dùng từng test file liên quan, không cần full suite cho bước audit. Phần run lifecycle/backend/background process ngoài UI không được kết luận an toàn từ báo cáo này.
