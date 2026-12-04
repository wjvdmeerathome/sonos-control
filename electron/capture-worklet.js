// Verzamelt stereo-samples in blokken van 1152 (één mp3-frame) en geeft ze als 16-bit door.
class PcmTap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.n = 1152;
    this.l = new Int16Array(this.n);
    this.r = new Int16Array(this.n);
    this.i = 0;
  }
  process(inputs) {
    const ch = inputs[0] || [];
    const L = ch[0], R = ch[1] || ch[0];
    const len = L ? L.length : 128;
    for (let k = 0; k < len; k++) {
      const a = L ? L[k] : 0, b = R ? R[k] : 0;
      this.l[this.i] = Math.max(-1, Math.min(1, a)) * 0x7fff;
      this.r[this.i] = Math.max(-1, Math.min(1, b)) * 0x7fff;
      if (++this.i === this.n) {
        this.port.postMessage([this.l, this.r], [this.l.buffer, this.r.buffer]);
        this.l = new Int16Array(this.n);
        this.r = new Int16Array(this.n);
        this.i = 0;
      }
    }
    return true;
  }
}
registerProcessor('pcm-tap', PcmTap);
