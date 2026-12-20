'use strict';
const { getDB, query, run, pruneTelemetry } = require('../database/db');
const L = require('./controlLogic');

// ------------------------------------------------------------------ Cấu hình chung
// Các giá trị này đổi được bằng biến môi trường (dùng khi test với API giả)
const SIM_BASE_URL = process.env.SIM_BASE_URL || 'https://sim.anvatkimchi.store';
const MSSV = '66133883';
const API_TIMEOUT_MS = Number(process.env.API_TIMEOUT_MS) || 3000;        // chờ API tối đa 3 giây
const POLL_MS = Number(process.env.POLL_MS) || 4000;                      // mỗi khu hỏi API 1 lần / 4 giây (nhẹ cho máy chủ của thầy)
const SENSOR_TIMEOUT_MS = Number(process.env.SENSOR_TIMEOUT_MS) || Math.max(10000, Math.round(POLL_MS * 2.5)); // mất dữ liệu > 10 giây thì vào chế độ LỖI
const RATE_LIMIT_BACKOFF_MS = Number(process.env.RATE_LIMIT_BACKOFF_MS) || 5000; // API báo quá tải (429) mà không nói chờ bao lâu thì chờ 5 giây
const SYNC_GRACE_MS = Number(process.env.SYNC_GRACE_MS) || POLL_MS * 2;    // sau khi tự gửi lệnh, chờ 2 chu kỳ rồi mới so trạng thái với API
const SIM_OVERLAY = process.env.SIM_OVERLAY !== '0';                       // 0 = không cộng thêm mô phỏng lên số liệu API
const RECOVER_CYCLES = Number(process.env.RECOVER_CYCLES) || 5;           // 5 lần đọc tốt liên tiếp thì thoát LỖI
const AVG_WINDOW = Number(process.env.AVG_WINDOW) || 5;                   // trung bình trượt 5 mẫu
const VALID_SCENARIOS = ['normal', 'dry', 'hot', 'night'];
const ACT_LABEL = { pump: 'TƯỚI', fan: 'QUẠT', light: 'ĐÈN' };

/**
 * Mỗi khu vực có máy trạng thái riêng (xem zoneState): TU_DONG, THU_CONG hoặc LOI.
 * Người dùng chọn TU_DONG/THU_CONG cho từng khu (rt.manual), hoặc chọn một lần cho tất cả khu.
 * LOI luôn được ưu tiên cao nhất (an toàn > thủ công > lịch > ngưỡng).
 */
const systemState = {
  apiHealthy: true,
  consecutiveErrors: 0,
  dbFileName: 'nha_kinh_chuyen_nghiep_66133883.sqlite',
  dbTables: ['zones', 'telemetry_logs', 'event_logs', 'schedules'],
  zonesLive: {}
};

// Giả lập lỗi để thử nghiệm / demo (không có ở môi trường thật)
const injected = { all: false, zones: new Set() };

// Trạng thái chạy của từng khu (chỉ nằm trong bộ nhớ)
const runtimes = {};
let isPolling = false;
let stopping = false;
let rateLimitUntil = 0; // API báo quá tải: chưa đọc cảm biến trước thời điểm này
let telemetryInserts = 0;

// ------------------------------------------------------------------ Tiện ích
function newRuntime() {
  return {
    initialized: false,
    manual: false, // true = người dùng chọn chế độ THỦ CÔNG cho khu này
    st: { pump: false, fan: false, light: false, soilOffset: 0, tempOffset: 0, humOffset: 0, luxOffset: 0 },
    avg: { soil: new L.RingAvg(AVG_WINDOW), temp: new L.RingAvg(AVG_WINDOW), hum: new L.RingAvg(AVG_WINDOW) },
    lastGoodAt: Date.now(),
    goodStreak: 0,
    errStreak: 0,
    fault: null, // { code, message, since, auto_recover }
    pumpReason: 'NGUONG',
    pumpSince: 0,
    lastChange: { pump: 0, fan: 0, light: 0 },
    pendingOff: { pump: false, fan: false },
    syncMiss: { pump: 0, fan: 0 }, // số chu kỳ liên tiếp API báo khác với trạng thái web nhớ
    last: null // số liệu hợp lệ gần nhất
  };
}

function getRT(zoneId) {
  if (!runtimes[zoneId]) runtimes[zoneId] = newRuntime();
  return runtimes[zoneId];
}

function logEvent(level, message) {
  console.log(`[${level}] ${message}`);
  if (!getDB()) return;
  try {
    run(`INSERT INTO event_logs (level, message) VALUES (?, ?)`, [level, message]);
  } catch (e) { /* không để lỗi ghi nhật ký làm sập vòng điều khiển */ }
}

// Ghi nhật ký có giới hạn tần suất, tránh một lỗi lặp lại làm tràn nhật ký
const throttleMap = new Map();
function logThrottled(key, level, message, everyMs = 30000) {
  const now = Date.now();
  if (now - (throttleMap.get(key) || 0) < everyMs) return;
  throttleMap.set(key, now);
  logEvent(level, message);
}

function zoneRowToCfg(z) {
  return {
    pumpOn: z.pump_on_soil, pumpOff: z.pump_off_soil,
    fanOnTemp: z.fan_on_temp, fanOffTemp: z.fan_off_temp,
    fanOnHum: z.fan_on_hum, fanOffHum: z.fan_off_hum,
    lightOn: z.light_on_lux, lightOff: z.light_off_lux,
    minSwitchMs: Number(z.min_switch_s) * 1000
  };
}

function getZones() {
  return query(`SELECT * FROM zones ORDER BY zone_id ASC`);
}

function getZone(id) {
  return query(`SELECT * FROM zones WHERE zone_id = ?`, [id])[0] || null;
}

/** Mỗi khu phải có một mã thiết bị riêng, vì cùng mã là cùng một nhà kính ảo (dùng chung bơm và quạt). */
function deviceInUse(code, exceptZoneId) {
  return query(`SELECT zone_id FROM zones WHERE device_code = ? AND zone_id != ?`, [code, exceptZoneId]).length > 0;
}

function getSchedules(zoneId) {
  return query(`SELECT schedule_id, zone_id, start_time, duration_min, days, enabled FROM schedules WHERE zone_id = ? ORDER BY start_time ASC`, [zoneId]);
}

// ------------------------------------------------------------------ Gọi API của thầy
function isInjected(zoneId, kind) {
  if (injected.all) return true;
  return kind === 'sensor' && injected.zones.has(Number(zoneId));
}

