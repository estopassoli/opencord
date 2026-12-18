/**
 * A pessoa usa a sensibilidade automática? Sem escolha gravada, sim, a não ser que já tenha mexido no limite à mão
 * (qualquer valor diferente do padrão antigo, -50 dB): esse continua valendo.
 */
export const isAutoSensitivity = (audio?: { vadAuto?: boolean; vadThreshold?: number }): boolean =>
  audio?.vadAuto ?? (audio?.vadThreshold ?? -50) === -50;

/** volume de fala aprendido, lembrado neste computador (falhar só perde a lembrança) */
const SPEECH_KEY = 'oc-voice-level';

export function savedSpeechDb(): number | undefined {
  try {
    const v = Number(localStorage.getItem(SPEECH_KEY) ?? NaN);
    return Number.isFinite(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

export function saveSpeechDb(db: number): void {
  try {
    localStorage.setItem(SPEECH_KEY, db.toFixed(1));
  } catch {
    // sem localStorage: aprende de novo na próxima chamada
  }
}
