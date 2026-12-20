'use strict';
/**
 * Kiểm thử toàn hệ thống: chạy API giả + máy chủ thật (cổng riêng, CSDL tạm),
 * rồi gọi API và gây lỗi như thật. Chạy: npm test
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const MOCK_PORT = 4011;
const APP_PORT = 4012;
const MOCK = `http://127.0.0.1:${MOCK_PORT}`;
const APP = `http://127.0.0.1:${APP_PORT}/api`;
const tmpDb = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nhakinh-')), 'test.sqlite');
const procs = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(method, url, body) {
  const res = await fetch(APP + url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  let json = null;
  try { json = await res.json(); } catch (e) { /* không phải JSON */ }
  return { status: res.status, json };
}
const status = async () => (await api('GET', '/status')).json;
const mockState = async () => (await fetch(MOCK + '/__mock/state')).json();
const mockMode = (mode, device) => fetch(MOCK + '/__mock/mode', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode, device }) });
async function waitFor(fn, ms = 8000, label = 'điều kiện') {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { /* thử lại */ }
    await sleep(100);
  }
  throw new Error('Quá thời gian chờ: ' + label);
}
const zone = (s, id) => s.zonesLive[id];

test.before(async () => {
  const mock = spawn(process.execPath, [path.join(__dirname, 'mock_sim.js')], { env: { ...process.env, MOCK_PORT }, stdio: 'ignore' });
  const app = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env, PORT: APP_PORT, DB_FILE: tmpDb, SIM_BASE_URL: MOCK,
      POLL_MS: 300, API_TIMEOUT_MS: 700, SENSOR_TIMEOUT_MS: 1500, RECOVER_CYCLES: 3, PUMP_MAX_RUN_MIN_S: 2
    },
    stdio: 'ignore'
  });
  procs.push(mock, app);
  await waitFor(async () => (await fetch(MOCK + '/__mock/state')).ok, 8000, 'mock sẵn sàng');
  await waitFor(async () => (await fetch(APP + '/health')).ok, 8000, 'máy chủ sẵn sàng');
  // cho các khu thời gian chuyển trạng thái nhanh để test không phải chờ 30 giây
  for (const id of [1, 2, 3, 4]) await api('POST', '/zone-config', { zone_id: id, min_switch_s: 1 });
});
test.after(() => { procs.forEach((p) => p.kill()); });

test('1. Khởi động: có 4 khu, đều có số liệu, trạng thái TU_DONG', async () => {
  const s = await waitFor(async () => {
    const st = await status();
    return Object.values(st.zonesLive).length === 4 && Object.values(st.zonesLive).every((z) => z.sensor.has_data) ? st : null;
  }, 8000, '4 khu có số liệu');
  assert.equal(s.mode, 'AUTO');
  assert.ok(Object.values(s.zonesLive).every((z) => z.state === 'TU_DONG'));
  assert.equal(s.apiHealthy, true);
});

test('2. Tự động tưới: khu đất khô bật bơm rồi tắt khi đạt ngưỡng (histeresis)', async () => {
  await waitFor(async () => zone(await status(), 2).sensor.pump_on, 8000, 'bơm khu 2 bật');
  const onSoil = zone(await status(), 2).sensor.soil_avg;
  assert.ok(onSoil <= 45, 'bật khi đất còn khô, ẩm lọc=' + onSoil);
  await waitFor(async () => !zone(await status(), 2).sensor.pump_on, 12000, 'bơm khu 2 tắt');
  const offSoil = zone(await status(), 2).sensor.soil_avg;
  assert.ok(offSoil >= 64, 'tắt khi đã đủ ẩm, ẩm lọc=' + offSoil);
  assert.equal(zone(await status(), 1).sensor.pump_on, false, 'khu 1 (đất 55%, giữa 2 ngưỡng) không tưới');
});

test('3. Tự động quạt: khu nóng bật quạt rồi tắt khi mát', async () => {
  await api('POST', '/zone-config', { zone_id: 1, scenario: 'hot' });
  await waitFor(async () => zone(await status(), 1).sensor.fan_on, 8000, 'quạt khu 1 bật');
  await waitFor(async () => !zone(await status(), 1).sensor.fan_on, 12000, 'quạt khu 1 tắt');
  await api('POST', '/zone-config', { zone_id: 1, scenario: 'normal' });
});