async function fetchJson(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    if (!response.ok) {
      const err = new Error(`HTTP ${response.status}`);
      err.status = response.status;
      if (response.status === 429) {
        const ra = Number(response.headers.get('retry-after'));
        const waitMs = ra > 0 ? Math.min(ra * 1000, 30000) : RATE_LIMIT_BACKOFF_MS;
        rateLimitUntil = Math.max(rateLimitUntil, Date.now() + waitMs);
        logThrottled('api:429', 'API_ERR', `API báo quá tải (HTTP 429), tạm dừng đọc cảm biến ${Math.round(waitMs / 1000)} giây`);
      }
      throw err;
    }
    try {
      return await response.json();
    } catch (e) {
      throw new Error('Phản hồi không phải JSON');
    }
  } catch (err) {
    if (err.name === 'AbortError') throw new Error(`Quá ${API_TIMEOUT_MS / 1000} giây không trả lời`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function readSensors(z) {
  if (isInjected(z.zone_id, 'sensor')) throw new Error('Giả lập: mất kết nối cảm biến');
  const url = `${SIM_BASE_URL}/v1/greenhouse/sensors?device=${encodeURIComponent(z.device_code)}&scenario=${encodeURIComponent(z.scenario)}`;
  return fetchJson(url);
}

async function setActuator(z, actuator, onState) {
  if (isInjected(z.zone_id, 'actuator')) throw new Error('Giả lập: mất kết nối API');
  const url = `${SIM_BASE_URL}/v1/greenhouse/actuators/${actuator}?device=${encodeURIComponent(z.device_code)}`;
  return fetchJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ on: Boolean(onState) })
  });
}

// ------------------------------------------------------------------ Chế độ LỖI (an toàn)
/** Cố gắng tắt bơm và quạt. Nếu API không nhận lệnh thì nhớ lại và thử tiếp ở chu kỳ sau. */
async function forceSafeOff(z, rt) {
  const now = Date.now();
  for (const act of ['pump', 'fan']) {
    if (!rt.st[act] && !rt.pendingOff[act]) continue;
    try {
      await setActuator(z, act, false);
      rt.pendingOff[act] = false;
      rt.lastChange[act] = now;
      logEvent('AN_TOAN', `[${z.zone_name}] Đã TẮT ${ACT_LABEL[act]} (chế độ an toàn)`);
    } catch (e) {
      if (!rt.pendingOff[act]) {
        logEvent('AN_TOAN', `[${z.zone_name}] CHƯA tắt được ${ACT_LABEL[act]} (${e.message}), sẽ thử lại mỗi chu kỳ`);
      }
      rt.pendingOff[act] = true;
    }
    rt.st[act] = false;
  }
  rt.pumpSince = 0;
  rt.st.light = false;
  rt.st.luxOffset = 0;
}

async function enterFault(z, rt, code, message, autoRecover) {
  rt.fault = { code, message, since: Date.now(), auto_recover: autoRecover };
  rt.goodStreak = 0;
  logEvent('LOI', `[${z.zone_name}] VÀO CHẾ ĐỘ LỖI (${code}): ${message}`);
  await forceSafeOff(z, rt);
}

// ------------------------------------------------------------------ Một chu kỳ cho một khu
async function pollZone(z) {
  const rt = getRT(z.zone_id);
  const now = Date.now();
  let data = null;
  try {
    if (now < rateLimitUntil) throw new Error(`Đang chờ ${Math.ceil((rateLimitUntil - now) / 1000)} giây vì API báo quá tải (HTTP 429)`);
    data = await readSensors(z);
    const bad = L.validateReading(data);
    if (bad) throw new Error(bad);
  } catch (err) {
    return onReadFailure(z, rt, err, now);
  }
  return onReadSuccess(z, rt, data, now);
}

async function onReadFailure(z, rt, err, now) {
  rt.errStreak += 1;
  rt.goodStreak = 0;
  if (rt.errStreak === 1 || rt.errStreak % 10 === 0) {
    logEvent('API_ERR', `[${z.zone_name} - ${z.device_code}] Lỗi đọc cảm biến (lần ${rt.errStreak}): ${err.message}`);
  }
  if (!rt.fault && now - rt.lastGoodAt > SENSOR_TIMEOUT_MS) {
    await enterFault(z, rt, 'MAT_CAM_BIEN', `Không có số liệu hợp lệ quá ${SENSOR_TIMEOUT_MS / 1000} giây`, true);
  } else if (rt.fault) {
    await forceSafeOff(z, rt);
  }
  publishLive(z, rt, rt.last);
  if (rt.fault) recordTelemetry(z, rt, null); // ghi lại thời gian mất số liệu để thống kê và truy vết
}

/**
 * So trạng thái bơm/quạt do API báo (pump_on, fan_on) với trạng thái web đang nhớ.
 * Lệch ở 2 chu kỳ liên tiếp (ví dụ có người bật bơm ở nơi khác) thì sửa cho khớp thực tế.
 * Đang ở chế độ LỖI mà API báo thiết bị còn chạy thì tắt ngay.
 */
function reconcileActuators(z, rt, data, now) {
  const st = rt.st;
  for (const act of ['pump', 'fan']) {
    const apiOn = data[`${act}_on`];
    if (typeof apiOn !== 'boolean') continue; // API không báo thì giữ nguyên
    if (!rt.initialized) {
      st[act] = apiOn;
      if (act === 'pump') rt.pumpSince = apiOn ? now : 0;
      rt.syncMiss[act] = 0;
      continue;
    }
    if (apiOn === st[act]) {
      rt.syncMiss[act] = 0;
      if (!apiOn) rt.pendingOff[act] = false;
      continue;
    }
    if (rt.fault) {
      if (apiOn) rt.pendingOff[act] = true; // thiết bị còn chạy trong lúc LỖI: ép tắt
      continue;
    }
    if (now - (rt.lastChange[act] || 0) < SYNC_GRACE_MS) continue; // vừa tự gửi lệnh, chờ API cập nhật
    rt.syncMiss[act] += 1;
    if (rt.syncMiss[act] < 2) continue;
    st[act] = apiOn;
    rt.pendingOff[act] = false;
    rt.syncMiss[act] = 0;
    if (act === 'pump') rt.pumpSince = apiOn ? now : 0;
    logEvent('DONG_BO', `[${z.zone_name}] API báo ${ACT_LABEL[act]} đang ${apiOn ? 'BẬT' : 'TẮT'}, khác với trạng thái web nhớ (có thể do nơi khác điều khiển). Đã cập nhật theo thực tế`);
  }
}

