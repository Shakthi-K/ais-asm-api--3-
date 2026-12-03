// SQL Server storage (replaces the SQLite file of the Python version).
import sql from "mssql";
import { storedJson } from "./shared.js";

const SCHEMA = `
IF OBJECT_ID(N'dbo.vessels', N'U') IS NULL
CREATE TABLE dbo.vessels (
    mmsi          VARCHAR(9)    NOT NULL PRIMARY KEY,
    vessel_name   NVARCHAR(40)  NULL,
    first_seen    DATETIME2(0)  NOT NULL,
    last_seen     DATETIME2(0)  NOT NULL,
    message_count INT           NOT NULL DEFAULT 0
);

IF OBJECT_ID(N'dbo.ais_messages', N'U') IS NULL
CREATE TABLE dbo.ais_messages (
    id               BIGINT IDENTITY(1,1) PRIMARY KEY,
    mmsi             VARCHAR(9)     NULL,
    direction        VARCHAR(8)     NOT NULL DEFAULT 'RX',   -- RX | TX | DRYRUN
    message_type     INT            NULL,
    formatter        VARCHAR(10)    NULL,
    destination_mmsi VARCHAR(9)     NULL,
    dac              INT            NULL,
    fi               INT            NULL,
    decoded_data     NVARCHAR(MAX)  NULL,
    asm_data         NVARCHAR(MAX)  NULL,
    received_time    DATETIME2(0)   NOT NULL
);

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ais_messages_mmsi_id')
CREATE INDEX IX_ais_messages_mmsi_id ON dbo.ais_messages (mmsi, id DESC);

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_ais_messages_dest_id')
CREATE INDEX IX_ais_messages_dest_id ON dbo.ais_messages (destination_mmsi, id DESC);
`;


// Older databases may already have these tables with fewer columns. Add anything that is missing so
// inserts do not fail with "Invalid column name". (Existing data is left untouched.)
const MIGRATE = `
IF COL_LENGTH(N'dbo.ais_messages', N'direction') IS NULL
    ALTER TABLE dbo.ais_messages ADD direction VARCHAR(8) NOT NULL CONSTRAINT DF_ais_messages_direction DEFAULT 'RX';
IF COL_LENGTH(N'dbo.ais_messages', N'mmsi') IS NULL            ALTER TABLE dbo.ais_messages ADD mmsi VARCHAR(9) NULL;
IF COL_LENGTH(N'dbo.ais_messages', N'message_type') IS NULL    ALTER TABLE dbo.ais_messages ADD message_type INT NULL;
IF COL_LENGTH(N'dbo.ais_messages', N'formatter') IS NULL       ALTER TABLE dbo.ais_messages ADD formatter VARCHAR(10) NULL;
IF COL_LENGTH(N'dbo.ais_messages', N'destination_mmsi') IS NULL ALTER TABLE dbo.ais_messages ADD destination_mmsi VARCHAR(9) NULL;
IF COL_LENGTH(N'dbo.ais_messages', N'dac') IS NULL             ALTER TABLE dbo.ais_messages ADD dac INT NULL;
IF COL_LENGTH(N'dbo.ais_messages', N'fi') IS NULL              ALTER TABLE dbo.ais_messages ADD fi INT NULL;
IF COL_LENGTH(N'dbo.ais_messages', N'decoded_data') IS NULL    ALTER TABLE dbo.ais_messages ADD decoded_data NVARCHAR(MAX) NULL;
IF COL_LENGTH(N'dbo.ais_messages', N'asm_data') IS NULL        ALTER TABLE dbo.ais_messages ADD asm_data NVARCHAR(MAX) NULL;
IF COL_LENGTH(N'dbo.ais_messages', N'received_time') IS NULL
    ALTER TABLE dbo.ais_messages ADD received_time DATETIME2(0) NOT NULL CONSTRAINT DF_ais_messages_received DEFAULT SYSUTCDATETIME();
IF COL_LENGTH(N'dbo.vessels', N'vessel_name') IS NULL          ALTER TABLE dbo.vessels ADD vessel_name NVARCHAR(40) NULL;
`;

const UPSERT_VESSEL = `
MERGE dbo.vessels WITH (HOLDLOCK) AS t
USING (SELECT @mmsi AS mmsi) AS s ON t.mmsi = s.mmsi
WHEN MATCHED THEN
    UPDATE SET last_seen = @now, vessel_name = COALESCE(@name, t.vessel_name)
WHEN NOT MATCHED THEN
    INSERT (mmsi, vessel_name, first_seen, last_seen, message_count)
    VALUES (@mmsi, @name, @now, @now, 0);
`;

const INSERT_MESSAGE = `
INSERT INTO dbo.ais_messages
    (mmsi, direction, message_type, formatter, destination_mmsi, dac, fi, decoded_data, asm_data, received_time)
OUTPUT INSERTED.id
VALUES (@mmsi, @direction, @type, @formatter, @dest, @dac, @fi, @decoded, @asm, @now);
`;

export class MssqlDatabase {
  constructor(opts) {
    this.opts = opts;
    this.pool = null;
  }