test('4. Đèn: khu ban đêm bật đèn, khu tắt chế độ đèn thì không bật', async () => {
  const s = await waitFor(async () => { const st = await status(); return zone(st, 3).sensor.light_on ? st : null; }, 8000, 'đèn khu 3');
  assert.equal(zone(s, 4).sensor.light_on, false);
});

test('5. Có trung bình trượt trong số liệu và CSDL', async () => {
  const s = await status();
  const z = zone(s, 2).sensor;
  assert.ok(Number.isFinite(z.soil_avg) && z.soil_avg > 0);
  const rows = (await api('GET', '/telemetry?zone_id=2&limit=5')).json;
  assert.ok(rows.length > 0);
  assert.ok(rows.every((r) => r.zone_id === 2 && r.soil_avg !== null));
});

test('6. API trả lỗi 500: sau 1,5 giây vào chế độ LỖI, tắt bơm/quạt, rồi tự phục hồi', async () => {
  await mockMode('error500');
  const s = await waitFor(async () => { const st = await status(); return Object.values(st.zonesLive).every((z) => z.state === 'LOI') ? st : null; }, 6000, 'tất cả khu vào LOI');
  assert.equal(zone(s, 1).fault.code, 'MAT_CAM_BIEN');
  assert.equal(s.apiHealthy, false);
  assert.ok(zone(s, 1).sensor_age_s !== null);
  await mockMode('ok');
  await waitFor(async () => { const st = await status(); return Object.values(st.zonesLive).every((z) => z.state === 'TU_DONG') ? st : null; }, 8000, 'phục hồi');
  assert.equal((await status()).apiHealthy, true);
});

test('7. Mất cảm biến khi bơm đang chạy: bơm bị tắt ở thiết bị thật', async () => {
  await api('POST', '/mode', { mode: 'MANUAL' });
  assert.equal((await api('POST', '/control', { zone_id: 1, actuator: 'pump', on: true })).status, 200);
  assert.equal((await mockState()).devices['66133883'].pump, true);
  await mockMode('nulls', '66133883'); // cảm biến khu 1 trả về null
  await waitFor(async () => zone(await status(), 1).state === 'LOI', 6000, 'khu 1 LOI');
  await waitFor(async () => (await mockState()).devices['66133883'].pump === false, 4000, 'bơm tắt thật');
  assert.equal(zone(await status(), 2).state === 'LOI', false, 'khu khác không bị ảnh hưởng');
  // trong LOI, lệnh thủ công bị chặn
  assert.equal((await api('POST', '/control', { zone_id: 1, actuator: 'pump', on: true })).status, 409);
  await mockMode('ok', '66133883');
  await waitFor(async () => zone(await status(), 1).state === 'THU_CONG', 6000, 'khu 1 hết lỗi, về THU_CONG');
  await api('POST', '/mode', { mode: 'AUTO' });
});

test('8. Số liệu ngoài khoảng (ẩm đất 480%) bị coi là lỗi', async () => {
  await mockMode('range', '66133883_cay3');
  await waitFor(async () => zone(await status(), 3).state === 'LOI', 6000, 'khu 3 LOI');
  await mockMode('ok', '66133883_cay3');
  await waitFor(async () => zone(await status(), 3).state === 'TU_DONG', 6000, 'khu 3 hồi phục');
});

test('9. API treo không trả lời: hết 0,7 giây vẫn xử lý, không làm treo hệ thống', async () => {
  await mockMode('hang', '66133883_cay4');
  await waitFor(async () => zone(await status(), 4).state === 'LOI', 6000, 'khu 4 LOI');
  assert.ok(zone(await status(), 1).sensor_age_s < 3, 'khu 1 vẫn cập nhật bình thường');
  await mockMode('ok', '66133883_cay4');
  await waitFor(async () => zone(await status(), 4).state === 'TU_DONG', 6000, 'khu 4 hồi phục');
});

