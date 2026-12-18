import { useUi } from '../../store/ui';
import { useVoice } from '../../store/voice';

export function ConnectionBanner() {
  const c = useUi((s) => s.connection);
  const callDropped = useVoice((s) => s.machine.status === 'reconnecting');
  if (callDropped)
    return (
      <div className="conn-banner conn-reconnecting" role="status" aria-live="polite">
        A chamada caiu. Reconectando…
      </div>
    );
  if (c === 'connected') return null;
  const text =
    c === 'connecting'
      ? 'Conectando…'
      : c === 'reconnecting'
        ? 'Conexão perdida. Reconectando…'
        : 'Desconectado do servidor.';
  return (
    <div className={`conn-banner conn-${c}`} role="status" aria-live="polite">
      {text}
    </div>
  );
}