  async init() {
    const o = this.opts;
    this.pool = await new sql.ConnectionPool({
      server: o.server,
      port: o.port,
      database: o.database,
      ...(o.windowsAuth
        ? { authentication: { type: "ntlm", options: { domain: o.domain, userName: o.user, password: o.password } } }
        : { user: o.user, password: o.password }),
      options: { encrypt: o.encrypt, trustServerCertificate: o.trustServerCertificate },
      pool: { max: 10, min: 0, idleTimeoutMillis: 30_000 },
    }).connect();
    await this.pool.request().batch(SCHEMA);
    await this.pool.request().batch(MIGRATE);
  }

  async storeVessel(mmsi, name = null) {
    await this.pool
      .request()
      .input("mmsi", sql.VarChar(9), mmsi)
      .input("name", sql.NVarChar(40), name || null)
      .input("now", sql.DateTime2(0), new Date())
      .query(UPSERT_VESSEL);
  }

  async storeAisMessage(decoded) {
    const mmsi = String(decoded.source_mmsi);
    await this.storeVessel(mmsi, decoded.vessel_name || null);
    const now = new Date();
    await this._insert({
      mmsi, direction: "RX", type: decoded.message_type, formatter: decoded.formatter,
      dest: decoded.destination_mmsi, dac: decoded.dac, fi: decoded.fi,
      decoded: storedJson(decoded), asm: decoded.asm_text || decoded.text || null, now,
    });
    await this.pool
      .request()
      .input("mmsi", sql.VarChar(9), mmsi)
      .input("now", sql.DateTime2(0), now)
      .query("UPDATE dbo.vessels SET message_count = message_count + 1, last_seen = @now WHERE mmsi = @mmsi");
  }

  async storeSentMessage(m) {
    const id = await this._insert({
      mmsi: m.sourceMmsi, direction: m.direction, type: m.type, formatter: m.formatter,
      dest: m.destinationMmsi, dac: m.dac, fi: m.fi,
      decoded: JSON.stringify({
        direction: m.direction, message_type: m.type, formatter: m.formatter,
        source_mmsi: m.sourceMmsi, destination_mmsi: m.destinationMmsi ?? null,
        dac: m.dac ?? null, fi: m.fi ?? null, content: m.text, raw_sentences: m.sentences,
      }),
      asm: m.text, now: new Date(),
    });
    if (m.destinationMmsi) await this.storeVessel(String(m.destinationMmsi));
    return id;
  }

  async _insert(v) {
    const r = await this.pool
      .request()
      .input("mmsi", sql.VarChar(9), v.mmsi == null ? null : String(v.mmsi))
      .input("direction", sql.VarChar(8), v.direction)
      .input("type", sql.Int, v.type ?? null)
      .input("formatter", sql.VarChar(10), v.formatter ?? null)
      .input("dest", sql.VarChar(9), v.dest == null ? null : String(v.dest))
      .input("dac", sql.Int, v.dac ?? null)
      .input("fi", sql.Int, v.fi ?? null)
      .input("decoded", sql.NVarChar(sql.MAX), v.decoded)
      .input("asm", sql.NVarChar(sql.MAX), v.asm == null ? null : String(v.asm))
      .input("now", sql.DateTime2(0), v.now)
      .query(INSERT_MESSAGE);
    return r.recordset[0].id;
  }

  async storeAck(ack) {
    await this._insert({
      mmsi: ack.destinationMmsi, direction: "ACK", type: ack.messageId, formatter: "AIABK",
      dest: null, dac: null, fi: null, decoded: JSON.stringify(ack), asm: ack.meaning, now: new Date(),
    });
  }

  /** Messages a vessel addressed to this station (Type 6 / 12), oldest first, newer than sinceId. */
  async getInbox({ destination, sinceId = 0, limit = 50 } = {}) {
    const r = await this.pool
      .request()
      .input("dest", sql.VarChar(9), destination)
      .input("since", sql.BigInt, sinceId)
      .input("limit", sql.Int, limit)
      .query(`
        SELECT * FROM dbo.ais_messages
        WHERE direction = 'RX' AND message_type IN (6, 12) AND destination_mmsi = @dest AND id > @since
        ORDER BY id ASC
        OFFSET 0 ROWS FETCH NEXT @limit ROWS ONLY`);
    return r.recordset;
  }

  async getVessels() {
    const r = await this.pool.request().query("SELECT * FROM dbo.vessels ORDER BY last_seen DESC");
    return r.recordset;
  }

  async getMessages({ mmsi = null, limit = 50, offset = 0 } = {}) {
    const r = await this.pool
      .request()
      .input("mmsi", sql.VarChar(9), mmsi)
      .input("offset", sql.Int, offset)
      .input("limit", sql.Int, limit)
      .query(`
        SELECT * FROM dbo.ais_messages
        WHERE @mmsi IS NULL OR mmsi = @mmsi OR destination_mmsi = @mmsi
        ORDER BY id DESC
        OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`);
    return r.recordset;
  }

  async close() {
    if (this.pool) await this.pool.close();
    this.pool = null;
  }
}
