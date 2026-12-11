import { ZoomPan } from './ZoomPan';
import { MobileNavButton } from '../../components/MobileNavButton';
import { Avatar, avatarColor, Button, Icon } from '@opencord/ui';
import { hasPermission, Permission, type Member } from '@opencord/contracts';
import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { openContextMenu, useContextMenu, type MenuEntry } from '../../components/ContextMenu';
import { Tooltip } from '../../components/Tooltip';
import { deviceMenu } from './devices';
import { useShallow } from 'zustand/react/shallow';
import { useData } from '../../store/data';
import { useUi } from '../../store/ui';
import { isInCall, useVoice, type ParticipantView } from '../../store/voice';
import { closeStreamWindow, openStreamWindow } from './popout';
import { ActivitiesPanel, ActivityTile } from './WatchTogether';
import { SoundboardPanel } from './Soundboard';
import { SceneEditor } from './SceneEditor';
import { sceneMenu } from './sceneMenu';
import { useActivity } from '../../store/activity';
import { useIsMobile } from '../../lib/media';
import { isDesktop } from '../../lib/bridge';
import { bestTileWidth } from './tileLayout';
import { copyLiveDiagnostics } from './liveDiag';
import { memberMenu } from '../shell/ProfileButton';
import { knockRoom } from '../shell/rooms';
import { RecordButton, RecordingBadge, RecordingsButton, useRecordingLoad } from './Recording';
import { RemoteOverlay } from './RemoteOverlay';
import { useSpace } from '../../store/space';

// Espaço 3D (ADR-0055): carregado só quando alguém abre
const SpaceView = lazy(() => import('../space3d/SpaceView').then((m) => ({ default: m.SpaceView })));
import { remoteControl, useRemote } from '../../voice/remote-control';

const NO_MEMBERS: Member[] = [];

/** "3,2 Mb/s": uma casa decimal, com vírgula */
const mbps = (kbps: number) =>
  `${(kbps / 1000).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} Mb/s`;

/** Palco do canal de voz: grade de participantes, câmeras e streams (Go Live) com destaque e tela cheia. */
/**
 * `serverId` null = chamada privada (ADR-0038): `channelId` é o id da conversa; sem gravação, atividades, música,
 * soundboard nem moderação de voz. Nome e membros vêm da conversa.
 */
