// Optional push notifications: POST every vessel reply and every delivery acknowledgement to a URL.
// Set WEBHOOK_URL (and optionally WEBHOOK_SECRET, sent as the x-webhook-secret header) in .env.
// Delivery is best effort (one attempt, 5 s timeout); the GET /api/inbox and /api/acks endpoints
// remain the reliable record.

function presentReply(d) {
  return {
    from: d.source_mmsi,
    to: d.destination_mmsi,
    messageType: d.message_type,
    dac: d.dac ?? null,
    fi: d.fi ?? null,
    text: d.asm_text || d.text || null,
  };
}

export function attachWebhook(service, { url, secret = "", timeoutMs = 5000, log = console, fetchImpl = fetch } = {}) {
  if (!url) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`WEBHOOK_URL is not a valid URL: ${url}`);
  }
  if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("WEBHOOK_URL must start with http:// or https://");

  const post = async (event, data) => {
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(secret ? { "x-webhook-secret": secret } : {}) },
        body: JSON.stringify({ event, stationMmsi: service.manager.localMmsi, time: new Date().toISOString(), data }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) log.warn?.(`Webhook ${event} got HTTP ${res.status} from ${parsed.host}`);
    } catch (err) {
      log.warn?.(`Webhook ${event} failed: ${err.message}`);
    }
  };

  service.on("reply", (d) => post("reply", presentReply(d)));
  service.on("ack", (a) => post("ack", a));
  return { url: `${parsed.origin}${parsed.pathname}` };
}
