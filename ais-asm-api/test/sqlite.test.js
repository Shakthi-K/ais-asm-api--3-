import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDatabase } from "../src/db/index.js";
import { buildFullMessageBits, armorPayload } from "../src/ais/encoder.js";
import { wrapSentence } from "../src/ais/nmea.js";
import { AisDecoder } from "../src/ais/decoder.js";

test("sqlite driver stores vessels, received and sent messages and survives a restart", async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ais-sqlite-")), "sub", "ais.db");
  let db = createDatabase({ DB_DRIVER: "sqlite", DB_FILE: file });
  await db.init();

  const bits = buildFullMessageBits({ type: 14, sourceMmsi: "419000333", text: "NAV HAZARD" });
  const { payload, fillBits } = armorPayload(bits);
  const decoded = new AisDecoder().decodeSentence(wrapSentence(`AIVDM,1,1,,A,${payload},${fillBits}`));
  await db.storeAisMessage(decoded);

  const id = await db.storeSentMessage({
    type: 12, formatter: "AIABM", sourceMmsi: "4194425", destinationMmsi: "419001342",
    dac: null, fi: null, text: "PROCEED", sentences: ["!AIABM,x"], direction: "TX",
  });
  assert.equal(typeof id, "number");
  await db.close();

  db = createDatabase({ DB_DRIVER: "sqlite", DB_FILE: file }); // reopen: data must still be there
  await db.init();
  const vessels = await db.getVessels();
  assert.deepEqual(vessels.map((v) => v.mmsi).sort(), ["419000333", "419001342"]);
  assert.equal(vessels.find((v) => v.mmsi === "419000333").message_count, 1);

  const all = await db.getMessages({});
  assert.equal(all.length, 2);
  assert.equal(all[0].direction, "TX");
  assert.equal(all[1].direction, "RX");
  assert.equal(all[1].asm_data, "NAV HAZARD");
  const byDest = await db.getMessages({ mmsi: "419001342" });
  assert.equal(byDest.length, 1);
  assert.equal((await db.getMessages({ limit: 1, offset: 1 })).length, 1);
  await db.close();
});

test("sqlite: inbox returns replies addressed to the station, and acknowledgements are stored", async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ais-sqlite-")), "ais.db");
  const db = createDatabase({ DB_DRIVER: "sqlite", DB_FILE: file });
  await db.init();

  const feed = async (c) => {
    const { payload, fillBits } = armorPayload(buildFullMessageBits(c));
    await db.storeAisMessage(new AisDecoder().decodeSentence(wrapSentence(`AIVDM,1,1,,A,${payload},${fillBits}`)));
  };
  await feed({ type: 12, sourceMmsi: "419001342", destinationMmsi: "4194425", text: "ONE" });
  await feed({ type: 12, sourceMmsi: "419001342", destinationMmsi: "419000777", text: "OTHER STATION" });
  await feed({ type: 6, sourceMmsi: "419001989", destinationMmsi: "4194425", text: "TWO", dac: 1, fi: 0 });
  await feed({ type: 14, sourceMmsi: "419001989", text: "BROADCAST" });
  await db.storeAck({ destinationMmsi: "419001342", messageId: 12, sequenceId: 0, ackType: 0, meaning: "Message received by addressed AIS unit" });

  const inbox = await db.getInbox({ destination: "4194425" });
  assert.deepEqual(inbox.map((r) => r.asm_data), ["ONE", "TWO"]);
  assert.ok(inbox[0].id < inbox[1].id);
  assert.deepEqual((await db.getInbox({ destination: "4194425", sinceId: inbox[0].id })).map((r) => r.asm_data), ["TWO"]);
  assert.equal((await db.getInbox({ destination: "4194425", limit: 1 })).length, 1);

  const ack = (await db.getMessages({ mmsi: "419001342", limit: 1 }))[0];
  assert.equal(ack.direction, "ACK");
  assert.equal(ack.formatter, "AIABK");
  await db.close();
});
