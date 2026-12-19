/**
 * Vigia de quem assiste: a live está ativa e na tela, mas o navegador parou de decodificar quadros. A saída é assinar
 * a trilha de novo, com espera que dobra a cada tentativa (se o problema for a banda ou quem transmite, insistir não
 * ajuda). Live pausada, mutada ou fora da tela não conta: ali não chegar quadro é o esperado.
 */

/** tempo sem quadro novo até a primeira tentativa; fica acima do que a transmissão leva para refazer a captura */
export const STALL_MS = 8_000;
export const STALL_MAX_MS = 60_000;
/** tempo andando sem parar para a espera voltar ao começo */
const HEALTHY_MS = 30_000;

export interface StallSample {
  /** `framesDecoded` do receptor (0 enquanto não há estatística) */
  frames: number;
  /** dá para esperar quadros agora? (assinada, não mutada, não pausada, vídeo visível) */
  expected: boolean;
}

interface State {
  frames: number;
  since: number;
  healthySince: number | null;
  wait: number;
}

export class StallWatch {
  private states = new Map<string, State>();

  /** `true` = assinar a trilha de novo agora */
  sample(key: string, s: StallSample, now: number): boolean {
    const st = this.states.get(key) ?? { frames: s.frames, since: now, healthySince: null, wait: STALL_MS };
    this.states.set(key, st);
    // contador menor que o anterior = trilha nova: vira a referência, sem valer como progresso
    const moved = s.frames > st.frames;
    st.frames = s.frames;
    if (!s.expected) {
      st.since = now;
      st.healthySince = null;
      return false;
    }
    if (moved) {
      st.since = now;
      st.healthySince ??= now;
      if (now - st.healthySince >= HEALTHY_MS) st.wait = STALL_MS;
      return false;
    }
    if (now - st.since < st.wait) return false;
    st.since = now;
    st.healthySince = null;
    st.wait = Math.min(st.wait * 2, STALL_MAX_MS);
    return true;
  }

  /** esquece quem não está mais sendo assistido */
  keep(keys: ReadonlySet<string>) {
    for (const k of this.states.keys()) if (!keys.has(k)) this.states.delete(k);
  }
}
