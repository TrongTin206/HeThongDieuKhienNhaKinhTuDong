-- Script SQLite, khớp với CSDL mà chương trình tự tạo khi chạy (database/db.js).
-- Không cần chạy tay: server tự tạo bảng và tự thêm cột mới nếu thiếu. File này để đọc và đưa vào báo cáo.

CREATE TABLE IF NOT EXISTS zones (
  zone_id           INTEGER PRIMARY KEY AUTOINCREMENT,
  zone_name         TEXT    NOT NULL,
  plant_icon        TEXT    NOT NULL DEFAULT '🌱',
  device_code       TEXT    NOT NULL,                 -- tên thiết bị trên API của thầy: khu 1 = MSSV (đúng ví dụ của thầy), các khu khác MSSV_cayN
  scenario          TEXT    NOT NULL DEFAULT 'normal',-- normal | dry | hot | night
  pump_on_soil      REAL    NOT NULL DEFAULT 40,      -- bật bơm khi ẩm đất <=
  pump_off_soil     REAL    NOT NULL DEFAULT 65,      -- tắt bơm khi ẩm đất >=   (histeresis)
  fan_on_temp       REAL    NOT NULL DEFAULT 32,
  fan_off_temp      REAL    NOT NULL DEFAULT 28,
  fan_on_hum        REAL    NOT NULL DEFAULT 80,
  fan_off_hum       REAL    NOT NULL DEFAULT 70,
  light_auto_enable INTEGER NOT NULL DEFAULT 1,
  light_on_lux      REAL    NOT NULL DEFAULT 100,
  light_off_lux     REAL    NOT NULL DEFAULT 500,
  min_switch_s      INTEGER NOT NULL DEFAULT 30,      -- chống bật/tắt liên tục
  pump_max_run_s    INTEGER NOT NULL DEFAULT 600      -- bơm chạy quá lâu thì vào chế độ LỖI
);

CREATE TABLE IF NOT EXISTS schedules (
  schedule_id  INTEGER PRIMARY KEY AUTOINCREMENT,
  zone_id      INTEGER NOT NULL,
  start_time   TEXT    NOT NULL,                      -- 'HH:MM'
  duration_min INTEGER NOT NULL,
  days         TEXT    NOT NULL DEFAULT '1111111',    -- 7 ký tự: thứ 2 đến Chủ nhật
  enabled      INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY (zone_id) REFERENCES zones(zone_id)
);

CREATE TABLE IF NOT EXISTS telemetry_logs (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  zone_id               INTEGER NOT NULL,
  zone_name             TEXT    NOT NULL,
  device_code           TEXT    NOT NULL,
  scenario              TEXT    NOT NULL,
  mode                  TEXT    NOT NULL DEFAULT 'AUTO',
  temperature_c         REAL,
  humidity_percent      REAL,
  soil_moisture_percent REAL,
  light_lux             REAL,
  pump_on               INTEGER NOT NULL DEFAULT 0,
  fan_on                INTEGER NOT NULL DEFAULT 0,
  light_on              INTEGER NOT NULL DEFAULT 0,
  soil_avg              REAL,                         -- giá trị sau trung bình trượt
  temp_avg              REAL,
  hum_avg               REAL,
  state                 TEXT DEFAULT 'TU_DONG',       -- TU_DONG | THU_CONG | LOI
  created_at            TEXT DEFAULT (datetime('now', 'localtime'))
);

CREATE TABLE IF NOT EXISTS event_logs (
  event_id   INTEGER PRIMARY KEY AUTOINCREMENT,
  level      TEXT NOT NULL,
  message    TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now', 'localtime'))
);

CREATE INDEX IF NOT EXISTS idx_telemetry_zone_id ON telemetry_logs (zone_id, id);
CREATE INDEX IF NOT EXISTS idx_schedules_zone    ON schedules (zone_id);