async function onReadSuccess(z, rt, data, now) {
  const st = rt.st;
  rt.errStreak = 0;
  rt.lastGoodAt = now;
  rt.goodStreak += 1;

  reconcileActuators(z, rt, data, now);
  rt.initialized = true;

  const baseSoil = Number(data.soil_moisture_percent);
  const baseTemp = Number(data.temperature_c);
  const baseHum = Number(data.humidity_percent);
  const baseLux = Number(data.light_lux || 0);
  const cfg = zoneRowToCfg(z);

  if (SIM_OVERLAY) {
    // --- Mô phỏng phản ứng của môi trường (giữ nguyên ý tưởng gốc) ---
    // 1. Bơm bật -> độ ẩm đất tăng dần đến đúng ngưỡng dừng tưới
    if (st.pump) {
      const cur = baseSoil + st.soilOffset;
      if (cur < cfg.pumpOff + 0.5) st.soilOffset += Math.min(6.0, cfg.pumpOff + 0.5 - cur);
    } else if (st.soilOffset > 0) {
      st.soilOffset = Math.max(0, st.soilOffset - 1.5);
    }
    // 2. Quạt bật -> nhiệt độ và độ ẩm không khí giảm dần về ngưỡng tắt
    if (st.fan) {
      const curTemp = baseTemp + st.tempOffset;
      if (curTemp > cfg.fanOffTemp - 0.2) st.tempOffset -= Math.min(1.8, curTemp - (cfg.fanOffTemp - 0.2));
      const curHum = baseHum + st.humOffset;
      if (curHum > cfg.fanOffHum - 0.5) st.humOffset -= Math.min(4.0, curHum - (cfg.fanOffHum - 0.5));
    } else {
      if (st.tempOffset < 0) st.tempOffset = Math.min(0, st.tempOffset + 0.6);
      if (st.humOffset < 0) st.humOffset = Math.min(0, st.humOffset + 1.5);
    }
    // 3. Đèn bật -> ánh sáng tăng dần
    if (st.light) {
      const curLux = baseLux + st.luxOffset;
      if (curLux < cfg.lightOff + 20) st.luxOffset += Math.min(150, cfg.lightOff + 20 - curLux);
    } else if (st.luxOffset > 0) {
      st.luxOffset = Math.max(0, st.luxOffset - 180);
    }

  } else {
    st.soilOffset = 0; st.tempOffset = 0; st.humOffset = 0; st.luxOffset = 0;
  }

  const soil = Number(Math.min(100, Math.max(0, baseSoil + st.soilOffset)).toFixed(1));
  const temp = Number(Math.min(60, Math.max(5, baseTemp + st.tempOffset)).toFixed(1));
  const hum = Number(Math.min(100, Math.max(10, baseHum + st.humOffset)).toFixed(1));
  const lux = Math.round(Math.max(0, baseLux + st.luxOffset));

  // --- Lọc nhiễu: trung bình trượt (dùng để ra quyết định) ---
  const soilAvg = rt.avg.soil.push(soil);
  const tempAvg = rt.avg.temp.push(temp);
  const humAvg = rt.avg.hum.push(hum);

  // --- Thoát chế độ LỖI tự động khi đủ số lần đọc tốt liên tiếp ---
  if (rt.fault && rt.fault.auto_recover && rt.goodStreak >= RECOVER_CYCLES) {
    logEvent('PHUC_HOI', `[${z.zone_name}] Cảm biến ổn định lại (${RECOVER_CYCLES} lần đọc tốt) -> thoát chế độ LỖI`);
    rt.fault = null;
  }

  // --- Kiểm tra an toàn: bơm chạy quá lâu (áp dụng cả khi thủ công) ---
  if (!rt.fault && st.pump && rt.pumpSince && now - rt.pumpSince > Number(z.pump_max_run_s) * 1000) {
    await enterFault(z, rt, 'BOM_CHAY_QUA_LAU',
      `Bơm chạy liên tục quá ${z.pump_max_run_s} giây, có thể hỏng cảm biến hoặc hết nước. Cần bấm "Xác nhận lỗi"`, false);
  }

  let fanReason = '';
  let schedActive = false;
  if (rt.fault) {
    await forceSafeOff(z, rt);
  } else {
    const sched = L.isScheduleActive(getSchedules(z.zone_id), new Date(now));
    schedActive = Boolean(sched);
    if (!rt.manual) {
      await runAuto(z, rt, { soilAvg, tempAvg, humAvg, baseLux, sched, cfg, now });
    }
  }

  if (st.fan) {
    if (tempAvg > cfg.fanOffTemp && humAvg > cfg.fanOffHum) fanReason = `Hạ nhiệt (${tempAvg.toFixed(1)}°C → ${cfg.fanOffTemp}°C) & Thổi ẩm`;
    else if (humAvg > cfg.fanOffHum) fanReason = `Thổi độ ẩm (${humAvg.toFixed(1)}% → ${cfg.fanOffHum}%)`;
    else if (tempAvg > cfg.fanOffTemp) fanReason = `Làm mát (${tempAvg.toFixed(1)}°C → ${cfg.fanOffTemp}°C)`;
    else fanReason = 'Đang thông gió';
  }

  rt.last = {
    has_data: true,
    temperature_c: temp,
    humidity_percent: hum,
    soil_moisture_percent: soil,
    light_lux: lux,
    soil_avg: Number(soilAvg.toFixed(1)),
    temp_avg: Number(tempAvg.toFixed(1)),
    hum_avg: Number(humAvg.toFixed(1)),
    fan_reason: fanReason,
    schedule_active: schedActive
  };
  publishLive(z, rt, rt.last);

  recordTelemetry(z, rt, { temp, hum, soil, lux, soilAvg: rt.last.soil_avg, tempAvg: rt.last.temp_avg, humAvg: rt.last.hum_avg });
}

