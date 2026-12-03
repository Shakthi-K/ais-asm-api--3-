// In-memory store with the same interface as the SQL Server one. For tests / dry runs only.
import { storedJson } from "./shared.js";

export class MemoryDatabase {
  constructor() {
    this.vessels = new Map();
    this.messages = [];
    this.nextId = 1;
  }

  async init() {}

  async storeVessel(mmsi, name = null) {
    const now = new Date();
    const v = this.vessels.get(mmsi);
    if (v) {
      v.last_seen = now;
      if (name) v.vessel_name = name;
    } else {
      this.vessels.set(mmsi, { mmsi, vessel_name: name || null, first_seen: now, last_seen: now, message_count: 0 });
    }
  }

  async storeAisMessage(decoded) {
    const mmsi = String(decoded.source_mmsi);
    await this.storeVessel(mmsi, decoded.vessel_name || null);
    this.vessels.get(mmsi).message_count += 1;
    this.messages.push({
      id: this.nextId++, mmsi, direction: "RX",
      message_type: decoded.message_type ?? null, formatter: decoded.formatter ?? null,
      destination_mmsi: decoded.destination_mmsi ?? null, dac: decoded.dac ?? null, fi: decoded.fi ?? null,
      decoded_data: storedJson(decoded), asm_data: decoded.asm_text || decoded.text || null,
      received_time: new Date(),
    });
  }

  async storeSentMessage(m) {
    this.messages.push({
      id: this.nextId++, mmsi: m.sourceMmsi, direction: m.direction,
      message_type: m.type, formatter: m.formatter, destination_mmsi: m.destinationMmsi ?? null,
      dac: m.dac ?? null, fi: m.fi ?? null,
      decoded_data: JSON.stringify({
        direction: m.direction, message_type: m.type, formatter: m.formatter,
        source_mmsi: m.sourceMmsi, destination_mmsi: m.destinationMmsi ?? null,
        dac: m.dac ?? null, fi: m.fi ?? null, content: m.text, raw_sentences: m.sentences,
      }),
      asm_data: m.text, received_time: new Date(),
    });
    if (m.destinationMmsi) await this.storeVessel(String(m.destinationMmsi));
    return this.nextId - 1;
  }

  async storeAck(ack) {
    this.messages.push({
      id: this.nextId++, mmsi: ack.destinationMmsi, direction: "ACK",
      message_type: ack.messageId, formatter: "AIABK", destination_mmsi: null, dac: null, fi: null,
      decoded_data: JSON.stringify(ack), asm_data: ack.meaning, received_time: new Date(),
    });
  }

  /** Messages a vessel addressed to this station (Type 6 / 12), oldest first, newer than sinceId. */
  async getInbox({ destination, sinceId = 0, limit = 50 } = {}) {
    return this.messages
      .filter((m) => m.direction === "RX" && (m.message_type === 6 || m.message_type === 12)
        && m.destination_mmsi === destination && m.id > sinceId)
      .slice(0, limit);
  }

  async getVessels() {
    return [...this.vessels.values()].sort((a, b) => b.last_seen - a.last_seen);
  }

  async getMessages({ mmsi = null, limit = 50, offset = 0 } = {}) {
    const rows = this.messages.filter((m) => !mmsi || m.mmsi === mmsi || m.destination_mmsi === mmsi);
    return rows.slice().reverse().slice(offset, offset + limit);
  }

  async close() {}
}
