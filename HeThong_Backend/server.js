const express = require('express');
const cors = require('cors');
const path = require('path');
const { initSQLDatabase, flushIfDirty } = require('./database/db');
const apiRoutes = require('./routes/api');
const { pollAllZonesAndControl, shutdownSafeOff, POLL_MS } = require('./controllers/greenhouseController');

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(cors());
app.use(express.json({ limit: '1mb' }));

// Giao diện web và API chạy chung một địa chỉ: http://localhost:3000
app.use(express.static(path.join(__dirname, '../GiaoDien_Fontend')));
app.use('/api', apiRoutes);

// Bắt JSON hỏng hoặc lỗi bất ngờ, trả về JSON thay vì trang lỗi HTML
app.use((err, req, res, next) => {
  const status = err.status || 500;
  res.status(status).json({ success: false, message: status === 400 ? 'Dữ liệu gửi lên không phải JSON hợp lệ!' : 'Lỗi máy chủ: ' + err.message });
});

process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    // tắt bơm/quạt đang chạy, nhưng không chờ quá 3,5 giây
    await Promise.race([shutdownSafeOff(), new Promise((r) => setTimeout(r, 3500))]);
  } catch (e) { /* vẫn thoát */ }
  flushIfDirty();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown); // đóng cửa sổ Command Prompt
process.on('exit', flushIfDirty);

initSQLDatabase().then(() => {
  app.listen(PORT, () => {
    console.log(`Nha kinh thong minh dang chay: http://localhost:${PORT}`);
    pollAllZonesAndControl();
    setInterval(pollAllZonesAndControl, POLL_MS);
    setInterval(flushIfDirty, 2000); // ghi CSDL ra file mỗi 2 giây nếu có thay đổi
  });
});