test('10. Bơm chạy quá lâu: vào LOI, phải xác nhận mới thoát', async () => {
  await api('POST', '/zone-config', { zone_id: 1, pump_max_run_s: 2 });
  await api('POST', '/mode', { mode: 'MANUAL' });
  await api('POST', '/control', { zone_id: 1, actuator: 'pump', on: true });
  const s = await waitFor(async () => { const st = await status(); return zone(st, 1).state === 'LOI' ? st : null; }, 6000, 'LOI do bơm chạy lâu');
  assert.equal(zone(s, 1).fault.code, 'BOM_CHAY_QUA_LAU');
  assert.equal((await mockState()).devices['66133883'].pump, false);
  await sleep(1500);
  assert.equal(zone(await status(), 1).state, 'LOI', 'không tự thoát');
  assert.equal((await api('POST', '/zones/1/ack')).status, 200);
  assert.equal(zone(await status(), 1).fault, null);
  await api('POST', '/zone-config', { zone_id: 1, pump_max_run_s: 600 });
  await api('POST', '/mode', { mode: 'AUTO' });
});

test('11. Chuyển chế độ: THỦ CÔNG chặn tự động, AUTO chặn lệnh tay', async () => {
  assert.equal((await api('POST', '/control', { zone_id: 1, actuator: 'fan', on: true })).status, 400); // đang AUTO
  assert.equal((await api('POST', '/mode', { mode: 'XYZ' })).status, 400);
  await api('POST', '/mode', { mode: 'MANUAL' });
  assert.equal(zone(await status(), 2).state, 'THU_CONG');
  const r = await api('POST', '/control', { zone_id: 1, actuator: 'fan', on: true });
  assert.equal(r.status, 200);
  await sleep(1200); // ở chế độ tay, bộ điều khiển không tự tắt quạt dù nhiệt độ bình thường
  assert.equal(zone(await status(), 1).sensor.fan_on, true);
  await api('POST', '/control', { zone_id: 1, actuator: 'fan', on: false });
  await api('POST', '/mode', { mode: 'AUTO' });
});

test('12. Giả lập mất API từ giao diện: bật rồi tắt', async () => {
  await api('POST', '/debug/fault', { on: true, scope: 'all' });
  await waitFor(async () => Object.values((await status()).zonesLive).every((z) => z.state === 'LOI'), 6000, 'tất cả LOI');
  assert.equal((await status()).simFault.all, true);
  await api('POST', '/debug/fault', { on: false, scope: 'all' });
  await waitFor(async () => Object.values((await status()).zonesLive).every((z) => z.state === 'TU_DONG'), 8000, 'hồi phục');
});

