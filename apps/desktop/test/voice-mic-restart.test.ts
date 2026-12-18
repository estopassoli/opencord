import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// RNNoise de verdade precisa de AudioWorklet (não existe no jsdom); a trilha falsa já se diz processada por ele
vi.mock('../src/voice/noise', () => {
  const micProcessorName = (denoise: boolean, gate: object | null) =>
    [denoise ? 'rnnoise' : '', gate ? 'gate' : ''].filter(Boolean).join('+') || null;
  class MicProcessor {
    readonly name: string;
    constructor(readonly options: { denoise: boolean; gate: object | null; onDenoiseFailed(e: unknown): void }) {
      this.name = micProcessorName(options.denoise, options.gate)!;
    }
  }
  return { MicProcessor, micProcessorName };
});

/** MediaStreamTrack mínimo: o gate liga/desliga `enabled`; o VAD mede um clone */
class FakeTrack {
  enabled = true;
  readonly clones: FakeTrack[] = [];
  clone() {
    const c = new FakeTrack();
    this.clones.push(c);
    return c;
  }
  stop() {}
}

/** LocalAudioTrack com RNNoise: cada reinício troca a trilha publicada por outra, que nasce ligada */
class FakeMic extends EventEmitter {
  isMuted = false;
  current = new FakeTrack();
  get mediaStreamTrack() {
    return this.current;
  }
  processor: { name: string } | undefined = { name: 'rnnoise' };
  /** processadores que não conseguem ligar */
  broken: string[] = [];
  getProcessor() {
    return this.processor;
  }
  async setProcessor(p: { name: string }) {
    if (this.broken.some((b) => p.name.includes(b))) throw new Error('não ligou');
    this.processor = p;
  }
  async stopProcessor() {
    this.processor = undefined;
  }
  async restartTrack() {}
  async mute() {
    this.isMuted = true;
  }
  async unmute() {
    this.isMuted = false;
  }
  async getRTCStatsReport() {
    return undefined;
  }
  /** o que o livekit-client faz sozinho (fone desligou e voltou, reconexão completa) */
  restartedByLiveKit() {
    this.current = new FakeTrack();
    this.emit('restarted', this);
  }
}

/** salas criadas pelo motor (o new Room do livekit-client vira esta) */
const rooms: FakeRoom[] = [];

class FakeRoom extends EventEmitter {
  readonly remoteParticipants = new Map();
  readonly canPlaybackAudio = true;
  readonly mic = new FakeMic();
  published = false;
  readonly localParticipant = {
    identity: 'eu',
    name: 'eu',
    connectionQuality: 'excellent',
    getTrackPublication: (source: string) =>
      source === 'microphone' && this.published ? { source, track: this.mic, isMuted: false } : undefined,
    setMicrophoneEnabled: async () => {
      this.publish();
    },
  };
  constructor() {
    super();
    rooms.push(this);
  }
  publish() {
    this.published = true;
    this.emit('localTrackPublished', { source: 'microphone', track: this.mic });
  }
  async connect() {}
  async switchActiveDevice() {}
  async disconnect() {}
  registerByteStreamHandler() {}
}

vi.mock('livekit-client', async (orig) => ({ ...(await orig<typeof import('livekit-client')>()), Room: FakeRoom }));

// sala em silêncio: o VAD mede -240 dB e o gate fica fechado
class FakeAudioContext {
  createMediaStreamSource() {
    return { connect() {} };
  }
  createAnalyser() {
    return { fftSize: 1024, getFloatTimeDomainData: (b: Float32Array) => b.fill(0) };
  }
  async close() {}
}

const prefs = {
  inputDeviceId: null,
  outputDeviceId: null,
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  inputMode: 'vad' as const,
  vadAuto: false,
  vadThresholdDb: -50,
  inputVolume: 1,
  outputVolume: 1,
};

const callbacks = {
  onParticipants() {},
  onConnectionLost() {},
  onReconnected() {},
  onDisconnected() {},
  onStreamEnded() {},
  onStats() {},
};

async function joinQuietCall() {
  const { VoiceEngine } = await import('../src/voice/engine');
  const engine = new VoiceEngine(callbacks, prefs);
  await engine.connect('wss://sfu', 'token', { canSpeak: true, selfMute: false, selfDeaf: false });
  await vi.advanceTimersByTimeAsync(1000);
  return { engine, room: rooms.at(-1)! };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('AudioContext', FakeAudioContext);
  vi.stubGlobal(
    'MediaStream',
    class {
      constructor(readonly tracks: unknown[]) {}
    },
  );
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('microfone reiniciado pelo livekit-client', () => {
  it('em silêncio, o gate fecha a trilha publicada', async () => {
    const { room } = await joinQuietCall();
    expect(room.mic.current.enabled).toBe(false);
  });

  it('fone que desliga e volta: o VAD passa a medir a trilha nova e o gate a fecha', async () => {
    const { room } = await joinQuietCall();
    room.mic.restartedByLiveKit();
    const fresh = room.mic.current;
    await vi.advanceTimersByTimeAsync(1000);
    // sem isso a trilha nova ficava ligada para sempre: todos ouviam o ruído de fundo (chiado) sem parar
    expect(fresh.enabled).toBe(false);
    expect(fresh.clones).toHaveLength(1);
  });

  it('reconexão completa (despublica, reinicia, republica): o gate volta sobre a trilha nova', async () => {
    const { room } = await joinQuietCall();
    room.published = false;
    room.mic.restartedByLiveKit();
    const fresh = room.mic.current;
    room.publish();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fresh.enabled).toBe(false);
    expect(fresh.clones).toHaveLength(1);
  });
});

describe('sensibilidade automática no motor de voz', () => {
  async function join(broken: string[], onNoiseFilterFailed = vi.fn()) {
    const { VoiceEngine } = await import('../src/voice/engine');
    const engine = new VoiceEngine({ ...callbacks, onNoiseFilterFailed }, { ...prefs, vadAuto: true });
    const connecting = engine.connect('wss://sfu', 'token', { canSpeak: true, selfMute: false, selfDeaf: false });
    const room = rooms.at(-1)!;
    room.mic.broken = broken;
    room.mic.processor = undefined;
    await connecting;
    await vi.advanceTimersByTimeAsync(1000);
    return { engine, room, onNoiseFilterFailed };
  }

  it('quem corta é o processador: a trilha publicada fica ligada e não há VAD por limite fixo', async () => {
    const { room } = await join([]);
    expect(room.mic.processor?.name).toBe('rnnoise+gate');
    expect(room.mic.current.enabled).toBe(true);
    expect(room.mic.current.clones).toHaveLength(0);
  });

  it('se não ligar, volta para o limite fixo e mantém a supressão de ruído', async () => {
    const { room, onNoiseFilterFailed } = await join(['gate']);
    expect(room.mic.processor?.name).toBe('rnnoise');
    expect(room.mic.current.enabled).toBe(false);
    expect(onNoiseFilterFailed).not.toHaveBeenCalled();
  });

  it('se a supressão de ruído não ligar, avisa uma vez', async () => {
    const { room, onNoiseFilterFailed } = await join(['rnnoise', 'gate']);
    expect(onNoiseFilterFailed).toHaveBeenCalledTimes(1);
    expect(room.mic.current.enabled).toBe(false);
  });
});
