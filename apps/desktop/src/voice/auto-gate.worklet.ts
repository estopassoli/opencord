/** O AutoGate dentro do AudioWorklet: recebe o microfone (já sem ruído), devolve a voz e avisa a tela do que fez. */
import { AutoGate } from './auto-gate';

declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, ctor: unknown): void;

class AutoGateProcessor extends AudioWorkletProcessor {
  private readonly gate: AutoGate;
  private readonly silence = new Float32Array(128);
  private open = false;
  private blocks = 0;

  constructor(options: { processorOptions: { agc: boolean; speechDb?: number } }) {
    super();
    this.gate = new AutoGate(sampleRate, options.processorOptions.agc, options.processorOptions.speechDb);
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]) {
    const out = outputs[0]?.[0];
    if (!out) return true;
    this.gate.process(inputs[0]?.[0] ?? this.silence, out);
    const { open, speechDb } = this.gate.state;
    // abriu ou fechou: na hora; o volume aprendido, a cada ~1 s
    if (open !== this.open || ++this.blocks >= 375) {
      this.open = open;
      this.blocks = 0;
      this.port.postMessage({ open, speechDb: this.gate.hasLearned ? speechDb : null });
    }
    return true;
  }
}

registerProcessor('oc-auto-gate', AutoGateProcessor);
