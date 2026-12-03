import "dotenv/config";
import { ConfigStore } from "./config.js";
import { createDatabase } from "./db/index.js";
import { R60Interface } from "./r60.js";
import { AisService } from "./service.js";
import { createApp } from "./app.js";
import { attachWebhook } from "./webhook.js";

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";
const API_KEY = process.env.API_KEY || "";
const loopback = ["127.0.0.1", "::1", "localhost"].includes(HOST);

if (!API_KEY && !loopback) {
  console.error("Refusing to listen on a non-loopback address without API_KEY (this API can transmit on AIS).");
  process.exit(1);
}
if (!API_KEY) console.warn("Warning: API_KEY is not set; the API is unauthenticated (loopback only).");

const configStore = new ConfigStore(process.env.CONFIG_FILE || "station_config.json");
const cfg = configStore.get();

const db = createDatabase();
await db.init();
console.log(`Database ready (${process.env.DB_DRIVER || "mssql"}).`);

const r60 = new R60Interface({ host: cfg.r60_ip, port: cfg.r60_port });
const service = new AisService({ configStore, db, r60 });
await service.start();
const hook = attachWebhook(service, { url: process.env.WEBHOOK_URL, secret: process.env.WEBHOOK_SECRET });
if (hook) console.log(`Webhook enabled: replies and acknowledgements are posted to ${hook.url}`);

const server = createApp({ service, apiKey: API_KEY }).listen(PORT, HOST, () => {
  console.log(`AIS ASM API listening on http://${HOST}:${PORT}`);
  console.log(`Station MMSI ${service.manager.localMmsi} | TX ${cfg.enable_transmission ? "ENABLED" : "locked"} | format ${cfg.abm_format}`);
});

async function shutdown() {
  console.log("\nShutting down...");
  server.close();
  await service.stop();
  await db.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