test('13. Kiểm tra dữ liệu đầu vào', async () => {
  assert.equal((await api('POST', '/zone-config', { zone_id: 1, pump_on_soil: 70, pump_off_soil: 60 })).status, 400);
  assert.equal((await api('POST', '/zone-config', { zone_id: 1, pump_on_soil: 'abc' })).status, 400);
  assert.equal((await api('POST', '/zone-config', { zone_id: 1, pump_on_soil: 500 })).status, 400);
  assert.equal((await api('POST', '/zone-config', { zone_id: 1, scenario: 'hack' })).status, 400);
  assert.equal((await api('POST', '/zone-config', { zone_id: 999 })).status, 404);
  assert.equal((await api('POST', '/zones', { zone_name: '   ' })).status, 400);
  assert.equal((await api('POST', '/zones', { zone_name: 'x'.repeat(61) })).status, 400);
  const raw = await fetch(APP + '/mode', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{not json' });
  assert.equal(raw.status, 400);
  assert.equal((await api('GET', "/telemetry?limit=1;DROP TABLE zones")).status, 200);
  assert.equal((await api('GET', '/telemetry?limit=-5')).status, 200);
  assert.equal(Object.keys((await status()).zonesLive).length, 4, 'cấu hình sai không làm mất khu nào');
});

test('14. Thêm và xóa khu vực', async () => {
  const add = await api('POST', '/zones', { zone_name: 'Khu 5: Cà chua <b>thử</b>', scenario: 'normal' });
  assert.equal(add.status, 200);
  const id = add.json.zone_id;
  const s = await status();
  assert.equal(zone(s, id).device_code, '66133883_cay' + id);
  assert.equal(zone(s, id).sensor.has_data, true, 'có số liệu ngay sau khi thêm');
  assert.equal((await api('DELETE', '/zones/' + id)).status, 200);
  assert.equal(zone(await status(), id), undefined);
  await sleep(700);
  assert.equal(zone(await status(), id), undefined, 'khu đã xóa không hiện lại');
  assert.equal((await api('DELETE', '/zones/12345')).status, 404);
});

test('15. Lịch tưới: thêm, kiểm tra hợp lệ, bật/tắt, xóa; tưới đúng giờ', async () => {
  assert.equal((await api('POST', '/zones/1/schedules', { start_time: '25:00', duration_min: 10 })).status, 400);
  assert.equal((await api('POST', '/zones/1/schedules', { start_time: '06:00', duration_min: 0 })).status, 400);
  assert.equal((await api('POST', '/zones/1/schedules', { start_time: '06:00', duration_min: 10, days: '0000000' })).status, 400);
  assert.equal((await api('POST', '/zones/999/schedules', { start_time: '06:00', duration_min: 10 })).status, 404);
  // lịch bắt đầu từ phút hiện tại: khu 1 (đất 55%, giữa 2 ngưỡng) phải được tưới
  const now = new Date();
  const hhmm = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
  const add = await api('POST', '/zones/1/schedules', { start_time: hhmm, duration_min: 1 });
  assert.equal(add.status, 200);
  const list = (await api('GET', '/zones/1/schedules')).json;
  assert.equal(list.length, 1);
  await waitFor(async () => zone(await status(), 1).sensor.pump_on, 6000, 'bơm khu 1 bật theo lịch');
  const sid = list[0].schedule_id;
  assert.equal((await api('POST', `/schedules/${sid}/toggle`)).json.enabled, false);
  await waitFor(async () => !zone(await status(), 1).sensor.pump_on, 8000, 'bơm tắt sau khi tắt lịch');
  assert.equal((await api('DELETE', `/schedules/${sid}`)).status, 200);
  assert.equal((await api('GET', '/zones/1/schedules')).json.length, 0);
});

test('16. Xuất CSV: đủ cột, chống công thức độc hại, và nhật ký có ghi sự kiện', async () => {
  await api('POST', '/zone-config', { zone_id: 4, zone_name: '=HYPERLINK("x")' });
  await sleep(800);
  const res = await fetch(APP + '/telemetry/export');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/csv/);
  const txt = await res.text();
  assert.ok(txt.includes('Do_Am_Dat_Loc'));
  assert.ok(txt.split('\n').length > 20);
  assert.ok(txt.includes('"\'=HYPERLINK(""x"")"'), 'ô bắt đầu bằng = được thêm dấu nháy');
  await api('POST', '/zone-config', { zone_id: 4, zone_name: 'Khu 4: Ngô' });
  const logs = (await api('GET', '/logs?limit=200')).json;
  const levels = new Set(logs.map((l) => l.level));
  for (const lv of ['TUOI_CAY', 'NGAT_TUOI', 'LOI', 'PHUC_HOI', 'AN_TOAN', 'FSM', 'LICH']) assert.ok(levels.has(lv), 'thiếu sự kiện ' + lv);
});

test('17. Chế độ riêng từng khu: khu 1 thủ công, các khu khác vẫn tự động', async () => {
  assert.equal((await api('POST', '/mode', { mode: 'MANUAL', zone_id: 1 })).status, 200);
  let s = await status();
  assert.equal(s.mode, 'MIXED');
  assert.equal(zone(s, 1).state, 'THU_CONG');
  assert.equal(zone(s, 1).manual, true);
  assert.equal(zone(s, 2).state, 'TU_DONG');
  assert.equal((await api('POST', '/control', { zone_id: 2, actuator: 'fan', on: true })).status, 400, 'khu tự động chặn lệnh tay');
  assert.equal((await api('POST', '/control', { zone_id: 1, actuator: 'fan', on: true })).status, 200);
  assert.equal((await api('POST', '/mode', { mode: 'MANUAL', zone_id: 999 })).status, 404);
  assert.equal((await api('POST', '/mode', { mode: 'AUTO' })).status, 200); // áp dụng cho tất cả
  s = await status();
  assert.equal(s.mode, 'AUTO');
  assert.ok(Object.values(s.zonesLive).every((z) => z.state === 'TU_DONG'));
  assert.equal((await mockState()).devices['66133883'].fan, true, 'quạt bật tay vẫn chạy cho đến khi bộ điều khiển tự quyết định');
});

test('18. Thống kê trong ngày của một khu', async () => {
  const r = await api('GET', '/stats?zone_id=2');
  assert.equal(r.status, 200);
  const d = r.json;
  assert.ok(d.samples > 10);
  assert.ok(d.pump_runs >= 1, 'khu 2 đã tưới ít nhất 1 lần');
  assert.ok(d.pump_minutes > 0);
  assert.ok(d.fault_count >= 1, 'đã có lỗi ở các test trước');
  assert.ok(d.fault_minutes > 0);
  assert.ok(d.soil_max > d.soil_min);
  assert.equal((await api('GET', '/stats?zone_id=999')).status, 404);
});

test('19. Mã thiết bị: khu 1 dùng đúng MSSV, sửa được, không trùng giữa các khu', async () => {
  const s = await status();
  assert.equal(zone(s, 1).device_code, '66133883');
  assert.equal(zone(s, 2).device_code, '66133883_cay2');
  // trùng mã với khu khác thì bị từ chối
  assert.equal((await api('POST', '/zone-config', { zone_id: 1, device_code: '66133883_cay2' })).status, 400);
  // ký tự không hợp lệ bị từ chối
  assert.equal((await api('POST', '/zone-config', { zone_id: 1, device_code: 'a b/../c' })).status, 400);
  // đổi sang mã mới: khu 1 đọc từ thiết bị mới ngay
  assert.equal((await api('POST', '/zone-config', { zone_id: 1, device_code: '66133883_thu' })).status, 200);
  await waitFor(async () => (await mockState()).devices['66133883_thu'], 4000, 'mock nhận thiết bị mới');
  assert.equal(zone(await status(), 1).device_code, '66133883_thu');
  await waitFor(async () => zone(await status(), 1).sensor.has_data && zone(await status(), 1).state === 'TU_DONG', 4000, 'khu 1 vẫn chạy');
  // đổi lại về đúng MSSV
  assert.equal((await api('POST', '/zone-config', { zone_id: 1, device_code: '66133883' })).status, 200);
  assert.equal(zone(await status(), 1).device_code, '66133883');
  // thêm khu mới với mã tự đặt, và mã trùng bị chặn
  assert.equal((await api('POST', '/zones', { zone_name: 'Khu trùng', device_code: '66133883' })).status, 400);
  const add = await api('POST', '/zones', { zone_name: 'Khu mã riêng', device_code: '66133883_rieng' });
  assert.equal(add.status, 200);
  assert.equal(zone(await status(), add.json.zone_id).device_code, '66133883_rieng');
  await api('DELETE', '/zones/' + add.json.zone_id);
});

test('20. API báo quá tải (HTTP 429): web tạm dừng đọc, không hỏi dồn dập, rồi phục hồi', async () => {
  const before = (await mockState()).calls.sensors;
  await mockMode('rate429');
  await sleep(2400);
  const during = (await mockState()).calls.sensors - before;
  // không chờ thì ~32 lần (4 khu x 8 chu kỳ); chờ theo Retry-After 1 giây thì chỉ khoảng 12 lần
  assert.ok(during <= 20, 'số lần hỏi trong lúc bị 429 = ' + during);
  await mockMode('ok');
  await waitFor(async () => { const st = await status(); return Object.values(st.zonesLive).every((z) => z.state === 'TU_DONG') ? st : null; }, 10000, 'phục hồi sau 429');
});

test('21. Có người bật quạt ở nơi khác: web phát hiện lệch, cập nhật theo thực tế và tắt lại khi đủ mát', async () => {
  await api('POST', '/mode', { mode: 'AUTO' });
  await api('POST', '/zone-config', { zone_id: 1, scenario: 'normal' });
  const dev = zone(await status(), 1).device_code;
  await waitFor(async () => { const z = zone(await status(), 1); return z.state === 'TU_DONG' && !z.sensor.fan_on; }, 8000, 'khu 1 quạt tắt');
  await sleep(1200); // qua thời gian chờ sau lệnh của chính web
  await fetch(`${MOCK}/v1/greenhouse/actuators/fan?device=${dev}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: true }) });
  assert.equal((await mockState()).devices[dev].fan, true);
  const logs = await waitFor(async () => {
    const l = (await api('GET', '/logs')).json;
    return Array.isArray(l) && l.some((x) => x.level === 'DONG_BO' && x.message.includes('QUẠT')) ? l : null;
  }, 8000, 'nhật ký DONG_BO');
  assert.ok(logs.length > 0);
  await waitFor(async () => !(await mockState()).devices[dev].fan, 8000, 'quạt ngoài bị tắt lại');
  assert.equal(zone(await status(), 1).sensor.fan_on, false);
});

test('22. Bơm còn chạy ở thiết bị lúc web đang LỖI: sau khi có số liệu lại thì bị tắt', async () => {
  await api('POST', '/zone-config', { zone_id: 4, scenario: 'normal' });
  const dev = zone(await status(), 4).device_code;
  await waitFor(async () => { const z = zone(await status(), 4); return z.state === 'TU_DONG' && !z.sensor.pump_on; }, 8000, 'khu 4 bơm tắt');
  await mockMode('nulls', dev); // số liệu hỏng, lệnh vẫn nhận
  await waitFor(async () => zone(await status(), 4).state === 'LOI', 6000, 'khu 4 vào LOI');
  await fetch(`${MOCK}/v1/greenhouse/actuators/pump?device=${dev}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on: true }) });
  assert.equal((await mockState()).devices[dev].pump, true);
  await mockMode('ok', dev);
  await waitFor(async () => !(await mockState()).devices[dev].pump, 8000, 'bơm ngoài bị tắt');
  await waitFor(async () => zone(await status(), 4).state === 'TU_DONG', 8000, 'khu 4 phục hồi');
});

