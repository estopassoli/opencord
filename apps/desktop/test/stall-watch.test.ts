import { describe, expect, it } from 'vitest';
import { STALL_MAX_MS, STALL_MS, StallWatch } from '../src/voice/stall-watch';

/** amostra a cada 2 s entre `from` e `to`; devolve os instantes em que o vigia pediu nova assinatura */
function run(w: StallWatch, from: number, to: number, frames: (t: number) => number, expected = true) {
  const hits: number[] = [];
  for (let t = from; t <= to; t += 2000) if (w.sample('a', { frames: frames(t), expected }, t)) hits.push(t);
  return hits;
}

describe('StallWatch', () => {
  it('não age enquanto os quadros andam', () => {
    expect(run(new StallWatch(), 0, 120_000, (t) => t / 100)).toEqual([]);
  });

  it('assina de novo depois da parada, com espera que dobra até o teto', () => {
    const hits = run(new StallWatch(), 0, 250_000, () => 100);
    expect(hits[0]).toBe(STALL_MS);
    const gaps = hits.slice(1).map((t, i) => t - (hits[i] as number));
    expect(gaps).toEqual([2 * STALL_MS, 4 * STALL_MS, STALL_MAX_MS, STALL_MAX_MS, STALL_MAX_MS]);
  });

  it('não age em live pausada ou fora da tela', () => {
    expect(run(new StallWatch(), 0, 120_000, () => 100, false)).toEqual([]);
  });

  it('a espera só volta ao começo depois de um bom tempo andando', () => {
    const w = new StallWatch();
    run(w, 0, STALL_MS, () => 100);
    run(w, 10_000, 14_000, (t) => t);
    expect(run(w, 16_000, 30_000, () => 14_000)).toEqual([30_000]);
    run(w, 32_000, 70_000, (t) => t);
    expect(run(w, 72_000, 80_000, () => 70_000)).toEqual([78_000]);
  });

  it('trilha nova com o contador zerado continua contando como parada', () => {
    const w = new StallWatch();
    expect(run(w, 0, STALL_MS, () => 500)).toEqual([STALL_MS]);
    expect(run(w, 10_000, 30_000, () => 0)).toEqual([24_000]);
  });
});
