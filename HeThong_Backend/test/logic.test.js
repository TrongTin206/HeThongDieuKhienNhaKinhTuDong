'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../controllers/controlLogic');

const cfgPump = { pumpOn: 40, pumpOff: 60, minSwitchMs: 30000 };
const cfgFan = { fanOnTemp: 32, fanOffTemp: 28, fanOnHum: 80, fanOffHum: 70, minSwitchMs: 30000 };
const T0 = 1_000_000;

// ---------------------------------------------------------------- trung bình trượt
test('RingAvg: trung bình 5 mẫu, mẫu cũ bị đẩy ra', () => {
  const r = new L.RingAvg(5);
  [41, 43, 40, 55, 42].forEach((x) => r.push(x));
  assert.equal(r.avg(), 44.2);
  r.push(44); // đẩy 41 ra
  assert.equal(r.avg(), (43 + 40 + 55 + 42 + 44) / 5);
});

test('RingAvg: chưa đủ mẫu thì tính trên số mẫu hiện có', () => {
  const r = new L.RingAvg(5);
  assert.ok(Number.isNaN(r.avg()));
  r.push(10);
  r.push(20);
  assert.equal(r.avg(), 15);
});

test('RingAvg: một mẫu nhiễu đột ngột bị làm mượt', () => {
  const r = new L.RingAvg(5);
  [50, 50, 50, 50].forEach((x) => r.push(x));
  r.push(5); // nhiễu rơi xuống 5%
  assert.equal(r.avg(), 41); // chưa chạm ngưỡng 40
});

// ---------------------------------------------------------------- kiểm tra số liệu
test('validateReading: hợp lệ', () => {
  assert.equal(L.validateReading({ soil_moisture_percent: 50, temperature_c: 25, humidity_percent: 70, light_lux: 100 }), null);
});

test('validateReading: thiếu trường, sai kiểu, ngoài khoảng', () => {
  assert.ok(L.validateReading(null));
  assert.ok(L.validateReading({ temperature_c: 25, humidity_percent: 70 }));
  assert.ok(L.validateReading({ soil_moisture_percent: '50', temperature_c: 25, humidity_percent: 70 }));
  assert.ok(L.validateReading({ soil_moisture_percent: NaN, temperature_c: 25, humidity_percent: 70 }));
  assert.ok(L.validateReading({ soil_moisture_percent: 150, temperature_c: 25, humidity_percent: 70 }));
  assert.ok(L.validateReading({ soil_moisture_percent: 50, temperature_c: 999, humidity_percent: 70 }));
  assert.ok(L.validateReading({ soil_moisture_percent: 50, temperature_c: 25, humidity_percent: 70, light_lux: -5 }));
});

// ---------------------------------------------------------------- histeresis bơm
test('Bơm: ẩm đất 39 thì bật, 45 (giữa 2 ngưỡng) giữ nguyên, 61 thì tắt', () => {
  const on = L.decidePump({ pump: false, soil: 39, cfg: cfgPump, now: T0, lastChange: 0, sched: null });
  assert.equal(on.action, 'ON');
  const keep = L.decidePump({ pump: true, reason: 'NGUONG', soil: 45, cfg: cfgPump, now: T0 + 60000, lastChange: T0, sched: null });
  assert.equal(keep.action, null);
  const off = L.decidePump({ pump: true, reason: 'NGUONG', soil: 61, cfg: cfgPump, now: T0 + 60000, lastChange: T0, sched: null });
  assert.equal(off.action, 'OFF');
});

test('Bơm: dao động 38-42 quanh ngưỡng bật 40 không làm bật tắt liên tục', () => {
  let pump = false;
  let last = 0;
  let changes = 0;
  const seq = [38, 42, 39, 41, 38, 43, 40, 42, 39, 44];
  seq.forEach((soil, i) => {
    const d = L.decidePump({ pump, reason: 'NGUONG', soil, cfg: cfgPump, now: T0 + i * 2500, lastChange: last, sched: null });
    if (d.action === 'ON') { pump = true; last = T0 + i * 2500; changes++; }
    if (d.action === 'OFF') { pump = false; last = T0 + i * 2500; changes++; }
  });
  assert.equal(changes, 1); // chỉ bật 1 lần, không có lệnh tắt vì chưa tới 60%
  assert.equal(pump, true);
});

test('Bơm: chống bật tắt liên tục, đủ điều kiện nhưng chưa đủ 30 giây thì bị chặn', () => {
  const d = L.decidePump({ pump: true, reason: 'NGUONG', soil: 65, cfg: cfgPump, now: T0 + 10000, lastChange: T0, sched: null });
  assert.equal(d.action, null);
  assert.equal(d.blocked, true);
  const d2 = L.decidePump({ pump: true, reason: 'NGUONG', soil: 65, cfg: cfgPump, now: T0 + 30000, lastChange: T0, sched: null });
  assert.equal(d2.action, 'OFF');
});

// ---------------------------------------------------------------- lịch tưới
const sch = { id: 1, start_time: '06:00', duration_min: 15, days: '1111111', enabled: 1 };
const at = (y, mo, d, h, mi) => new Date(y, mo - 1, d, h, mi, 0);

test('Lịch: trong và ngoài khung giờ', () => {
  assert.ok(L.isScheduleActive([sch], at(2026, 12, 18, 6, 0)));
  assert.ok(L.isScheduleActive([sch], at(2026, 12, 18, 6, 14)));
  assert.equal(L.isScheduleActive([sch], at(2026, 12, 18, 6, 15)), null);
  assert.equal(L.isScheduleActive([sch], at(2026, 12, 18, 5, 59)), null);
});

