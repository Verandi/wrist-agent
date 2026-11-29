const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function toBase64(u8) {
  let out = "";
  let i = 0;
  const n = u8.length;
  for (; i + 2 < n; i += 3) {
    const v = (u8[i] << 16) | (u8[i + 1] << 8) | u8[i + 2];
    out += A[(v >> 18) & 63] + A[(v >> 12) & 63] + A[(v >> 6) & 63] + A[v & 63];
  }
  if (i < n) {
    const v = (u8[i] << 16) | ((i + 1 < n ? u8[i + 1] : 0) << 8);
    out += A[(v >> 18) & 63] + A[(v >> 12) & 63];
    out += i + 1 < n ? A[(v >> 6) & 63] : "=";
    out += "=";
  }
  return out;
}
