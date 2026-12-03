import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { ConfigStore } from "../src/config.js";
import { MemoryDatabase } from "../src/db/memory.js";
import { AisService } from "../src/service.js";
import { createApp } from "../src/app.js";
import { armorPayload, buildFullMessageBits } from "../src/ais/encoder.js";
import { wrapSentence } from "../src/ais/nmea.js";

class FakeR60 extends EventEmitter {
  constructor() {
    super();
    this.host = "127.0.0.1";
    this.port = 8030;
    this.connected = true;
    this.txEnabled = false;
    this.sent = [];
    this.autoReconnect = false;
  }
  setTransmission(v) { this.txEnabled = v; }
  async connect() { this.connected = true; }
  disconnect() { this.connected = false; }
  async send(s) {
    if (!this.txEnabled) throw Object.assign(new Error("tx disabled"), { code: "TX_DISABLED" });
    this.sent.push(s);
  }
}

async function setup({ apiKey = "" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ais-"));
  const configStore = new ConfigStore(path.join(dir, "cfg.json"));
  configStore.update({ local_mmsi: "419000111", auto_connect: false });
  const db = new MemoryDatabase();
  const r60 = new FakeR60();
  const service = new AisService({ configStore, db, r60, log: {} });
  await service.start();
  const server = createApp({ service, apiKey }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body, headers = {}) => {
    const res = await fetch(base + url, {
      method, headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  return { call, service, r60, close: () => server.close() };
}

test("send is blocked while the TX safety lock is on, dry run still works", async () => {
  const t = await setup();
  const msg = { type: 12, destinationMmsi: "419001342", text: "proceed to pilot" };

  const locked = await t.call("POST", "/api/messages", msg);
  assert.equal(locked.status, 403);
  assert.equal(locked.body.error.code, "TX_LOCKED");
  assert.equal(t.r60.sent.length, 0);

  const dry = await t.call("POST", "/api/messages", { ...msg, dryRun: true });
  assert.equal(dry.status, 200);
  assert.equal(dry.body.transmitted, false);
  assert.equal(dry.body.text, "PROCEED TO PILOT");
  assert.equal(t.r60.sent.length, 0);
  t.close();
});

test("with TX enabled the sentences reach the R60 and are logged", async () => {
  const t = await setup();
  const patched = await t.call("PATCH", "/api/config", { enable_transmission: true });
  assert.equal(patched.status, 200);

  const res = await t.call("POST", "/api/messages", {
    type: 6, destinationMmsi: 419001342, dac: 1, fi: 0, text: "berth assigned 4",
  });
  assert.equal(res.status, 201);
  assert.equal(res.body.transmitted, true);
  assert.deepEqual(t.r60.sent, res.body.sentences);
  assert.match(t.r60.sent[0], /^!AIABM,1,1,\d,419001342,1,6,/);

  const hist = await t.call("GET", "/api/messages?mmsi=419001342");
  assert.equal(hist.body.messages[0].direction, "TX");
  assert.equal(hist.body.messages[0].text, "BERTH ASSIGNED 4");
  t.close();
});

test("validation errors", async () => {
  const t = await setup();
  const bad = async (body, code) => {
    const r = await t.call("POST", "/api/messages", body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.error.code, code);
  };
  await bad({ type: 7, text: "x" }, "INVALID_TYPE");
  await bad({ type: 12, text: "x" }, "INVALID_DESTINATION");
  await bad({ type: 12, destinationMmsi: "abc", text: "x" }, "INVALID_DESTINATION");
  await bad({ type: 12, destinationMmsi: "419000111", text: "x" }, "INVALID_DESTINATION");
  await bad({ type: 14, text: "  " }, "INVALID_TEXT");
  await bad({ type: 14, text: "x".repeat(162) }, "TEXT_TOO_LONG");
  await bad({ type: 8, dac: 2000, text: "x" }, "INVALID_FIELD");
  await bad({ type: 14, text: "x", dryRun: "yes" }, "INVALID_FIELD");
  t.close();
});

test("not connected -> 503", async () => {
  const t = await setup();
  await t.call("PATCH", "/api/config", { enable_transmission: true });
  t.r60.connected = false;
  const r = await t.call("POST", "/api/messages", { type: 14, text: "HELLO" });
  assert.equal(r.status, 503);
  assert.equal(r.body.error.code, "R60_NOT_CONNECTED");
  t.close();
});

test("received traffic is decoded, tracked and exposed", async () => {
  const t = await setup();
  const bits = buildFullMessageBits({ type: 14, sourceMmsi: "419000333", text: "NAV HAZARD" });
  const { payload, fillBits } = armorPayload(bits);
  t.r60.emit("sentence", wrapSentence(`AIVDM,1,1,,A,${payload},${fillBits}`));
  await service_idle(t.service);

  const traffic = await t.call("GET", "/api/traffic");
  assert.equal(traffic.body.traffic[0].text, "NAV HAZARD");
  const vessels = await t.call("GET", "/api/vessels?active=true");
  assert.equal(vessels.body.vessels[0].mmsi, "419000333");
  assert.equal(vessels.body.vessels[0].messageCount, 1);
  t.close();
});

test("ABK acknowledgement is captured", async () => {
  const t = await setup();
  const body = "AIABK,419001342,A,12,2,0";
  t.r60.emit("sentence", `$${body}*${(await import("../src/ais/nmea.js")).checksum(body)}`);
  const r = await t.call("GET", "/api/acks?mmsi=419001342");
  assert.equal(r.body.acks[0].sequenceId, 2);
  assert.match(r.body.acks[0].meaning, /received by addressed/);
  t.close();
});

test("API key is enforced when configured", async () => {
  const t = await setup({ apiKey: "secret" });
  assert.equal((await t.call("GET", "/api/status")).status, 401);
  assert.equal((await t.call("GET", "/api/status", undefined, { "x-api-key": "wrong" })).status, 401);
  assert.equal((await t.call("GET", "/api/status", undefined, { "x-api-key": "secret" })).status, 200);
  assert.equal((await t.call("GET", "/health")).status, 200);
  t.close();
});

test("config validation", async () => {
  const t = await setup();
  assert.equal((await t.call("PATCH", "/api/config", { r60_port: 99999 })).status, 400);
  assert.equal((await t.call("PATCH", "/api/config", { nope: 1 })).status, 400);
  assert.equal((await t.call("PATCH", "/api/config", { ais_channel: "B" })).body.config.ais_channel, "B");
  t.close();
});

const service_idle = (service) => service._dbQueue;

test("OpenAPI spec and docs page are served without an API key and cover every route", async () => {
  const t = await setup({ apiKey: "secret" });
  const spec = await t.call("GET", "/openapi.json");
  assert.equal(spec.status, 200);
  assert.equal(spec.body.openapi, "3.0.3");
  for (const p of ["/api/messages", "/api/acks", "/api/vessels", "/api/traffic", "/api/status",
    "/api/r60/connect", "/api/r60/disconnect", "/api/config", "/api/decode", "/health"]) {
    assert.ok(spec.body.paths[p], `spec is missing ${p}`);
  }
  assert.equal((await t.call("GET", "/api/status")).status, 401); // API itself still needs the key
  t.close();
});

test("a database write failure does not break a dry run or hide a real transmission", async () => {
  const t = await setup();
  t.service.db.storeSentMessage = async () => { throw new Error("INSERT permission was denied"); };
  t.service.log = { error() {} };
  const msg = { type: 12, destinationMmsi: "419001342", text: "TEST" };

  const dry = await t.call("POST", "/api/messages", { ...msg, dryRun: true });
  assert.equal(dry.status, 200);
  assert.equal(dry.body.logged, false);
  assert.match(dry.body.logError, /INSERT permission was denied/);
  assert.match(dry.body.sentences[0], /^!AIABM,/);

  await t.call("PATCH", "/api/config", { enable_transmission: true });
  const tx = await t.call("POST", "/api/messages", msg);
  assert.equal(tx.status, 201); // NOT a 500: the message did go to the R60
  assert.equal(tx.body.transmitted, true);
  assert.equal(tx.body.logged, false);
  assert.equal(t.r60.sent.length, 1);
  t.close();
});

test("normal sends report logged: true", async () => {
  const t = await setup();
  const dry = await t.call("POST", "/api/messages", { type: 14, text: "HI", dryRun: true });
  assert.equal(dry.body.logged, true);
  assert.ok(dry.body.id);
  t.close();
});

// ---- return path: vessel replies, acknowledgements, webhook ----------------------------------

function vesselReply(t, { from = "419001342", to = "419000111", text = "ROGER WILCO", type = 12, dac = 1, fi = 0 } = {}) {
  const bits = buildFullMessageBits({ type, sourceMmsi: from, destinationMmsi: to, text, dac, fi });
  const { payload, fillBits } = armorPayload(bits);
  t.r60.emit("sentence", wrapSentence(`AIVDM,1,1,,A,${payload},${fillBits}`));
  return service_idle(t.service);
}

test("inbox returns only replies addressed to this station, oldest first, with sinceId paging", async () => {
  const t = await setup();
  await vesselReply(t, { text: "FIRST REPLY" });
  await vesselReply(t, { type: 6, text: "SECOND REPLY", dac: 0, fi: 0 });
  await vesselReply(t, { to: "419000777", text: "FOR SOMEONE ELSE" });          // other station
  await vesselReply(t, { type: 14, from: "419001342", text: "BROADCAST" }).catch(() => {}); // not addressed

  const all = await t.call("GET", "/api/inbox");
  assert.equal(all.status, 200);
  assert.equal(all.body.stationMmsi, "419000111");
  assert.deepEqual(all.body.messages.map((m) => m.text), ["FIRST REPLY", "SECOND REPLY"]);
  assert.equal(all.body.messages[0].sourceMmsi, "419001342");
  assert.equal(all.body.messages[0].destinationMmsi, "419000111");
  assert.equal(all.body.messages[0].direction, "RX");

  const next = await t.call("GET", `/api/inbox?sinceId=${all.body.nextSinceId}`);
  assert.deepEqual(next.body.messages, []);
  assert.equal(next.body.nextSinceId, all.body.nextSinceId);

  await vesselReply(t, { text: "THIRD REPLY" });
  const third = await t.call("GET", `/api/inbox?sinceId=${all.body.nextSinceId}`);
  assert.deepEqual(third.body.messages.map((m) => m.text), ["THIRD REPLY"]);
  assert.equal((await t.call("GET", "/api/inbox?limit=1")).body.messages.length, 1);
  t.close();
});

test("an acknowledgement is linked to the message that was sent, and saved", async () => {
  const t = await setup();
  await t.call("PATCH", "/api/config", { enable_transmission: true });
  const sent = await t.call("POST", "/api/messages", { type: 12, destinationMmsi: "419001342", text: "REPORT POSITION" });
  assert.equal(sent.status, 201);

  const body = `AIABK,419001342,A,12,${sent.body.sequenceId},0`;
  t.r60.emit("sentence", `$${body}*${(await import("../src/ais/nmea.js")).checksum(body)}`);
  await service_idle(t.service);

  const acks = await t.call("GET", `/api/acks?sentId=${sent.body.id}`);
  assert.equal(acks.body.acks.length, 1);
  assert.equal(acks.body.acks[0].sentMessageId, sent.body.id);
  assert.equal(acks.body.acks[0].ackType, 0);
  assert.equal((await t.call("GET", "/api/acks?sentId=99999")).body.acks.length, 0);

  const hist = await t.call("GET", "/api/messages?mmsi=419001342");
  assert.ok(hist.body.messages.some((m) => m.direction === "ACK" && m.text.includes("received by addressed")));
  t.close();
});

test("webhook posts vessel replies and acknowledgements", async () => {
  const http = await import("node:http");
  const { attachWebhook } = await import("../src/webhook.js");
  const got = [];
  const receiver = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => { got.push({ secret: req.headers["x-webhook-secret"], body: JSON.parse(b) }); res.end("ok"); });
  });
  await new Promise((r) => receiver.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${receiver.address().port}/hook`;

  const t = await setup();
  attachWebhook(t.service, { url, secret: "s3", log: {} });
  await vesselReply(t, { text: "HELLO BASE" });
  const body = "AIABK,419001342,A,12,1,0";
  t.r60.emit("sentence", `$${body}*${(await import("../src/ais/nmea.js")).checksum(body)}`);
  for (let i = 0; i < 50 && got.length < 2; i += 1) await new Promise((r) => setTimeout(r, 20));

  assert.equal(got.length, 2);
  assert.ok(got.every((g) => g.secret === "s3"));
  const reply = got.find((g) => g.body.event === "reply").body;
  assert.equal(reply.data.from, "419001342");
  assert.equal(reply.data.text, "HELLO BASE");
  assert.equal(reply.stationMmsi, "419000111");
  assert.equal(got.find((g) => g.body.event === "ack").body.data.ackType, 0);

  assert.equal(attachWebhook(t.service, { url: "" }), null);
  assert.throws(() => attachWebhook(t.service, { url: "ftp://x/y" }), /http/);
  t.close();
  receiver.close();
});
