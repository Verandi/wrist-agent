// Reads the start of a SILK frame (Opus "SILK-only" packet, 20 ms, mono) with a minimal range decoder:
// the encoder's voice-activity flag and the first quantized gain index (0..63, about 1.4 dB per step).
// The gain follows the loudness of the residual signal, so a voice close to the watch scores well above
// music or a TV in the room, which the encoder's own VAD flag also marks as "voice".
// Reference: RFC 6716, sections 4.1 (range decoder) and 4.2.7 (SILK frame header).
const TYPE_VAD = [232, 158, 10, 0];
const TYPE_NOVAD = [230, 0];
const GAIN = [
  [224, 112, 44, 15, 3, 2, 1, 0],
  [254, 237, 192, 132, 70, 23, 4, 0],
  [255, 252, 226, 155, 61, 11, 2, 0],
];
const UNI8 = [224, 192, 160, 128, 96, 64, 32, 0];
const TOP = 2147483648;
const BOT = 8388608;

// b: Uint8Array, off: first byte after the TOC, end: end of the packet. Returns {vad, gain} (gain -1 if unknown).
export function silkHeader(b, off, end) {
  let p = off;
  const rd = () => (p < end ? b[p++] : 0);
  let rng = 128;
  let rem = rd();
  let val = 127 - (rem >> 1);
  const norm = () => {
    while (rng <= BOT) {
      rng *= 256;
      const sym = rem;
      rem = rd();
      const s2 = ((sym << 8) | rem) >> 1;
      val = (val * 256 + (255 & ~s2)) % TOP;
    }
  };
  norm();
  const bit = (logp) => {
    const s = Math.floor(rng / (1 << logp));
    const one = val < s;
    if (one) rng = s;
    else { val -= s; rng -= s; }
    norm();
    return one ? 1 : 0;
  };
  const icdf = (t) => {
    let s = rng;
    const r = Math.floor(rng / 256);
    let k = -1;
    let prev;
    do { prev = s; s = r * t[++k]; } while (val < s);
    val -= s;
    rng = prev - s;
    norm();
    return k;
  };
  const vad = bit(1);
  const lbrr = bit(1);
  if (lbrr) return { vad, gain: -1 };
  const typeOff = vad ? icdf(TYPE_VAD) + 2 : icdf(TYPE_NOVAD);
  const gain = (icdf(GAIN[typeOff >> 1]) << 3) + icdf(UNI8);
  return { vad, gain };
}
