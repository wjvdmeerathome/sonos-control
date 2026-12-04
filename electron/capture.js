'use strict';
// Vangt het geluid van Windows op en stuurt het als mp3 (192 kbit/s) naar het hoofdproces.
(async () => {
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
    stream.getVideoTracks().forEach(t => t.stop());
    if (!stream.getAudioTracks().length) throw new Error('Het geluid van Windows kon niet worden opgevangen');
    const ctx = new AudioContext({ sampleRate: 44100 });
    await ctx.audioWorklet.addModule('capture-worklet.js');
    const src = ctx.createMediaStreamSource(stream);
    const tap = new AudioWorkletNode(ctx, 'pcm-tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
    const mute = ctx.createGain();
    mute.gain.value = 0; // de tap moet aan de uitgang hangen om te blijven lopen, maar zonder geluid
    src.connect(tap).connect(mute).connect(ctx.destination);
    const enc = new lamejs.Mp3Encoder(2, 44100, 192);
    let pending = [];
    let size = 0;
    tap.port.onmessage = ({ data: [l, r] }) => {
      const mp3 = enc.encodeBuffer(l, r);
      if (!mp3.length) return;
      pending.push(mp3);
      size += mp3.length;
      if (size < 4096) return; // ongeveer 0,17 s per bericht
      const out = new Uint8Array(size);
      let o = 0;
      for (const p of pending) { out.set(new Uint8Array(p.buffer, p.byteOffset, p.length), o); o += p.length; }
      pending = []; size = 0;
      window.pcAudio.send(out);
    };
    await ctx.resume();
    window.pcAudio.ready();
  } catch (e) {
    window.pcAudio.ready(e && e.message ? e.message : String(e));
  }
})();
