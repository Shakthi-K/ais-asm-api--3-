// Core application logic: receives from the R60, decodes/stores, and builds + transmits messages.
import { EventEmitter } from "node:events";
import { ApiError } from "./errors.js";
import { AisDecoder } from "./ais/decoder.js";
import { buildMessage, sanitizeText, MAX_TEXT_LENGTH } from "./ais/encoder.js";
import { validateChecksum, isValidMmsi } from "./ais/nmea.js";
import { MMSIManager } from "./mmsiManager.js";

const AIS_PATTERN = /^![A-Z0-9]{2}(VDM|VDO|ABM|BBM),/;
const ABK_PATTERN = /^\$[A-Z0-9]{2}ABK,/;
const RING_SIZE = 200;

const ACK_TYPES = {
  0: "Message received by addressed AIS unit",
  1: "Message broadcast, no acknowledgement from addressed unit",
  2: "Message could not be broadcast",
  3: "Requested broadcast cancelled",
  4: "Late acknowledgement received",
  9: "Unknown",
};

const TYPE_NAMES = {
  6: "Addressed ASM (Type 6)",
  8: "Broadcast ASM (Type 8)",
  12: "Addressed safety text (Type 12)",
  14: "Broadcast safety text (Type 14)",
};

function intField(value, def, min, max, name) {
  const v = value === undefined || value === null ? def : value;
  if (!Number.isInteger(v) || v < min || v > max) {
    throw new ApiError(400, "INVALID_FIELD", `"${name}" must be an integer between ${min} and ${max}.`);
  }
  return v;
}

export class AisService extends EventEmitter {
  constructor({ configStore, db, r60, log = console }) {
    super();
    this.configStore = configStore;
    this.db = db;
    this.r60 = r60;
    this.log = log;
    this.decoder = new AisDecoder();
    this.manager = new MMSIManager(log);

    this.traffic = [];
    this.acks = [];
    this.pending = new Map(); // sent message key -> history id, used to link acknowledgements
    this.rxCount = 0;
    this.decodeErrors = 0;
    this.lastRxAt = null;
    this.seq = 0;
    this._dbQueue = Promise.resolve();
  }

  async start() {
    const cfg = this.configStore.get();
    this.manager.setLocalMmsi(cfg.local_mmsi, true);
    this.r60.setTransmission(cfg.enable_transmission);

    this.r60.on("sentence", (line) => this.handleSentence(line));
    this.r60.on("connected", () => this.log.info?.(`Connected to SAAB R60 ${this.r60.host}:${this.r60.port}`));
    this.r60.on("disconnected", () => this.log.warn?.("Disconnected from SAAB R60"));
    this.r60.on("socket-error", (e) => this.log.warn?.(`R60 socket error: ${e.message}`));

    if (cfg.auto_connect) await this.connect({ quiet: true });
  }

  async stop() {
    this.r60.disconnect();
    await this._dbQueue.catch(() => {});
  }

  // ---- connection ---------------------------------------------------------

  /** Connect (and keep reconnecting in the background). */
  async connect({ quiet = false } = {}) {
    this.r60.autoReconnect = true;
    try {
      await this.r60.connect();
    } catch (err) {
      if (!quiet) throw new ApiError(503, "R60_UNREACHABLE", `Cannot connect to SAAB R60: ${err.message}`);
      this.log.warn?.(`Cannot connect to SAAB R60 yet (${err.message}); retrying in background.`);
    }
  }

  disconnect() {
    this.r60.disconnect();
  }

  // ---- receive ------------------------------------------------------------

  handleSentence(raw) {
    const line = raw.trim();
    if (ABK_PATTERN.test(line)) return this._handleAck(line);
    if (!AIS_PATTERN.test(line)) return;

    this.rxCount += 1;
    this.lastRxAt = new Date();
    try {
      const decoded = this.decoder.decodeSentence(line);
      if (!decoded) return;
      this.manager.processDecoded(decoded);
      this._remember(decoded);
      this._dbQueue = this._dbQueue
        .then(() => this.db.storeAisMessage(decoded))
        .catch((err) => this.log.error?.(`DB write failed: ${err.message}`));
      this.emit("message", decoded);
      if (this.isForStation(decoded)) this.emit("reply", decoded);
    } catch (err) {
      this.decodeErrors += 1;
      this.log.debug?.(`Parse warning: ${err.message} (${line})`);
    }
  }