/** Ghi một dòng lịch sử. v = null nghĩa là không có số liệu (đang LỖI do mất cảm biến), các giá trị đo để trống. */
function recordTelemetry(z, rt, v) {
  if (runtimes[z.zone_id] !== rt) return; // khu đã bị xóa trong lúc đang xử lý
  const x = v || {};
  const n = (k) => (x[k] === undefined ? null : x[k]);
  run(
    `INSERT INTO telemetry_logs (zone_id, zone_name, device_code, scenario, mode, temperature_c, humidity_percent, soil_moisture_percent, light_lux, pump_on, fan_on, light_on, soil_avg, temp_avg, hum_avg, state)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [z.zone_id, z.zone_name, z.device_code, z.scenario, rt.manual ? 'MANUAL' : 'AUTO',
      n('temp'), n('hum'), n('soil'), n('lux'),
      rt.st.pump ? 1 : 0, rt.st.fan ? 1 : 0, rt.st.light ? 1 : 0,
      n('soilAvg'), n('tempAvg'), n('humAvg'), zoneState(rt)]
  );
  telemetryInserts += 1;
  if (telemetryInserts % 200 === 0) pruneTelemetry();
}

/** Logic chế độ TỰ ĐỘNG: lịch tưới + ngưỡng histeresis + chống bật tắt liên tục. */
async function runAuto(z, rt, c) {
  const st = rt.st;
  const { soilAvg, tempAvg, humAvg, baseLux, sched, cfg, now } = c;

  // đổi trạng thái 1 thiết bị: gọi API trước, thành công mới cập nhật trạng thái
  async function apply(act, on, level, text) {
    try {
      if (act !== 'light') await setActuator(z, act, on);
    } catch (e) {
      logThrottled(`${z.zone_id}:cmd:${act}`, 'API_ERR', `[${z.zone_name}] Gửi lệnh ${ACT_LABEL[act]} thất bại: ${e.message}`);
      return false;
    }
    st[act] = on;
    rt.lastChange[act] = now;
    logEvent(level, `[${z.zone_name}] ${text} -> ${on ? 'BẬT' : 'TẮT'} ${ACT_LABEL[act]}`);
    return true;
  }
  function noteBlocked(act, d) {
    if (d.blocked) {
      logThrottled(`${z.zone_id}:blk:${act}`, 'CHONG_BAT_TAT',
        `[${z.zone_name}] Giữ nguyên ${ACT_LABEL[act]}: chưa đủ ${z.min_switch_s} giây kể từ lần đổi trước (chống bật tắt liên tục)`, 60000);
    }
  }

  // --- Bơm ---
  const dp = L.decidePump({ pump: st.pump, reason: rt.pumpReason, soil: soilAvg, cfg, now, lastChange: rt.lastChange.pump, sched });
  if (dp.action === 'ON') {
    if (await apply('pump', true, dp.reason === 'LICH' ? 'TUOI_LICH' : 'TUOI_CAY', dp.text)) {
      rt.pumpReason = dp.reason;
      rt.pumpSince = now;
    }
  } else if (dp.action === 'OFF') {
    if (await apply('pump', false, 'NGAT_TUOI', dp.text)) rt.pumpSince = 0;
  } else if (st.pump) {
    rt.pumpReason = dp.reason;
  }
  noteBlocked('pump', dp);

  // --- Quạt ---
  const df = L.decideFan({ fan: st.fan, temp: tempAvg, hum: humAvg, cfg, now, lastChange: rt.lastChange.fan });
  if (df.action) await apply('fan', df.action === 'ON', df.action === 'ON' ? 'QUAT_GIO' : 'TAT_QUAT', df.text);
  noteBlocked('fan', df);

  // --- Đèn (chỉ chạy trong bộ điều khiển, API của thầy không có đèn) ---
  const dl = L.decideLight({ light: st.light, lux: baseLux, enabled: Number(z.light_auto_enable) === 1, cfg, now, lastChange: rt.lastChange.light });
  if (dl.action) {
    const on = dl.action === 'ON';
    st.light = on;
    rt.lastChange.light = now;
    if (!on) st.luxOffset = 0;
    logEvent(on ? 'BAT_DEN' : 'TAT_DEN', `[${z.zone_name}] ${dl.text} -> ${on ? 'BẬT' : 'TẮT'} ĐÈN`);
  }
  noteBlocked('light', dl);
}

function zoneState(rt) {
  if (rt.fault) return 'LOI';
  return rt.manual ? 'THU_CONG' : 'TU_DONG';
}

/** AUTO nếu mọi khu đều tự động, MANUAL nếu mọi khu đều thủ công, ngược lại MIXED. */
function aggregateMode() {
  const rts = Object.values(runtimes);
  if (!rts.length || rts.every((r) => !r.manual)) return 'AUTO';
  return rts.every((r) => r.manual) ? 'MANUAL' : 'MIXED';
}

function publishLive(z, rt, snap) {
  if (runtimes[z.zone_id] !== rt) return; // khu đã bị xóa
  systemState.zonesLive[z.zone_id] = {
    zone_id: z.zone_id,
    zone_name: z.zone_name,
    plant_icon: z.plant_icon,
    device_code: z.device_code,
    scenario: z.scenario,
    pump_on_soil: z.pump_on_soil,
    pump_off_soil: z.pump_off_soil,
    fan_on_temp: z.fan_on_temp,
    fan_off_temp: z.fan_off_temp,
    fan_on_hum: z.fan_on_hum,
    fan_off_hum: z.fan_off_hum,
    light_auto_enable: Boolean(z.light_auto_enable),
    light_on_lux: z.light_on_lux,
    light_off_lux: z.light_off_lux,
    min_switch_s: z.min_switch_s,
    pump_max_run_s: z.pump_max_run_s,
    sensor: {
      has_data: Boolean(snap),
      temperature_c: 0, humidity_percent: 0, soil_moisture_percent: 0, light_lux: 0,
      soil_avg: 0, temp_avg: 0, hum_avg: 0, fan_reason: '', schedule_active: false,
      ...(snap || {}),
      pump_on: rt.st.pump,
      fan_on: rt.st.fan,
      light_on: rt.st.light
    }
  };
}

function refreshHealth() {
  const errs = Object.values(runtimes).map((r) => r.errStreak);
  systemState.consecutiveErrors = errs.length ? Math.max(...errs) : 0;
  systemState.apiHealthy = systemState.consecutiveErrors === 0;
}

async function pollAllZonesAndControl() {
  if (isPolling || stopping) return;
  if (!getDB()) return;
  isPolling = true;
  try {
    const zones = getZones();
    const ids = new Set(zones.map((z) => String(z.zone_id)));
    for (const k of Object.keys(systemState.zonesLive)) {
      if (!ids.has(k)) delete systemState.zonesLive[k];
    }
    for (const k of Object.keys(runtimes)) {
      if (!ids.has(k)) delete runtimes[k];
    }
    // các khu được đọc song song để một khu bị treo không làm chậm khu khác
    await Promise.all(zones.map((z) =>
      pollZone(z).catch((e) => logThrottled(`${z.zone_id}:poll`, 'SYS', `[${z.zone_name}] Lỗi không mong đợi: ${e.message}`))
    ));
    refreshHealth();
  } finally {
    isPolling = false;
  }
}

// ------------------------------------------------------------------ Kiểm tra dữ liệu người dùng gửi lên
const FIELD_RULES = [
  // [tên, nhãn, nhỏ nhất, lớn nhất, số nguyên?]
  ['pump_on_soil', 'Ngưỡng bật tưới', 0, 100, false],
  ['pump_off_soil', 'Ngưỡng tắt tưới', 0, 100, false],
  ['fan_on_temp', 'Nhiệt độ bật quạt', -20, 80, false],
  ['fan_off_temp', 'Nhiệt độ tắt quạt', -20, 80, false],
  ['fan_on_hum', 'Ẩm KK bật quạt', 0, 100, false],
  ['fan_off_hum', 'Ẩm KK tắt quạt', 0, 100, false],
  ['light_on_lux', 'Ánh sáng bật đèn', 0, 200000, false],
  ['light_off_lux', 'Ánh sáng tắt đèn', 0, 200000, false],
  ['min_switch_s', 'Thời gian tối thiểu giữa 2 lần đổi', 0, 3600, true],
  ['pump_max_run_s', 'Thời gian bơm chạy tối đa', Number(process.env.PUMP_MAX_RUN_MIN_S) || 30, 7200, true]
];

/** Gộp dữ liệu gửi lên với giá trị mặc định/hiện tại, kiểm tra từng trường. Trả về { error } hoặc { value }. */
function parseZoneBody(body, base) {
  const b = body || {};
  const v = {};

  const name = b.zone_name !== undefined ? b.zone_name : base.zone_name;
  if (typeof name !== 'string' || !name.trim()) return { error: 'Vui lòng nhập tên cây trồng!' };
  if (name.trim().length > 60) return { error: 'Tên cây trồng tối đa 60 ký tự!' };
  v.zone_name = name.trim();

  const icon = b.plant_icon !== undefined ? b.plant_icon : base.plant_icon;
  if (typeof icon !== 'string' || icon.length > 300000) return { error: 'Biểu tượng/ảnh cây không hợp lệ hoặc quá lớn!' };
  v.plant_icon = icon || '🌱';

  const dc = b.device_code !== undefined ? String(b.device_code).trim() : base.device_code;
  if (dc !== '' && !/^[A-Za-z0-9_-]{1,40}$/.test(dc)) return { error: 'Mã thiết bị chỉ gồm chữ, số, dấu _ và -, tối đa 40 ký tự!' };
  v.device_code = dc;

  const scen = b.scenario !== undefined ? b.scenario : base.scenario;
  if (!VALID_SCENARIOS.includes(scen)) return { error: 'Kịch bản phải là normal, dry, hot hoặc night!' };
  v.scenario = scen;

  for (const [key, label, lo, hi, isInt] of FIELD_RULES) {
    const raw = b[key] !== undefined && b[key] !== null && b[key] !== '' ? Number(b[key]) : Number(base[key]);
    if (!Number.isFinite(raw)) return { error: `${label} phải là số!` };
    if (raw < lo || raw > hi) return { error: `${label} phải nằm trong khoảng ${lo} đến ${hi}!` };
    v[key] = isInt ? Math.round(raw) : raw;
  }

  if (v.pump_on_soil >= v.pump_off_soil || v.fan_off_temp >= v.fan_on_temp || v.fan_off_hum >= v.fan_on_hum || v.light_on_lux >= v.light_off_lux) {
    return { error: 'Lỗi Hysteresis: Ngưỡng BẬT tưới < TẮT tưới, BẬT quạt > TẮT quạt, BẬT đèn < TẮT đèn!' };
  }
  v.light_auto_enable = (b.light_auto_enable !== undefined ? Boolean(b.light_auto_enable) : Boolean(base.light_auto_enable)) ? 1 : 0;
  return { value: v };
}

const DEFAULT_ZONE = {
  zone_name: '', plant_icon: '🌱', scenario: 'normal', device_code: '',
  pump_on_soil: 40, pump_off_soil: 65, fan_on_temp: 32, fan_off_temp: 28, fan_on_hum: 80, fan_off_hum: 70,
  light_auto_enable: 1, light_on_lux: 100, light_off_lux: 500, min_switch_s: 30, pump_max_run_s: 600
};

// ------------------------------------------------------------------ API
exports.getStatus = (req, res) => {
  const zonesLive = {};
  for (const [id, z] of Object.entries(systemState.zonesLive)) {
    const rt = runtimes[id];
    zonesLive[id] = {
      ...z,
      state: rt ? zoneState(rt) : 'TU_DONG',
      manual: rt ? rt.manual : false,
      fault: rt ? rt.fault : null,
      pending_off: rt ? { ...rt.pendingOff } : { pump: false, fan: false },
      sensor_age_s: rt && rt.last ? Math.round((Date.now() - rt.lastGoodAt) / 1000) : null
    };
  }
  res.json({
    mode: aggregateMode(),
    apiHealthy: systemState.apiHealthy,
    consecutiveErrors: systemState.consecutiveErrors,
    faultZones: Object.values(runtimes).filter((r) => r.fault).length,
    simFault: { all: injected.all, zones: [...injected.zones] },
    dbFileName: systemState.dbFileName,
    dbTables: systemState.dbTables,
    zonesLive
  });
};

/** Đổi chế độ. Body: { mode:'AUTO'|'MANUAL', zone_id? }. Không có zone_id thì áp dụng cho tất cả các khu. */
exports.setMode = (req, res) => {
  const { mode, zone_id } = req.body || {};
  if (!['AUTO', 'MANUAL'].includes(mode)) {
    return res.status(400).json({ success: false, message: 'Chế độ phải là AUTO hoặc MANUAL!' });
  }
  const manual = mode === 'MANUAL';
  const label = manual ? 'THỦ CÔNG' : 'TỰ ĐỘNG';
  if (zone_id !== undefined && zone_id !== null) {
    const z = getZone(Number(zone_id));
    const rt = z && runtimes[z.zone_id];
    if (!z || !rt) return res.status(404).json({ success: false, message: 'Không tìm thấy cây!' });
    if (rt.manual !== manual) {
      rt.manual = manual;
      logEvent('FSM', `[${z.zone_name}] Chuyển sang chế độ ${label}`);
    }
  } else {
    let changed = false;
    for (const rt of Object.values(runtimes)) {
      if (rt.manual !== manual) { rt.manual = manual; changed = true; }
    }
    if (changed) logEvent('FSM', `Chuyển TẤT CẢ các khu sang chế độ ${label}`);
  }
  res.json({ success: true, mode: aggregateMode() });
};

exports.addZone = async (req, res) => {
  try {
    const parsed = parseZoneBody(req.body, DEFAULT_ZONE);
    if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
    const v = parsed.value;

    const nextId = query(`SELECT COALESCE(MAX(zone_id), 0) + 1 AS n FROM zones`)[0].n;
    const deviceCode = v.device_code || `${MSSV}cay${nextId}`;
    if (deviceInUse(deviceCode, 0)) {
      return res.status(400).json({ success: false, message: `Mã thiết bị "${deviceCode}" đã được khu khác dùng. Mỗi khu cần một nhà kính ảo riêng!` });
    }
    run(
      `INSERT INTO zones (zone_id, zone_name, plant_icon, device_code, scenario, pump_on_soil, pump_off_soil, fan_on_temp, fan_off_temp, fan_on_hum, fan_off_hum, light_auto_enable, light_on_lux, light_off_lux, min_switch_s, pump_max_run_s)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [nextId, v.zone_name, v.plant_icon, deviceCode, v.scenario, v.pump_on_soil, v.pump_off_soil, v.fan_on_temp, v.fan_off_temp,
        v.fan_on_hum, v.fan_off_hum, v.light_auto_enable, v.light_on_lux, v.light_off_lux, v.min_switch_s, v.pump_max_run_s]
    );
    logEvent('ADD_PLANT', `Thêm cây mới: [${v.zone_name}] (${deviceCode})`);

    // đọc số liệu ngay để giao diện có dữ liệu thật, không phải chờ chu kỳ sau
    const z = getZone(nextId);
    const rt = getRT(nextId);
    await pollZone(z).catch(() => {});
    if (!systemState.zonesLive[nextId]) publishLive(z, rt, null);
    return res.json({ success: true, zone_id: nextId });
  } catch (err) {
    console.error('[ADD_ZONE ERROR]', err);
    return res.status(500).json({ success: false, message: 'Lỗi server khi thêm cây: ' + err.message });
  }
};

