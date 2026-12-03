import test from "node:test";
import assert from "node:assert/strict";
import {
  buildMessage, buildFullMessageBits, generateAbmBbm, armorPayload, sanitizeText, intToBits,
} from "../src/ais/encoder.js";
import { AisDecoder } from "../src/ais/decoder.js";
import { validateChecksum, wrapSentence } from "../src/ais/nmea.js";

// Reference outputs captured from the original Python tool (see output.py).
test("legacy mode reproduces the Python Type 6 sentence byte-for-byte", () => {
  const { sentences, payloadBits } = buildMessage({
    type: 6, sourceMmsi: "419000111", destinationMmsi: "419001342",
    text: "TESTING", dac: 0, fi: 0, channel: "A", fragmentSize: 48, format: "legacy",
  });
  assert.deepEqual(sentences, ["!AIABM,1,1,0,419001342,A,66?Ug;iSqLwp001@E=@TpL,2*06"]);
  assert.equal(payloadBits, 130);
});

test("legacy mode reproduces the Python Type 8 sentence byte-for-byte", () => {
  const { sentences, payloadBits } = buildMessage({
    type: 8, sourceMmsi: "419000111", text: "TESTING", dac: 0, fi: 0,
    channel: "A", fragmentSize: 48, format: "legacy",
  });
  assert.deepEqual(sentences, ["!AIBBM,1,1,0,A,86?Ug;h0051Dm2CQh,4*35"]);
  assert.equal(payloadBits, 98);
});

test("IEC mode: ABM has msg-id field, numeric channel, checksum is valid", () => {
  const { sentences } = buildMessage({
    type: 12, sourceMmsi: "4194425", destinationMmsi: "419001342",
    text: "PROCEED TO PILOT", channel: "A", format: "iec", sequenceId: 2,
  });
  assert.equal(sentences.length, 1);
  assert.match(sentences[0], /^!AIABM,1,1,2,419001342,1,12,[^,]+,\d\*[0-9A-F]{2}$/);
  assert.ok(validateChecksum(sentences[0]));
});

test("IEC mode: BBM layout and destination padded to 9 digits", () => {
  const { sentences } = buildMessage({ type: 14, text: "NAV HAZARD", channel: "B", format: "iec" });
  assert.match(sentences[0], /^!AIBBM,1,1,0,2,14,[^,]+,\d\*[0-9A-F]{2}$/);
  const a = buildMessage({ type: 6, destinationMmsi: "4194424", text: "HI", dac: 1, fi: 0, format: "iec" });
  assert.match(a.sentences[0], /^!AIABM,1,1,0,004194424,1,6,/);
});

test("long text is split into fragments with fill bits only on the last", () => {
  const text = "A".repeat(100);
  const { sentences } = buildMessage({
    type: 8, text, dac: 1, fi: 0, channel: "A", fragmentSize: 48, format: "iec",
  });
  assert.ok(sentences.length > 1);
  sentences.forEach((s, i) => {
    assert.ok(s.length <= 80);
    assert.ok(validateChecksum(s));
    const f = s.slice(1, s.indexOf("*")).split(",");
    assert.equal(Number(f[2]), i + 1);
    if (i < sentences.length - 1) assert.equal(f[f.length - 1], "0");
  });
});

test("sanitizeText upper-cases and replaces unsupported characters", () => {
  assert.deepEqual(sanitizeText("hello {x}"), { text: "HELLO  X ", replaced: ["{", "}"] });
});

test("decoder round-trips Type 12 / 14 / 6 / 8 messages", () => {
  const cases = [
    { type: 12, sourceMmsi: "419000222", destinationMmsi: "419000111", text: "PROCEED TO PILOT" },
    { type: 14, sourceMmsi: "419000333", text: "NAV HAZARD IN CHANNEL" },
    { type: 6, sourceMmsi: "419000222", destinationMmsi: "419000111", text: "BERTH ASSIGNED 4", dac: 1, fi: 0 },
    { type: 8, sourceMmsi: "419000333", text: "WEATHER STORM GALE", dac: 1, fi: 0 },
  ];
  for (const c of cases) {
    const bits = buildFullMessageBits(c);
    const { payload, fillBits } = armorPayload(bits);
    const sentence = wrapSentence(`AIVDM,1,1,,A,${payload},${fillBits}`);
    const d = new AisDecoder().decodeSentence(sentence);
    assert.equal(d.message_type, c.type);
    assert.equal(d.source_mmsi, c.sourceMmsi);
    assert.equal(d.text ?? d.asm_text, c.text);
    if (c.destinationMmsi) assert.equal(d.destination_mmsi, c.destinationMmsi);
  }
});

test("decoder: Type 1 position report (own ship via AIVDO)", () => {
  const bits =
    intToBits(1, 6) + intToBits(0, 2) + intToBits(419000111, 30) + intToBits(0, 4) + intToBits(0, 8) +
    intToBits(124, 10) + intToBits(1, 1) + intToBits(Math.round(80.27 * 600000), 28) +
    intToBits(Math.round(13.08 * 600000), 27) + intToBits(1450, 12) + intToBits(145, 9) +
    intToBits(25, 6) + intToBits(0, 2) + intToBits(0, 3) + intToBits(0, 1) + intToBits(0, 19);
  const { payload, fillBits } = armorPayload(bits);
  const d = new AisDecoder().decodeSentence(wrapSentence(`AIVDO,1,1,,A,${payload},${fillBits}`));
  assert.equal(d.is_own_vessel_report, true);
  assert.equal(d.position_data.sog, 12.4);
  assert.equal(d.position_data.cog, 145);
  assert.equal(d.position_data.longitude, 80.27);
  assert.equal(d.position_data.latitude, 13.08);
});

test("decoder rejects bad checksum and reassembles multipart", () => {
  assert.throws(() => new AisDecoder().decodeSentence("!AIVDM,1,1,,A,15M67FC000G?ufbE`FepT@3n00Sa,0*00"), /checksum/);

  const bits = buildFullMessageBits({ type: 14, sourceMmsi: "419000333", text: "A".repeat(80) });
  const { payload, fillBits } = armorPayload(bits);
  const half = Math.ceil(payload.length / 2);
  const dec = new AisDecoder();
  assert.equal(dec.decodeSentence(wrapSentence(`AIVDM,2,1,3,A,${payload.slice(0, half)},0`)), null);
  const d = dec.decodeSentence(wrapSentence(`AIVDM,2,2,3,A,${payload.slice(half)},${fillBits}`));
  assert.equal(d.text, "A".repeat(80));
});

test("decoder understands IEC-layout ABM produced by the encoder", () => {
  const { sentences } = buildMessage({ type: 12, destinationMmsi: "419001342", text: "HELLO", format: "iec" });
  const d = new AisDecoder().decodeSentence(sentences[0]);
  assert.equal(d.text, "HELLO");
  assert.equal(d.destination_mmsi, "419001342");
  assert.equal(d.message_type, 12);
});

test("generateAbmBbm refuses sentences that would exceed the NMEA limit", () => {
  assert.throws(
    () => generateAbmBbm({ bits: "0".repeat(600), type: 6, destinationMmsi: "419001342", fragmentSize: 70, format: "iec" }),
    /exceeds/,
  );
});