  _remember(d) {
    const entry = {
      receivedAt: new Date().toISOString(),
      formatter: d.formatter,
      messageType: d.message_type,
      messageName: d.message_name,
      sourceMmsi: d.source_mmsi,
      destinationMmsi: d.destination_mmsi ?? null,
    };
    if (d.position_data) {
      const p = d.position_data;
      Object.assign(entry, { lat: p.latitude, lon: p.longitude, sog: p.sog, cog: p.cog });
    }
    if (d.station_data) Object.assign(entry, { lat: d.station_data.latitude, lon: d.station_data.longitude });
    if (d.vessel_name) Object.assign(entry, { vesselName: d.vessel_name, callsign: d.callsign, destination: d.destination });
    if (d.dac !== undefined) Object.assign(entry, { dac: d.dac, fi: d.fi });
    const text = d.asm_text || d.text;
    if (text) entry.text = text;

    this.traffic.push(entry);
    if (this.traffic.length > RING_SIZE) this.traffic.shift();
  }

  _handleAck(line) {
    if (!validateChecksum(line)) return;
    // $AIABK,<dest MMSI>,<channel>,<msg id>,<sequence>,<ack type>*hh
    const f = line.slice(1, line.lastIndexOf("*")).split(",");
    const ackType = Number(f[5]);
    const ack = {
      receivedAt: new Date().toISOString(),
      destinationMmsi: f[1] ? String(Number(f[1])) : null,
      channel: f[2],
      messageId: Number(f[3]),
      sequenceId: Number(f[4]),
      ackType,
      meaning: ACK_TYPES[ackType] ?? "Reserved",
      raw: line,
    };
    const sentMessageId = this.pending.get(this._pendingKey(ack.destinationMmsi, ack.messageId, ack.sequenceId));
    ack.sentMessageId = sentMessageId ?? null;
    this.acks.push(ack);
    if (this.acks.length > 100) this.acks.shift();
    this._dbQueue = this._dbQueue
      .then(() => this.db.storeAck(ack))
      .catch((err) => this.log.error?.(`DB write failed (ack): ${err.message}`));
    this.emit("ack", ack);
  }

  /** True for a vessel's addressed message (Type 6 or 12) sent to this station. */
  isForStation(d) {
    return (
      d.formatter === "AIVDM" &&
      (d.message_type === 6 || d.message_type === 12) &&
      this.manager.localMmsi !== null &&
      d.destination_mmsi != null &&
      String(Number(d.destination_mmsi)) === this.manager.localMmsi
    );
  }

  _pendingKey(destinationMmsi, messageId, sequenceId) {
    return `${destinationMmsi ?? ""}:${messageId}:${sequenceId}`;
  }

  _trackPending(destinationMmsi, messageId, sequenceId, historyId) {
    this.pending.set(this._pendingKey(destinationMmsi, messageId, sequenceId), historyId);
    if (this.pending.size > 200) this.pending.delete(this.pending.keys().next().value);
  }

  // ---- transmit -----------------------------------------------------------

  _nextSequence() {
    const id = this.seq;
    this.seq = (this.seq + 1) % 4; // ABM/BBM sequential message identifier
    return id;
  }