exports.deleteZone = async (req, res) => {
  const zoneId = parseInt(req.params.id, 10);
  const z = getZone(zoneId);
  if (!z) return res.status(404).json({ success: false, message: 'Không tìm thấy cây!' });
  if (query(`SELECT COUNT(*) AS c FROM zones`)[0].c <= 1) {
    return res.status(400).json({ success: false, message: 'Nhà kính phải giữ lại ít nhất 1 cây trồng!' });
  }
  const rt = runtimes[zoneId];
  if (rt) {
    // thử tắt bơm/quạt của khu bị xóa để không bỏ lại thiết bị đang chạy
    await forceSafeOff(z, rt).catch(() => {});
  }
  run(`DELETE FROM schedules WHERE zone_id = ?`, [zoneId]);
  run(`DELETE FROM zones WHERE zone_id = ?`, [zoneId]);
  delete systemState.zonesLive[zoneId];
  delete runtimes[zoneId];
  logEvent('DEL_PLANT', `Đã xóa [${z.zone_name}] khỏi nhà kính`);
  res.json({ success: true });
};

exports.manualZoneControl = async (req, res) => {
  const { zone_id, actuator, on } = req.body || {};
  if (!['pump', 'fan', 'light'].includes(actuator)) {
    return res.status(400).json({ success: false, message: 'Thiết bị phải là pump, fan hoặc light!' });
  }
  const z = getZone(Number(zone_id));
  const rt = z && runtimes[z.zone_id];
  if (!z || !rt) return res.status(404).json({ success: false, message: 'Không tìm thấy cây!' });
  if (!rt.manual) {
    return res.status(400).json({ success: false, message: 'Khu này đang ở chế độ TỰ ĐỘNG. Hãy chuyển khu sang THỦ CÔNG trước khi điều khiển tay!' });
  }
  if (rt.fault) {
    return res.status(409).json({ success: false, message: `Khu đang ở chế độ LỖI (${rt.fault.code}), lệnh thủ công bị chặn để an toàn!` });
  }

  const want = Boolean(on);
  try {
    if (actuator !== 'light') await setActuator(z, actuator, want);
  } catch (err) {
    return res.status(502).json({ success: false, message: 'Lỗi API: ' + err.message });
  }
  rt.st[actuator] = want;
  rt.lastChange[actuator] = Date.now();
  if (actuator === 'pump') {
    rt.pumpSince = want ? Date.now() : 0;
    rt.pumpReason = 'NGUONG';
  }
  if (actuator === 'light' && !want) rt.st.luxOffset = 0;
  const live = systemState.zonesLive[z.zone_id];
  if (live) {
    live.sensor[`${actuator}_on`] = want;
    if (actuator === 'fan') live.sensor.fan_reason = want ? 'Bật thủ công' : '';
  }
  logEvent('MANUAL', `Điều khiển tay [${z.zone_name}] -> ${ACT_LABEL[actuator]} = ${want ? 'BẬT' : 'TẮT'}`);
  res.json({ success: true });
};

