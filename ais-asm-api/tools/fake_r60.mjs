// Simulated SAAB R60 for testing without hardware.
//   node tools/fake_r60.mjs [port] [stationMmsi]      (defaults: 8030 and 4194425)
// Streams AIS traffic (positions, static data, a safety broadcast) and answers every
// !AIABM/!AIBBM it receives with a $AIABK acknowledgement. For an addressed message (!AIABM) the
// "vessel" also sends a short reply back to the station, like a real ship answering the base station.
import net from "node:net";
import { buildFullMessageBits, armorPayload, intToBits, textToBits } from "../src/ais/encoder.js";
import { wrapSentence, checksum } from "../src/ais/nmea.js";

const port = Number(process.argv[2] || 8030);
const station = String(Number(process.argv[3] || 4194425)); // the base station the vessels reply to
const pad = (t, n) => (t.toUpperCase() + "@".repeat(n)).slice(0, n);

function sentence(formatter, bits, seq = "") {
  const { payload, fillBits } = armorPayload(bits);
  return wrapSentence(`${formatter},1,1,${seq},A,${payload},${fillBits}`);
}

function position(mmsi, lat, lon, sog, cog) {
  const bits =
    intToBits(1, 6) + intToBits(0, 2) + intToBits(mmsi, 30) + intToBits(0, 4) + intToBits(0, 8) +
    intToBits(Math.round(sog * 10), 10) + intToBits(1, 1) +
    intToBits(Math.round(lon * 600000) >>> 0 & 0xfffffff, 28) +
    intToBits(Math.round(lat * 600000) & 0x7ffffff, 27) +
    intToBits(Math.round(cog * 10), 12) + intToBits(Math.round(cog), 9) + intToBits(30, 6) +
    intToBits(0, 2) + intToBits(0, 3) + intToBits(0, 1) + intToBits(0, 19);
  return sentence("AIVDM", bits);
}

function staticData(mmsi, name, call, dest) {
  const bits =
    intToBits(5, 6) + intToBits(0, 2) + intToBits(mmsi, 30) + intToBits(0, 2) + intToBits(9074729, 30) +
    textToBits(pad(call, 7)) + textToBits(pad(name, 20)) + intToBits(70, 8) +
    intToBits(100, 9) + intToBits(20, 9) + intToBits(10, 6) + intToBits(10, 6) + intToBits(1, 4) +
    intToBits(0, 20) + intToBits(85, 8) + textToBits(pad(dest, 20)) + intToBits(0, 1) + intToBits(0, 1);
  const { payload, fillBits } = armorPayload(bits);
  const cut = 60;
  return [
    wrapSentence(`AIVDM,2,1,5,A,${payload.slice(0, cut)},0`),
    wrapSentence(`AIVDM,2,2,5,A,${payload.slice(cut)},${fillBits}`),
  ];
}

net.createServer((sock) => {
  console.log("client connected");
  const send = (s) => sock.write(s + "\r\n");
  let t = 0;

  staticData(419001989, "MT FORTUNE", "ATCJ2", "CHENNAI").forEach(send);
  staticData(413053000, "XIN TIAN JIN", "BPAQ", "INMAA").forEach(send);
  send(sentence("AIVDM", buildFullMessageBits({ type: 14, sourceMmsi: "419444800", text: "MRCC CHENNAI TEST BROADCAST" })));

  const timer = setInterval(() => {
    t += 1;
    send(position(419001989, 13.0831 + t * 0.0002, 80.37109 + t * 0.0003, 8.4, 79.2));
    send(position(413053000, 13.0943 - t * 0.0001, 80.30165 + t * 0.0001, 5.1, 166.6));
  }, 2000);

  let buf = "";
  sock.on("data", (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      console.log("RECEIVED:", line);
      const f = line.slice(1, line.lastIndexOf("*")).split(",");
      if (f[0] === "AIABM" && f.length === 9) {        // IEC layout
        const body = `AIABK,${f[4]},A,${f[6]},${f[3]},0`;
        send(`$${body}*${checksum(body)}`);
        console.log("  -> sent ABK ack for sequence", f[3]);
        setTimeout(() => {
          const reply = buildFullMessageBits({
            type: 12, sourceMmsi: String(Number(f[4])), destinationMmsi: station, text: "ROGER MESSAGE RECEIVED",
          });
          send(sentence("AIVDM", reply));
          console.log("  -> sent reply from", f[4], "to station", station);
        }, 1000);
      }
    }
  });
  sock.on("close", () => { clearInterval(timer); console.log("client disconnected"); });
  sock.on("error", () => {});
}).listen(port, "127.0.0.1", () => console.log(`Simulated R60 listening on 127.0.0.1:${port}`));
