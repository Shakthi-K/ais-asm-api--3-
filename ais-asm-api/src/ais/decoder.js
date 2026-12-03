// AIS NMEA decoder. Port of the Python AISMessageDecoder.
import { validateChecksum } from "./nmea.js";

const CHARSET = "@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_" + " !\"#$%&'()*+,-./0123456789:;<=>?";
const FRAGMENT_TTL_MS = 30_000;

export const bitsToInt = (bits) => (bits ? parseInt(bits, 2) : 0);

export function bitsToSigned(bits) {
  if (!bits) return 0;
  let v = parseInt(bits, 2);
  if (bits[0] === "1") v -= 2 ** bits.length;
  return v;
}

export function decodePayload(payload) {
  let bits = "";
  for (const ch of payload) {
    let v = ch.charCodeAt(0);
    if (v >= 48 && v <= 87) v -= 48;
    else if (v >= 96 && v <= 119) v -= 56;
    else throw new Error(`Invalid AIS six-bit character: ${ch}`);
    bits += v.toString(2).padStart(6, "0");
  }
  return bits;
}

export function decodeAisText(bits) {
  if (bits.length % 6 !== 0) throw new Error("Invalid AIS text bit length.");
  let text = "";
  for (let i = 0; i < bits.length; i += 6) text += CHARSET[bitsToInt(bits.slice(i, i + 6))];
  return text.replace(/[@ ]+$/, "");
}

/** Text decode that tolerates trailing partial characters (used for ASM application data). */
function looseText(bits) {
  if (bits.length < 6) return "";
  try {
    return decodeAisText(bits.slice(0, bits.length - (bits.length % 6)));
  } catch {
    return "";
  }
}

const round6 = (n) => Math.round(n * 1e6) / 1e6;

export class AisDecoder {
  constructor() {
    this.fragments = new Map();
  }

  decodeStationReport(b) {
    if (b.length < 168) throw new Error("Invalid Type 4/11 station report length.");
    return {
      utc_year: bitsToInt(b.slice(38, 52)),
      utc_month: bitsToInt(b.slice(52, 56)),
      utc_day: bitsToInt(b.slice(56, 61)),
      utc_hour: bitsToInt(b.slice(61, 66)),
      utc_minute: bitsToInt(b.slice(66, 72)),
      utc_second: bitsToInt(b.slice(72, 78)),
      position_accuracy: bitsToInt(b.slice(78, 79)),
      longitude: round6(bitsToSigned(b.slice(79, 107)) / 600000),
      latitude: round6(bitsToSigned(b.slice(107, 134)) / 600000),
      epfd_type: bitsToInt(b.slice(134, 138)),
      raim: bitsToInt(b.slice(148, 149)),
    };
  }

  decodePositionReport(b) {
    if (b.length < 168) throw new Error("Invalid Class A position report length.");
    const sog = bitsToInt(b.slice(50, 60));
    const cog = bitsToInt(b.slice(116, 128));
    const heading = bitsToInt(b.slice(128, 137));
    return {
      nav_status: bitsToInt(b.slice(38, 42)),
      rot: bitsToSigned(b.slice(42, 50)),
      sog: sog < 1023 ? sog / 10 : null,
      position_accuracy: bitsToInt(b.slice(60, 61)),
      longitude: round6(bitsToSigned(b.slice(61, 89)) / 600000),
      latitude: round6(bitsToSigned(b.slice(89, 116)) / 600000),
      cog: cog < 3600 ? cog / 10 : null,
      true_heading: heading < 511 ? heading : null,
      timestamp: bitsToInt(b.slice(137, 143)),
    };
  }

  decodeStaticVoyage(b) {
    if (b.length < 424) throw new Error("Invalid Type 5 static voyage report length.");
    return {
      ais_version: bitsToInt(b.slice(38, 40)),
      imo: bitsToInt(b.slice(40, 70)),
      callsign: decodeAisText(b.slice(70, 112)),
      vessel_name: decodeAisText(b.slice(112, 232)),
      ship_type: bitsToInt(b.slice(232, 240)),
      dim_bow: bitsToInt(b.slice(240, 249)),
      dim_stern: bitsToInt(b.slice(249, 258)),
      dim_port: bitsToInt(b.slice(258, 264)),
      dim_starboard: bitsToInt(b.slice(264, 270)),
      epfd: bitsToInt(b.slice(270, 274)),
      draught: bitsToInt(b.slice(294, 302)) / 10,
      destination: decodeAisText(b.slice(302, 422)),
    };
  }