exports.updateZoneConfig = async (req, res) => {
  const id = Number((req.body || {}).zone_id);
  const z = getZone(id);
  if (!z) return res.status(404).json({ success: false, message: 'Không tìm thấy cây!' });

  const parsed = parseZoneBody(req.body, z);
  if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
  const v = parsed.value;
  if (!v.device_code) v.device_code = z.device_code;
  if (deviceInUse(v.device_code, id)) {
    return res.status(400).json({ success: false, message: `Mã thiết bị "${v.device_code}" đã được khu khác dùng. Mỗi khu cần một nhà kính ảo riêng!` });
  }
  const rtOld = runtimes[id];
  const deviceChanged = v.device_code !== z.device_code;
  if (deviceChanged && rtOld) {
    await forceSafeOff(z, rtOld).catch(() => {}); // tắt bơm/quạt của thiết bị cũ trước khi chuyển
  }

  run(
    `UPDATE zones SET zone_name = ?, plant_icon = ?, device_code = ?, scenario = ?, pump_on_soil = ?, pump_off_soil = ?, fan_on_temp = ?, fan_off_temp = ?, fan_on_hum = ?, fan_off_hum = ?, light_auto_enable = ?, light_on_lux = ?, light_off_lux = ?, min_switch_s = ?, pump_max_run_s = ? WHERE zone_id = ?`,
    [v.zone_name, v.plant_icon, v.device_code, v.scenario, v.pump_on_soil, v.pump_off_soil, v.fan_on_temp, v.fan_off_temp, v.fan_on_hum, v.fan_off_hum,
      v.light_auto_enable, v.light_on_lux, v.light_off_lux, v.min_switch_s, v.pump_max_run_s, id]
  );

  // đổi kịch bản = môi trường khác, nên xóa dữ liệu lọc và độ lệch mô phỏng cũ
  const rt = runtimes[id];
  if (rt && (z.scenario !== v.scenario || deviceChanged)) {
    rt.avg.soil.reset(); rt.avg.temp.reset(); rt.avg.hum.reset();
    Object.assign(rt.st, { soilOffset: 0, tempOffset: 0, humOffset: 0, luxOffset: 0 });
  }
  if (rt && deviceChanged) {
    rt.initialized = false; // đọc lại trạng thái bơm/quạt từ thiết bị mới
    rt.lastGoodAt = Date.now();
    logEvent('CONFIG', `[${v.zone_name}] Đổi mã thiết bị API: ${z.device_code} -> ${v.device_code}`);
  }
  if (rt) publishLive(getZone(id), rt, rt.last); // hiện cấu hình mới ngay, không chờ chu kỳ đọc sau
  logEvent('CONFIG', `Lưu cài đặt [${v.zone_name}]: Ẩm đất(${v.pump_on_soil}%->${v.pump_off_soil}%), Quạt(>=${v.fan_on_temp}°C -> <=${v.fan_off_temp}°C), Đèn đêm=${v.light_auto_enable ? 'BẬT' : 'TẮT'}, tối thiểu ${v.min_switch_s}s giữa 2 lần đổi`);
  res.json({ success: true });
};

