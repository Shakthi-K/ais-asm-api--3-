import { MemoryDatabase } from "./memory.js";
import { MssqlDatabase } from "./mssql.js";
import { SqliteDatabase } from "./sqlite.js";

export function createDatabase(env = process.env) {
  const driver = (env.DB_DRIVER || "mssql").toLowerCase();
  if (driver === "memory") return new MemoryDatabase();
  if (driver === "sqlite") return new SqliteDatabase({ file: env.DB_FILE || "database/ais_database.db" });
  if (driver !== "mssql") throw new Error(`Unknown DB_DRIVER "${driver}" (use sqlite, mssql or memory).`);

  const windowsAuth = (env.DB_AUTH || "sql").toLowerCase() === "windows";
  for (const key of ["DB_SERVER", "DB_NAME", "DB_USER", "DB_PASSWORD"]) {
    if (!env[key]) throw new Error(`Missing ${key} in environment (.env).`);
  }
  // A named instance (HOST\\INSTANCE) is found through SQL Browser unless DB_PORT is set.
  const isInstance = env.DB_SERVER.includes("\\");
  return new MssqlDatabase({
    server: env.DB_SERVER,
    port: env.DB_PORT ? Number(env.DB_PORT) : isInstance ? undefined : 59207, // an explicit DB_PORT always wins
    windowsAuth,
    domain: env.DB_DOMAIN || undefined,
    database: env.DB_NAME,
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    encrypt: env.DB_ENCRYPT === "true",
    trustServerCertificate: env.DB_TRUST_SERVER_CERTIFICATE !== "false",
  });
}
