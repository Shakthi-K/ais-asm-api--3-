// Express REST API.
import crypto from "node:crypto";
import fs from "node:fs";
import express from "express";
import { ApiError } from "./errors.js";
import { isValidMmsi } from "./ais/nmea.js";
import { AisDecoder } from "./ais/decoder.js";

const OPENAPI_JSON = fs.readFileSync(new URL("../openapi.json", import.meta.url), "utf8");
const SWAGGER_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>AIS ASM API</title>
<link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css"></head>
<body><div id="ui"></div>
<script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({ url: "/openapi.json", dom_id: "#ui" });</script>
</body></html>`;

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const sha = (s) => crypto.createHash("sha256").update(s).digest();

function presentMessage(row) {
  let decoded = null;
  try {
    decoded = row.decoded_data ? JSON.parse(row.decoded_data) : null;
  } catch {
    /* keep null */
  }
  return {
    id: Number(row.id),
    time: row.received_time,
    direction: row.direction,
    sourceMmsi: row.mmsi,
    destinationMmsi: row.destination_mmsi,
    messageType: row.message_type,
    formatter: row.formatter,
    dac: row.dac,
    fi: row.fi,
    text: row.asm_data,
    decoded,
  };
}

function intQuery(value, def, min, max) {
  if (value === undefined) return def;
  const n = Number(value);
  if (!Number.isInteger(n)) throw new ApiError(400, "INVALID_QUERY", "Query parameter must be an integer.");
  return Math.min(Math.max(n, min), max);
}

export function createApp({ service, apiKey = "" }) {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "32kb" }));

  // Unauthenticated liveness probe.
  app.get("/health", (req, res) => res.json({ ok: true }));

  // API documentation (no key needed to read it; every endpoint it describes still needs one).
  app.get("/openapi.json", (req, res) => res.type("application/json").send(OPENAPI_JSON));
  app.get("/docs", (req, res) => res.type("html").send(SWAGGER_HTML));

  const api = express.Router();

  api.use((req, res, next) => {
    if (!apiKey) return next();
    const header = req.get("authorization") || "";
    const given = req.get("x-api-key") || (header.startsWith("Bearer ") ? header.slice(7) : "");
    if (given && crypto.timingSafeEqual(sha(given), sha(apiKey))) return next();
    next(new ApiError(401, "UNAUTHORIZED", "Missing or invalid API key (x-api-key header)."));
  });

  api.get("/status", (req, res) => res.json(service.status()));

  // ---- R60 connection -----------------------------------------------------
  api.post("/r60/connect", wrap(async (req, res) => {
    await service.connect();
    res.json(service.status().r60);
  }));
  api.post("/r60/disconnect", (req, res) => {
    service.disconnect();
    res.json(service.status().r60);
  });

  // ---- vessels & traffic --------------------------------------------------
  api.get("/vessels", wrap(async (req, res) => {
    const rows = await service.db.getVessels();
    let list = rows.map((v) => ({
      mmsi: v.mmsi,
      name: v.vessel_name,
      firstSeen: v.first_seen,
      lastSeen: v.last_seen,
      messageCount: v.message_count,
      activeThisSession: service.manager.isActive(v.mmsi),
      baseStation: service.manager.isBaseStation(v.mmsi),
    }));
    if (req.query.active === "true") list = list.filter((v) => v.activeThisSession);
    res.json({ count: list.length, vessels: list });
  }));

  api.get("/traffic", (req, res) => {
    const limit = intQuery(req.query.limit, 50, 1, 200);
    res.json({ traffic: service.traffic.slice(-limit).reverse() });
  });

  // ---- messages -----------------------------------------------------------
  api.get("/messages", wrap(async (req, res) => {
    const mmsi = req.query.mmsi;
    if (mmsi !== undefined && !isValidMmsi(mmsi)) throw new ApiError(400, "INVALID_QUERY", "Invalid mmsi.");
    const rows = await service.db.getMessages({
      mmsi: mmsi === undefined ? null : String(Number(mmsi)),
      limit: intQuery(req.query.limit, 50, 1, 500),
      offset: intQuery(req.query.offset, 0, 0, 1_000_000),
    });
    res.json({ messages: rows.map(presentMessage) });
  }));

  api.post("/messages", wrap(async (req, res) => {
    const result = await service.sendMessage(req.body ?? {});
    res.status(result.transmitted ? 201 : 200).json(result);
  }));

  // Replies from vessels addressed to this station (Type 6 / 12), oldest first. Poll with sinceId.
  api.get("/inbox", wrap(async (req, res) => {
    const station = service.manager.localMmsi;
    if (!station) throw new ApiError(503, "STATION_MMSI_UNKNOWN", "The station MMSI is not set.");
    const sinceId = intQuery(req.query.sinceId, 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = intQuery(req.query.limit, 50, 1, 200);
    const rows = await service.db.getInbox({ destination: station, sinceId, limit });
    const messages = rows.map(presentMessage);
    res.json({ stationMmsi: station, messages, nextSinceId: messages.length ? messages[messages.length - 1].id : sinceId });
  }));

  api.get("/acks", (req, res) => {
    let acks = service.acks.slice().reverse();
    if (req.query.mmsi !== undefined) acks = acks.filter((a) => a.destinationMmsi === String(Number(req.query.mmsi)));
    if (req.query.sentId !== undefined) acks = acks.filter((a) => a.sentMessageId === Number(req.query.sentId));
    res.json({ acks });
  });

  // ---- decoder tool (paste a sentence) -----------------------------------
  api.post("/decode", wrap(async (req, res) => {
    const sentence = req.body?.sentence;
    if (typeof sentence !== "string") throw new ApiError(400, "INVALID_FIELD", '"sentence" is required.');
    try {
      const decoded = new AisDecoder().decodeSentence(sentence);
      if (!decoded) return res.json({ complete: false, note: "This is one fragment of a multipart message; /decode handles single-sentence messages only." });
      const { binary_message, ...rest } = decoded; // eslint-disable-line no-unused-vars
      res.json({ complete: true, decoded: rest });
    } catch (err) {
      throw new ApiError(422, "DECODE_FAILED", err.message);
    }
  }));

  // ---- station settings ---------------------------------------------------
  api.get("/config", (req, res) => res.json(service.configStore.get()));
  api.patch("/config", (req, res) => {
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
      throw new ApiError(400, "INVALID_BODY", "Send a JSON object of settings to change.");
    }
    res.json(service.updateConfig(req.body));
  });

  app.use("/api", api);

  app.use((req, res) => res.status(404).json({ error: { code: "NOT_FOUND", message: "Route not found." } }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof ApiError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
    }
    if (err.type === "entity.parse.failed") {
      return res.status(400).json({ error: { code: "INVALID_JSON", message: "Request body is not valid JSON." } });
    }
    console.error(err);
    res.status(500).json({ error: { code: "INTERNAL_ERROR", message: "Internal server error." } });
  });

  return app;
}
