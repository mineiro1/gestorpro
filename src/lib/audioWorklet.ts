// AudioWorklet module for real-time audio processing and level metering
// Replaces deprecated ScriptProcessorNode with high-performance audio thread processing
// Includes WeakSet module registration guard and reliable AnalyserNode RMS fallback.

const workletCode = `
class VolumeProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._volume = 0;
    this._lastUpdate = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) return true;

    const samples = input[0];
    let sum = 0;
    for (let i = 0; i < samples.length; i++) {
      sum += samples[i] * samples[i];
    }
    const rms = Math.sqrt(sum / samples.length);
    this._volume = Math.max(rms, this._volume * 0.85);

    const nowTime = typeof currentTime === 'number' ? currentTime : 0;
    if (nowTime - this._lastUpdate > 0.05) {
      this.port.postMessage({ volume: this._volume });
      this._lastUpdate = nowTime;
    }

    return true;
  }
}

registerProcessor('volume-processor', VolumeProcessor);
`;

const registeredContexts = new WeakSet<AudioContext>();
const registeringPromises = new WeakMap<AudioContext, Promise<void>>();

function createAnalyserMeter(
  audioContext: AudioContext,
  mediaStream: MediaStream,
  onVolumeChange: (vol: number) => void
): { node: null; disconnect: () => void } {
  const analyser = audioContext.createAnalyser();
  analyser.fftSize = 256;
  analyser.smoothingTimeConstant = 0.4;
  const source = audioContext.createMediaStreamSource(mediaStream);
  source.connect(analyser);

  const timeDomain = new Uint8Array(analyser.fftSize);
  let animId = 0;
  let stopped = false;

  const update = () => {
    if (stopped) return;
    try {
      analyser.getByteTimeDomainData(timeDomain);
      let sumSquares = 0;
      for (let i = 0; i < timeDomain.length; i++) {
        const normalized = (timeDomain[i] - 128) / 128;
        sumSquares += normalized * normalized;
      }
      const rms = Math.sqrt(sumSquares / timeDomain.length);
      onVolumeChange(rms);
    } catch {}
    animId = requestAnimationFrame(update);
  };
  update();

  return {
    node: null,
    disconnect: () => {
      stopped = true;
      if (animId) cancelAnimationFrame(animId);
      try { source.disconnect(); } catch {}
      try { analyser.disconnect(); } catch {}
    },
  };
}

async function ensureVolumeProcessorRegistered(audioContext: AudioContext): Promise<void> {
  if (registeredContexts.has(audioContext)) return;
  let pending = registeringPromises.get(audioContext);
  if (!pending) {
    pending = (async () => {
      const blob = new Blob([workletCode], { type: 'application/javascript' });
      const url = URL.createObjectURL(blob);
      try {
        await audioContext.audioWorklet.addModule(url);
        registeredContexts.add(audioContext);
      } finally {
        URL.revokeObjectURL(url);
      }
    })();
    registeringPromises.set(audioContext, pending);
  }
  await pending;
}

export async function createVolumeMeterWorklet(
  audioContext: AudioContext,
  mediaStream: MediaStream,
  onVolumeChange: (vol: number) => void
): Promise<{ node: AudioWorkletNode | null; disconnect: () => void }> {
  try {
    if (!mediaStream || mediaStream.getAudioTracks().length === 0) {
      return { node: null, disconnect: () => {} };
    }

    if (audioContext.state === 'suspended') {
      audioContext.resume().catch(() => {});
    }

    if (!audioContext.audioWorklet) {
      return createAnalyserMeter(audioContext, mediaStream, onVolumeChange);
    }

    try {
      await ensureVolumeProcessorRegistered(audioContext);
      const source = audioContext.createMediaStreamSource(mediaStream);
      const workletNode = new AudioWorkletNode(audioContext, 'volume-processor');

      workletNode.port.onmessage = (event) => {
        if (typeof event.data?.volume === 'number') {
          onVolumeChange(event.data.volume);
        }
      };

      source.connect(workletNode);

      return {
        node: workletNode,
        disconnect: () => {
          try { workletNode.port.onmessage = null; } catch {}
          try { source.disconnect(); } catch {}
          try { workletNode.disconnect(); } catch {}
        },
      };
    } catch (workletErr) {
      console.warn('[AudioWorklet] Fallback para AnalyserNode:', workletErr);
      return createAnalyserMeter(audioContext, mediaStream, onVolumeChange);
    }
  } catch (err) {
    console.warn('[AudioWorklet setup error, using silent fallback]:', err);
    return {
      node: null,
      disconnect: () => {},
    };
  }
}
