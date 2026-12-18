import { describe, expect, it } from 'vitest';
import { AutoGate } from '../src/voice/auto-gate';
import { isAutoSensitivity } from '../src/voice/sensitivity';

const RATE = 48_000;
/** senoide com RMS em `db` dBFS; devolve a saída e se o gate esteve aberto em algum momento */
function feed(gate: AutoGate, db: number, seconds: number) {
  const input = new Float32Array(Math.round(RATE * seconds));
  const amp = 10 ** (db / 20) * Math.SQRT2;
  for (let i = 0; i < input.length; i++) input[i] = amp * Math.sin((2 * Math.PI * 220 * i) / RATE);
  const out = new Float32Array(input.length);
  let opened = false;
  for (let i = 0; i < input.length; i += 128) {
    gate.process(input.subarray(i, i + 128), out.subarray(i, i + 128));
    opened ||= gate.state.open;
  }
  return { out, opened };
}
const silence = (gate: AutoGate, seconds: number) => feed(gate, -90, seconds);

describe('sensibilidade automática', () => {
  it('deixa de fora o cantarolar bem abaixo da voz da pessoa', () => {
    const gate = new AutoGate(RATE, false);
    silence(gate, 1);
    expect(feed(gate, -24, 3).opened).toBe(true);
    silence(gate, 2);
    expect(feed(gate, -48, 10).opened).toBe(false);
  });

  it('abre para quem fala baixo, desde a primeira frase', () => {
    const gate = new AutoGate(RATE, false);
    silence(gate, 1);
    expect(feed(gate, -42, 2).opened).toBe(true);
    silence(gate, 2);
    expect(feed(gate, -42, 2).opened).toBe(true);
  });

  it('não corta o começo da frase', () => {
    const gate = new AutoGate(RATE, false, -24);
    silence(gate, 1);
    const { out } = feed(gate, -24, 1);
    // a saída vem 40 ms atrasada: o começo da fala já passa com o gate aberto
    const start = out.subarray(RATE * 0.04, RATE * 0.06);
    const rms = Math.sqrt(start.reduce((s, v) => s + v * v, 0) / start.length);
    expect(20 * Math.log10(rms)).toBeGreaterThan(-27);
  });

  it('volta a abrir se o microfone ficou muito mais baixo desde a última chamada', () => {
    const gate = new AutoGate(RATE, false, -12);
    expect(feed(gate, -45, 1).opened).toBe(false);
    silence(gate, 400);
    expect(feed(gate, -45, 1).opened).toBe(true);
  });

  it('com ganho automático, aproxima quem fala baixo do volume normal sem estourar', () => {
    const gate = new AutoGate(RATE, true);
    silence(gate, 1);
    const { out } = feed(gate, -40, 8);
    const tail = out.subarray(out.length - RATE);
    const rms = Math.sqrt(tail.reduce((s, v) => s + v * v, 0) / tail.length);
    expect(20 * Math.log10(rms)).toBeGreaterThan(-24);
    expect(Math.max(...feed(gate, -6, 1).out.map(Math.abs))).toBeLessThanOrEqual(1);
  });

  it('é o padrão, menos para quem já tinha mudado o limite à mão', () => {
    expect(isAutoSensitivity(undefined)).toBe(true);
    expect(isAutoSensitivity({ vadThreshold: -50 })).toBe(true);
    expect(isAutoSensitivity({ vadThreshold: -38 })).toBe(false);
    expect(isAutoSensitivity({ vadThreshold: -38, vadAuto: true })).toBe(true);
    expect(isAutoSensitivity({ vadThreshold: -50, vadAuto: false })).toBe(false);
  });
});
