# AIS ASM API (Node.js)

Node.js port of the Python "Transas ASM" console for the SAAB R60. The console menu is replaced by a REST API, so any system can send addressed/broadcast messages to vessels. Data is stored in SQL Server.

## Run

```bash
npm install
copy .env.example .env      # then edit: API_KEY, DB_* values
npm start
```

Needs Node 18+ (Node 22.13+ for the `sqlite` option). The tables (`vessels`, `ais_messages`) are created automatically on first start.

**No SQL Server on this PC?** Set `DB_DRIVER=sqlite` in `.env`. Data is kept in one file (`DB_FILE`, default `database/ais_database.db`), like the old Python tool. No other `DB_*` lines are needed. For a quick test that saves nothing, use `DB_DRIVER=memory`.

`station_config.json` uses the same keys as the Python version, plus `abm_format` and `auto_connect`. **`enable_transmission` ships as `false`** (the safety lock).

## Sending a message to a vessel

Every request needs the header `x-api-key: <API_KEY>` (if API_KEY is set).

```bash
# 1. Try it first without transmitting (builds the sentences, logs it as DRYRUN)
curl -X POST http://127.0.0.1:3000/api/messages -H "x-api-key: KEY" -H "content-type: application/json" \
  -d '{"type":12,"destinationMmsi":"419001342","text":"PROCEED TO PILOT STATION","dryRun":true}'

# 2. Unlock transmission (the old "TX lock" setting)
curl -X PATCH http://127.0.0.1:3000/api/config -H "x-api-key: KEY" -H "content-type: application/json" \
  -d '{"enable_transmission":true}'

# 3. Send for real
curl -X POST http://127.0.0.1:3000/api/messages -H "x-api-key: KEY" -H "content-type: application/json" \
  -d '{"type":12,"destinationMmsi":"419001342","text":"PROCEED TO PILOT STATION"}'
```

`POST /api/messages` body:

| field | used by | notes |
|---|---|---|
| `type` | all | `6` addressed ASM, `8` broadcast ASM, `12` addressed safety text, `14` broadcast safety text |
| `destinationMmsi` | 6, 12 | 1 to 9 digits |
| `dac`, `fi` | 6, 8 | defaults 1 and 0 (DAC 0 = test) |
| `text` | all | upper-cased; characters outside the AIS 6-bit set become spaces (reported in `replacedCharacters`). Max 100 chars (6, 8), 156 (12), 161 (14) |
| `dryRun` | all | `true` = build and log only |

If the database write fails, the send still succeeds: the response has `"logged": false` and a `logError` explaining why (a real transmission is never reported as an error just because logging failed).

Responses: `201` sent, `200` dry run, `400` validation, `403 TX_LOCKED`, `503 R60_NOT_CONNECTED`, `502 TX_FAILED`.

## Other endpoints

| | |
|---|---|
| `GET /health` | no auth, liveness |
| `GET /api/status` | R60 link, station MMSI, TX state, receive counters |
| `POST /api/r60/connect`, `/disconnect` | manual link control (it also auto-connects and auto-reconnects) |
| `GET /api/vessels?active=true` | vessels from the DB (`activeThisSession`, `baseStation` flags) |
| `GET /api/traffic?limit=50` | latest decoded traffic (replaces "Live Monitor") |
| `GET /api/messages?mmsi=&limit=&offset=` | history from the DB (RX / TX / DRYRUN) |
| `GET /api/inbox?sinceId=` | replies from vessels addressed to this station (poll with `sinceId`) |
| `GET /api/acks?mmsi=&sentId=` | `$AIABK` delivery acknowledgements from the R60, linked to the sent message by `sentMessageId` |
| `POST /api/decode` `{"sentence":"!AIVDM,..."}` | manual decoder |
| `GET/PATCH /api/config` | IP, port, local MMSI, TX lock, channel (`A`/`B`/`AB`), fragment size, `abm_format` |

## API documentation (OpenAPI / Swagger)

- `GET /openapi.json` is the OpenAPI 3.0 spec. Give this file to your client; it imports into Postman, Insomnia, or any code generator.
- `GET /docs` is an interactive Swagger UI (loads its page assets from unpkg.com, so it needs internet access in the browser). Use the **Authorize** button to enter the API key, then "Try it out".
- Both are readable without the API key. Every `/api/...` call still needs it.
- The spec is the file `openapi.json` in the project root.

## Docker