/** Người dùng xác nhận đã xử lý lỗi (chỉ dùng cho lỗi không tự phục hồi, ví dụ bơm chạy quá lâu). */
exports.ackFault = (req, res) => {
  const id = Number(req.params.id);
  const z = getZone(id);
  const rt = runtimes[id];
  if (!z || !rt) return res.status(404).json({ success: false, message: 'Không tìm thấy cây!' });
  if (!rt.fault) return res.json({ success: true, message: 'Khu này không có lỗi.' });
  if (rt.fault.auto_recover) {
    return res.status(409).json({ success: false, message: `Lỗi mất cảm biến tự phục hồi sau ${RECOVER_CYCLES} lần đọc tốt liên tiếp, không cần xác nhận.` });
  }
  logEvent('LOI', `[${z.zone_name}] Người dùng đã xác nhận lỗi ${rt.fault.code}, thoát chế độ LỖI`);
  rt.fault = null;
  rt.goodStreak = 0;
  rt.lastChange.pump = Date.now(); // tránh bật bơm lại ngay
  res.json({ success: true });
};

/** Giả lập mất API/mất cảm biến để thử nghiệm. Body: { on:boolean, scope:'all'|'zone', zone_id } */
exports.setFaultInjection = (req, res) => {
  const { on, scope, zone_id } = req.body || {};
  const flag = Boolean(on);
  if (scope === 'zone') {
    const id = Number(zone_id);
    if (!getZone(id)) return res.status(404).json({ success: false, message: 'Không tìm thấy cây!' });
    if (flag) injected.zones.add(id); else injected.zones.delete(id);
    logEvent('GIA_LAP', `${flag ? 'BẬT' : 'TẮT'} giả lập mất cảm biến khu #${id}`);
  } else {
    injected.all = flag;
    if (!flag) injected.zones.clear();
    logEvent('GIA_LAP', `${flag ? 'BẬT' : 'TẮT'} giả lập mất kết nối API (toàn bộ)`);
  }
  res.json({ success: true, simFault: { all: injected.all, zones: [...injected.zones] } });
};

// ---------- Lịch tưới
exports.getSchedules = (req, res) => {
  res.json(getSchedules(Number(req.params.id)).map((s) => ({ ...s, enabled: Boolean(s.enabled) })));
};

exports.addSchedule = (req, res) => {
  const zoneId = Number(req.params.id);
  if (!getZone(zoneId)) return res.status(404).json({ success: false, message: 'Không tìm thấy cây!' });
  const { start_time, duration_min, days } = req.body || {};
  if (!Number.isFinite(L.toMin(start_time))) return res.status(400).json({ success: false, message: 'Giờ bắt đầu phải có dạng HH:MM (00:00 đến 23:59)!' });
  const dur = Math.round(Number(duration_min));
  if (!Number.isFinite(dur) || dur < 1 || dur > 240) return res.status(400).json({ success: false, message: 'Thời gian tưới phải từ 1 đến 240 phút!' });
  const d = days === undefined ? '1111111' : String(days);
  if (!/^[01]{7}$/.test(d) || !d.includes('1')) return res.status(400).json({ success: false, message: 'Phải chọn ít nhất 1 ngày trong tuần!' });
  const hhmm = String(start_time).padStart(5, '0');
  run(`INSERT INTO schedules (zone_id, start_time, duration_min, days, enabled) VALUES (?, ?, ?, ?, 1)`, [zoneId, hhmm, dur, d]);
  logEvent('LICH', `Thêm lịch tưới khu #${zoneId}: ${hhmm}, ${dur} phút, ngày ${d}`);
  res.json({ success: true });
};

exports.toggleSchedule = (req, res) => {
  const id = Number(req.params.sid);
  const row = query(`SELECT * FROM schedules WHERE schedule_id = ?`, [id])[0];
  if (!row) return res.status(404).json({ success: false, message: 'Không tìm thấy lịch!' });
  run(`UPDATE schedules SET enabled = ? WHERE schedule_id = ?`, [row.enabled ? 0 : 1, id]);
  res.json({ success: true, enabled: !row.enabled });
};

exports.deleteSchedule = (req, res) => {
  const id = Number(req.params.sid);
  const row = query(`SELECT * FROM schedules WHERE schedule_id = ?`, [id])[0];
  if (!row) return res.status(404).json({ success: false, message: 'Không tìm thấy lịch!' });
  run(`DELETE FROM schedules WHERE schedule_id = ?`, [id]);
  logEvent('LICH', `Xóa lịch tưới #${id} của khu #${row.zone_id}`);
  res.json({ success: true });
};