export function VoiceStage({ channelId, serverId }: { channelId: string; serverId: string | null }) {
  const machine = useVoice((s) => s.machine);
  const participants = useVoice((s) => s.participants);
  const focused = useUi((s) => s.focusedStream);
  const sideId = useUi((s) => s.sideStream);
  const activity = useActivity((s) => s.state);
  const spaceOpen = useSpace((s) => s.openChannelId === channelId);
  const privateCall = serverId === null;
  const channel = useData((s) =>
    serverId ? s.details[serverId]?.channels.find((c) => c.id === channelId) : undefined,
  );
  const conversation = useData((s) => (privateCall ? s.conversations.find((c) => c.id === channelId) : undefined));
  const meId = useData((s) => s.me?.id);
  const stageName =
    channel?.name ??
    conversation?.name ??
    conversation?.members
      .filter((m) => m.id !== meId)
      .map((m) => m.displayName)
      .join(', ') ??
    '';
  // seletores que derivam arrays precisam de comparação rasa (zustand v5 + useSyncExternalStore)
  const others = useData(useShallow((s) => Object.values(s.voiceStates).filter((v) => v.channelId === channelId)));
  const serverMembers = useData((s) => (serverId ? s.details[serverId]?.members : undefined)) ?? NO_MEMBERS;
  const nameOfUser = (id: string) =>
    serverMembers.find((x) => x.user.id === id)?.user.displayName ??
    conversation?.members.find((m) => m.id === id)?.displayName ??
    '?';
  const here = machine.channelId === channelId && isInCall(machine);
  const mobileShell = useIsMobile();
  const stageRef = useRef<HTMLElement>(null);
  useRecordingLoad(privateCall ? null : channelId);
  // ref por estado: a grade monta e desmonta ao alternar com a live em destaque, e a medição precisa acompanhar
  const [gridEl, setGridEl] = useState<HTMLUListElement | null>(null);
  const tileCount = here
    ? participants.filter((p) => p.hasScreen).length + participants.filter(ownTile).length + (activity ? 1 : 0)
    : 0;
  useTileGrid(gridEl, tileCount);

  if (!here) {
    // sala trancada em que não entro (ADR-0040): o botão vira "Pedir para entrar"
    const ch = serverId ? useData.getState().details[serverId]?.channels.find((c) => c.id === channelId) : undefined;
    const knock = Boolean(ch?.temporary && !hasPermission(ch.myPermissions, Permission.CONNECT));
    return (
      <section
        className="stage stage-idle"
        aria-label={privateCall ? `Chamada com ${stageName}` : `Canal de voz ${stageName}`}
      >
        {/* celular: sem a barra lateral à vista, o menu é o caminho de volta para canais e servidores */}
        {mobileShell && (
          <header className="chat-header stage-header stage-idle-header">
            <MobileNavButton />
            <h2 className="truncate">{stageName}</h2>
          </header>
        )}
        <Icon name={privateCall ? 'phone' : 'speaker'} size={48} />
        <h2>{stageName}</h2>
        <p className="muted">{others.length ? `${others.length} pessoa(s) na chamada` : 'Ninguém aqui ainda.'}</p>
        <ul className="stage-preview">
          {others.map((v) => {
            return (
              <li key={v.userId}>
                <Avatar id={v.userId} name={nameOfUser(v.userId)} size={48} />
              </li>
            );
          })}
        </ul>
        {knock && ch ? (
          <>
            <p className="muted small">Sala trancada: só entra quem a dona convidar.</p>
            <Button size="lg" icon="lock" onClick={() => void knockRoom(ch)}>
              Pedir para entrar
            </Button>
          </>
        ) : (
          <Button
            size="lg"
            icon="speaker"
            onClick={() =>
              void (serverId
                ? useVoice.getState().join(channelId, serverId)
                : useVoice.getState().joinConversation(channelId))
            }
            disabled={machine.status === 'authorizing' || machine.status === 'connecting'}
          >
            {machine.status === 'authorizing' || machine.status === 'connecting' ? 'Conectando…' : 'Entrar na chamada'}
          </Button>
        )}
      </section>
    );
  }

  const streamers = participants.filter((p) => p.hasScreen);
  const focus = streamers.find((p) => p.identity === focused && p.watchingScreen) ?? null;
  // lado a lado: a segunda live precisa estar sendo assistida e não pode ser a mesma do destaque
  const side =
    focus && sideId && sideId !== focus.identity
      ? (streamers.find((p) => p.identity === sideId && p.watchingScreen) ?? null)
      : null;
  const activityFocused = Boolean(activity) && focused === 'activity';
  const camFocus = participants.find((p) => p.hasCamera && focused === camKey(p.identity)) ?? null;

  return (
    <section
      className="stage"
      data-space={spaceOpen && serverId ? 'true' : undefined}
      aria-label={`Chamada em ${channel?.name ?? ''}`}
      ref={stageRef}
    >
      <StageHeader
        channelId={channelId}
        channelName={stageName}
        privateCall={privateCall}
        focus={focus}
        activity={activityFocused}
        mobile
      />
      {spaceOpen && serverId ? (
        <Suspense fallback={<div className="space3d-fallback">Carregando o espaço…</div>}>
          <SpaceView channelId={channelId} serverId={serverId} />
        </Suspense>
      ) : activityFocused ? (
        <FocusLayout main={<ActivityTile large />} participants={participants} />
      ) : camFocus ? (
        <FocusLayout
          main={<ParticipantTile p={camFocus} large />}
          excludeCam={camFocus.identity}
          participants={participants}
        />
      ) : focus && side ? (
        <FocusLayout
          main={
            <div className="stage-split">
              <StreamTile p={focus} large />
              <StreamTile p={side} large />
            </div>
          }
          exclude={focus.identity}
          excludeSide={side.identity}
          participants={participants}
        />
      ) : focus ? (
        <FocusLayout main={<StreamTile p={focus} large />} exclude={focus.identity} participants={participants} />
      ) : (
        <ul className="stage-grid" ref={setGridEl} data-count={Math.min(tileCount, 9)}>
          {activity && (
            <li key="activity">
              <ActivityTile />
            </li>
          )}
          {streamers.map((p) => (
            <li key={`s-${p.identity}`}>
              <StreamTile p={p} />
            </li>
          ))}
          {participants.filter(ownTile).map((p) => (
            <li key={p.identity}>
              <ParticipantTile p={p} />
            </li>
          ))}
        </ul>
      )}
      <CallControls stageRef={stageRef} privateCall={privateCall} />
    </section>
  );
}

