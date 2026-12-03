// TCP link to the SAAB R60. Port of AISEthernetInterface, event based, with auto-reconnect.
import net from "node:net";
import { EventEmitter } from "node:events";

const TX_PREFIXES = ["!AIABM,", "!AIBBM,", "!AIVDM,", "!AIVDO,", "!ABABM,", "!ABBBM,"];
const MAX_LINE = 64 * 1024;

function coded(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export class R60Interface extends EventEmitter {
  constructor({ host, port, connectTimeoutMs = 5000 } = {}) {
    super();
    this.host = host;
    this.port = Number(port);
    this.connectTimeoutMs = connectTimeoutMs;
    this.txEnabled = false;
    this.autoReconnect = false;

    this.sock = null;
    this._connected = false;
    this._buf = "";
    this._manualClose = false;
    this._retryDelay = 2000;
    this._timer = null;
  }

  get connected() {
    return this._connected && this.sock !== null;
  }

  setTransmission(enable) {
    this.txEnabled = Boolean(enable);
  }

  connect() {
    if (this.connected) return Promise.resolve();
    this._manualClose = false;
    this._clearTimer();

    return new Promise((resolve, reject) => {
      const sock = new net.Socket();
      this.sock = sock;
      let settled = false;

      sock.setTimeout(this.connectTimeoutMs);
      sock.once("connect", () => {
        settled = true;
        this._connected = true;
        this._buf = "";
        this._retryDelay = 2000;
        sock.setTimeout(0);
        sock.setKeepAlive(true, 10_000);
        this.emit("connected");
        resolve();
      });
      sock.on("timeout", () => {
        if (!settled) sock.destroy(coded("ETIMEDOUT", "Connection to SAAB R60 timed out."));
      });
      sock.on("data", (chunk) => this._onData(chunk));
      sock.on("error", (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        } else {
          this.emit("socket-error", err);
        }
      });
      sock.on("close", () => {
        const wasConnected = this._connected;
        this._connected = false;
        if (this.sock === sock) this.sock = null;
        if (wasConnected) this.emit("disconnected");
        if (this.autoReconnect && !this._manualClose) this._scheduleReconnect();
      });

      sock.connect(this.port, this.host);
    });
  }

  _scheduleReconnect() {
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.connect().catch(() => {});
    }, this._retryDelay);
    this._retryDelay = Math.min(this._retryDelay * 2, 30_000);
  }

  _clearTimer() {
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
  }

  _onData(chunk) {
    this._buf += chunk.toString("latin1");
    let nl;
    while ((nl = this._buf.indexOf("\n")) >= 0) {
      const line = this._buf.slice(0, nl).trim();
      this._buf = this._buf.slice(nl + 1);
      if (line) this.emit("sentence", line);
    }
    if (this._buf.length > MAX_LINE) this._buf = ""; // garbage without line breaks
  }

  /** Write one NMEA sentence (CRLF appended). */
  send(sentence) {
    if (!this.txEnabled) {
      return Promise.reject(coded("TX_DISABLED", "AIS transmission is disabled in the station settings."));
    }
    if (!this.connected) return Promise.reject(coded("NOT_CONNECTED", "Not connected to SAAB R60."));
    const s = sentence.trim();
    if (!TX_PREFIXES.some((p) => s.startsWith(p))) {
      return Promise.reject(coded("BAD_SENTENCE", `Invalid AIS NMEA sentence for transmission: ${s.slice(0, 10)}...`));
    }
    return new Promise((resolve, reject) => {
      this.sock.write(s + "\r\n", "ascii", (err) => (err ? reject(err) : resolve()));
    });
  }

  /** Stop and do not reconnect. */
  disconnect() {
    this._manualClose = true;
    this.autoReconnect = false;
    this._clearTimer();
    if (this.sock) this.sock.destroy();
    this.sock = null;
    this._connected = false;
  }
}
