# Hệ thống giám sát và điều khiển nhà kính thông minh (MSSV 66133883)

Web gồm 3 phần: giao diện (HTML/JS), máy chủ điều khiển (Node.js + Express) và CSDL (SQLite).
Máy chủ đọc cảm biến từ API giả lập của thầy, quyết định bật/tắt bơm, quạt, đèn, rồi ghi số liệu và nhật ký vào CSDL.

## Chạy
```
cd HeThong_Backend
npm install        # chỉ lần đầu
npm start          # mở http://localhost:3000
npm test           # chạy 35 kiểm thử (có API giả, không cần mạng)
```
Giao diện và API chạy chung cổng 3000, chỉ cần mở `http://localhost:3000`.

## Thuật toán điều khiển (mỗi 2,5 giây, mỗi khu một lần)
1. **Đọc và kiểm tra** số liệu (đủ trường, đúng khoảng). Sai thì tính là lỗi đọc.
2. **Lọc nhiễu**: trung bình trượt 5 mẫu bằng mảng vòng (`RingAvg`, mỗi lần cập nhật O(1)).
3. **Histeresis**: bơm bật khi ẩm đất ≤ ngưỡng bật, chỉ tắt khi ≥ ngưỡng tắt. Quạt bật khi nhiệt HOẶC ẩm KK cao, tắt khi CẢ HAI đã thấp.
4. **Chống bật tắt liên tục**: giữa 2 lần đổi trạng thái của một thiết bị phải cách ít nhất `min_switch_s` giây (mặc định 30).
5. **Lịch tưới**: trong khung giờ lịch thì bật bơm (trừ khi đất đã đủ ẩm). Hết giờ thì tắt, nếu đất vẫn khô thì tiếp tục theo ngưỡng.
6. **Máy trạng thái mỗi khu**: `TU_DONG` / `THU_CONG` / `LOI`. Chế độ tự động/thủ công chọn riêng cho từng khu (hoặc đặt cho tất cả bằng 2 nút ở đầu trang). Thứ tự ưu tiên: an toàn > thủ công > lịch > ngưỡng. Sau khi khởi động lại máy chủ, mọi khu về tự động.
7. **Chế độ LỖI**: mất số liệu quá 10 giây (API lỗi, treo, JSON hỏng, số liệu ngoài khoảng) hoặc bơm chạy quá `pump_max_run_s` thì khu vào LOI, **tắt bơm và quạt** (nếu API không nhận lệnh tắt thì thử lại mỗi chu kỳ và hiện cảnh báo). Lỗi mất cảm biến tự thoát sau 5 lần đọc tốt liên tiếp. Lỗi bơm chạy quá lâu phải bấm "Xác nhận đã xử lý lỗi".

## Giao diện
Thanh tổng quan (số khu, tự động, thủ công, lỗi, kết nối API) • thẻ từng khu • bảng cấu hình (sticky, cuộn riêng) • biểu đồ độ ẩm đất và nhiệt độ • **thống kê hôm nay** (số lần và thời gian bơm/quạt chạy, thời gian lỗi) • nhật ký • lịch sử • thông báo nổi khi khu vào hoặc thoát chế độ LỖI.

## Demo lỗi cho thầy xem
Nút **Giả lập mất API** (đầu trang) và **Giả lập mất cảm biến khu này** (bảng cấu hình): bấm là các khu chuyển sang LỖI sau 10 giây, tắt bơm/quạt; bấm lại thì tự phục hồi sau 5 lần đọc tốt.