test('Lịch: chỉ chạy các ngày được chọn (18/12/2026 là thứ Sáu)', () => {
  const monToThu = { ...sch, days: '1111000' };
  assert.equal(L.isScheduleActive([monToThu], at(2026, 12, 18, 6, 5)), null);
  const fri = { ...sch, days: '0000100' };
  assert.ok(L.isScheduleActive([fri], at(2026, 12, 18, 6, 5)));
});

test('Lịch: tắt (enabled=0) thì bỏ qua', () => {
  assert.equal(L.isScheduleActive([{ ...sch, enabled: 0 }], at(2026, 12, 18, 6, 5)), null);
});

test('Lịch: vắt qua nửa đêm (23:50, 30 phút) còn hiệu lực lúc 00:10 hôm sau', () => {
  const late = { id: 2, start_time: '23:50', duration_min: 30, days: '1111111', enabled: 1 };
  assert.ok(L.isScheduleActive([late], at(2026, 12, 18, 23, 55)));
  assert.ok(L.isScheduleActive([late], at(2026, 12, 19, 0, 10)));
  assert.equal(L.isScheduleActive([late], at(2026, 12, 19, 0, 20)), null);
});

test('Lịch: giờ sai định dạng bị bỏ qua, không làm sập', () => {
  assert.equal(L.isScheduleActive([{ ...sch, start_time: '25:99' }], at(2026, 12, 18, 6, 5)), null);
  assert.equal(L.isScheduleActive(null, at(2026, 12, 18, 6, 5)), null);
});

test('Bơm theo lịch: đến giờ thì bật dù ẩm đất 50% (giữa 2 ngưỡng)', () => {
  const d = L.decidePump({ pump: false, soil: 50, cfg: cfgPump, now: T0, lastChange: 0, sched: sch });
  assert.equal(d.action, 'ON');
  assert.equal(d.reason, 'LICH');
});

test('Bơm theo lịch: đất đã đủ ẩm (>= ngưỡng tắt) thì không tưới thừa', () => {
  const d = L.decidePump({ pump: false, soil: 62, cfg: cfgPump, now: T0, lastChange: 0, sched: sch });
  assert.equal(d.action, null);
});

test('Bơm theo lịch: hết giờ thì tắt, nhưng nếu đất vẫn khô thì chuyển sang tưới theo ngưỡng', () => {
  const off = L.decidePump({ pump: true, reason: 'LICH', soil: 50, cfg: cfgPump, now: T0 + 60000, lastChange: T0, sched: null });
  assert.equal(off.action, 'OFF');
  const stay = L.decidePump({ pump: true, reason: 'LICH', soil: 35, cfg: cfgPump, now: T0 + 60000, lastChange: T0, sched: null });
  assert.equal(stay.action, null);
  assert.equal(stay.reason, 'NGUONG');
});

// ---------------------------------------------------------------- quạt
test('Quạt: bật khi nóng, bật khi ẩm, tắt chỉ khi cả hai đã an toàn', () => {
  assert.equal(L.decideFan({ fan: false, temp: 33, hum: 60, cfg: cfgFan, now: T0, lastChange: 0 }).action, 'ON');
  assert.equal(L.decideFan({ fan: false, temp: 25, hum: 85, cfg: cfgFan, now: T0, lastChange: 0 }).action, 'ON');
  // đang chạy, nhiệt đã mát nhưng ẩm còn cao: giữ
  assert.equal(L.decideFan({ fan: true, temp: 27, hum: 75, cfg: cfgFan, now: T0 + 60000, lastChange: T0 }).action, null);
  assert.equal(L.decideFan({ fan: true, temp: 27, hum: 69, cfg: cfgFan, now: T0 + 60000, lastChange: T0 }).action, 'OFF');
  // vùng giữa 2 ngưỡng: không đổi
  assert.equal(L.decideFan({ fan: false, temp: 30, hum: 75, cfg: cfgFan, now: T0, lastChange: 0 }).action, null);
});

test('Quạt: nhiệt độ dao động 31.5-32.5 quanh ngưỡng 32 chỉ đổi trạng thái 1 lần', () => {
  let fan = false, last = 0, changes = 0;
  [31.5, 32.5, 31.8, 32.2, 31.6, 32.4, 31.9].forEach((t, i) => {
    const now = T0 + i * 2500;
    const d = L.decideFan({ fan, temp: t, hum: 50, cfg: cfgFan, now, lastChange: last });
    if (d.action) { fan = d.action === 'ON'; last = now; changes++; }
  });
  assert.equal(changes, 1);
});

// ---------------------------------------------------------------- đèn
test('Đèn: bật khi tối, tắt khi sáng, vô hiệu hóa thì tắt', () => {
  const cfg = { lightOn: 100, lightOff: 500, minSwitchMs: 30000 };
  assert.equal(L.decideLight({ light: false, lux: 0, enabled: true, cfg, now: T0, lastChange: 0 }).action, 'ON');
  assert.equal(L.decideLight({ light: true, lux: 300, enabled: true, cfg, now: T0 + 60000, lastChange: T0 }).action, null);
  assert.equal(L.decideLight({ light: true, lux: 600, enabled: true, cfg, now: T0 + 60000, lastChange: T0 }).action, 'OFF');
  assert.equal(L.decideLight({ light: true, lux: 0, enabled: false, cfg, now: T0, lastChange: T0 }).action, 'OFF');
  assert.equal(L.decideLight({ light: false, lux: 0, enabled: false, cfg, now: T0, lastChange: 0 }).action, null);
});
