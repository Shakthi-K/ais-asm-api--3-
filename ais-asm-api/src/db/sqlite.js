// SQLite file storage (same idea as the Python version's database/ais_database.db).
// Uses Node's built-in node:sqlite, so nothing extra has to be installed (Node 22.13+ / 24).
import fs from "node:fs";
import path from "node:path";
import { storedJson } from "./shared.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS vessels (
    mmsi          TEXT PRIMARY KEY,
    vessel_name   TEXT,
    first_seen    TEXT NOT NULL,
    last_seen     TEXT NOT NULL,
    message_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS ais_messages (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    mmsi             TEXT,
    direction        TEXT NOT NULL DEFAULT 'RX',   -- RX | TX | DRYRUN
    message_type     INTEGER,
    formatter        TEXT,
    destination_mmsi TEXT,
    dac              INTEGER,
    fi               INTEGER,
    decoded_data     TEXT,
    asm_data         TEXT,
    received_time    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS IX_ais_messages_mmsi ON ais_messages (mmsi, id DESC);
CREATE INDEX IF NOT EXISTS IX_ais_messages_dest ON ais_messages (destination_mmsi, id DESC);
`;

const iso = () => new Date().toISOString();

export class SqliteDatabase {
  constructor({ file = "database/ais_database.db" } = {}) {
    this.file = file;
    this.db = null;
  }

  async init() {
    const dir = path.dirname(this.file);
    if (dir && dir !== ".") fs.mkdirSync(dir, { recursive: true });
    // Loaded only when this driver is used, so other drivers still work on older Node versions.
    const { DatabaseSync } = await import("node:sqlite").catch(() => {
      throw new Error("DB_DRIVER=sqlite needs Node.js 22.13 or newer (node:sqlite is not available in this Node version).");
    });
    this.db = new DatabaseSync(this.file);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
    this._upsertVessel = this.db.prepare(`
      INSERT INTO vessels (mmsi, vessel_name, first_seen, last_seen, message_count)
      VALUES (@mmsi, @name, @now, @now, 0)
      ON CONFLICT(mmsi) DO UPDATE SET
        last_seen = excluded.last_seen,
        vessel_name = COALESCE(excluded.vessel_name, vessels.vessel_name)`);
    this._insertMessage = this.db.prepare(`
      INSERT INTO ais_messages
        (mmsi, direction, message_type, formatter, destination_mmsi, dac, fi, decoded_data, asm_data, received_time)
      VALUES (@mmsi, @direction, @type, @formatter, @dest, @dac, @fi, @decoded, @asm, @now)`);
  }

  async storeVessel(mmsi, name = null) {
    this._upsertVessel.run({ mmsi: String(mmsi), name: name || null, now: iso() });
  }

  _insert(v) {
    const r = this._insertMessage.run({
      mmsi: v.mmsi == null ? null : String(v.mmsi),
      direction: v.direction,
      type: v.type ?? null,
      formatter: v.formatter ?? null,
      dest: v.dest == null ? null : String(v.dest),
      dac: v.dac ?? null,
      fi: v.fi ?? null,
      decoded: v.decoded ?? null,
      asm: v.asm == null ? null : String(v.asm),
      now: v.now,
    });
    return Number(r.lastInsertRowid);
  }

  async storeAisMessage(decoded) {
    const mmsi = String(decoded.source_mmsi);
    const now = iso();
    this.db.exec("BEGIN");
    try {
      this._upsertVessel.run({ mmsi, name: decoded.vessel_name || null, now });
      this._insert({
        mmsi, direction: "RX", type: decoded.message_type, formatter: decoded.formatter,
        dest: decoded.destination_mmsi, dac: decoded.dac, fi: decoded.fi,
        decoded: storedJson(decoded), asm: decoded.asm_text || decoded.text || null, now,
      });
      this.db.prepare("UPDATE vessels SET message_count = message_count + 1, last_seen = ? WHERE mmsi = ?").run(now, mmsi);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  async storeSentMessage(m) {
    const id = this._insert({
      mmsi: m.sourceMmsi, direction: m.direction, type: m.type, formatter: m.formatter,
      dest: m.destinationMmsi, dac: m.dac, fi: m.fi,
      decoded: JSON.stringify({
        direction: m.direction, message_type: m.type, formatter: m.formatter,
        source_mmsi: m.sourceMmsi, destination_mmsi: m.destinationMmsi ?? null,
        dac: m.dac ?? null, fi: m.fi ?? null, content: m.text, raw_sentences: m.sentences,
      }),
      asm: m.text, now: iso(),
    });
    if (m.destinationMmsi) await this.storeVessel(String(m.destinationMmsi));
    return id;
  }

  async storeAck(ack) {
    this._insert({
      mmsi: ack.destinationMmsi, direction: "ACK", type: ack.messageId, formatter: "AIABK",
      dest: null, dac: null, fi: null, decoded: JSON.stringify(ack), asm: ack.meaning, now: iso(),
    });
  }

  /** Messages a vessel addressed to this station (Type 6 / 12), oldest first, newer than sinceId. */
  async getInbox({ destination, sinceId = 0, limit = 50 } = {}) {
    return this.db.prepare(`
      SELECT * FROM ais_messages
      WHERE direction = 'RX' AND message_type IN (6, 12) AND destination_mmsi = @dest AND id > @since
      ORDER BY id ASC
      LIMIT @limit`).all({ dest: destination, since: sinceId, limit });
  }

  async getVessels() {
    return this.db.prepare("SELECT * FROM vessels ORDER BY last_seen DESC").all();
  }

  async getMessages({ mmsi = null, limit = 50, offset = 0 } = {}) {
    return this.db.prepare(`
      SELECT * FROM ais_messages
      WHERE @mmsi IS NULL OR mmsi = @mmsi OR destination_mmsi = @mmsi
      ORDER BY id DESC
      LIMIT @limit OFFSET @offset`).all({ mmsi, limit, offset });
  }

  async close() {
    if (this.db) this.db.close();
    this.db = null;
  }
}
