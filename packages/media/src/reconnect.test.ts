import { describe, expect, it } from 'vitest';
import { RECONNECT_WINDOW_MS, reconnectDelay, runReconnect } from './reconnect.js';

/** relógio falso: `sleep` só anda o tempo */
function clock() {
  let t = 0;
  const waits: number[] = [];
  return {
    waits,
    now: () => t,
    sleep: async (ms: number) => {
      waits.push(ms);
      t += ms;
    },
  };
}
const never = () => false;

describe('reconnectDelay', () => {
  it('cresce, respeita o mínimo de 1 s e o teto de 15 s, e espalha as pessoas', () => {
    expect(reconnectDelay(0, () => 0)).toBe(1000);
    expect(reconnectDelay(0, () => 1)).toBe(2000);
    expect(reconnectDelay(2, () => 0)).toBe(4000);
    expect(reconnectDelay(30, () => 0)).toBe(7500);
    expect(reconnectDelay(30, () => 1)).toBe(15_000);
  });
});

describe('runReconnect', () => {
  it.each([0, 0.5, 1])('insiste por pelo menos 3 minutos (sorteio %s)', async (r) => {
    const c = clock();
    const res = await runReconnect({
      ...c,
      random: () => r,
      wanted: () => true,
      isFinal: never,
      attempt: () => Promise.reject(new Error('fora do ar')),
    });
    expect(res.outcome).toBe('gave-up');
    expect(c.now()).toBeGreaterThanOrEqual(RECONNECT_WINDOW_MS);
    expect(RECONNECT_WINDOW_MS).toBeGreaterThanOrEqual(3 * 60_000);
    expect(Math.min(...c.waits)).toBeGreaterThanOrEqual(1000);
  });

  it('volta quando o servidor volta depois de 3 minutos', async () => {
    const c = clock();
    const res = await runReconnect({
      ...c,
      wanted: () => true,
      isFinal: never,
      attempt: async () => {
        if (c.now() < 180_000) throw new Error('fora do ar');
      },
    });
    expect(res.outcome).toBe('connected');
  });

  it('para quando a pessoa sai e quando o servidor recusa', async () => {
    let wanted = true;
    let tries = 0;
    const left = await runReconnect({
      ...clock(),
      wanted: () => wanted,
      isFinal: never,
      attempt: () => {
        if (++tries === 3) wanted = false;
        return Promise.reject(new Error('x'));
      },
    });
    expect([left.outcome, tries]).toEqual(['cancelled', 3]);
    const refused = await runReconnect({
      ...clock(),
      wanted: () => true,
      isFinal: () => true,
      attempt: () => Promise.reject(new Error('removida')),
    });
    expect(refused.outcome).toBe('refused');
  });
});
