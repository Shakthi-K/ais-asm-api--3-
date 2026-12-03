/** JSON stored with each received message (raw bit-string of the whole message is dropped to save space). */
export function storedJson(decoded) {
  const { binary_message, ...rest } = decoded; // eslint-disable-line no-unused-vars
  return JSON.stringify(rest);
}
