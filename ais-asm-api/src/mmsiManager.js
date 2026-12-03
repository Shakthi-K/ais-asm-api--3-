// Tracks vessel / base-station / own-station MMSIs. Port of MMSIManager.
import { isValidMmsi } from "./ais/nmea.js";

export class MMSIManager {
  constructor(log = console) {
    this.log = log;
    this.receivedMmsis = []; // insertion order kept, like the Python list
    this._received = new Set();
    this.baseStationMmsis = [];
    this._bases = new Set();
    this.localMmsi = null;
  }

  /** Returns false if rejected (invalid, or a different AIVDO MMSI when not manual). */
  setLocalMmsi(mmsi, manual = false) {
    if (!isValidMmsi(mmsi)) return false;
    const m = String(Number(mmsi)); // "004194425" -> "4194425", same form the decoder emits

    if (this.localMmsi !== null && !manual) {
      if (this.localMmsi !== m) {
        this.log.warn?.(`Different AIVDO MMSI detected: ${m}`);
        return false;
      }
      return true;
    }
    this.localMmsi = m;
    if (this._received.delete(m)) this.receivedMmsis = this.receivedMmsis.filter((x) => x !== m);
    return true;
  }

  registerReceived(mmsi) {
    if (!isValidMmsi(mmsi)) return;
    const m = String(Number(mmsi));
    if (m === this.localMmsi || this._received.has(m)) return;
    this._received.add(m);
    this.receivedMmsis.push(m);
  }

  registerBaseStation(mmsi) {
    if (!isValidMmsi(mmsi)) return;
    const m = String(Number(mmsi));
    if (this._bases.has(m)) return;
    this._bases.add(m);
    this.baseStationMmsis.push(m);
  }

  isActive(mmsi) {
    return this._received.has(String(Number(mmsi)));
  }

  isBaseStation(mmsi) {
    return this._bases.has(String(Number(mmsi)));
  }

  processDecoded(decoded) {
    if (!decoded) return;
    const { message_type: type, source_mmsi: source, formatter } = decoded;

    if (formatter === "AIVDO") {
      this.setLocalMmsi(source);
      return;
    }
    if (type === 4 || type === 11) {
      this.registerBaseStation(decoded.station_mmsi ?? source);
      return;
    }
    if (formatter === "AIVDM") this.registerReceived(source);
  }
}
