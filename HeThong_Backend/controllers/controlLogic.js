'use strict';
/**
 * controlLogic.js - Phần "bộ não" điều khiển, viết thuần (không gọi mạng, không gọi CSDL)
 * để test được bằng `npm test`.
 *
 * Gồm:
 *  1. RingAvg        : trung bình trượt N mẫu bằng mảng vòng, mỗi lần cập nhật O(1)
 *  2. validateReading: kiểm tra số liệu cảm biến có hợp lệ không
 *  3. isScheduleActive: kiểm tra giờ hiện tại có nằm trong lịch tưới nào không
 *  4. decidePump / decideFan / decideLight:
 *        histeresis (2 ngưỡng bật/tắt khác nhau) + thời gian tối thiểu giữa 2 lần đổi trạng thái
 */

// ---------------------------------------------------------------- 1. Trung bình trượt
class RingAvg {
  constructor(n = 5) {
    this.n = n;
    this.buf = new Array(n).fill(0);
    this.idx = 0;
    this.count = 0;
    this.sum = 0;
  }
  push(x) {
    if (this.count === this.n) this.sum -= this.buf[this.idx];
    else this.count += 1;
    this.buf[this.idx] = x;
    this.sum += x;
    this.idx = (this.idx + 1) % this.n;
    return this.avg();
  }
  avg() {
    return this.count ? this.sum / this.count : NaN;
  }
  reset() {
    this.buf.fill(0);
    this.idx = 0;
    this.count = 0;
    this.sum = 0;
  }
}

// ---------------------------------------------------------------- 2. Kiểm tra số liệu
const LIMITS = {
  soil: [0, 100],
  temp: [-20, 80],
  hum: [0, 100]
};

function isNum(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

/** Trả về null nếu hợp lệ, ngược lại trả về chuỗi mô tả lỗi. */
function validateReading(d) {
  if (!d || typeof d !== 'object') return 'Phản hồi rỗng hoặc không phải JSON';
  const checks = [
    ['soil_moisture_percent', 'độ ẩm đất', LIMITS.soil],
    ['temperature_c', 'nhiệt độ', LIMITS.temp],
    ['humidity_percent', 'độ ẩm không khí', LIMITS.hum]
  ];
  for (const [key, label, [lo, hi]] of checks) {
    if (!isNum(d[key])) return `Thiếu hoặc sai kiểu ${label} (${key})`;
    if (d[key] < lo || d[key] > hi) return `${label} ngoài khoảng cho phép (${d[key]})`;
  }
  if (d.light_lux !== undefined && (!isNum(d.light_lux) || d.light_lux < 0)) {
    return 'Ánh sáng không hợp lệ (light_lux)';
  }
  return null;
}

// ---------------------------------------------------------------- 3. Lịch tưới
function toMin(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ''));
  if (!m) return NaN;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return NaN;
  return h * 60 + mi;
}

/**
 * schedules: [{ id, start_time:'HH:MM', duration_min, days:'1111111', enabled }]
 * days gồm 7 ký tự, thứ 2 đến Chủ nhật. Ký tự '1' là có tưới.
 * Trả về lịch đang chạy (hoặc null). Có xử lý lịch vắt qua nửa đêm.
 */
function isScheduleActive(schedules, date) {
  if (!Array.isArray(schedules)) return null;
  const nowMin = date.getHours() * 60 + date.getMinutes();
  const dayIdx = (date.getDay() + 6) % 7; // 0 = thứ 2 ... 6 = Chủ nhật
  const prevIdx = (dayIdx + 6) % 7;
  for (const s of schedules) {
    if (!s || !s.enabled) continue;
    const start = toMin(s.start_time);
    const dur = Number(s.duration_min);
    if (!Number.isFinite(start) || !Number.isFinite(dur) || dur <= 0) continue;
    const days = String(s.days || '1111111');
    const end = start + dur;
    if (days[dayIdx] === '1' && nowMin >= start && nowMin < Math.min(end, 1440)) return s;
    if (end > 1440 && days[prevIdx] === '1' && nowMin < end - 1440) return s; // phần vắt sang hôm sau
  }
  return null;
}

// ---------------------------------------------------------------- 4. Quyết định bật/tắt
/**
 * Mỗi hàm trả về { action: 'ON' | 'OFF' | null, reason, blocked, text }
 *  - action null: giữ nguyên trạng thái
 *  - blocked true: lẽ ra phải đổi nhưng chưa đủ thời gian tối thiểu từ lần đổi trước (chống bật tắt liên tục)
 */
function canSwitch(now, lastChange, minSwitchMs) {
  return !lastChange || now - lastChange >= minSwitchMs;
}

/**
 * Bơm: ưu tiên lịch tưới, sau đó đến ngưỡng.
 * ctx = { pump, reason, soil, cfg:{pumpOn,pumpOff,minSwitchMs}, now, lastChange, sched }
 *  - soil: độ ẩm đất đã lọc (trung bình trượt)
 *  - reason: 'NGUONG' | 'LICH' - lý do bơm đang chạy (nếu đang chạy)
 *  - sched: lịch đang chạy, hoặc null
 */