  /**
   * Validate a request, build the NMEA sentences and (unless dryRun) send them to the R60.
   * Request: { type: 6|8|12|14, destinationMmsi?, dac?, fi?, text, dryRun? }
   */
  async sendMessage(req) {
    const cfg = this.configStore.get();

    const type = req.type;
    if (![6, 8, 12, 14].includes(type)) {
      throw new ApiError(400, "INVALID_TYPE", "type must be one of 6, 8, 12, 14.");
    }
    const addressed = type === 6 || type === 12;

    let destinationMmsi = null;
    if (addressed) {
      if (!isValidMmsi(req.destinationMmsi)) {
        throw new ApiError(400, "INVALID_DESTINATION", "destinationMmsi must be a numeric MMSI (1-9 digits).");
      }
      destinationMmsi = String(Number(req.destinationMmsi));
      if (destinationMmsi === this.manager.localMmsi) {
        throw new ApiError(400, "INVALID_DESTINATION", "destinationMmsi is this station's own MMSI.");
      }
    }

    let dac = null, fi = null;
    if (type === 6 || type === 8) {
      dac = intField(req.dac, 1, 0, 1023, "dac");
      fi = intField(req.fi, 0, 0, 63, "fi");
    }

    if (typeof req.text !== "string" || req.text.trim() === "") {
      throw new ApiError(400, "INVALID_TEXT", "text is required.");
    }
    if (req.dryRun !== undefined && typeof req.dryRun !== "boolean") {
      throw new ApiError(400, "INVALID_FIELD", "dryRun must be true or false.");
    }
    const dryRun = req.dryRun === true;

    const { text, replaced } = sanitizeText(req.text.trim());
    if (text.length > MAX_TEXT_LENGTH[type]) {
      throw new ApiError(400, "TEXT_TOO_LONG", `Type ${type} supports at most ${MAX_TEXT_LENGTH[type]} characters.`);
    }

    const sourceMmsi = this.manager.localMmsi || String(Number(cfg.local_mmsi));
    const sequenceId = this._nextSequence();

    let built;
    try {
      built = buildMessage({
        type, sourceMmsi, destinationMmsi, text, dac, fi,
        channel: cfg.ais_channel, fragmentSize: cfg.fragment_size, format: cfg.abm_format, sequenceId,
      });
    } catch (err) {
      throw new ApiError(400, "ENCODE_FAILED", err.message);
    }
    const { sentences, payloadBits } = built;
    const formatter = addressed ? "AIABM" : "AIBBM";

    const record = { type, formatter, sourceMmsi, destinationMmsi, dac, fi, text, sentences };
    const base = {
      type, typeName: TYPE_NAMES[type], destinationMmsi, dac, fi,
      text, replacedCharacters: replaced, sequenceId: cfg.abm_format === "legacy" ? 0 : sequenceId,
      sentences, totalSentences: sentences.length, payloadBits,
    };

    if (dryRun) {
      const logged = await this._logSent({ ...record, direction: "DRYRUN" });
      return { ...base, ...logged, transmitted: false, dryRun: true };
    }

    if (!cfg.enable_transmission) {
      throw new ApiError(
        403, "TX_LOCKED",
        'Transmission is disabled (safety lock). Enable it with PATCH /api/config {"enable_transmission": true}, or send with "dryRun": true.',
      );
    }
    this.r60.setTransmission(true);
    if (!this.r60.connected) throw new ApiError(503, "R60_NOT_CONNECTED", "Not connected to SAAB R60.");

    let sent = 0;
    try {
      for (const s of sentences) {
        await this.r60.send(s);
        sent += 1;
      }
    } catch (err) {
      throw new ApiError(502, "TX_FAILED", `Transmission error after ${sent}/${sentences.length} sentence(s): ${err.message}`, {
        sentSentences: sent, totalSentences: sentences.length,
      });
    }

    // The message is already on its way. A database problem must not hide that from the caller
    // (a 500 here would invite a retry and a duplicate transmission).
    const logged = await this._logSent({ ...record, direction: "TX" });
    if (logged.id != null) this._trackPending(destinationMmsi, type, base.sequenceId, Number(logged.id));
    return { ...base, ...logged, transmitted: true, dryRun: false };
  }

  /** Save a sent/dry-run message. Never throws: returns { id, logged } or { id: null, logged: false, logError }. */
  async _logSent(record) {
    try {
      const id = await this.db.storeSentMessage(record);
      return { id, logged: true };
    } catch (err) {
      this.log.error?.(`Could not save ${record.direction} message to the database: ${err.message}`);
      return { id: null, logged: false, logError: `Database write failed: ${err.message}` };
    }
  }

  // ---- settings -----------------------------------------------------------

  updateConfig(patch) {
    const before = this.configStore.get();
    const cfg = this.configStore.update(patch);

    if (cfg.r60_ip !== before.r60_ip) this.r60.host = cfg.r60_ip;
    if (cfg.r60_port !== before.r60_port) this.r60.port = cfg.r60_port;
    if (cfg.local_mmsi !== before.local_mmsi) this.manager.setLocalMmsi(cfg.local_mmsi, true);
    this.r60.setTransmission(cfg.enable_transmission);
    if (cfg.enable_transmission !== before.enable_transmission) {
      this.log.warn?.(`Transmission ${cfg.enable_transmission ? "ENABLED" : "DISABLED"} via API`);
    }
    const needsReconnect = (cfg.r60_ip !== before.r60_ip || cfg.r60_port !== before.r60_port) && this.r60.connected;
    return { config: cfg, reconnectRequired: needsReconnect };
  }

  status() {
    const cfg = this.configStore.get();
    return {
      stationMmsi: this.manager.localMmsi,
      r60: { host: this.r60.host, port: this.r60.port, connected: this.r60.connected },
      transmission: { enabled: cfg.enable_transmission, channel: cfg.ais_channel, format: cfg.abm_format },
      receive: {
        sentences: this.rxCount,
        decodeErrors: this.decodeErrors,
        lastReceivedAt: this.lastRxAt,
        activeVessels: this.manager.receivedMmsis.length,
        baseStations: this.manager.baseStationMmsis.length,
      },
    };
  }
}