  decodeBinary(b) {
    if (b.length < 38) throw new Error("AIS binary message is too short.");
    const type = bitsToInt(b.slice(0, 6));
    const mmsi = bitsToInt(b.slice(8, 38));
    if (!(mmsi >= 1 && mmsi <= 999999999)) throw new Error("Invalid source MMSI.");

    const d = {
      message_type: type,
      repeat_indicator: bitsToInt(b.slice(6, 8)),
      source_mmsi: String(mmsi),
      total_bits: b.length,
    };

    if (type === 1 || type === 2 || type === 3) {
      d.message_name = "Position Report Class A";
      d.position_data = this.decodePositionReport(b);
    } else if (type === 4 || type === 11) {
      d.message_name = type === 4 ? "Base Station Report" : "UTC/Date Response";
      d.station_mmsi = String(mmsi);
      d.is_station_report = true;
      d.station_data = this.decodeStationReport(b);
    } else if (type === 5) {
      const v = this.decodeStaticVoyage(b);
      d.message_name = "Static and Voyage Related Data";
      d.vessel_name = v.vessel_name;
      d.callsign = v.callsign;
      d.destination = v.destination;
      d.voyage_data = v;
    } else if (type === 6) {
      if (b.length < 88) throw new Error("Invalid Type 6 message length.");
      const app = b.slice(88);
      Object.assign(d, {
        sequence_number: bitsToInt(b.slice(38, 40)),
        destination_mmsi: String(bitsToInt(b.slice(40, 70))),
        retransmit: bitsToInt(b.slice(70, 71)),
        dac: bitsToInt(b.slice(72, 82)),
        fi: bitsToInt(b.slice(82, 88)),
        application_data: app,
        asm_text: looseText(app),
        message_name: "Addressed Binary Message (ASM)",
      });
    } else if (type === 8) {
      if (b.length < 56) throw new Error("Invalid Type 8 message length.");
      const app = b.slice(56);
      Object.assign(d, {
        dac: bitsToInt(b.slice(40, 50)),
        fi: bitsToInt(b.slice(50, 56)),
        application_data: app,
        asm_text: looseText(app),
        message_name: "Broadcast Binary Message (ASM)",
        destination_mmsi: null,
      });
    } else if (type === 12) {
      if (b.length < 72) throw new Error("Invalid Type 12 message length.");
      Object.assign(d, {
        sequence_number: bitsToInt(b.slice(38, 40)),
        destination_mmsi: String(bitsToInt(b.slice(40, 70))),
        retransmit: bitsToInt(b.slice(70, 71)),
        text: decodeAisText(b.slice(72)),
        message_name: "Addressed Safety-Related Text Message",
      });
    } else if (type === 14) {
      if (b.length < 40) throw new Error("Invalid Type 14 message length.");
      Object.assign(d, {
        text: decodeAisText(b.slice(40)),
        destination_mmsi: null,
        message_name: "Broadcast Safety-Related Text Message",
      });
    } else {
      d.message_name = `AIS Message Type ${type}`;
    }
    return d;
  }

  /** ABM/BBM in IEC layout carry only the application data, no AIS header. */
  decodeEncapsulated(b, frag) {
    const messageId = Number(frag.messageId);
    const d = {
      message_type: messageId,
      source_mmsi: null,
      destination_mmsi: frag.destination ? String(Number(frag.destination)) : null,
      channel: frag.channel,
      total_bits: b.length,
      is_transmit_request: true,
    };
    if (messageId === 6 || messageId === 8) {
      if (b.length < 16) throw new Error("Encapsulated data too short.");
      d.dac = bitsToInt(b.slice(0, 10));
      d.fi = bitsToInt(b.slice(10, 16));
      d.application_data = b.slice(16);
      d.asm_text = looseText(b.slice(16));
      d.message_name = `ABM/BBM request for Type ${messageId} (header added by transponder)`;
    } else {
      d.text = looseText(b);
      d.message_name = `ABM/BBM request for Type ${messageId} (header added by transponder)`;
    }
    return d;
  }