function decidePump(ctx) {
  const { pump, reason, soil, cfg, now, lastChange, sched } = ctx;
  const ok = canSwitch(now, lastChange, cfg.minSwitchMs);
  const none = { action: null, reason: reason || 'NGUONG', blocked: false, text: '' };

  if (!pump) {
    if (sched && soil < cfg.pumpOff) {
      if (!ok) return { ...none, blocked: true };
      return { action: 'ON', reason: 'LICH', blocked: false, text: `Đến giờ tưới ${sched.start_time}, ẩm đất ${soil.toFixed(1)}% < ${cfg.pumpOff}%` };
    }
    if (soil <= cfg.pumpOn) {
      if (!ok) return { ...none, blocked: true };
      return { action: 'ON', reason: 'NGUONG', blocked: false, text: `Ẩm đất ${soil.toFixed(1)}% <= ${cfg.pumpOn}%` };
    }
    return none;
  }

  // đang tưới
  if (soil >= cfg.pumpOff) {
    if (!ok) return { ...none, blocked: true };
    return { action: 'OFF', reason: reason || 'NGUONG', blocked: false, text: `Ẩm đất đạt ${soil.toFixed(1)}% >= ${cfg.pumpOff}%` };
  }
  if (reason === 'LICH' && !sched) {
    if (soil <= cfg.pumpOn) return { ...none, reason: 'NGUONG' }; // hết lịch nhưng đất vẫn khô: chuyển sang tưới theo ngưỡng
    if (!ok) return { ...none, blocked: true };
    return { action: 'OFF', reason: 'LICH', blocked: false, text: 'Hết giờ tưới theo lịch' };
  }
  return none;
}

/**
 * Quạt: bật khi nhiệt độ >= fanOnTemp HOẶC ẩm KK >= fanOnHum.
 * Tắt khi nhiệt độ <= fanOffTemp VÀ ẩm KK <= fanOffHum.
 * ctx = { fan, temp, hum, cfg:{fanOnTemp,fanOffTemp,fanOnHum,fanOffHum,minSwitchMs}, now, lastChange }
 */
function decideFan(ctx) {
  const { fan, temp, hum, cfg, now, lastChange } = ctx;
  const ok = canSwitch(now, lastChange, cfg.minSwitchMs);
  const none = { action: null, reason: '', blocked: false, text: '' };
  const tooHot = temp >= cfg.fanOnTemp;
  const tooHumid = hum >= cfg.fanOnHum;

  if (!fan && (tooHot || tooHumid)) {
    if (!ok) return { ...none, blocked: true };
    const text = tooHot && tooHumid
      ? `Nhiệt ${temp.toFixed(1)}°C và ẩm KK ${hum.toFixed(1)}% đều cao`
      : (tooHot ? `Nhiệt độ ${temp.toFixed(1)}°C >= ${cfg.fanOnTemp}°C` : `Ẩm KK ${hum.toFixed(1)}% >= ${cfg.fanOnHum}%`);
    return { action: 'ON', reason: 'NGUONG', blocked: false, text };
  }
  if (fan && temp <= cfg.fanOffTemp && hum <= cfg.fanOffHum) {
    if (!ok) return { ...none, blocked: true };
    return { action: 'OFF', reason: 'NGUONG', blocked: false, text: `Nhiệt ${temp.toFixed(1)}°C <= ${cfg.fanOffTemp}°C và ẩm KK ${hum.toFixed(1)}% <= ${cfg.fanOffHum}%` };
  }
  return none;
}

/** Đèn: dựa vào ánh sáng thô (lux), có histeresis bật/tắt và thời gian tối thiểu. */
function decideLight(ctx) {
  const { light, lux, enabled, cfg, now, lastChange } = ctx;
  const none = { action: null, reason: '', blocked: false, text: '' };
  if (!enabled) {
    return light ? { action: 'OFF', reason: 'TAT_CHE_DO', blocked: false, text: 'Đã tắt chế độ đèn tự động' } : none;
  }
  const ok = canSwitch(now, lastChange, cfg.minSwitchMs);
  if (!light && lux <= cfg.lightOn) {
    if (!ok) return { ...none, blocked: true };
    return { action: 'ON', reason: 'NGUONG', blocked: false, text: `Trời tối ${lux} lux <= ${cfg.lightOn} lux` };
  }
  if (light && lux >= cfg.lightOff) {
    if (!ok) return { ...none, blocked: true };
    return { action: 'OFF', reason: 'NGUONG', blocked: false, text: `Trời sáng ${lux} lux >= ${cfg.lightOff} lux` };
  }
  return none;
}

module.exports = { RingAvg, validateReading, isScheduleActive, decidePump, decideFan, decideLight, canSwitch, toMin };
