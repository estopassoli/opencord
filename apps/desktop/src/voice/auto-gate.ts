/**
 * Sensibilidade automática do microfone: abre e fecha a voz comparando cada trecho com o volume em que a própria
 * pessoa costuma falar e com o ruído do ambiente, no lugar de um limite fixo. Quem cantarola ou resmunga bem abaixo
 * da própria voz fica de fora; quem fala baixo sempre ganha um limite mais baixo.
 *
 * Mede o sinal ANTES de qualquer ganho automático (o do navegador aumenta o que é baixo e apaga a diferença), por isso
 * o ganho automático também é feito aqui, devagar e só a partir do volume da fala. Sem dependências: roda no
 * AudioWorklet (auto-gate.worklet.ts) e nos testes.
 */

/** abaixo disto em relação à fala normal da pessoa é cantarolar, resmungo ou barulho */
const RANGE_DB = 18;
/** só trechos até isto abaixo da estimativa contam como a voz normal */
const NEAR_DB = 12;
/** quanto acima do ruído do ambiente o som precisa estar para abrir */
const ABOVE_FLOOR_DB = 8;
/** depois de aberto, fecha só quando cai isto abaixo do limite */
const HYSTERESIS_DB = 5;
const HANG_S = 0.4;
/** atraso do áudio: o gate abre antes de o começo da frase chegar na saída */
const LOOKAHEAD_S = 0.04;
/** palpite até a pessoa falar: baixo o bastante para não cortar quem fala baixo (limite inicial de -50 dB) */
export const DEFAULT_SPEECH_DB = -32;
const MIN_THRESHOLD_DB = -70;
const MAX_THRESHOLD_DB = -30;
const TARGET_DB = -20;
const MAX_GAIN_DB = 24;
const MIN_GAIN_DB = -6;

export interface GateState {
  open: boolean;
  /** volume estimado da fala normal (dBFS) */
  speechDb: number;
  thresholdDb: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const linear = (db: number) => 10 ** (db / 20);

export class AutoGate {
  private readonly rate: number;
  private readonly agc: boolean;
  private readonly frame: number;
  private readonly delay: Float32Array;
  private pos = 0;
  private energy = 0;
  private count = 0;
  private loudFrames = 0;
  private hang = 0;
  private open = false;
  private speech: number;
  /** já ouviu fala de verdade (agora ou numa chamada anterior): só então mexe no volume */
  private learned: boolean;
  private floor = -90;
  private threshold: number;
  private gate = 0;
  private gain = 1;
  private gainDb = 0;

  constructor(rate: number, agc: boolean, savedSpeechDb?: number) {
    this.rate = rate;
    this.agc = agc;
    this.frame = Math.round(rate * 0.01);
    this.delay = new Float32Array(Math.round(rate * LOOKAHEAD_S));
    this.learned = savedSpeechDb !== undefined && Number.isFinite(savedSpeechDb);
    this.speech = this.learned ? clamp(savedSpeechDb!, -55, -8) : DEFAULT_SPEECH_DB;
    this.threshold = this.speech - RANGE_DB;
    if (this.learned && agc) this.gainDb = clamp(TARGET_DB - this.speech, MIN_GAIN_DB, MAX_GAIN_DB);
    this.gain = linear(this.gainDb);
  }

  get state(): GateState {
    return { open: this.open, speechDb: this.speech, thresholdDb: this.threshold };
  }

  get hasLearned() {
    return this.learned;
  }

  process(input: Float32Array, output: Float32Array) {
    for (let i = 0; i < output.length; i++) {
      const x = input[i] ?? 0;
      this.energy += x * x;
      if (++this.count === this.frame) this.analyse();
      const delayed = this.delay[this.pos]!;
      this.delay[this.pos] = x;
      this.pos = (this.pos + 1) % this.delay.length;
      // abre em ~5 ms e fecha em ~50 ms: sem estalo
      this.gate = this.open
        ? Math.min(1, this.gate + 1 / (0.005 * this.rate))
        : Math.max(0, this.gate - 1 / (0.05 * this.rate));
      this.gain += (linear(this.gainDb) - this.gain) * 0.001;
      const y = delayed * this.gate * this.gain;
      const a = Math.abs(y);
      output[i] = a <= 0.9 ? y : Math.sign(y) * (0.9 + 0.1 * Math.tanh((a - 0.9) / 0.1));
    }
  }

  private analyse() {
    const db = 10 * Math.log10(this.energy / this.count + 1e-12);
    const seconds = this.count / this.rate;
    this.energy = 0;
    this.count = 0;

    // ruído do ambiente: desce na hora, sobe 2 dB por segundo (as pausas da fala o puxam de volta)
    this.floor = db < this.floor ? Math.max(db, -90) : Math.min(db, this.floor + 2 * seconds);
    this.threshold = clamp(
      Math.max(this.speech - RANGE_DB, Math.min(this.floor + ABOVE_FLOOR_DB, this.speech - 10)),
      MIN_THRESHOLD_DB,
      MAX_THRESHOLD_DB,
    );

    this.loudFrames = db >= this.threshold ? this.loudFrames + 1 : 0;
    // dois trechos seguidos para abrir: um estalo isolado não abre o microfone
    if (this.loudFrames >= 2 || (this.open && db >= this.threshold - HYSTERESIS_DB)) {
      this.open = true;
      this.hang = HANG_S;
    } else if (this.open) {
      this.hang -= seconds;
      if (this.hang <= 0) this.open = false;
    }

    // TV, teclado e cantarolar que passam do limite ficam bem abaixo da voz: não puxam a estimativa para baixo
    if (this.loudFrames >= 2 && (!this.learned || db > this.speech - NEAR_DB)) {
      // sobe rápido e desce devagar: fica perto do volume das sílabas fortes
      this.speech += (db - this.speech) * (db > this.speech ? (this.learned ? 0.04 : 0.2) : 0.004);
      this.learned = true;
    } else if (!this.open) {
      // microfone que ficou mais baixo desde a última vez: o limite desce aos poucos até voltar a abrir
      this.speech = Math.max(-55, this.speech - 0.05 * seconds);
    }
    this.speech = clamp(this.speech, -55, -8);

    if (this.agc && this.learned) {
      const want = clamp(TARGET_DB - this.speech, MIN_GAIN_DB, MAX_GAIN_DB);
      this.gainDb += clamp(want - this.gainDb, -6 * seconds, 6 * seconds);
    }
  }
}
