'use strict';
/**
 * mock_sim.js - API giả mô phỏng dịch vụ nhà kính của thầy (cùng đường dẫn, cùng JSON).
 * Dùng để chạy thử khi không có mạng hoặc để cố ý gây lỗi.
 *   node test/mock_sim.js            (cổng 4010)
 * Điều khiển lỗi: POST /__mock/mode  { "mode": "ok" | "error500" | "hang" | "badjson" | "nulls" | "range" | "rate429" }
 *                 (đặt cho tất cả thiết bị, hoặc kèm "device" để chỉ áp dụng cho 1 thiết bị)
 *                 GET  /__mock/state   xem trạng thái bơm/quạt của các thiết bị
 */
const express = require('express');
const app = express();
app.use(express.json());

const devices = {};
let globalMode = 'ok';
const deviceMode = {};
const calls = { sensors: 0, pump: 0, fan: 0 };

function dev(name) {
  if (!devices[name]) devices[name] = { pump: false, fan: false, soil: 50, temp: 27, tick: 0 };
  return devices[name];
}
const SCEN = {
  normal: { soil: 55, temp: 26, hum: 60, lux: 20000 },
  dry: { soil: 30, temp: 27, hum: 55, lux: 18000 },
  hot: { soil: 55, temp: 36, hum: 70, lux: 30000 },
  night: { soil: 50, temp: 22, hum: 85, lux: 0 }
};

app.get('/v1/greenhouse/sensors', async (req, res) => {
  calls.sensors++;
  const name = req.query.device || 'demo';
  const mode = deviceMode[name] || globalMode;
  if (mode === 'error500') return res.status(500).json({ error: 'boom' });
  if (mode === 'rate429') return res.status(429).set('Retry-After', '1').json({ error: 'too many requests' });
  if (mode === 'hang') return; // không trả lời
  if (mode === 'badjson') return res.type('text/plain').send('<html>not json</html>');
  const d = dev(name);
  const s = SCEN[req.query.scenario] || SCEN.normal;
  d.tick++;
  const noise = () => (Math.random() - 0.5) * 1.2;
  let soil = s.soil + noise(), temp = s.temp + noise();
  if (mode === 'nulls') return res.json({ device: name, temperature_c: null, humidity_percent: s.hum, soil_moisture_percent: null, light_lux: s.lux, pump_on: d.pump, fan_on: d.fan });
  if (mode === 'range') soil = 480;
  res.json({
    device: name, time: new Date().toISOString(), scenario: req.query.scenario || 'normal',
    temperature_c: +temp.toFixed(1), humidity_percent: +(s.hum + noise()).toFixed(1),
    soil_moisture_percent: +soil.toFixed(1), light_lux: s.lux, pump_on: d.pump, fan_on: d.fan
  });
});

app.post('/v1/greenhouse/actuators/:act', (req, res) => {
  const name = req.query.device || 'demo';
  const mode = deviceMode[name] || globalMode;
  const act = req.params.act;
  if (act !== 'pump' && act !== 'fan') return res.status(404).json({ error: 'unknown' });
  calls[act]++;
  if (mode === 'error500') return res.status(500).json({ error: 'boom' });
  if (mode === 'rate429') return res.status(429).set('Retry-After', '1').json({ error: 'too many requests' });
  if (mode === 'hang') return;
  dev(name)[act] = Boolean(req.body && req.body.on);
  res.json({ device: name, actuator: act, on: dev(name)[act], time: new Date().toISOString() });
});

app.post('/__mock/mode', (req, res) => {
  const { mode, device } = req.body || {};
  if (device) { if (mode === 'ok') delete deviceMode[device]; else deviceMode[device] = mode; }
  else { globalMode = mode || 'ok'; if (globalMode === 'ok') for (const k of Object.keys(deviceMode)) delete deviceMode[k]; }
  res.json({ globalMode, deviceMode });
});
app.get('/__mock/state', (req, res) => res.json({ globalMode, deviceMode, devices, calls }));

const PORT = Number(process.env.MOCK_PORT) || 4010;
if (require.main === module) app.listen(PORT, () => console.log('Mock sim API tai http://localhost:' + PORT));
module.exports = { app };
