IF DB_ID(N'NhaKinhThongMinh') IS NULL CREATE DATABASE NhaKinhThongMinh;
GO
USE NhaKinhThongMinh;
GO

CREATE TABLE zones (
  zone_id           INT IDENTITY(1,1) PRIMARY KEY,
  zone_name         NVARCHAR(60)  NOT NULL,
  plant_icon        NVARCHAR(MAX) NOT NULL DEFAULT N'🌱',
  device_code       VARCHAR(50)   NOT NULL,
  scenario          VARCHAR(10)   NOT NULL DEFAULT 'normal' CHECK (scenario IN ('normal','dry','hot','night')),
  pump_on_soil      FLOAT NOT NULL DEFAULT 40,
  pump_off_soil     FLOAT NOT NULL DEFAULT 65,
  fan_on_temp       FLOAT NOT NULL DEFAULT 32,
  fan_off_temp      FLOAT NOT NULL DEFAULT 28,
  fan_on_hum        FLOAT NOT NULL DEFAULT 80,
  fan_off_hum       FLOAT NOT NULL DEFAULT 70,
  light_auto_enable BIT   NOT NULL DEFAULT 1,
  light_on_lux      FLOAT NOT NULL DEFAULT 100,
  light_off_lux     FLOAT NOT NULL DEFAULT 500,
  min_switch_s      INT   NOT NULL DEFAULT 30,
  pump_max_run_s    INT   NOT NULL DEFAULT 600,
  CONSTRAINT CK_hysteresis CHECK (pump_on_soil < pump_off_soil AND fan_off_temp < fan_on_temp
                                  AND fan_off_hum < fan_on_hum AND light_on_lux < light_off_lux)
);

CREATE TABLE schedules (
  schedule_id  INT IDENTITY(1,1) PRIMARY KEY,
  zone_id      INT NOT NULL REFERENCES zones(zone_id) ON DELETE CASCADE,
  start_time   CHAR(5)  NOT NULL,
  duration_min INT      NOT NULL CHECK (duration_min BETWEEN 1 AND 240),
  days         CHAR(7)  NOT NULL DEFAULT '1111111',
  enabled      BIT      NOT NULL DEFAULT 1
);

CREATE TABLE telemetry_logs (
  id                    BIGINT IDENTITY(1,1) PRIMARY KEY,
  zone_id               INT NOT NULL REFERENCES zones(zone_id) ON DELETE CASCADE,
  zone_name             NVARCHAR(60) NOT NULL,
  device_code           VARCHAR(50)  NOT NULL,
  scenario              VARCHAR(10)  NOT NULL,
  mode                  VARCHAR(10)  NOT NULL DEFAULT 'AUTO',
  temperature_c         FLOAT, humidity_percent FLOAT, soil_moisture_percent FLOAT, light_lux FLOAT,
  pump_on BIT NOT NULL DEFAULT 0, fan_on BIT NOT NULL DEFAULT 0, light_on BIT NOT NULL DEFAULT 0,
  soil_avg FLOAT, temp_avg FLOAT, hum_avg FLOAT,
  state                 VARCHAR(10) DEFAULT 'TU_DONG',
  created_at            DATETIME2 NOT NULL DEFAULT SYSDATETIME()
);
CREATE INDEX idx_telemetry_zone_id ON telemetry_logs (zone_id, id);

CREATE TABLE event_logs (
  event_id   BIGINT IDENTITY(1,1) PRIMARY KEY,
  level      VARCHAR(20)   NOT NULL,
  message    NVARCHAR(500) NOT NULL,
  created_at DATETIME2     NOT NULL DEFAULT SYSDATETIME()
);
GO