// ---------- Nhật ký, lịch sử, CSV
function clampInt(x, def, lo, hi) {
  const n = parseInt(x, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(hi, Math.max(lo, n));
}

exports.getTelemetry = (req, res) => {
  const limit = clampInt(req.query.limit, 30, 1, 500);
  const zoneId = req.query.zone_id !== undefined ? clampInt(req.query.zone_id, -1, -1, 1e9) : null;
  const cols = `id, zone_id, zone_name, device_code, scenario, mode, temperature_c, humidity_percent, soil_moisture_percent, light_lux, pump_on, fan_on, light_on, soil_avg, temp_avg, hum_avg, state, created_at`;
  const rows = zoneId === null
    ? query(`SELECT ${cols} FROM telemetry_logs ORDER BY id DESC LIMIT ?`, [limit])
    : query(`SELECT ${cols} FROM telemetry_logs WHERE zone_id = ? ORDER BY id DESC LIMIT ?`, [zoneId, limit]);
  res.json(rows.map((r) => ({ ...r, pump_on: Boolean(r.pump_on), fan_on: Boolean(r.fan_on), light_on: Boolean(r.light_on) })));
};

exports.getLogs = (req, res) => {
  const limit = clampInt(req.query.limit, 30, 1, 200);
  const rows = query(`SELECT event_id AS id, level, message, created_at FROM event_logs ORDER BY event_id DESC LIMIT ?`, [limit]);
  res.json(rows.reverse());
};

// Ô CSV bắt đầu bằng = + - @ có thể bị Excel hiểu thành công thức, nên thêm dấu ' phía trước
function csvCell(x) {
  let s = String(x === null || x === undefined ? '' : x);
  if (/^[=+\-@]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
}

exports.exportCSV = (req, res) => {
  const rows = query(`SELECT id, created_at, zone_name, device_code, scenario, mode, state, temperature_c, humidity_percent, soil_moisture_percent, light_lux, pump_on, fan_on, light_on, soil_avg, temp_avg, hum_avg FROM telemetry_logs ORDER BY id ASC`);
  const head = 'ID,Thoi_Gian,Ten_Cay,Ma_Device,Tinh_Huong,Che_Do,Trang_Thai_Khu,Nhiet_Do_C,Do_Am_KK,Do_Am_Dat,Anh_Sang_Lux,Tuoi_Nuoc,Quat_Gio,Den_Chieu_Sang,Do_Am_Dat_Loc,Nhiet_Do_Loc,Do_Am_KK_Loc\n';
  const onoff = (x) => (x ? 'BAT' : 'TAT');
  const body = rows.map((r) => [
    r.id, csvCell(r.created_at), csvCell(r.zone_name), csvCell(r.device_code), r.scenario, r.mode, r.state || '',
    r.temperature_c, r.humidity_percent, r.soil_moisture_percent, r.light_lux,
    onoff(r.pump_on), onoff(r.fan_on), onoff(r.light_on),
    r.soil_avg ?? '', r.temp_avg ?? '', r.hum_avg ?? ''
  ].join(',')).join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="BaoCao_NhaKinh_66133883.csv"');
  res.send('\uFEFF' + head + body + (body ? '\n' : ''));
};

exports.clearTelemetry = (req, res) => {
  run(`DELETE FROM telemetry_logs`);
  logEvent('SYS', 'Đã xóa lịch sử bảng telemetry_logs');
  res.json({ success: true });
};

/**
 * Thống kê từ đầu ngày hôm nay của một khu: số lần bơm/quạt chạy, tổng thời gian chạy,
 * thời gian ở chế độ LỖI, số lần vào LỖI, khoảng giá trị ẩm đất và nhiệt độ.
 * Thời gian tính từ khoảng cách giữa 2 dòng liên tiếp (bỏ qua khoảng trống quá 15 giây, ví dụ lúc tắt máy chủ).
 */
exports.getStats = (req, res) => {
  const zoneId = clampInt(req.query.zone_id, -1, -1, 1e9);
  const z = getZone(zoneId);
  if (!z) return res.status(404).json({ success: false, message: 'Không tìm thấy cây!' });
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const pad = (n) => String(n).padStart(2, '0');
  const since = `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())} 00:00:00`;
  const rows = query(
    `SELECT created_at, pump_on, fan_on, light_on, state, soil_moisture_percent AS soil, temperature_c AS temp
     FROM telemetry_logs WHERE zone_id = ? AND created_at >= ? ORDER BY id ASC`, [zoneId, since]);

  const out = { zone_id: zoneId, since, samples: rows.length, pump_runs: 0, pump_minutes: 0, fan_runs: 0, fan_minutes: 0,
    light_minutes: 0, fault_count: 0, fault_minutes: 0, soil_min: null, soil_max: null, temp_min: null, temp_max: null };
  let pumpS = 0, fanS = 0, lightS = 0, faultS = 0;
  let prev = null, prevT = 0;
  for (const r of rows) {
    const t = new Date(r.created_at.replace(' ', 'T')).getTime();
    if (prev) {
      const dt = Math.min((t - prevT) / 1000, 15);
      if (dt > 0) {
        if (prev.pump_on) pumpS += dt;
        if (prev.fan_on) fanS += dt;
        if (prev.light_on) lightS += dt;
        if (prev.state === 'LOI') faultS += dt;
      }
      if (r.pump_on && !prev.pump_on) out.pump_runs++;
      if (r.fan_on && !prev.fan_on) out.fan_runs++;
      if (r.state === 'LOI' && prev.state !== 'LOI') out.fault_count++;
    } else {
      if (r.pump_on) out.pump_runs++;
      if (r.fan_on) out.fan_runs++;
      if (r.state === 'LOI') out.fault_count++;
    }
    if (Number.isFinite(r.soil)) { out.soil_min = out.soil_min === null ? r.soil : Math.min(out.soil_min, r.soil); out.soil_max = out.soil_max === null ? r.soil : Math.max(out.soil_max, r.soil); }
    if (Number.isFinite(r.temp)) { out.temp_min = out.temp_min === null ? r.temp : Math.min(out.temp_min, r.temp); out.temp_max = out.temp_max === null ? r.temp : Math.max(out.temp_max, r.temp); }
    prev = r; prevT = t;
  }
  out.pump_minutes = Number((pumpS / 60).toFixed(2));
  out.fan_minutes = Number((fanS / 60).toFixed(2));
  out.light_minutes = Number((lightS / 60).toFixed(2));
  out.fault_minutes = Number((faultS / 60).toFixed(2));
  res.json(out);
};

exports.health = (req, res) => res.json({ ok: true, uptime_s: Math.round(process.uptime()) });

exports.pollAllZonesAndControl = pollAllZonesAndControl;
exports.POLL_MS = POLL_MS;

/** Khi dừng máy chủ: tắt bơm và quạt đang chạy để không bỏ chúng chạy mãi. */
exports.shutdownSafeOff = async function shutdownSafeOff() {
  stopping = true;
  if (!getDB()) return;
  const jobs = [];
  for (const z of getZones()) {
    const rt = runtimes[z.zone_id];
    if (!rt) continue;
    for (const act of ['pump', 'fan']) {
      if (!rt.st[act] && !rt.pendingOff[act]) continue;
      jobs.push(setActuator(z, act, false)
        .then(() => logEvent('AN_TOAN', `[${z.zone_name}] Dừng máy chủ: đã TẮT ${ACT_LABEL[act]}`))
        .catch((e) => logEvent('AN_TOAN', `[${z.zone_name}] Dừng máy chủ nhưng CHƯA tắt được ${ACT_LABEL[act]} (${e.message})`)));
    }
  }
  await Promise.all(jobs);
};
