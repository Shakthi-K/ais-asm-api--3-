// NMEA 0183 helpers shared by the encoder and decoder.

/** XOR checksum of the text between the leading "!"/"$" and the "*". Returns 2 hex digits. */
export function checksum(body) {
  let value = 0;
  for (const ch of body) value ^= ch.charCodeAt(0);
  return value.toString(16).toUpperCase().padStart(2, "0");
}

/** Validate "!....*HH" / "$....*HH" sentences. */
export function validateChecksum(sentence) {
  const s = sentence.trim();
  if (!/^[!$]/.test(s)) return false;
  const star = s.lastIndexOf("*");
  if (star < 0) return false;
  const given = s.slice(star + 1);
  if (!/^[0-9A-Fa-f]{2}$/.test(given)) return false;
  return checksum(s.slice(1, star)) === given.toUpperCase();
}

/** Build "!<body>*HH". */
export function wrapSentence(body) {
  return `!${body}*${checksum(body)}`;
}

/** MMSI must be 1..999999999 (same rule as the Python code). */
export function isValidMmsi(mmsi) {
  if (mmsi === null || mmsi === undefined) return false;
  const s = String(mmsi).trim();
  return /^\d{1,9}$/.test(s) && Number(s) >= 1;
}