  /**
   * Returns null while waiting for more fragments, otherwise
   * { payload, fillBits, formatter, talkerId, originalFormatter, layout, ... }.
   */
  processFragment(fields) {
    const m = /^([A-Z0-9]{2})(VDM|VDO|ABM|BBM)$/.exec(fields[0]);
    if (!m) throw new Error("Unsupported AIS formatter.");
    const [, talkerId, kind] = m;
    const n = fields.length;

    let destination = null, channel, messageId = null, payload, fill, layout = "message";
    if (kind === "VDM" || kind === "VDO") {
      if (n !== 7) throw new Error("Invalid AIS NMEA field count.");
      [, , , , channel, payload, fill] = fields;
    } else if (kind === "ABM") {
      if (n === 9) {
        [, , , , destination, channel, messageId, payload, fill] = fields;
        layout = "encapsulated";
      } else if (n === 8) {
        [, , , , destination, channel, payload, fill] = fields; // legacy (old Python tool)
      } else throw new Error("Invalid ABM sentence field count.");
    } else {
      if (n === 8) {
        [, , , , channel, messageId, payload, fill] = fields;
        layout = "encapsulated";
      } else if (n === 7) {
        [, , , , channel, payload, fill] = fields; // legacy
      } else throw new Error("Invalid BBM sentence field count.");
    }

    const total = Number(fields[1]);
    const num = Number(fields[2]);
    const seq = fields[3];
    const fillBits = Number(fill);

    if (!Number.isInteger(total) || total < 1 || total > 9) throw new Error("Invalid fragment count.");
    if (!Number.isInteger(num) || num < 1 || num > total) throw new Error("Invalid fragment number.");
    if (!Number.isInteger(fillBits) || fillBits < 0 || fillBits > 5) throw new Error("Invalid fill-bit count.");
    if (num !== total && fillBits !== 0) throw new Error("Only the final fragment can contain fill bits.");

    const result = (full) => ({
      payload: full, fillBits, formatter: "AI" + kind, talkerId,
      originalFormatter: "!" + fields[0], layout, destination, channel, messageId,
    });

    if (total === 1) return result(payload);

    // purge stale partial messages
    const now = Date.now();
    for (const [k, v] of this.fragments) if (now - v.at > FRAGMENT_TTL_MS) this.fragments.delete(k);

    const key = [talkerId, kind, channel, seq].join("|");
    if (num === 1) {
      this.fragments.set(key, { total, parts: { 1: payload }, at: now });
      return null;
    }
    const entry = this.fragments.get(key);
    if (!entry) return null;
    if (entry.total !== total) {
      this.fragments.delete(key);
      throw new Error("Multipart fragment count mismatch.");
    }
    if (entry.parts[num] !== undefined) {
      this.fragments.delete(key);
      throw new Error("Duplicate AIS fragment received.");
    }
    entry.parts[num] = payload;
    if (Object.keys(entry.parts).length !== total) return null;

    let full = "";
    for (let i = 1; i <= total; i++) {
      if (entry.parts[i] === undefined) return null;
      full += entry.parts[i];
    }
    this.fragments.delete(key);
    return result(full);
  }

  decodeSentence(sentence) {
    const s = sentence.trim();
    if (!/^![A-Z0-9]{2}(VDM|VDO|ABM|BBM),/.test(s)) throw new Error("Not a supported AIS NMEA sentence.");
    if (!validateChecksum(s)) throw new Error("AIS checksum validation failed.");

    const fields = s.slice(1, s.lastIndexOf("*")).split(",");
    const frag = this.processFragment(fields);
    if (!frag) return null;

    let binary = decodePayload(frag.payload);
    if (frag.fillBits > binary.length) throw new Error("Invalid AIS fill bits.");
    if (frag.fillBits) binary = binary.slice(0, -frag.fillBits);

    const decoded =
      frag.layout === "encapsulated" ? this.decodeEncapsulated(binary, frag) : this.decodeBinary(binary);

    decoded.formatter = frag.formatter;
    decoded.original_formatter = frag.originalFormatter;
    decoded.talker_id = frag.talkerId;
    decoded.fill_bits = frag.fillBits;
    decoded.payload = frag.payload;
    decoded.is_own_vessel_report = frag.formatter === "AIVDO";
    return decoded;
  }
}
