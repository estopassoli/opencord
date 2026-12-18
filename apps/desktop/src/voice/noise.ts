/**
 * Tratamento do microfone antes de publicar (processador do livekit-client; roda no aparelho, nada sai dele):
 * - supressão de ruído com RNNoise (xiph/rnnoise via WASM): o `noiseSuppression` do navegador só tira chiado leve;
 * - sensibilidade automática (auto-gate.ts): abre a voz comparando com o volume em que a pessoa costuma falar.
 */
import { loadRnnoise, RnnoiseWorkletNode } from '@sapphi-red/web-noise-suppressor';
import wasmUrl from '@sapphi-red/web-noise-suppressor/rnnoise.wasm?url';
import simdUrl from '@sapphi-red/web-noise-suppressor/rnnoise_simd.wasm?url';
import workletUrl from '@sapphi-red/web-noise-suppressor/rnnoiseWorklet.js?url';
import type { AudioProcessorOptions, Track, TrackProcessor } from 'livekit-client';
import gateUrl from './auto-gate.worklet?worker&url';
import { savedSpeechDb, saveSpeechDb } from './sensitivity';

let wasm: Promise<ArrayBuffer> | null = null;
const loadWasm = () => {
  wasm ??= loadRnnoise({ url: wasmUrl, simdUrl }).catch((e: unknown) => {
    wasm = null; // permite nova tentativa
    throw e;
  });
  return wasm;
};

export interface MicOptions {
  denoise: boolean;
  /** sensibilidade automática; `agc` ajusta o volume (no lugar do ganho do navegador, que vem desligado) */
  gate: { agc: boolean } | null;
  /** a voz passou a sair ou parou (só com sensibilidade automática) */
  onSpeaking(speaking: boolean): void;
  /** o RNNoise não ligou ou parou de funcionar: o microfone segue sem ele */
  onDenoiseFailed(error: unknown): void;
}

/** nome do processador: muda quando a montagem precisa mudar (null = não precisa de processador) */
export const micProcessorName = (denoise: boolean, gate: { agc: boolean } | null): string | null => {
  const parts = [...(denoise ? ['rnnoise'] : []), ...(gate ? [gate.agc ? 'gate-agc' : 'gate'] : [])];
  return parts.length ? parts.join('+') : null;
};

export class MicProcessor implements TrackProcessor<Track.Kind.Audio, AudioProcessorOptions> {
  readonly name: string;
  processedTrack?: MediaStreamTrack;
  private readonly options: MicOptions;
  private ctx: AudioContext | null = null;
  private nodes: AudioNode[] = [];
  private rnnoise: RnnoiseWorkletNode | null = null;

  constructor(options: MicOptions) {
    this.options = options;
    this.name = micProcessorName(options.denoise, options.gate) ?? 'vazio';
  }

  async init({ track }: AudioProcessorOptions) {
    const { denoise, gate } = this.options;
    // o RNNoise assume 48 kHz
    const ctx = new AudioContext({ sampleRate: 48_000 });
    try {
      const src = ctx.createMediaStreamSource(new MediaStream([track]));
      const chain: AudioNode[] = [src];
      if (denoise) {
        try {
          chain.push(await this.createRnnoise(ctx));
        } catch (e) {
          if (!gate) throw e;
          this.options.onDenoiseFailed(e);
        }
      }
      if (gate) chain.push(await this.createGate(ctx, gate.agc));
      const dest = ctx.createMediaStreamDestination();
      chain.reduce((from, to) => from.connect(to)).connect(dest);
      if (ctx.state === 'suspended') await ctx.resume().catch(() => undefined);
      this.ctx = ctx;
      this.nodes = chain;
      this.processedTrack = dest.stream.getAudioTracks()[0];
    } catch (e) {
      this.rnnoise?.destroy();
      this.rnnoise = null;
      await ctx.close().catch(() => undefined);
      throw e;
    }
  }

  private async createRnnoise(ctx: AudioContext) {
    const binary = await loadWasm();
    await ctx.audioWorklet.addModule(workletUrl);
    const node = new RnnoiseWorkletNode(ctx, { wasmBinary: binary, maxChannels: 1 });
    mono(node);
    // o wasm é instanciado dentro do worklet: se falhar lá, o nó fica mudo e só este aviso conta
    node.onprocessorerror = (e) => this.options.onDenoiseFailed(e);
    this.rnnoise = node;
    return node;
  }

  private async createGate(ctx: AudioContext, agc: boolean) {
    await ctx.audioWorklet.addModule(gateUrl);
    const node = new AudioWorkletNode(ctx, 'oc-auto-gate', {
      outputChannelCount: [1],
      processorOptions: { agc, speechDb: savedSpeechDb() },
    });
    mono(node);
    node.port.onmessage = (e: MessageEvent<{ open: boolean; speechDb: number | null }>) => {
      this.options.onSpeaking(e.data.open);
      if (e.data.speechDb !== null) saveSpeechDb(e.data.speechDb);
    };
    return node;
  }

  async restart(opts: AudioProcessorOptions) {
    await this.destroy();
    await this.init(opts);
  }

  async destroy() {
    for (const node of this.nodes) node.disconnect();
    this.rnnoise?.destroy();
    this.processedTrack?.stop();
    await this.ctx?.close().catch(() => undefined);
    this.ctx = this.rnnoise = null;
    this.nodes = [];
    this.processedTrack = undefined;
  }
}

// o RNNoise limpa só o 1º canal: com microfone estéreo o 2º saía mudo e a voz ficava só no lado esquerdo do fone
// nos clipes e gravações. Mistura em mono antes; a saída mono vai para os dois lados.
function mono(node: AudioNode) {
  node.channelCount = 1;
  node.channelCountMode = 'explicit';
  node.channelInterpretation = 'speakers';
}
