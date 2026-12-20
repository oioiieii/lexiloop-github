class MicrophoneCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.phase = 0;
    this.sum = 0;
    this.count = 0;
    this.frame = new Int16Array(1280);
    this.offset = 0;
    this.port.onmessage = () => {
      this.phase = this.sum = this.count = this.offset = 0;
    };
  }

  process(inputs) {
    const channel = inputs[0][0];
    if (!channel) return true;
    for (const sample of channel) {
      this.sum += sample;
      this.count++;
      this.phase += 16000;
      if (this.phase < sampleRate) continue;
      this.phase -= sampleRate;
      const value = Math.max(-1, Math.min(1, this.sum / this.count));
      this.frame[this.offset++] = value * 32767;
      this.sum = this.count = 0;
      if (this.offset === this.frame.length) {
        this.port.postMessage(this.frame.buffer, [this.frame.buffer]);
        this.frame = new Int16Array(1280);
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor('microphone-capture', MicrophoneCapture);
