/**
 * Reconexão da chamada depois que a SFU desistiu (ADR no docs/DECISIONS.md): insiste por alguns minutos, com espera
 * que cresce e sorteio, para uma queda de servidor não devolver todo mundo no mesmo instante.
 */
export const RECONNECT_WINDOW_MS = 4 * 60_000;
export const RECONNECT_BASE_MS = 2_000;
export const RECONNECT_MAX_DELAY_MS = 15_000;
/** garante várias tentativas mesmo se o computador dormiu no meio e a janela já passou no relógio */
export const RECONNECT_MIN_ATTEMPTS = 8;

/** Espera antes da tentativa `attempt` (0, 1, 2…): entre metade e o total do degrau, nunca menos de 1 s. */
export function reconnectDelay(attempt: number, random = Math.random): number {
  const cap = Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_BASE_MS * 2 ** Math.max(0, attempt));
  return Math.round(cap / 2 + (random() * cap) / 2);
}

export type ReconnectResult =
  | { outcome: 'connected' }
  /** a pessoa saiu ou foi para outra chamada no meio do caminho */
  | { outcome: 'cancelled' }
  /** o servidor disse que não adianta insistir (removida, sem permissão, canal apagado, outro aparelho) */
  | { outcome: 'refused'; error: unknown }
  | { outcome: 'gave-up'; error: unknown };

export async function runReconnect(o: {
  attempt(): Promise<void>;
  /** ainda é para estar nesta chamada? */
  wanted(): boolean;
  isFinal(error: unknown): boolean;
  /** antes de cada espera (contador na tela) */
  onWait?(attempt: number): void;
  sleep?(ms: number): Promise<void>;
  now?(): number;
  random?(): number;
}): Promise<ReconnectResult> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const start = now();
  let error: unknown = null;
  for (let n = 0; ; n++) {
    if (!o.wanted()) return { outcome: 'cancelled' };
    if (n >= RECONNECT_MIN_ATTEMPTS && now() - start >= RECONNECT_WINDOW_MS) return { outcome: 'gave-up', error };
    o.onWait?.(n);
    await sleep(reconnectDelay(n, o.random));
    if (!o.wanted()) return { outcome: 'cancelled' };
    try {
      await o.attempt();
      return o.wanted() ? { outcome: 'connected' } : { outcome: 'cancelled' };
    } catch (e) {
      if (!o.wanted()) return { outcome: 'cancelled' };
      if (o.isFinal(e)) return { outcome: 'refused', error: e };
      error = e;
    }
  }
}