test('23. Dừng máy chủ: bơm đang chạy được tắt trước khi thoát', { skip: process.platform === 'win32' }, async () => {
  const mPort = 4014, aPort = 4013;
  const mock = spawn(process.execPath, [path.join(__dirname, 'mock_sim.js')], { env: { ...process.env, MOCK_PORT: mPort }, stdio: 'ignore' });
  const db2 = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nhakinh2-')), 'test.sqlite');
  const app = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: aPort, DB_FILE: db2, SIM_BASE_URL: `http://127.0.0.1:${mPort}`, POLL_MS: 300, API_TIMEOUT_MS: 700, SENSOR_TIMEOUT_MS: 1500 },
    stdio: 'ignore'
  });
  procs.push(mock, app);
  const call = async (method, url, body) => (await fetch(`http://127.0.0.1:${aPort}/api${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json();
  const mstate = async () => (await fetch(`http://127.0.0.1:${mPort}/__mock/state`)).json();
  await waitFor(async () => (await fetch(`http://127.0.0.1:${aPort}/api/health`)).ok, 8000, 'máy chủ 2');
  await waitFor(async () => Object.values((await call('GET', '/status')).zonesLive).every((z) => z.sensor.has_data), 8000, 'có số liệu');
  await call('POST', '/mode', { mode: 'MANUAL' });
  await call('POST', '/control', { zone_id: 1, actuator: 'pump', on: true });
  assert.equal((await mstate()).devices['66133883'].pump, true);
  const exited = new Promise((r) => app.once('exit', r));
  app.kill('SIGTERM');
  await Promise.race([exited, sleep(6000)]);
  assert.equal((await mstate()).devices['66133883'].pump, false, 'bơm phải được tắt khi dừng máy chủ');
});