## Cấu trúc
```
GiaoDien_Fontend/        index.html, css/style.css, js/app.js
HeThong_Backend/
  server.js              khởi động, vòng lặp đọc cảm biến
  routes/api.js          danh sách API
  controllers/
    controlLogic.js      thuật toán thuần (trung bình trượt, histeresis, lịch, chống bật tắt)
    greenhouseController.js   máy trạng thái, gọi API thầy, CSDL, các API
  database/
    db.js                tạo bảng, tự nâng cấp CSDL cũ
    init_database.sql    lược đồ SQLite (để đọc/đưa vào báo cáo)
    sqlserver_schema.sql lược đồ T-SQL tương đương (chưa chạy thử)
  test/                  logic.test.js, e2e.test.js, mock_sim.js (API giả)
```

## API chính
`GET /api/status` • `POST /api/mode` • `POST /api/zones` • `DELETE /api/zones/:id` • `POST /api/zone-config` •
`POST /api/control` • `POST /api/zones/:id/ack` • `GET|POST /api/zones/:id/schedules` • `POST /api/schedules/:id/toggle` •
`DELETE /api/schedules/:id` • `GET /api/telemetry?zone_id=&limit=` • `GET /api/telemetry/export` (CSV) • `GET /api/logs` • `GET /api/stats?zone_id=` • `POST /api/debug/fault`
(`POST /api/mode` nhận thêm `zone_id` để đổi chế độ riêng một khu)

## Biến môi trường (không bắt buộc)
`PORT` (3000), `SIM_BASE_URL` (https://sim.anvatkimchi.store), `POLL_MS` (4000, mỗi khu hỏi API 1 lần mỗi 4 giây), `SENSOR_TIMEOUT_MS` (10000), `RECOVER_CYCLES` (5), `AVG_WINDOW` (5), `RATE_LIMIT_BACKOFF_MS` (5000), `SYNC_GRACE_MS` (2 chu kỳ), `SIM_OVERLAY` (đặt `0` để không cộng thêm mô phỏng lên số liệu API), `DB_FILE`.

## Lưu ý
- **Đồng bộ với API:** mỗi lần đọc, web so `pump_on`/`fan_on` mà API báo với trạng thái nó nhớ. Lệch 2 chu kỳ liên tiếp (ví dụ có người bật bơm ở trang của thầy hoặc ở một bản web khác cùng mã thiết bị) thì web cập nhật theo thực tế và ghi nhật ký `DONG_BO`. Nếu khu đang ở chế độ LỖI mà API báo thiết bị còn chạy thì web tắt ngay.
- **API báo quá tải (HTTP 429):** web tạm dừng đọc cảm biến theo `Retry-After` (không có thì 5 giây) thay vì hỏi dồn. Quá 10 giây vẫn không có số liệu thì khu vào chế độ LỖI như bình thường.
- **Dừng máy chủ (Ctrl+C hoặc đóng cửa sổ):** web tắt bơm và quạt đang chạy rồi mới thoát. Rút điện hoặc kill đột ngột thì không làm được việc này.
- Đèn chỉ có trong bộ điều khiển (API của thầy chỉ có bơm và quạt). Mô phỏng phản ứng của môi trường (ẩm đất tăng khi bơm chạy, nhiệt giảm khi quạt chạy) được cộng thêm lên số liệu API, ghi trong `onReadSuccess`.
- Bảng `telemetry_logs` chỉ giữ 20.000 dòng mới nhất để file CSDL không phình to. Trong lúc khu ở chế độ LỖI do mất số liệu, mỗi chu kỳ vẫn ghi một dòng (các cột đo để trống) để thống kê được thời gian lỗi.
- **Mã thiết bị API (`?device=`):** Khu 1 dùng đúng MSSV `66133883` như ví dụ của thầy, các khu khác là `66133883cay2`, `66133883cay3`,. Mỗi khu cần một mã riêng vì cùng mã là cùng một nhà kính ảo (dùng chung bơm và quạt). Sửa mã ngay trong bảng cấu hình của từng khu.
- Đường dẫn quạt `/v1/greenhouse/actuators/fan` được suy ra từ tài liệu của thầy. Nếu quạt không đổi trạng thái, kiểm tra lại đường dẫn này trong `setActuator`.
