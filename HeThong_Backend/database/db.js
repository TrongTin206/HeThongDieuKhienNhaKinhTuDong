const fs = require('fs');
const path = require('path');
const initSqlJs = require('sql.js');

// Có thể đổi đường dẫn file CSDL bằng biến môi trường DB_FILE (dùng khi chạy test)
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'Nhakinhthongminh.sqlite');
const MAX_TELEMETRY_ROWS = Number(process.env.MAX_TELEMETRY_ROWS) || 20000;

let db = null;
let dirty = false;

/**
 * sql.js giữ CSDL trong bộ nhớ, nên phải xuất ra file để lưu lại.
 * Trước đây mỗi lần ghi 1 dòng là xuất cả file (mỗi 2,5 giây x số khu).
 * Giờ chỉ đánh dấu "bẩn" và ghi file tối đa vài giây một lần (xem flushIfDirty trong server.js).
 */
function saveToDisk() {
  dirty = true;
}

function flushIfDirty() {
  if (!db || !dirty) return;
  try {
    fs.writeFileSync(DB_FILE, Buffer.from(db.export()));
    dirty = false;
  } catch (e) {
    console.error('[SQL DB] Loi ghi file:', e.message);
  }
}

/** Chạy SELECT có tham số, trả về mảng object. */
function query(sql, params = []) {
  const stmt = db.prepare(sql);
  try {
    stmt.bind(params);
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    return rows;
  } finally {
    stmt.free();
  }
}

/** Chạy INSERT/UPDATE/DELETE có tham số. */
function run(sql, params = []) {
  db.run(sql, params);
  dirty = true;
}

function ensureColumn(table, column, ddl) {
  const cols = query(`PRAGMA table_info(${table})`).map((c) => c.name);
  if (!cols.includes(column)) {
    db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    console.log(`[SQL DB] Da them cot ${table}.${column}`);
  }
}

async function initSQLDatabase() {
  const SQL = await initSqlJs();
  if (fs.existsSync(DB_FILE)) {
    db = new SQL.Database(fs.readFileSync(DB_FILE));
  } else {
    db = new SQL.Database();
  }

  db.run(`
    CREATE TABLE IF NOT EXISTS zones (
      zone_id INTEGER PRIMARY KEY AUTOINCREMENT,
      zone_name TEXT NOT NULL,
      plant_icon TEXT NOT NULL DEFAULT '🌱',
      device_code TEXT NOT NULL,
      scenario TEXT NOT NULL DEFAULT 'normal',
      pump_on_soil REAL NOT NULL DEFAULT 40.0,
      pump_off_soil REAL NOT NULL DEFAULT 65.0,
      fan_on_temp REAL NOT NULL DEFAULT 32.0,
      fan_off_temp REAL NOT NULL DEFAULT 28.0,
      fan_on_hum REAL NOT NULL DEFAULT 80.0,
      fan_off_hum REAL NOT NULL DEFAULT 70.0,
      light_auto_enable INTEGER NOT NULL DEFAULT 1,
      light_on_lux REAL NOT NULL DEFAULT 100.0,
      light_off_lux REAL NOT NULL DEFAULT 500.0
    );
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS telemetry_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      zone_id INTEGER NOT NULL,
      zone_name TEXT NOT NULL,
      device_code TEXT NOT NULL,
      scenario TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'AUTO',
      temperature_c REAL,
      humidity_percent REAL,
      soil_moisture_percent REAL,
      light_lux REAL,
      pump_on INTEGER NOT NULL DEFAULT 0,
      fan_on INTEGER NOT NULL DEFAULT 0,
      light_on INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    );
  `);

  db.run(`
    CREATE TABLE IF NOT EXISTS event_logs (
      event_id INTEGER PRIMARY KEY AUTOINCREMENT,
      level TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    );
  `);

  // Bảng mới: lịch tưới. days gồm 7 ký tự (thứ 2 đến Chủ nhật), '1' là có tưới
  db.run(`
    CREATE TABLE IF NOT EXISTS schedules (
      schedule_id INTEGER PRIMARY KEY AUTOINCREMENT,
      zone_id INTEGER NOT NULL,
      start_time TEXT NOT NULL,
      duration_min INTEGER NOT NULL,
      days TEXT NOT NULL DEFAULT '1111111',
      enabled INTEGER NOT NULL DEFAULT 1,
      FOREIGN KEY (zone_id) REFERENCES zones(zone_id)
    );
  `);

  // Nâng cấp CSDL cũ: thêm cột mới nếu chưa có (không mất dữ liệu đã lưu)
  ensureColumn('zones', 'min_switch_s', 'INTEGER NOT NULL DEFAULT 30');
  ensureColumn('zones', 'pump_max_run_s', 'INTEGER NOT NULL DEFAULT 600');
  ensureColumn('telemetry_logs', 'soil_avg', 'REAL');
  ensureColumn('telemetry_logs', 'temp_avg', 'REAL');
  ensureColumn('telemetry_logs', 'hum_avg', 'REAL');
  ensureColumn('telemetry_logs', 'state', "TEXT DEFAULT 'TU_DONG'");

  // Chỉ mục giúp lấy lịch sử theo khu vực nhanh
  db.run(`CREATE INDEX IF NOT EXISTS idx_telemetry_zone_id ON telemetry_logs (zone_id, id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_schedules_zone ON schedules (zone_id)`);

  const count = query(`SELECT COUNT(*) AS c FROM zones`)[0].c;
  if (count === 0) {
    db.run(`INSERT INTO zones (zone_id, zone_name, plant_icon, device_code, scenario, pump_on_soil, pump_off_soil, fan_on_temp, fan_off_temp, fan_on_hum, fan_off_hum, light_auto_enable, light_on_lux, light_off_lux) VALUES
      (1, 'Khu 1: Rau Xà Lách', '🥬', '66133883', 'normal', 40.0, 65.0, 32.0, 28.0, 80.0, 70.0, 1, 100.0, 500.0),
      (2, 'Khu 2: Dưa Lưới',    '🍈', '66133883_cay2', 'dry',    40.0, 65.0, 32.0, 28.0, 80.0, 70.0, 1, 100.0, 500.0),
      (3, 'Khu 3: Hoa Lan',     '🌺', '66133883_cay3', 'night',  35.0, 60.0, 31.0, 27.0, 75.0, 65.0, 1, 100.0, 500.0),
      (4, 'Khu 4: Ngô',         '🌽', '66133883_cay4', 'night',  45.0, 70.0, 32.0, 28.0, 80.0, 70.0, 0, 100.0, 500.0);`);
  }

  dirty = true;
  flushIfDirty();
  console.log('[SQL DB] Da khoi tao CSDL:', path.basename(DB_FILE));
}

/** Giữ bảng telemetry_logs không phình vô hạn: chỉ giữ MAX_TELEMETRY_ROWS dòng mới nhất. */
function pruneTelemetry() {
  if (!db) return;
  const max = query(`SELECT MAX(id) AS m FROM telemetry_logs`)[0].m;
  if (max && max > MAX_TELEMETRY_ROWS) {
    run(`DELETE FROM telemetry_logs WHERE id <= ?`, [max - MAX_TELEMETRY_ROWS]);
  }
}

function getDB() {
  return db;
}

module.exports = { initSQLDatabase, getDB, saveToDisk, flushIfDirty, query, run, pruneTelemetry, DB_FILE };
