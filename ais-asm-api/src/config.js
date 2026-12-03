// station_config.json handling (same keys as the Python version, plus abm_format / auto_connect).
import fs from "node:fs";
import { ApiError } from "./errors.js";
import { isValidMmsi } from "./ais/nmea.js";

export const DEFAULT_CONFIG = {
  r60_ip: "192.168.73.73",
  r60_port: 8030,
  local_mmsi: "419000111",
  enable_transmission: false,
  ais_channel: "A",
  fragment_size: 48,
  abm_format: "iec",
  auto_connect: true,
};

const validators = {
  r60_ip: (v) => typeof v === "string" && v.trim() !== "",
  r60_port: (v) => Number.isInteger(v) && v >= 1 && v <= 65535,
  local_mmsi: (v) => isValidMmsi(v),
  enable_transmission: (v) => typeof v === "boolean",
  ais_channel: (v) => ["A", "B", "AB"].includes(v),
  fragment_size: (v) => Number.isInteger(v) && v >= 10 && v <= 52,
  abm_format: (v) => ["iec", "legacy"].includes(v),
  auto_connect: (v) => typeof v === "boolean",
};

export class ConfigStore {
  constructor(file) {
    this.file = file;
    this.data = this._load();
  }

  _load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      return { ...DEFAULT_CONFIG, ...raw };
    } catch {
      const cfg = { ...DEFAULT_CONFIG };
      this._write(cfg);
      return cfg;
    }
  }

  _write(cfg) {
    try {
      fs.writeFileSync(this.file, JSON.stringify(cfg, null, 4));
    } catch (err) {
      console.warn(`Warning: failed to save config: ${err.message}`);
    }
  }

  get() {
    return { ...this.data };
  }

  /** Validate and apply a partial update, then persist it. */
  update(patch) {
    const next = { ...this.data };
    for (const [key, value] of Object.entries(patch)) {
      if (!(key in validators)) throw new ApiError(400, "UNKNOWN_SETTING", `Unknown setting "${key}".`);
      if (!validators[key](value)) throw new ApiError(400, "INVALID_SETTING", `Invalid value for "${key}".`);
      next[key] = key === "local_mmsi" ? String(value).trim() : value;
    }
    this.data = next;
    this._write(next);
    return this.get();
  }
}
