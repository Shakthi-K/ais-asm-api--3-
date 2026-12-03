// Builds !AIABM / !AIBBM sentences for AIS message types 6, 8, 12 and 14.
// Port of the Python build_type6/8/12/14, armor_payload and generate_abm_bbm.
//
// Two sentence layouts are supported (config "abm_format"):
//   "iec"    (default) IEC 61162-1 ABM/BBM: the sentence carries only the
//            application data; the transponder adds the AIS header itself.
//              !AIABM,total,num,seq,destMMSI,channel,msgId,data,fill*hh
//              !AIBBM,total,num,seq,channel,msgId,data,fill*hh
//   "legacy" Exactly what the old Python tool produced: a complete AIS message
//            (header included) and no message-ID field, letter channel.

import { checksum } from "./nmea.js";

export const AIS_CHARSET =
  "@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_" + " !\"#$%&'()*+,-./0123456789:;<=>?";

export const MAX_TEXT_LENGTH = { 6: 100, 8: 100, 12: 156, 14: 161 };

const MAX_SENTENCE_CHARS = 80; // 82 incl. <CR><LF>

/** Upper-case and replace characters outside the AIS 6-bit set with spaces. */
export function sanitizeText(text) {
  const replaced = new Set();
  let out = "";
  for (const ch of String(text).toUpperCase()) {
    if (AIS_CHARSET.includes(ch)) out += ch;
    else {
      out += " ";
      replaced.add(ch);
    }
  }
  return { text: out, replaced: [...replaced] };
}

export function textToBits(text) {
  let bits = "";
  for (const ch of String(text).toUpperCase()) {
    let idx = AIS_CHARSET.indexOf(ch);
    if (idx < 0) idx = AIS_CHARSET.indexOf(" ");
    bits += idx.toString(2).padStart(6, "0");
  }
  return bits;
}

export function intToBits(value, width) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n >= 2 ** width) {
    throw new Error(`Value ${value} does not fit in ${width} bits.`);
  }
  return n.toString(2).padStart(width, "0");
}

/** Pack bits into the AIS 6-bit ASCII armour. */
export function armorPayload(bits) {
  const fillBits = (6 - (bits.length % 6)) % 6;
  const padded = bits + "0".repeat(fillBits);
  let payload = "";
  for (let i = 0; i < padded.length; i += 6) {
    let v = parseInt(padded.slice(i, i + 6), 2);
    v += v < 40 ? 48 : 56;
    payload += String.fromCharCode(v);
  }
  return { payload, fillBits };
}

// ---- message bit builders -------------------------------------------------

/** Full AIS message bits (header included) - used by "legacy" mode and the demo/test helpers. */
export function buildFullMessageBits({ type, sourceMmsi, destinationMmsi, text, dac, fi }) {
  const head = intToBits(type, 6) + intToBits(0, 2) + intToBits(Number(sourceMmsi), 30);
  switch (type) {
    case 6:
      return (
        head + intToBits(0, 2) + intToBits(Number(destinationMmsi), 30) +
        intToBits(0, 1) + intToBits(0, 1) + intToBits(dac, 10) + intToBits(fi, 6) + textToBits(text)
      );
    case 8:
      return head + intToBits(0, 2) + intToBits(dac, 10) + intToBits(fi, 6) + textToBits(text);
    case 12:
      return (
        head + intToBits(0, 2) + intToBits(Number(destinationMmsi), 30) +
        intToBits(0, 1) + intToBits(0, 1) + textToBits(text)
      );
    case 14:
      return head + intToBits(0, 2) + textToBits(text);
    default:
      throw new Error(`Unsupported message type ${type}`);
  }
}

/** Application data only (what an IEC ABM/BBM sentence carries). */
export function buildEncapsulatedBits({ type, text, dac, fi }) {
  switch (type) {
    case 6:
    case 8:
      return intToBits(dac, 10) + intToBits(fi, 6) + textToBits(text);
    case 12:
    case 14:
      return textToBits(text);
    default:
      throw new Error(`Unsupported message type ${type}`);
  }
}

// ---- sentence generation --------------------------------------------------

function channelField(channel, format) {
  if (format === "legacy") return channel;
  const map = { A: "1", B: "2", AB: "3" };
  const code = map[String(channel).toUpperCase()];
  if (!code) throw new Error(`Invalid AIS channel "${channel}" (use A, B or AB).`);
  return code;
}

/**
 * Split armoured payload into NMEA fragments and wrap each in a checksummed sentence.
 * @returns {{sentences:string[], payloadBits:number, fillBits:number}}
 */
export function generateAbmBbm({
  bits, type, destinationMmsi = null, channel = "A", fragmentSize = 48,
  format = "iec", sequenceId = 0,
}) {
  const { payload, fillBits } = armorPayload(bits);
  const fragments = [];
  for (let i = 0; i < payload.length; i += fragmentSize) fragments.push(payload.slice(i, i + fragmentSize));
  const total = fragments.length;
  if (total > 9) throw new Error(`Message needs ${total} sentences; NMEA allows at most 9.`);

  const addressed = type === 6 || type === 12;
  if (addressed && !destinationMmsi) throw new Error("Destination MMSI required for addressed message.");
  const dest = addressed ? String(destinationMmsi).padStart(9, "0") : null;
  const ch = channelField(channel, format);

  const sentences = fragments.map((fragment, i) => {
    const num = i + 1;
    const fill = num === total ? fillBits : 0;
    const parts = addressed
      ? ["AIABM", total, num, sequenceId, dest, ch]
      : ["AIBBM", total, num, sequenceId, ch];
    if (format === "iec") parts.push(type);
    parts.push(fragment, fill);
    const body = parts.join(",");
    const sentence = `!${body}*${checksum(body)}`;
    if (sentence.length > MAX_SENTENCE_CHARS) {
      throw new Error(`Sentence exceeds ${MAX_SENTENCE_CHARS} chars (${sentence.length}); lower fragment_size.`);
    }
    return sentence;
  });

  return { sentences, payloadBits: bits.length, fillBits };
}

/**
 * High-level helper used by the service.
 * `text` must already be sanitised (see sanitizeText).
 */
export function buildMessage({
  type, sourceMmsi, destinationMmsi, text, dac, fi,
  channel = "A", fragmentSize = 48, format = "iec", sequenceId = 0,
}) {
  const bits =
    format === "legacy"
      ? buildFullMessageBits({ type, sourceMmsi, destinationMmsi, text, dac, fi })
      : buildEncapsulatedBits({ type, text, dac, fi });
  return generateAbmBbm({
    bits, type, destinationMmsi, channel, fragmentSize, format,
    sequenceId: format === "legacy" ? 0 : sequenceId,
  });
}
