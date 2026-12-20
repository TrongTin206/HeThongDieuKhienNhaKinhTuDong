// Mở trang qua http://localhost:3000 thì gọi API cùng địa chỉ; mở kiểu khác (Live Server, file://) thì trỏ về cổng 3000
const API_URL = location.port === '3000' ? '/api' : 'http://localhost:3000/api';
let selectedZoneId = null;
let latestZonesMap = {};
let latestSys = { simFault: { all: false, zones: [] } };
let formInitializedForZone = null;
let schedLoadedFor = null;
let prevStates = null;
let lastStatsAt = 0;

const STATE_LABEL = { TU_DONG: 'Tự động', THU_CONG: 'Thủ công', LOI: 'LỖI' };
const DAY_LABEL = ['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'CN'];

// Icon SVG giọt nước xanh (Tưới), quạt thông gió 4 cánh (Quạt), bóng đèn (Đèn)
const DROP_SVG = `<svg class="pill-svg" viewBox="0 0 24 24"><path fill="#38bdf8" d="M12 2.69l5.66 5.66a8 8 0 1 1-11.31 0z"/></svg>`;
const FAN_SVG = `<svg class="pill-svg %SPIN%" viewBox="0 0 24 24"><path fill="#15803d" d="M12 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2zm0-9c2.5 0 4.5 2 4.5 4.5 0 1.8-1.1 3.4-2.7 4.1.6.4 1.1.9 1.4 1.6.7-1.6 2.3-2.7 4.1-2.7 2.5 0 4.5 2 4.5 4.5s-2 4.5-4.5 4.5c-1.8 0-3.4-1.1-4.1-2.7-.4.6-.9 1.1-1.6 1.4 1.6.7 2.7 2.3 2.7 4.1 0 2.5-2 4.5-4.5 4.5s-4.5-2-4.5-4.5c0-1.8 1.1-3.4 2.7-4.1-.6-.4-1.1-.9-1.4-1.6-.7 1.6-2.3 2.7-4.1 2.7C2 16.5 0 14.5 0 12s2-4.5 4.5-4.5c1.8 0 3.4 1.1 4.1 2.7.4-.6.9-1.1 1.6-1.4C8.6 8.1 7.5 6.5 7.5 4.5 7.5 2 9.5 0 12 0z"/></svg>`;
const LAMP_SVG = `<svg class="pill-svg" viewBox="0 0 24 24"><path fill="#f59e0b" d="M9 21h6v-1H9v1zm3-19a7 7 0 0 0-4 12.74V17a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1v-2.26A7 7 0 0 0 12 2z"/></svg>`;

// Chống chèn mã HTML: mọi chuỗi do người dùng nhập (tên cây, nhật ký) phải qua hàm này trước khi đưa vào innerHTML
function esc(s) {
  return String(s === null || s === undefined ? "" : s)
    .replaceAll("&", "&")
    .replaceAll("<", "<")
    .replaceAll(">", ">")
    .replaceAll("'", "'");
}
const num = (x, d = 1) => (x === null || x === undefined || x === '' || !Number.isFinite(Number(x)) ? '--' : Number(x).toFixed(d));

async function api(method, url, body) {
  const res = await fetch(API_URL + url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let data = null;
  try { data = await res.json(); } catch (e) { data = { success: false, message: 'Máy chủ trả về dữ liệu không đọc được (HTTP ' + res.status + ')' }; }
  return data;
}

function renderPlantVisual(iconOrDataUrl) {
  if (iconOrDataUrl && iconOrDataUrl.startsWith('data:image/')) {
    return `<img src="${esc(iconOrDataUrl)}" alt="Cây trồng">`;
  }
  return esc(iconOrDataUrl || '🌱');
}

// Nén ảnh tải từ máy tính về 96x96px để lưu gọn trong SQLite
function handlePlantImageUpload(fileInput, hiddenInputId, previewId) {
  const file = fileInput.files && fileInput.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = function (e) {
    const img = new Image();
    img.onload = function () {
      const canvas = document.createElement('canvas');
      canvas.width = 96;
      canvas.height = 96;
      canvas.getContext('2d').drawImage(img, 0, 0, 96, 96);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
      document.getElementById(hiddenInputId).value = dataUrl;
      document.getElementById(previewId).innerHTML = `<img src="${dataUrl}" alt="Cây trồng">`;
    };
    img.src = e.target.result;
  };
  reader.readAsDataURL(file);
}

// ------------------------------------------------------------------ Đồng bộ với máy chủ
async function syncGreenhouse() {
  try {
    const sys = await api('GET', '/status');
    if (!sys || !sys.zonesLive) throw new Error('Phản hồi /status không đúng');
    latestSys = sys;
    document.getElementById('connBanner').style.display = 'none';

    const badge = document.getElementById('sysMode');
    badge.innerText = 'Đang chạy: ' + ({ AUTO: 'TỰ ĐỘNG', MANUAL: 'THỦ CÔNG', MIXED: 'HỖN HỢP' }[sys.mode] || sys.mode);
    badge.className = 'badge ' + (sys.mode === 'AUTO' ? 'AUTO' : 'MANUAL');

    const fb = document.getElementById('faultBadge');
    if (sys.faultZones > 0) {
      fb.style.display = '';
      fb.innerText = `⚠ ${sys.faultZones} khu ở chế độ LỖI`;
    } else if (!sys.apiHealthy) {
      fb.style.display = '';
      fb.innerText = '⚠ API chập chờn';
    } else {
      fb.style.display = 'none';
    }
    const simBtn = document.getElementById('btnSimApi');
    simBtn.innerText = sys.simFault.all ? 'Tắt giả lập mất API' : 'Giả lập mất API';
    simBtn.className = sys.simFault.all ? 'btn-danger' : 'btn-neutral';

    const zones = Object.values(sys.zonesLive || {});
    latestZonesMap = {};
    zones.forEach((z) => { latestZonesMap[z.zone_id] = z; });

    // thanh tổng quan và thông báo khi trạng thái khu đổi
    const cnt = (st) => zones.filter((z) => z.state === st).length;
    document.getElementById('kpiZones').innerText = zones.length;
    document.getElementById('kpiAuto').innerText = cnt('TU_DONG');
    document.getElementById('kpiManual').innerText = cnt('THU_CONG');
    document.getElementById('kpiFault').innerText = cnt('LOI');
    const kApi = document.getElementById('kpiApi');
    kApi.innerText = sys.apiHealthy ? 'Ổn định' : 'Chập chờn';
    kApi.style.color = sys.apiHealthy ? '#166534' : '#991b1b';
    notifyStateChanges(zones);

    if (zones.length > 0) {
      if (!selectedZoneId || !latestZonesMap[selectedZoneId]) {
        selectedZoneId = zones[0].zone_id;
        formInitializedForZone = null;
      }
      document.getElementById('plantCount').innerText = zones.length;
      renderAllPlantsInOneHouse(zones);
      updateRightDetailPanel();
    }

    const [rows, logs] = await Promise.all([api('GET', '/telemetry?limit=25'), api('GET', '/logs?limit=40')]);
    if (Array.isArray(rows)) {
      document.getElementById('dbTableBody').innerHTML = rows.map((r) => `
        <tr>
          <td>${esc((r.created_at || '').split(' ')[1] || r.created_at)}</td>
          <td><strong>${esc(r.zone_name)}</strong></td>
          <td><span class="mini-state ${esc(r.state || 'TU_DONG')}">${STATE_LABEL[r.state] || 'Tự động'}</span></td>
          <td>${num(r.temperature_c)} °C</td>
          <td>${num(r.humidity_percent, 0)} %</td>
          <td><strong>${num(r.soil_moisture_percent)} %</strong></td>
          <td>${esc(r.light_lux)} lux</td>
          <td style="color:${r.pump_on ? '#1d4ed8' : '#64748b'}; font-weight:bold;">${r.pump_on ? 'BẬT' : 'TẮT'}</td>
          <td style="color:${r.fan_on ? '#15803d' : '#64748b'}; font-weight:bold;">${r.fan_on ? 'QUAY' : 'TẮT'}</td>
          <td style="color:${r.light_on ? '#b45309' : '#64748b'}; font-weight:bold;">${r.light_on ? 'SÁNG' : 'TẮT'}</td>
        </tr>`).join('');
    }
    if (Array.isArray(logs)) {
      const box = document.getElementById('logBox');
      const atBottom = box.scrollTop + box.clientHeight >= box.scrollHeight - 20;
      box.innerHTML = logs.map((l) => {
        const cls = ['LOI', 'AN_TOAN', 'API_ERR'].includes(l.level) ? 'log-bad' : (['PHUC_HOI', 'DONG_BO'].includes(l.level) ? 'log-good' : '');
        return `<div class="${cls}">[${esc((l.created_at || '').split(' ')[1] || l.created_at)}] [${esc(l.level)}] ${esc(l.message)}</div>`;
      }).join('');
      if (atBottom) box.scrollTop = box.scrollHeight;
    }
    if (Date.now() - lastStatsAt > 8000) loadStats();
  } catch (e) {
    console.error('Lỗi kết nối Backend:', e);
    const cb = document.getElementById('connBanner');
    cb.style.display = '';
    cb.innerText = 'Mất kết nối tới máy chủ (cổng 3000). Hãy kiểm tra cửa sổ chạy "npm start". Trang sẽ tự kết nối lại.';
  }
}

// ------------------------------------------------------------------ Các thẻ khu vực
function renderAllPlantsInOneHouse(zones) {
  let sumTemp = 0, sumHum = 0, sumLight = 0, count = 0;

  document.getElementById('plantsRow').innerHTML = zones.map((z) => {
    const s = z.sensor || {};
    const hasData = Boolean(s.has_data);
    const isPump = Boolean(s.pump_on);
    const isFan = Boolean(s.fan_on);
    const isLight = Boolean(s.light_on);
    const isNight = hasData && (Number(s.light_lux || 0) === 0 || z.scenario === 'night');
    const isSelected = z.zone_id === selectedZoneId;
    const isFault = z.state === 'LOI';

    if (hasData) {
      sumTemp += s.temperature_c;
      sumHum += s.humidity_percent || 0;
      sumLight += s.light_lux || 0;
      count++;
    }

    let cls = 'plant-slot';
    if (isSelected) cls += ' selected';
    if (isFault) cls += ' fault-slot';
    else if (isNight && !isLight) cls += ' night-slot';
    else if (isLight) cls += ' lit-slot';

    const pend = z.pending_off || {};
    const warn = (pend.pump || pend.fan)
      ? `<div class="pending-warn">⚠ Chưa xác nhận tắt được ${pend.pump ? 'bơm' : ''}${pend.pump && pend.fan ? ' và ' : ''}${pend.fan ? 'quạt' : ''}, đang thử lại</div>` : '';
    const stale = (hasData && z.sensor_age_s > 4) ? ` <small class="stale">(số liệu cũ ${z.sensor_age_s}s)</small>` : '';

    const metrics = hasData ? `
        <div class="metric-row"><span>Nhiệt độ:</span><strong>${num(s.temperature_c)} °C</strong></div>
        <div class="metric-row"><span>Độ ẩm không khí:</span><strong>${num(s.humidity_percent)} %</strong></div>
        <div class="metric-row"><span>Độ ẩm đất:</span><strong>${num(s.soil_moisture_percent)} %</strong></div>
        <div class="metric-row"><span>Ánh sáng:</span><strong>${esc(s.light_lux)} lux (${isLight ? 'Đèn sáng' : (isNight ? 'Ban đêm' : 'Ban ngày')})</strong></div>`
      : `<div class="metric-row"><span>Chưa có số liệu từ cảm biến</span></div>`;

    return `
      <div class="${cls}" onclick="selectPlant(${Number(z.zone_id)})">
        <div class="slot-header">
          <div class="slot-title" title="${esc(z.zone_name)}">${esc(z.zone_name)}</div>
          <span class="state-chip ${esc(z.state)}">${STATE_LABEL[z.state] || ''}</span>
          <div class="plant-badge-icon">${renderPlantVisual(z.plant_icon)}</div>
        </div>
        <div class="metrics-list">${metrics}${stale}</div>
        <div class="actuators-bar">
          <div class="act-pill ${isPump ? 'act-pump-on' : ''}">${DROP_SVG}<span>Tưới: ${isPump ? 'BẬT' : 'TẮT'}</span></div>
          <div class="act-pill ${isFan ? 'act-fan-on' : ''}">${FAN_SVG.replace('%SPIN%', isFan ? 'spinning' : '')}<span>${isFan ? 'QUAY' : 'TẮT'}</span></div>
          <div class="act-pill ${isLight ? 'act-light-on' : ''}">${LAMP_SVG}<span>${isLight ? 'SÁNG' : 'TẮT'}</span></div>
        </div>
        ${warn}
        <div class="fan-reason-txt">${isFault ? esc((z.fault && z.fault.code) || 'LỖI') + ': đã tắt bơm và quạt' : (isFan ? esc(s.fan_reason || 'Đang thông gió') : (s.schedule_active ? 'Đang trong giờ tưới theo lịch' : ''))}</div>
        <div class="select-footer">${isSelected ? 'Đang chọn cấu hình' : 'Nhấn để chỉnh ngưỡng'}</div>
      </div>`;
  }).join('');

  document.getElementById('avgTemp').innerText = count ? (sumTemp / count).toFixed(1) : '--';
  document.getElementById('avgHum').innerText = count ? (sumHum / count).toFixed(1) : '--';
  document.getElementById('avgLight').innerText = count ? Math.round(sumLight / count) : '--';
}

function selectPlant(zoneId) {
  selectedZoneId = zoneId;
  formInitializedForZone = null;
  renderAllPlantsInOneHouse(Object.values(latestZonesMap));
  updateRightDetailPanel();
  loadStats();
}

// ------------------------------------------------------------------ Bảng cấu hình bên phải
function updateRightDetailPanel() {
  const z = latestZonesMap[selectedZoneId];
  if (!z) return;
  const s = z.sensor || {};

  document.getElementById('selTitle').innerText = z.zone_name;
  document.getElementById('selDevice').innerText = z.device_code;
  document.getElementById('selSoil').innerText = s.has_data ? num(s.soil_moisture_percent) + ' %' : '--';
  document.getElementById('selHum').innerText = s.has_data ? num(s.humidity_percent) + ' %' : '--';
  document.getElementById('selTemp').innerText = s.has_data ? num(s.temperature_c) + ' °C' : '--';
  document.getElementById('selLight').innerText = s.has_data ? (s.light_lux || 0) + ' lux' : '--';
  document.getElementById('selSoilAvg').innerText = s.has_data ? num(s.soil_avg) + ' %' : '--';
  document.getElementById('selTempAvg').innerText = s.has_data ? num(s.temp_avg) + ' °C' : '--';
  document.getElementById('selHumAvg').innerText = s.has_data ? num(s.hum_avg) + ' %' : '--';

  document.getElementById('segAuto').className = z.manual ? '' : 'on';
  document.getElementById('segManual').className = z.manual ? 'on' : '';
  const st = document.getElementById('selState');
  st.innerText = STATE_LABEL[z.state] || '';
  st.className = 'badge ' + z.state;

  const fbox = document.getElementById('faultBox');
  if (z.fault) {
    const f = z.fault;
    fbox.style.display = '';
    fbox.innerHTML = `<b>⚠ CHẾ ĐỘ LỖI: ${esc(f.code)}</b><div>${esc(f.message)}</div>
      <div>Bơm và quạt đã bị tắt để an toàn, lệnh tay bị chặn.</div>
      ${f.auto_recover
        ? '<div>Khu sẽ tự thoát lỗi khi cảm biến đọc tốt liên tiếp trở lại.</div>'
        : '<button type="button" class="btn-danger" style="margin-top:6px;" onclick="ackFault()">Xác nhận đã xử lý lỗi</button>'}`;
  } else {
    fbox.style.display = 'none';
  }

  const simZ = document.getElementById('btnSimZone');
  const on = (latestSys.simFault.zones || []).includes(Number(selectedZoneId));
  simZ.innerText = on ? 'Tắt giả lập mất cảm biến khu này' : 'Giả lập mất cảm biến khu này';
  simZ.className = on ? 'btn-danger' : 'btn-neutral';

  if (formInitializedForZone !== selectedZoneId) {
    document.getElementById('cfgName').value = z.zone_name;
    const iconVal = z.plant_icon || '🌱';
    document.getElementById('cfgIconData').value = iconVal;
    document.getElementById('cfgImgPreview').innerHTML = renderPlantVisual(iconVal);
    document.getElementById('cfgImgFile').value = '';
    document.getElementById('cfgScenario').value = z.scenario;
    document.getElementById('cfgDevice').value = z.device_code;
    document.getElementById('cfgPumpOn').value = z.pump_on_soil;
    document.getElementById('cfgPumpOff').value = z.pump_off_soil;
    document.getElementById('cfgFanOnTemp').value = z.fan_on_temp;
    document.getElementById('cfgFanOffTemp').value = z.fan_off_temp;
    document.getElementById('cfgFanOnHum').value = z.fan_on_hum;
    document.getElementById('cfgFanOffHum').value = z.fan_off_hum;
    document.getElementById('cfgLightEnable').checked = Boolean(z.light_auto_enable);
    document.getElementById('cfgLightOn').value = z.light_on_lux;
    document.getElementById('cfgLightOff').value = z.light_off_lux;
    document.getElementById('cfgMinSwitch').value = z.min_switch_s;
    document.getElementById('cfgPumpMax').value = z.pump_max_run_s;
    formInitializedForZone = selectedZoneId;
  }
  if (schedLoadedFor !== selectedZoneId) loadSchedules();
}

async function saveSelectedZone() {
  const val = (id) => document.getElementById(id).value;
  const payload = {
    zone_id: selectedZoneId,
    zone_name: val('cfgName').trim(),
    plant_icon: val('cfgIconData') || '🌱',
    scenario: val('cfgScenario'),
    device_code: val('cfgDevice').trim(),
    pump_on_soil: val('cfgPumpOn'),
    pump_off_soil: val('cfgPumpOff'),
    fan_on_temp: val('cfgFanOnTemp'),
    fan_off_temp: val('cfgFanOffTemp'),
    fan_on_hum: val('cfgFanOnHum'),
    fan_off_hum: val('cfgFanOffHum'),
    light_auto_enable: document.getElementById('cfgLightEnable').checked,
    light_on_lux: val('cfgLightOn'),
    light_off_lux: val('cfgLightOff'),
    min_switch_s: val('cfgMinSwitch'),
    pump_max_run_s: val('cfgPumpMax')
  };
  const data = await api('POST', '/zone-config', payload);
  if (!data.success) alert(data.message);
  else {
    formInitializedForZone = null;
    syncGreenhouse();
  }
}

// ------------------------------------------------------------------ Lịch tưới
async function loadSchedules() {
  const id = selectedZoneId;
  schedLoadedFor = id;
  const list = await api('GET', `/zones/${id}/schedules`);
  const box = document.getElementById('schedList');
  if (!Array.isArray(list) || !list.length) {
    box.innerHTML = '<div class="hint-text" style="margin:0;">Chưa có lịch tưới nào. Khi chưa có lịch, bơm chỉ chạy theo ngưỡng độ ẩm đất.</div>';
    return;
  }
  box.innerHTML = list.map((s) => {
    const days = s.days.split('').map((c, i) => (c === '1' ? DAY_LABEL[i] : '')).filter(Boolean).join(' ');
    return `<div class="sched-row ${s.enabled ? '' : 'sched-off'}">
      <span><b>${esc(s.start_time)}</b> • ${Number(s.duration_min)} phút<br><small>${s.days === '1111111' ? 'Hằng ngày' : esc(days)}</small></span>
      <span>
        <button type="button" class="btn-neutral" onclick="toggleSchedule(${Number(s.schedule_id)})">${s.enabled ? 'Tắt' : 'Bật'}</button>
        <button type="button" class="btn-danger" onclick="deleteSchedule(${Number(s.schedule_id)})">Xóa</button>
      </span></div>`;
  }).join('');
}

async function addSchedule() {
  const days = DAY_LABEL.map((_, i) => (document.getElementById('schDay' + i).checked ? '1' : '0')).join('');
  const data = await api('POST', `/zones/${selectedZoneId}/schedules`, {
    start_time: document.getElementById('schTime').value,
    duration_min: document.getElementById('schDur').value,
    days
  });
  if (!data.success) return alert(data.message);
  loadSchedules();
}
async function toggleSchedule(id) { await api('POST', `/schedules/${id}/toggle`); loadSchedules(); }
async function deleteSchedule(id) {
  if (!confirm('Xóa lịch tưới này?')) return;
  await api('DELETE', `/schedules/${id}`);
  loadSchedules();
}

// ------------------------------------------------------------------ Thêm/xóa/điều khiển
function openAddModal() {
  const nextNum = Object.keys(latestZonesMap).length + 1;
  document.getElementById('newPlantName').value = `Khu ${nextNum}: Ngô Ngọt`;
  document.getElementById('newIconData').value = '🌽';
  document.getElementById('newImgPreview').innerHTML = '🌽';
  document.getElementById('newImgFile').value = '';
  document.getElementById('addModal').classList.add('open');
}
function closeAddModal() { document.getElementById('addModal').classList.remove('open'); }

async function submitNewPlant() {
  try {
    const val = (id) => document.getElementById(id).value;
    const fanOnT = parseFloat(val('newFanOnTemp'));
    const fanOnH = parseFloat(val('newFanOnHum'));
    const data = await api('POST', '/zones', {
      zone_name: val('newPlantName'),
      plant_icon: val('newIconData') || '🌽',
      scenario: val('newPlantScenario'),
      pump_on_soil: val('newPumpOn'),
      pump_off_soil: val('newPumpOff'),
      fan_on_temp: fanOnT,
      fan_off_temp: fanOnT - 4,
      fan_on_hum: fanOnH,
      fan_off_hum: fanOnH - 10,
      light_auto_enable: document.getElementById('newLightEnable').checked,
      light_on_lux: 100,
      light_off_lux: 500
    });
    if (!data.success) return alert(data.message);
    closeAddModal();
    selectedZoneId = data.zone_id;
    formInitializedForZone = null;
    schedLoadedFor = null;
    await syncGreenhouse();
  } catch (err) {
    alert('Không kết nối được tới máy chủ Backend (cổng 3000): ' + err.message);
  }
}

async function deleteSelectedZone() {
  const z = latestZonesMap[selectedZoneId];
  if (!z) return;
  if (!confirm(`Bạn có chắc muốn xóa "${z.zone_name}" khỏi nhà kính?`)) return;
  const data = await api('DELETE', `/zones/${selectedZoneId}`);
  if (!data.success) alert(data.message);
  else {
    selectedZoneId = null;
    formInitializedForZone = null;
    schedLoadedFor = null;
    syncGreenhouse();
  }
}

async function manualSelected(actuator) {
  const z = latestZonesMap[selectedZoneId];
  if (!z) return;
  const cur = Boolean((z.sensor || {})[actuator + '_on']);
  const data = await api('POST', '/control', { zone_id: selectedZoneId, actuator, on: !cur });
  if (!data.success) alert(data.message);
  else syncGreenhouse();
}

async function changeMode(mode) {
  await api('POST', '/mode', { mode });
  syncGreenhouse();
}

async function setZoneMode(mode) {
  const data = await api('POST', '/mode', { mode, zone_id: selectedZoneId });
  if (!data.success) alert(data.message);
  syncGreenhouse();
}

// ------------------------------------------------------------------ Thông báo nổi khi khu vào/thoát chế độ LỖI
function toast(text, kind) {
  const box = document.getElementById('toasts');
  const el = document.createElement('div');
  el.className = 'toast ' + (kind || '');
  el.textContent = text;
  box.appendChild(el);
  setTimeout(() => el.remove(), 6000);
}

function notifyStateChanges(zones) {
  const now = {};
  zones.forEach((z) => { now[z.zone_id] = z.state; });
  if (prevStates) {
    zones.forEach((z) => {
      const before = prevStates[z.zone_id];
      if (before === undefined || before === z.state) return;
      if (z.state === 'LOI') toast(`${z.zone_name}: vào chế độ LỖI (${(z.fault && z.fault.code) || ''}). Đã tắt bơm và quạt.`, 'bad');
      else if (before === 'LOI') toast(`${z.zone_name}: đã hết lỗi, chạy bình thường.`, 'good');
    });
  }
  prevStates = now;
}

// ------------------------------------------------------------------ Thống kê trong ngày
function fmtMin(m) {
  m = Number(m) || 0;
  return m < 1 ? Math.round(m * 60) + ' giây' : m.toFixed(1) + ' phút';
}

async function loadStats() {
  lastStatsAt = Date.now();
  const z = latestZonesMap[selectedZoneId];
  if (!z) return;
  const d = await api('GET', `/stats?zone_id=${selectedZoneId}`);
  if (!d || d.success === false) return;
  document.getElementById('statTitle').innerText = z.zone_name;
  const range = (a, b, u) => (a === null || b === null ? '--' : `${Number(a).toFixed(1)} đến ${Number(b).toFixed(1)} ${u}`);
  const tiles = [
    ['Số lần bơm chạy', d.pump_runs, false],
    ['Tổng thời gian bơm chạy', fmtMin(d.pump_minutes), false],
    ['Số lần quạt chạy', d.fan_runs, false],
    ['Tổng thời gian quạt chạy', fmtMin(d.fan_minutes), false],
    ['Đèn sáng', fmtMin(d.light_minutes), false],
    ['Số lần vào chế độ LỖI', d.fault_count, d.fault_count > 0],
    ['Tổng thời gian LỖI', fmtMin(d.fault_minutes), d.fault_minutes > 0],
    ['Độ ẩm đất (thấp đến cao)', range(d.soil_min, d.soil_max, '%'), false],
    ['Nhiệt độ (thấp đến cao)', range(d.temp_min, d.temp_max, '°C'), false],
    ['Số mẫu đã ghi', d.samples, false]
  ];
  document.getElementById('statsGrid').innerHTML = tiles.map(([l, v, bad]) => `<div class="stat ${bad ? 'bad' : ''}"><b>${esc(v)}</b><span>${esc(l)}</span></div>`).join('');
}

async function ackFault() {
  const data = await api('POST', `/zones/${selectedZoneId}/ack`);
  if (!data.success) alert(data.message);
  syncGreenhouse();
}

async function toggleSimApi() {
  await api('POST', '/debug/fault', { on: !latestSys.simFault.all, scope: 'all' });
  syncGreenhouse();
}
async function toggleSimZone() {
  const on = (latestSys.simFault.zones || []).includes(Number(selectedZoneId));
  await api('POST', '/debug/fault', { on: !on, scope: 'zone', zone_id: selectedZoneId });
  syncGreenhouse();
}

async function clearHistory() {
  if (!confirm('Xóa toàn bộ lịch sử SQL?')) return;
  await api('DELETE', '/telemetry');
  syncGreenhouse();
}

function exportCSV() { window.open(API_URL + '/telemetry/export', '_blank'); }

syncGreenhouse();
setInterval(syncGreenhouse, 2200);