```bash
copy .env.example .env     # set API_KEY (required in Docker) and the DB_* values
docker compose up -d --build
```

- The API is on port 3000. Inside the container it listens on `0.0.0.0`, so it refuses to start without `API_KEY`.
- Settings, including the TX lock, are saved to the `ais-data` volume (`/data/station_config.json`). The bundled `station_config.json` seeds it on first run only. After that, change settings with `PATCH /api/config`.
- In `.env`, `DB_SERVER` must be reachable *from the container*. `localhost` means the container itself. Use the host machine's name or IP.
- The container must also reach the R60 (`r60_ip`:`r60_port`) over the network.
- Named SQL Server instances (like `HOST\INSTANCE`) are located through UDP 1434, which Docker Desktop often blocks. If the connection fails, set the instance to a fixed TCP port and use `DB_SERVER=host` with `DB_PORT=<that port>`.
- Check the container: `docker compose ps` shows health from `/health`.

## Replies and acknowledgements from vessels

Two different things come back after you send a message:

1. **Delivery acknowledgement:** the R60 reports whether the vessel received your message (`$AIABK`). Read it with `GET /api/acks?sentId=<id>`, where `<id>` is the `id` in the send response. `ackType: 0` means the vessel received it. Acknowledgements are also saved to the database (direction `ACK`).
2. **A reply message from the vessel:** if the vessel sends a Type 6 or Type 12 message back to your base station, it is saved and available at `GET /api/inbox`. This shows only messages addressed to your station. Poll it with `sinceId`:

```bash
curl "http://127.0.0.1:3000/api/inbox?sinceId=0" -H "x-api-key: KEY"
# response: {"stationMmsi":"4194425","messages":[{"id":12,"sourceMmsi":"419001989","text":"ROGER MESSAGE RECEIVED",...}],"nextSinceId":12}
# next call:  /api/inbox?sinceId=12   (returns only newer replies)
```

**Push instead of polling (optional):** set `WEBHOOK_URL` (and `WEBHOOK_SECRET`) in `.env`. The API then sends an HTTP POST to that URL for every vessel reply and every acknowledgement, with the secret in the `x-webhook-secret` header:

```json
{"event":"reply","stationMmsi":"4194425","time":"...","data":{"from":"419001989","to":"4194425","messageType":12,"dac":null,"fi":null,"text":"ROGER MESSAGE RECEIVED"}}
{"event":"ack","stationMmsi":"4194425","time":"...","data":{"destinationMmsi":"419001989","messageId":12,"sequenceId":0,"ackType":0,"meaning":"Message received by addressed AIS unit","sentMessageId":6}}
```

The webhook makes one attempt per event (5 s timeout) with no retries, so treat `/api/inbox` and `/api/acks` as the reliable record and use the webhook as a quick notification.

The fake R60 (`node tools/fake_r60.mjs`) now answers every addressed message with an acknowledgement and then a reply from the "vessel", so you can try all of this without hardware.

## Important: sentence format (`abm_format`)

The Python tool put a complete AIS message (header and source MMSI included) into `!AIABM`/`!AIBBM`, with no message-ID field and a letter channel. Per IEC 61162-1 the ABM/BBM sentence should carry only the application data, a message-ID field (6/8/12/14) and a numeric channel (1=A, 2=B, 3=both). The transponder builds the AIS header itself.

- `"abm_format": "iec"` (default) follows the standard.
- `"abm_format": "legacy"` reproduces the Python output exactly (verified byte-for-byte in `test/ais.test.js`).

The Python version was only ever dry-run in your log, so I couldn't confirm which one the R60 accepts. Check the R60 interface manual, and test on a non-live setup (DAC 0 / FI 0) first. If the `iec` format doesn't produce an `ABK` acknowledgement, try `legacy`.

## Differences from the Python version

- SQL Server instead of SQLite; messages have a `direction` column (RX / TX / DRYRUN).
- ABM/BBM sequence ID rotates 0-3 so `$AIABK` acknowledgements can be matched to a send.
- Multipart fragments expire after 30 s instead of staying in memory forever.
- Local MMSI is normalised (`004194425` and `4194425` are the same station).
- No console menu, GUI or demo-injection mode. Use `dryRun` and `/api/decode` instead.

## Security

This API can make a real radio transmit. It binds to `127.0.0.1` by default, and refuses to start on any other address without `API_KEY`. Keep the TX lock on except when sending.

## Tests

`npm test` covers the encoder (including Python parity), decoder round-trips, and the API using a fake R60.