/** Mede a grade e publica em --tile-w a largura que faz todos os quadros 16:9 caberem o maior possível. */
function useTileGrid(el: HTMLUListElement | null, count: number) {
  useEffect(() => {
    if (!el) return;
    const fit = () => {
      const cs = getComputedStyle(el);
      const w = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      const h = el.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
      const tile = bestTileWidth(w, h, count, parseFloat(cs.columnGap) || 8);
      // piso para a grade nunca virar selos minúsculos: abaixo disso a grade rola
      el.style.setProperty('--tile-w', `${Math.max(tile, Math.min(w, 200))}px`);
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [el, count]);
}

/** Cabeçalho do palco: canal · quem está ao vivo (e o que transmite) · selo de qualidade AO VIVO. */
function StageHeader({
  channelId,
  channelName,
  focus,
  activity,
  mobile,
  privateCall,
}: {
  channelId: string;
  channelName: string;
  focus: ParticipantView | null;
  activity?: boolean;
  mobile?: boolean;
  privateCall?: boolean;
}) {
  const source = useVoice((s) => s.streamSource);
  const title = useActivity((s) => s.state?.title);
  return (
    <header className="chat-header stage-header">
      {mobile && <MobileNavButton />}
      <Icon name={privateCall ? 'phone' : 'speaker'} size={22} />
      <h2 className="truncate">{channelName}</h2>
      {focus && (
        <span className="stage-live-who truncate">
          <span aria-hidden="true">·</span>
          <Avatar id={focus.identity} name={focus.name} size={20} />
          <span className="truncate">
            {focus.isLocal ? 'Você' : focus.name} está transmitindo
            {focus.isLocal && source ? <strong> {source}</strong> : null}
          </span>
        </span>
      )}
      {activity && (
        <span className="stage-live-who truncate">
          <span aria-hidden="true">·</span>
          <Icon name="play" size={16} />
          <span className="truncate">Assistindo juntos{title ? <strong> {title}</strong> : null}</span>
        </span>
      )}
      <span className="spacer" />
      {!privateCall && <RecordingBadge channelId={channelId} />}
      {!privateCall && <RecordingsButton channelId={channelId} />}
      <LiveBadge focus={focus} />
    </header>
  );
}

const STATS_HINT =
  'O servidor pausa o envio enquanto ninguém assiste, para economizar banda; volta sozinho quando alguém clica em Assistir.';

/** Selo "1080p 60 FPS · AO VIVO"; detalhes técnicos (encoder, Mb/s, banda) no tooltip. */
function LiveBadge({ focus }: { focus: ParticipantView | null }) {
  const stream = useVoice((s) => s.stream);
  const stats = useVoice((s) => s.stats?.stream);
  const audioUnavailable = stream.status === 'live' && stream.audioUnavailable;
  if (stream.status !== 'live') {
    if (!focus) return null;
    return <WatchBadge identity={focus.identity} />;
  }
  if (!stats) return <span className="live-pill">AO VIVO</span>;
  if (stats.paused) {
    return (
      <span className="live-badge stream-stats" data-tip={STATS_HINT}>
        <span className="live-badge-q">Em espera · ninguém assistindo</span>
        <span className="live-pill">AO VIVO</span>
      </span>
    );
  }
  const details = [
    `Transmitindo ${stats.width}×${stats.height} · ${stats.fps ?? '–'} fps · ${stats.codec?.replace('video/', '') ?? ''}${
      stats.hardware ? ' (hardware)' : stats.hardware === false ? ' (software)' : ''
    }`,
    stats.captureFps !== null ? `captura ${stats.captureFps} fps` : null,
    stats.degradation === 'maintain-framerate-and-resolution'
      ? 'fps e resolução fixos'
      : stats.degradation
        ? `sob pressão: ${stats.degradation}`
        : null,
    stats.kbps !== null ? mbps(stats.kbps) : null,
    stats.transport ? `conexão ${stats.transport}${stats.rttMs !== null ? ` (${stats.rttMs} ms)` : ''}` : null,
    stats.limitation && stats.limitation !== 'none'
      ? `limitado por ${stats.limitation === 'cpu' ? 'CPU' : 'banda'}`
      : null,
    stats.availableKbps !== null ? `banda de subida estimada: ${mbps(stats.availableKbps)}` : null,
    stats.hardware === false
      ? 'codificando pelo processador (sem a placa de vídeo): a live pode perder fps; confira Configurações → Desempenho'
      : null,
    stats.encoder,
    stats.fmtp,
    audioUnavailable ? 'sem áudio do sistema' : null,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <button
      className="live-badge stream-stats"
      data-tip={`${details} · clique para copiar o diagnóstico`}
      aria-label={details}
      onClick={copyLiveDiagnostics}
    >
      <span className="live-badge-q">
        <Icon name="signal" size={14} />
        {stats.height ? `${stats.height}p` : '–'} {stats.fps ?? '–'} FPS
        {(stats.limitation && stats.limitation !== 'none') || stats.hardware === false ? (
          <Icon name="warning" size={14} />
        ) : null}
      </span>
      {audioUnavailable && <span className="warn-text small">sem áudio</span>}
      <span className="live-pill">AO VIVO</span>
    </button>
  );
}

/** Selo de quem assiste: o que chega de fato (resolução, fps, Mb/s) e, no tooltip, perdas, travadas e decoder. */
function WatchBadge({ identity }: { identity: string }) {
  const w = useVoice((s) => (s.stats?.watching?.identity === identity ? s.stats.watching : null));
  if (!w || !w.height) return <span className="live-pill">AO VIVO</span>;
  // decodificação em software (FFmpeg/libvpx/dav1d): na placa de vídeo o Chromium usa D3D11/ExternalDecoder
  const softDecode = Boolean(
    w.decoder && !/D3D11|ExternalDecoder|MediaFoundation|VideoToolbox|VaapiVideoDecoder/i.test(w.decoder),
  );
  const bad = (w.lossPct ?? 0) >= 2 || softDecode;
  const details = [
    `Recebendo ${w.width}×${w.height} · ${w.fps ?? '–'} fps${w.codec ? ` · ${w.codec}` : ''}`,
    w.kbps !== null ? mbps(w.kbps) : null,
    w.lossPct !== null ? `perda de pacotes ${w.lossPct}%` : null,
    w.freezes !== null ? `${w.freezes} travada(s)` : null,
    w.dropped ? `${w.dropped} quadro(s) descartado(s)` : null,
    w.transport ? `conexão ${w.transport}${w.rttMs !== null ? ` (${w.rttMs} ms)` : ''}` : null,
    w.decoder ? `decoder ${w.decoder}` : null,
    softDecode
      ? 'decodificando pelo processador (sem a placa de vídeo): pode perder fps; confira Configurações → Desempenho'
      : null,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <button
      className="live-badge stream-stats"
      data-tip={`${details} · clique para copiar o diagnóstico`}
      aria-label={details}
      onClick={copyLiveDiagnostics}
    >
      <span className="live-badge-q">
        <Icon name="signal" size={14} />
        {w.height}p {w.fps ?? '–'} FPS{w.kbps !== null ? ` · ${mbps(w.kbps)}` : ''}
        {bad ? <Icon name="warning" size={14} /> : null}
      </span>
      <span className="live-pill">AO VIVO</span>
    </button>
  );
}

/** Item em destaque (transmissão ou atividade) + faixa de participantes (que pode ser ocultada). */
function FocusLayout({
  main,
  exclude,
  excludeSide,
  excludeCam,
  participants,
}: {
  main: ReactNode;
  /** quem transmite não se repete na faixa (a não ser com câmera) */
  exclude?: string;
  /** a segunda live do lado a lado também sai da faixa */
  excludeSide?: string;
  /** câmera em destaque: o quadro dela sai da faixa (a live da pessoa, se houver, continua) */
  excludeCam?: string;
  participants: ParticipantView[];
}) {
  const hidden = useUi((s) => s.stripHidden);
  const label = hidden ? 'Mostrar membros' : 'Ocultar membros';
  return (
    <div className="stage-focus" data-strip={hidden ? 'hidden' : undefined}>
      {main}
      <div className="strip-wrap">
        <Tooltip label={label}>
          <button
            className="strip-toggle"
            aria-label={label}
            aria-expanded={!hidden}
            onClick={() => useUi.getState().toggleStrip()}
          >
            <Icon name={hidden ? 'chevron-up' : 'chevron-down'} size={14} />
            <Icon name="users" size={16} />
          </button>
        </Tooltip>
        {/* sempre montada: some/aparece com animação (altura, opacidade, deslize); oculta = inerte */}
        <ul className="stage-strip" aria-hidden={hidden || undefined} inert={hidden || undefined}>
          {/* as outras transmissões (inclusive a minha) ficam na faixa: um clique assiste e destaca */}
          {participants
            .filter((p) => p.hasScreen && p.identity !== exclude && p.identity !== excludeSide)
            .map((p) => (
              <li key={`s-${p.identity}`}>
                <StripStream p={p} />
              </li>
            ))}
          {participants
            .filter(
              (p) =>
                (p.identity !== exclude || p.hasCamera) &&
                (p.identity !== excludeSide || p.hasCamera) &&
                p.identity !== excludeCam &&
                ownTile(p),
            )
            .map((p) => (
              <li key={p.identity}>
                <ParticipantTile p={p} compact />
              </li>
            ))}
        </ul>
      </div>
    </div>
  );
}

/** Quem transmite sem câmera não ganha quadro próprio: aparece como bolha sobre a live (menos quadros no canal). */
const ownTile = (p: ParticipantView) => !p.hasScreen || p.hasCamera;

/** Bolha do avatar de quem transmite, sobre a live: acende ao falar, mostra o mute e flutua com o mouse (parallax). */
function StreamerBubble({ p, size = 44 }: { p: ParticipantView; size?: number }) {
  return (
    <span
      className="streamer-bubble"
      data-speaking={p.speaking ? 'true' : undefined}
      aria-label={`${p.name}${p.micMuted ? ', microfone desligado' : ''}${p.speaking ? ', falando' : ''}`}
      role="img"
    >
      <Avatar id={p.identity} name={p.name} size={size} speaking={p.speaking} />
      {p.micMuted && (
        <span className="streamer-bubble-muted">
          <Icon name="microphone" size={12} slashed />
        </span>
      )}
    </span>
  );
}

/** Parallax leve: a posição do mouse no card vira --px/--py (-1..1), sem re-renderizar. */
const parallax = (e: React.PointerEvent<HTMLElement>) => {
  const r = e.currentTarget.getBoundingClientRect();
  e.currentTarget.style.setProperty('--px', (((e.clientX - r.left) / r.width) * 2 - 1).toFixed(3));
  e.currentTarget.style.setProperty('--py', (((e.clientY - r.top) / r.height) * 2 - 1).toFixed(3));
};
const parallaxReset = (e: React.PointerEvent<HTMLElement>) => {
  e.currentTarget.style.setProperty('--px', '0');
  e.currentTarget.style.setProperty('--py', '0');
};

/** Transmissão na faixa sob o destaque: miniatura "AO VIVO"; clique assiste e põe em destaque. */
function StripStream({ p }: { p: ParticipantView }) {
  const open = () => {
    if (p.isLocal) useUi.getState().focusStream(p.identity);
    else useVoice.getState().watch(p.identity, true);
  };
  // lado a lado: esta live entra ao lado da que está em destaque (começa a assistir sem tirar o destaque)
  const sideBySide = () => {
    if (!p.isLocal) useVoice.getState().engine()?.watch(p.identity, true);
    useUi.getState().setSideStream(p.identity);
  };
  const menu = (e: React.MouseEvent) =>
    openContextMenu(
      e,
      [
        { label: 'Assistir em destaque', icon: 'spotlight', onSelect: open },
        { label: 'Ver lado a lado', icon: 'split', onSelect: sideBySide },
      ],
      `Transmissão de ${p.name}`,
    );
  return (
    <button
      className="tile strip-stream"
      data-compact="true"
      aria-label={p.isLocal ? 'Ver sua transmissão' : `Assistir a transmissão de ${p.name}`}
      onClick={open}
      onContextMenu={menu}
      data-tip="Clique: destaque · Botão direito: lado a lado"
    >
      {p.watchingScreen ? <Video identity={p.identity} source="screen" /> : <Icon name="screen" size={28} />}
      {!p.hasCamera && <StreamerBubble p={p} size={28} />}
      <span className="tile-label">
        <span className="live-pill">AO VIVO</span>
        <span className="truncate">{p.isLocal ? 'Sua transmissão' : p.name}</span>
      </span>
    </button>
  );
}

/** Conteúdo da janela separada da transmissão (renderizado por portal em outra janela). */
export function PopoutStage() {
  const popped = useUi((s) => s.poppedStream);
  const participants = useVoice((s) => s.participants);
  const machine = useVoice((s) => s.machine);
  const channel = useData((s) =>
    Object.values(s.details)
      .flatMap((d) => d.channels)
      .find((c) => c.id === machine.channelId),
  );
  const ref = useRef<HTMLElement>(null);
  const focus = participants.find((p) => p.identity === popped && p.hasScreen) ?? null;
  const ended = !isInCall(machine) || !focus;
  useEffect(() => {
    // transmissão acabou (ou saiu da chamada): a janela não tem mais o que mostrar
    if (ended) closeStreamWindow();
  }, [ended]);
  if (!focus) return null;
  return (
    <section className="stage popout-stage" aria-label="Transmissão" ref={ref}>
      <StageHeader channelId={machine.channelId ?? ''} channelName={channel?.name ?? ''} focus={focus} />
      <FocusLayout
        main={<StreamTile p={focus} large inPopout />}
        exclude={focus.identity}
        participants={participants}
      />
      <CallControls stageRef={ref} popout />
    </section>
  );
}

function Video({ identity, source, mirrored }: { identity: string; source: 'camera' | 'screen'; mirrored?: boolean }) {
  const ref = useRef<HTMLVideoElement>(null);
  // reanexa só quando a TRILHA muda: depender da lista de participantes reanexava a cada fala/mute/qualidade e o
  // vídeo piscava (relato real durante Go Live). O seletor devolve um id (primitivo), então só muda com a trilha.
  // (o seletor roda a cada atualização da store, inclusive as de participantes)
  const trackId = useVoice((s) => s.engine()?.videoTrack(identity, source)?.id ?? '');
  useEffect(() => {
    const el = ref.current;
    const engine = useVoice.getState().engine();
    if (!el || !engine || !trackId) return;
    return engine.attach(identity, source, el);
  }, [identity, source, trackId]);
  return <video ref={ref} autoPlay playsInline muted className={mirrored ? 'video mirrored' : 'video'} />;
}

/** Chave de destaque da câmera (o destaque da live usa o id da pessoa; o da atividade, 'activity'). */
const camKey = (identity: string) => `cam:${identity}`;

function ParticipantTile({ p, compact, large }: { p: ParticipantView; compact?: boolean; large?: boolean }) {
  // câmera: clique amplia (destaque, como a live); em destaque, clique volta para a grade
  const toggle = p.hasCamera ? () => useUi.getState().focusStream(large ? null : camKey(p.identity)) : undefined;
  // botão direito no card: o mesmo menu da pessoa na lista do canal (perfil, volume, silenciar, moderação)
  const menu = (e: React.MouseEvent) => {
    const serverId = useVoice.getState().serverId ?? undefined;
    const items = memberMenu(p.identity, serverId, () =>
      useUi.getState().openModal({ kind: 'profile', userId: p.identity }),
    );
    if (items.length) openContextMenu(e, items, p.name);
  };
  return (
    <div
      className="tile"
      onContextMenu={menu}
      data-large={large ? 'true' : undefined}
      data-focusable={toggle ? 'true' : undefined}
      role={toggle ? 'button' : undefined}
      tabIndex={toggle ? 0 : undefined}
      aria-label={
        toggle ? (large ? `Voltar para a grade (câmera de ${p.name})` : `Ampliar a câmera de ${p.name}`) : undefined
      }
      onClick={toggle ? (e) => e.button === 0 && toggle() : undefined}
      onKeyDown={
        toggle
          ? (e) => {
              if (e.key !== 'Enter' && e.key !== ' ') return;
              e.preventDefault();
              toggle();
            }
          : undefined
      }
      data-speaking={p.speaking ? 'true' : undefined}
      data-compact={compact ? 'true' : undefined}
      style={p.hasCamera ? undefined : ({ '--tile-bg': avatarColor(p.identity) } as React.CSSProperties)}
    >
      {p.hasCamera ? (
        <Video identity={p.identity} source="camera" mirrored={p.isLocal} />
      ) : (
        <Avatar id={p.identity} name={p.name} size={compact ? 40 : 80} speaking={p.speaking} />
      )}
      <div className="tile-label">
        {p.micMuted && <Icon name="microphone" size={14} slashed label="Microfone desligado" />}
        <span className="truncate">
          {p.name}
          {p.isLocal ? ' (você)' : ''}
        </span>
        {p.quality === 'poor' || p.quality === 'lost' ? <Icon name="wifi" size={14} label="Conexão instável" /> : null}
      </div>
      {p.speaking && <span className="oc-visually-hidden">falando</span>}
    </div>
  );
}

function StreamTile({ p, large, inPopout }: { p: ParticipantView; large?: boolean; inPopout?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const popped = useUi((s) => s.poppedStream);
  const elsewhere = popped === p.identity && !inPopout;
  // no celular uma "nova janela" vira outra aba: não oferece
  const mobile = useIsMobile();
  const watching = p.watchingScreen;
  const engineWatch = (on: boolean) => useVoice.getState().watch(p.identity, on);
  // controle remoto (ADR-0026): pedir, parar, e a camada que captura mouse e teclado enquanto eu controlo
  const remote = useRemote();
  const controllingThis = remote.controlling?.identity === p.identity;
  const requestingThis = remote.requesting?.identity === p.identity;
  const canControl = !p.isLocal && watching && !elsewhere && !mobile;
  const sideId = useUi((s) => s.sideStream);
  const focusedId = useUi((s) => s.focusedStream);
  const inSplit = large && sideId !== null && (focusedId === p.identity || sideId === p.identity);
  const controlAction = !canControl
    ? null
    : controllingThis
      ? { label: 'Parar de controlar', run: () => remoteControl()?.stopControlling(true) }
      : requestingThis
        ? { label: 'Cancelar pedido de controle', run: () => remoteControl()?.cancelRequest() }
        : !remote.controlling && !remote.requesting
          ? { label: 'Controlar o computador', run: () => remoteControl()?.request(p.identity) }
          : null;
  const fullscreen = () => {
    const doc = box.current?.ownerDocument ?? document;
    if (doc.fullscreenElement) void doc.exitFullscreen();
    else void box.current?.requestFullscreen();
  };
  // botão direito na transmissão: volume do áudio dela (só para mim), silenciar, janela, tela cheia, parar de assistir
  const menu = (e: React.MouseEvent) => {
    const vol = useVoice.getState().screenVolume[p.identity] ?? 1;
    const items: MenuEntry[] = [];
    if (!p.isLocal && p.screenAudio)
      items.push(
        {
          kind: 'slider',
          label: 'Volume da transmissão',
          value: vol,
          min: 0,
          max: 2,
          step: 0.05,
          format: (x) => `${Math.round(x * 100)}%`,
          onChange: (x) => useVoice.getState().setScreenVolume(p.identity, x),
        },
        {
          label: 'Silenciar transmissão',
          hint: 'Só para você',
          checked: vol === 0,
          onSelect: () => useVoice.getState().setScreenVolume(p.identity, vol === 0 ? 1 : 0),
        },
        'separator',
      );
    if (watching && !mobile && !inPopout)
      items.push({
        label: 'Abrir em nova janela',
        icon: 'popout',
        onSelect: () => {
          useUi.getState().focusStream(p.identity);
          openStreamWindow(p.identity);
        },
      });
    if (watching) items.push({ label: 'Tela cheia', icon: 'maximize', onSelect: fullscreen });
    if (inSplit)
      items.push({
        label: 'Fechar lado a lado',
        icon: 'split',
        onSelect: () => useUi.getState().setSideStream(null),
      });
    else if (watching && focusedId && focusedId !== p.identity && !large)
      items.push({
        label: 'Ver lado a lado',
        icon: 'split',
        onSelect: () => useUi.getState().setSideStream(p.identity),
      });
    if (controlAction) items.push({ label: controlAction.label, icon: 'cursor', onSelect: controlAction.run });
    if (p.isLocal && remote.controlledBy)
      items.push({
        label: 'Parar o controle remoto',
        icon: 'cursor',
        onSelect: () => remoteControl()?.stopHosting('local'),
      });
    if (!p.isLocal && watching)
      items.push({ label: 'Parar de assistir', icon: 'eye-off', onSelect: () => engineWatch(false) });
    if (!p.isLocal && !watching) items.push({ label: 'Assistir', icon: 'play', onSelect: () => engineWatch(true) });
    if (items.length) openContextMenu(e, items, `Transmissão de ${p.name}`);
  };
  return (
    <div
      className="tile tile-stream"
      ref={box}
      data-large={large ? 'true' : undefined}
      data-focusable={!inPopout && !elsewhere ? 'true' : undefined}
      data-speaking={p.speaking && !p.hasCamera ? 'true' : undefined}
      onContextMenu={menu}
      onPointerMove={parallax}
      onPointerLeave={parallaxReset}
      // clique esquerdo: na grade, coloca a live em destaque (e começa a assistir, se ainda não estava); em destaque,
      // volta para a grade (fora da tela cheia). Os botões do card fazem o mesmo pelo teclado.
      onClick={
        !inPopout && !elsewhere
          ? (e) => {
              if (e.button !== 0) return;
              if (large) {
                if (!(box.current?.ownerDocument ?? document).fullscreenElement) useUi.getState().focusStream(null);
                return;
              }
              if (!watching && !p.isLocal) engineWatch(true);
              useUi.getState().focusStream(p.identity);
            }
          : undefined
      }
    >
      {elsewhere ? (
        <div className="stream-cover">
          <Icon name="popout" size={32} />
          <p>Transmissão aberta em outra janela</p>
          <Button variant="secondary" onClick={closeStreamWindow}>
            Trazer de volta
          </Button>
        </div>
      ) : watching ? (
        <>
          {/* zoom com a roda do mouse na live em destaque, tela cheia ou janela (não durante o controle remoto) */}
          <ZoomPan enabled={Boolean(large) && !controllingThis} resetKey={p.identity}>
            <Video identity={p.identity} source="screen" />
          </ZoomPan>
          {controllingThis && remote.controlling && <RemoteOverlay name={p.name} kb={remote.controlling.kb} />}
        </>
      ) : (
        <div className="stream-cover" data-preview={p.previewUrl ? 'true' : undefined}>
          {p.previewUrl && <img className="stream-preview" src={p.previewUrl} alt="" draggable={false} />}
          <span className="live-pill">AO VIVO</span>
          <p>{p.name} está transmitindo</p>
          <Button icon="play" onClick={() => engineWatch(true)}>
            Assistir
          </Button>
        </div>
      )}
      {!p.hasCamera && <StreamerBubble p={p} size={large ? 56 : 44} />}
      <div className="tile-label">
        <span className="live-pill">AO VIVO</span>
        <span className="truncate">{p.isLocal ? 'Sua transmissão' : p.name}</span>
        {!p.screenAudio && <span className="small muted">sem áudio</span>}
        {p.isLocal && remote.controlledBy && (
          <span className="small remote-chip">{remote.controlledBy.name} está controlando</span>
        )}
      </div>
      {watching && !elsewhere && (
        // os botões têm ação própria: não repassam o clique para o card (que alternaria o destaque)
        <div className="tile-actions" onClick={(e) => e.stopPropagation()}>
          {inPopout ? (
            <button
              className="icon-btn"
              aria-label="Voltar para o app"
              data-tip="Voltar para o app"
              onClick={closeStreamWindow}
            >
              <Icon name="popin" />
            </button>
          ) : mobile ? null : (
            <button
              className="icon-btn"
              aria-label="Abrir em nova janela"
              data-tip="Abrir em nova janela"
              onClick={() => {
                useUi.getState().focusStream(p.identity);
                openStreamWindow(p.identity);
              }}
            >
              <Icon name="popout" />
            </button>
          )}
          {inSplit && (
            <button
              className="icon-btn"
              aria-label="Fechar lado a lado"
              data-tip="Fechar lado a lado"
              onClick={() => useUi.getState().setSideStream(null)}
            >
              <Icon name="split" />
            </button>
          )}
          {inPopout ? null : !large ? (
            <button
              className="icon-btn"
              aria-label="Destacar transmissão"
              data-tip="Destacar"
              onClick={() => useUi.getState().focusStream(p.identity)}
            >
              <Icon name="spotlight" />
            </button>
          ) : (
            <button
              className="icon-btn"
              aria-label="Voltar à grade"
              data-tip="Voltar à grade"
              onClick={() => useUi.getState().focusStream(null)}
            >
              <Icon name="grid" />
            </button>
          )}
          <button className="icon-btn" aria-label="Tela cheia" data-tip="Tela cheia" onClick={fullscreen}>
            <Icon name="maximize" />
          </button>
          {controlAction && (
            <button
              className="icon-btn"
              aria-label={controlAction.label}
              aria-pressed={controllingThis || requestingThis ? 'true' : undefined}
              data-tip={controlAction.label}
              onClick={controlAction.run}
            >
              <Icon name="cursor" />
            </button>
          )}
          {p.isLocal && remote.controlledBy && (
            <button
              className="icon-btn"
              aria-label="Parar o controle remoto"
              aria-pressed="true"
              data-tip="Parar o controle remoto"
              onClick={() => remoteControl()?.stopHosting('local')}
            >
              <Icon name="cursor" />
            </button>
          )}
          {!p.isLocal && (
            <button
              className="icon-btn"
              aria-label="Parar de assistir"
              data-tip="Parar de assistir"
              onClick={() => engineWatch(false)}
            >
              <Icon name="eye-off" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Barra de controles da chamada (centralizada embaixo do palco). */
function CallControls({
  stageRef,
  popout,
  privateCall,
}: {
  stageRef: React.RefObject<HTMLElement | null>;
  popout?: boolean;
  privateCall?: boolean;
}) {
  // Seletor raso: a barra não re-renderiza a cada estatística da live ou mudança de participante.
  const v = useVoice(
    useShallow((s) => ({
      streamStatus: s.stream.status,
      selfMute: s.selfMute,
      selfDeaf: s.selfDeaf,
      camera: s.camera,
      perms: s.perms,
      toggleMute: s.toggleMute,
      toggleDeafen: s.toggleDeafen,
      toggleCamera: s.toggleCamera,
      stopStream: s.stopStream,
      openStreamPicker: s.openStreamPicker,
      leave: s.leave,
    })),
  );
  const live = v.streamStatus === 'live';
  // navegador de celular sem captura de tela (iOS, Android): o botão de transmitir não aparece
  const mobile = useIsMobile();
  const canCapture = isDesktop || typeof navigator.mediaDevices?.getDisplayMedia === 'function';
  const activityOn = useActivity((s) => s.state !== null);
  const panel = useUi((s) => s.activitiesOpen);
  const setPanel = (v: boolean | ((o: boolean) => boolean)) =>
    useUi.getState().setActivitiesOpen(typeof v === 'function' ? v(useUi.getState().activitiesOpen) : v);
  const [soundAnchor, setSoundAnchor] = useState<DOMRect | null>(null);
  const [editingScenes, setEditingScenes] = useState(false);
  // a troca de cena ao vivo só existe quando a live começou com uma cena (há composição em andamento)
  const sceneLive = useVoice((s) => Boolean(s.engine()?.hasScene()));
  const menu = (e: React.MouseEvent, kind: 'audioinput' | 'audiooutput') => {
    const target = e.currentTarget as HTMLElement;
    const r = target.getBoundingClientRect();
    void deviceMenu(kind).then((items) =>
      useContextMenu.getState().show(r.left, r.top - 8 - 36 * items.length, items, 'Dispositivos'),
    );
  };
  return (
    <>
      {panel && <ActivitiesPanel onClose={() => setPanel(false)} />}
      {soundAnchor && <SoundboardPanel anchor={soundAnchor} onClose={() => setSoundAnchor(null)} />}
      {editingScenes && <SceneEditor onClose={() => setEditingScenes(false)} />}
      <div className="call-controls" role="toolbar" aria-label="Controles da chamada">
        <div className="call-group">
          <Tooltip label={v.selfMute ? 'Ativar microfone' : 'Silenciar microfone'}>
            <button
              className="call-btn"
              aria-pressed={v.selfMute}
              aria-label={v.selfMute ? 'Ativar microfone' : 'Silenciar microfone'}
              data-off={v.selfMute ? 'true' : undefined}
              onClick={() => void v.toggleMute()}
            >
              <Icon name="microphone" slashed={v.selfMute} />
            </button>
          </Tooltip>
          {!popout && (
            <Tooltip label="Escolher microfone">
              <button
                className="call-btn call-chevron"
                aria-label="Escolher microfone"
                onClick={(e) => menu(e, 'audioinput')}
              >
                <Icon name="chevron-down" size={14} />
              </button>
            </Tooltip>
          )}
          <Tooltip label={v.camera ? 'Desligar câmera' : 'Ligar câmera'}>
            <button
              className="call-btn"
              aria-pressed={v.camera}
              aria-label={v.camera ? 'Desligar câmera' : 'Ligar câmera'}
              disabled={!v.perms.canVideo}
              onClick={() => void v.toggleCamera()}
            >
              <Icon name={v.camera ? 'camera' : 'camera-off'} />
            </button>
          </Tooltip>
        </div>
        <div className="call-group">
          {!privateCall && (
            <Tooltip label="Atividades">
              <button
                className="call-btn activities-btn"
                aria-label="Atividades"
                aria-haspopup="dialog"
                aria-expanded={panel}
                aria-pressed={activityOn}
                onClick={() => setPanel((o) => !o)}
              >
                <Icon name="activities" />
              </button>
            </Tooltip>
          )}
          {!privateCall && (
            <Tooltip label="Efeitos sonoros">
              <button
                className="call-btn soundboard-btn"
                aria-label="Efeitos sonoros"
                aria-haspopup="dialog"
                aria-expanded={Boolean(soundAnchor)}
                onClick={(e) =>
                  setSoundAnchor(soundAnchor ? null : (e.currentTarget as HTMLElement).getBoundingClientRect())
                }
              >
                <Icon name="soundboard" />
              </button>
            </Tooltip>
          )}
          {(canCapture || live || !mobile) && (
            <Tooltip label={live ? 'Parar transmissão' : 'Transmitir tela'}>
              <button
                className="call-btn"
                aria-pressed={live}
                aria-label={live ? 'Parar transmissão' : 'Transmitir tela'}
                disabled={!v.perms.canStream || v.streamStatus === 'starting' || v.streamStatus === 'stopping'}
                onClick={() => (live ? void v.stopStream() : v.openStreamPicker())}
              >
                <Icon name="screen" />
              </button>
            </Tooltip>
          )}
          {live && sceneLive && (
            <Tooltip label="Trocar de cena">
              <button
                className="call-btn"
                aria-label="Trocar de cena"
                aria-haspopup="menu"
                onClick={(e) =>
                  openContextMenu(
                    e,
                    sceneMenu(() => setEditingScenes(true)),
                    'Cenas da transmissão',
                  )
                }
              >
                <Icon name="spotlight" />
              </button>
            </Tooltip>
          )}
          <Tooltip label={v.selfDeaf ? 'Ativar áudio' : 'Ensurdecer'}>
            <button
              className="call-btn"
              aria-pressed={v.selfDeaf}
              aria-label={v.selfDeaf ? 'Ativar áudio' : 'Ensurdecer'}
              data-off={v.selfDeaf ? 'true' : undefined}
              onClick={() => void v.toggleDeafen()}
            >
              <Icon name={v.selfDeaf ? 'speaker-off' : 'speaker'} />
            </button>
          </Tooltip>
        </div>
        {!privateCall && <RecordButton />}
        <Tooltip label="Sair da chamada">
          <button className="call-btn call-hangup" aria-label="Sair da chamada" onClick={() => void v.leave()}>
            <Icon name="hangup" />
          </button>
        </Tooltip>
      </div>
      {/* fora da barra: a barra usa transform para centralizar e capturaria o posicionamento */}
      <Tooltip label="Tela cheia">
        <button
          className="call-btn call-fullscreen"
          aria-label="Tela cheia"
          onClick={() => {
            const doc = stageRef.current?.ownerDocument ?? document;
            if (doc.fullscreenElement) void doc.exitFullscreen();
            else void stageRef.current?.requestFullscreen();
          }}
        >
          <Icon name="maximize" />
        </button>
      </Tooltip>
    </>
  );
}
