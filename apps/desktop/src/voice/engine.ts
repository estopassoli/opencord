/**
 * Motor de mídia sobre livekit-client. Mídia trafega SOMENTE pela SFU (LiveKit); a API só emite tokens.
 * - Microfone: publicado uma vez; PTT e VAD abrem/fecham via `mediaStreamTrack.enabled` (sem sinalização, sem latência);
 *   mute próprio usa `track.mute()` (estado visível aos outros).
 * - Ensurdecer: volume 0 em todas as trilhas remotas + mute.
 * - Go Live: captura via bridge Electron (loopback do sistema com restrictOwnAudio, ADR-0003) e publica
 *   `screen_share` + `screen_share_audio`. Espectadores assinam streams sob demanda (P08).
 * - Go Live nativo (app em Tauri, ADR-0062): a live sai do processo `oc-live` (captura do Windows, H.264 da placa),
 *   que entra na sala como `<userId>:live`. Aqui ela vira a live de `<userId>`: o `:live` não aparece como pessoa, e
 *   as trilhas de tela dele são as de quem é o dono (`streamHolder`).
 */
import {
  effectiveProfile,
  fallbackFor,
  isHardwareEncoder,
  SpeakingDebouncer,
  streamBitrate,
  type StreamBitrateLevel,
  type StreamProfile,
  type StreamProfileId,
} from '@opencord/media';
import {
  ConnectionQuality,
  DisconnectReason,
  LocalAudioTrack,
  LocalVideoTrack,
  type LocalTrackPublication,
  type Participant,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
  Room,
  RoomEvent,
  Track,
  TrackEvent,
  type VideoCodec,
  ConnectionState,
} from 'livekit-client';
import { MicProcessor, micProcessorName } from './noise';
import { PreviewReceiver, startPreviewSender } from './preview';
import { SceneCompositor } from './compositor';
import { canUseNativeFeed, feedBitrate, startNativeFeed, type NativeFeed } from './nativeFeed';
import { StallWatch } from './stall-watch';
import { SystemAudio } from './system-audio';
import { screenLayer, type Scene } from '../lib/scenes';
import { bridge } from '../lib/bridge';
import { liveIdentity, liveOwner } from '@opencord/contracts';
import { isMobileWeb } from '../lib/pwa';

export interface ParticipantView {
  identity: string;
  name: string;
  isLocal: boolean;
  speaking: boolean;
  micMuted: boolean;
  hasCamera: boolean;
  hasScreen: boolean;
  screenAudio: boolean;
  watchingScreen: boolean;
  /** miniatura mais recente da transmissão (URL de blob), para quem ainda não está assistindo */
  previewUrl?: string;
  quality: 'excellent' | 'good' | 'poor' | 'lost' | 'unknown';
}

export interface MediaStats {
  rttMs: number | null;
  jitterMs: number | null;
  lossPct: number | null;
  outKbps: number | null;
  stream?: {
    encoder: string | null;
    hardware: boolean | null;
    fps: number | null;
    width: number | null;
    height: number | null;
    limitation: string | null;
    codec: string | null;
    /** fmtp negociado (para H.264, o perfil decide se o encoder de hardware é usado) */
    fmtp: string | null;
    /** vídeo enviado de fato (kb/s) e estimativa de banda de subida do WebRTC (kb/s) */
    kbps: number | null;
    /** SFU pausou o envio (dynacast): ninguém está assistindo; volta sozinho quando alguém assiste */
    paused: boolean;
    availableKbps: number | null;
    /** quadros por segundo que a captura entrega ao encoder (se < fps enviado esperado, o gargalo é a captura) */
    captureFps: number | null;
    /** caminho da mídia até a SFU: udp/tcp e tipo de candidato (host/srflx/relay) */
    transport: string | null;
    /** RTT até a SFU (ms) */
    rttMs: number | null;
    /** o que o WebRTC sacrifica sob pressão (maintain-framerate-and-resolution = nada) */
    degradation: string | null;
  };
  /** recepção da live em destaque (lado de quem assiste): diagnostica onde a qualidade cai */
  watching?: {
    identity: string;
    width: number | null;
    height: number | null;
    fps: number | null;
    kbps: number | null;
    lossPct: number | null;
    /** travadas acumuladas do vídeo recebido (freezeCount do WebRTC) */
    freezes: number | null;
    decoder: string | null;
    codec: string | null;
    /** quadros recebidos e descartados (decodificação atrasada) */
    dropped: number | null;
    transport: string | null;
    rttMs: number | null;
  };
}

export interface EngineCallbacks {
  onParticipants(list: ParticipantView[]): void;
  onConnectionLost(): void;
  onReconnected(): void;
  /** Desconexão definitiva vinda da SFU (removido, duplicado, sala encerrada) ou falha após retries. */
  onDisconnected(reason: 'removed' | 'replaced' | 'failed' | 'ended', detail?: string): void;
  onStreamEnded(): void;
  onStats(s: MediaStats): void;
  /** nova prévia da própria live (JPEG), para publicar na API */
  onStreamPreview?(image: Blob): void;
  /** token da live nativa (`POST /voice/live`, ADR-0062); sem ele, o Go Live usa sempre o getDisplayMedia */
  liveToken?(): Promise<{ url: string; token: string }>;
  /** tela de bloqueio/fones pediram para desligar (Media Session) */
  onHangupRequested?(): void;
  /**
   * o microfone escolhido não existe mais (fone desconectado): entrou com o padrão do sistema (`default`) ou, sem
   * nenhum microfone, só ouvindo (`none`)
   */
  onMicFallback?(kind: 'default' | 'none'): void;
  /** a supressão de ruído não ligou (ou parou): o microfone segue sem ela e a pessoa precisa saber */
  onNoiseFilterFailed?(): void;
}

export interface AudioPrefs {
  inputDeviceId: string | null;
  outputDeviceId: string | null;
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
  inputMode: 'vad' | 'ptt';
  /** sensibilidade automática (auto-gate.ts); desligada vale o limite fixo abaixo */
  vadAuto: boolean;
  vadThresholdDb: number;
  inputVolume: number;
  outputVolume: number;
}

/** pausa entre cancelar e assinar de novo uma live parada: o servidor precisa soltar a trilha antiga */
const RESUBSCRIBE_AFTER_MS = 500;

/** o elemento está visível? (fora da tela o adaptiveStream para o vídeo de propósito) */
function onScreen(el: HTMLMediaElement) {
  const doc = el.ownerDocument;
  const r = el.getBoundingClientRect();
  const view = doc.defaultView;
  if (!view || doc.visibilityState !== 'visible' || r.width === 0 || r.height === 0) return false;
  // Tauri: minimizada ou na bandeja, o WebView2 continua "visible"; só o processo principal sabe
  if (doc === document && bridge?.windowShown?.get() === false) return false;
  return r.bottom > 0 && r.right > 0 && r.top < view.innerHeight && r.left < view.innerWidth;
}

/**
 * Navegador de celular (ADR-0035): nada de AudioContext no caminho da voz. O iOS suspende contextos de áudio quando
 * o app sai da frente; com o mixer Web Audio o áudio dos outros sumia, com o RNNoise (worklet) e o gate de voz
 * (analisador) o microfone ficava mudo. Aqui o áudio remoto vai direto a <audio>, o microfone usa só a supressão
 * do navegador e fica sempre aberto (sem gate); quem está falando vem da SFU.
 */
const mobileWeb = isMobileWeb();

const QUALITY: Record<ConnectionQuality, ParticipantView['quality']> = {
  [ConnectionQuality.Excellent]: 'excellent',
  [ConnectionQuality.Good]: 'good',
  [ConnectionQuality.Poor]: 'poor',
  [ConnectionQuality.Lost]: 'lost',
  [ConnectionQuality.Unknown]: 'unknown',
};

export class VoiceEngine {
  room: Room | null = null;
  private intentional = false;
  private speaking = new Map<string, SpeakingDebouncer>();
  private speakingSet = new Set<string>();
  /** fala local medida aqui mesmo (40 ms): o indicador da SFU chega com ~0,5 s de atraso */
  private localLoud = false;
  private vadClone: MediaStreamTrack | null = null;
  /** microfone já ligado com VAD nesta conexão: daí em diante, reinício da trilha refaz o VAD (ver resyncMic) */
  private micReady = false;
  /** trilha do microfone cujo evento Restarted está sendo ouvido */
  private watchedMic: { track: LocalTrackPublication['track']; off: () => void } | null = null;
  private watching = new Set<string>();
  /** gravando a chamada (ADR-0023): recebe todas as transmissões, mesmo as que eu não estou assistindo */
  private recordAll = false;
  private volumes = new Map<string, number>();
  /** silenciados só para mim (não afeta os outros participantes) */
  private mutedUsers = new Set<string>();
  /** volume do áudio da transmissão de cada pessoa (0–2; 0 = silenciada) */
  private screenVolumes = new Map<string, number>();
  private deafened = false;
  private selfMuted = false;
  private gateOpen = true;
  /** o RNNoise falhou nesta chamada; religar "Supressão de ruído" tenta de novo */
  private denoiseFailed = false;
  /** a sensibilidade automática não ligou: vale o limite fixo */
  private autoGateFailed = false;
  private pttOpen = false;
  private prefs: AudioPrefs;
  private vadTimer: ReturnType<typeof setInterval> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private readonly stalls = new StallWatch();
  private vadCtx: AudioContext | null = null;
  /** live nativa em andamento (ADR-0062): o processo `oc-live` publica como `<eu>:live` */
  private native: { audio: boolean; off: () => void } | null = null;
  /** a prévia da própria live nativa precisa de um quadro agora (miniatura), mesmo com o app fora de foco */
  private ownPulse = 0;
  private screen: {
    video: LocalVideoTrack;
    audio: LocalAudioTrack | null;
    stream: MediaStream;
    system: SystemAudio | null;
    /** live com cena no app em Tauri: a tela vem do oc-live (ver nativeFeed.ts) */
    feed: NativeFeed | null;
  } | null = null;
  private lastBytes: { t: number; bytes: number } | null = null;
  private lastVideoBytes: { t: number; bytes: number } | null = null;
  /** histórico da live (a cada 2 s, últimos 10 min): mostra rampas lentas no começo, não só o instante atual */
  private liveHistory: Record<string, number | string | null>[] = [];
  private lastPipe: Record<string, unknown> | null = null;
  private lastRecv: { id: string; t: number; bytes: number; lost: number; got: number } | null = null;
  private stopPreview: (() => void) | null = null;
  private compositor: SceneCompositor | null = null;
  /** eventos da sala (diagnóstico): reconexões e saídas de participantes */
  private roomEvents: string[] = [];
  private note(e: string) {
    this.roomEvents.push(`${Math.round(performance.now() / 1000)}s ${e}`);
    if (this.roomEvents.length > 40) this.roomEvents.shift();
  }
  private previews = new PreviewReceiver(
    (id) => Boolean(this.streamHolder(id)?.getTrackPublication(Track.Source.ScreenShare)),
    () => this.emit(),
  );

  constructor(
    private readonly cb: EngineCallbacks,
    prefs: AudioPrefs,
  ) {
    this.prefs = prefs;
  }

  // ---------- conexão ----------
  async connect(url: string, token: string, opts: { canSpeak: boolean; selfMute: boolean; selfDeaf: boolean }) {
    this.intentional = false;
    preferHardwareH264();
    const room = new Room({
      // a qualidade segue o tamanho do vídeo na tela; minimizado não pausa (a gravação da chamada segue recebendo)
      adaptiveStream: { pauseVideoInBackground: false },
      dynacast: true,
      webAudioMix: !mobileWeb,
      disconnectOnPageLeave: true,
      stopLocalTrackOnUnpublish: true,
      audioCaptureDefaults: this.captureOpts(),
      audioOutput: this.prefs.outputDeviceId ? { deviceId: this.prefs.outputDeviceId } : {},
      publishDefaults: { dtx: true, red: true, stopMicTrackOnMute: false },
    });
    this.room = room;
    this.bind(room);
    this.previews.attach(room);
    await room.connect(url, token, { autoSubscribe: false });
    // saiu ou trocou de chamada enquanto conectava (reconexão demorada): não liga microfone nesta sala
    if (this.room !== room) return void room.disconnect(true);
    // Dispositivo de saída escolhido: o LiveKit o aplica no construtor da sala, antes de existir o AudioContext do
    // webAudioMix; ao conectar ele cria um contexto novo SEM aplicá-lo, e as vozes saíam no padrão do Windows a
    // cada vez que o app abria (relato real). Reaplica agora, com o contexto já criado.
    if (this.prefs.outputDeviceId)
      await room.switchActiveDevice('audiooutput', this.prefs.outputDeviceId).catch(() => undefined);
    this.selfMuted = opts.selfMute;
    this.deafened = opts.selfDeaf;
    // assinar microfones/câmeras já publicados; streams só sob demanda
    for (const p of room.remoteParticipants.values())
      for (const pub of p.trackPublications.values()) this.autoSubscribe(pub as RemoteTrackPublication, p);
    if (opts.canSpeak && (await this.enableMic(room))) {
      await this.applyMicProcessor();
      await this.applyMic();
      this.startVad();
      this.micReady = true;
    }
    this.applyDeafen();
    this.startStats();
    this.keepAliveInBackground(room);
    this.emit();
  }

  /**
   * Celular: sessão de mídia para o sistema tratar a chamada como reprodução (segue em segundo plano, com controles
   * na tela de bloqueio) e, ao voltar para a frente, destrava o áudio e reabre o microfone se o sistema o encerrou.
   */
  private keepAliveInBackground(room: Room) {
    this.stopKeepAlive();
    if (!mobileWeb) return;
    const ms = navigator.mediaSession;
    // 'hangup' ainda não está na tipagem do DOM; ações desconhecidas lançam e são ignoradas
    const setAction = (a: string, h: (() => void) | null) => {
      try {
        (ms?.setActionHandler as ((a: string, h: (() => void) | null) => void) | undefined)?.(a, h);
      } catch {
        /* ação não existe neste navegador */
      }
    };
    if (ms) {
      try {
        ms.metadata = new MediaMetadata({ title: 'Chamada de voz', artist: 'OpenCord' });
        ms.playbackState = 'playing';
      } catch {
        /* sem Media Session */
      }
      // play/pause da tela de bloqueio não param a chamada; "desligar" sai dela
      setAction('play', () => undefined);
      setAction('pause', () => undefined);
      setAction('hangup', () => this.cb.onHangupRequested?.());
    }
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || this.room !== room) return;
      if (!room.canPlaybackAudio) void room.startAudio().catch(() => undefined);
      const t = this.micTrack;
      if (t && t.mediaStreamTrack.readyState === 'ended') {
        this.note('mic-ended-in-background');
        void t
          .restartTrack(this.captureOpts())
          .then(() => this.applyMic())
          .catch(() => undefined);
      } else void this.applyMic();
    };
    document.addEventListener('visibilitychange', onVisible);
    this.keepAlive = () => {
      document.removeEventListener('visibilitychange', onVisible);
      if (ms) {
        try {
          ms.playbackState = 'none';
          ms.metadata = null;
        } catch {
          /* idem */
        }
        for (const a of ['play', 'pause', 'hangup']) setAction(a, null);
      }
    };
  }

  private keepAlive: (() => void) | null = null;
  private stopKeepAlive() {
    this.keepAlive?.();
    this.keepAlive = null;
  }

  /** Nova conexão com token novo (usado na reconexão completa após falha da SFU). */
  async disconnect() {
    this.intentional = true;
    this.stopKeepAlive();
    await this.stopStream().catch(() => undefined);
    this.micReady = false;
    this.watchedMic?.off();
    this.watchedMic = null;
    this.stopVad();
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.statsTimer = null;
    const r = this.room;
    this.room = null;
    this.previews.clear(r);
    if (r) this.detachAudio(r);
    await r?.disconnect(true);
    this.speaking.clear();
    this.speakingSet.clear();
    this.watching.clear();
    this.stalls.keep(this.watching);
    this.cb.onParticipants([]);
  }

  /**
   * Liga o microfone. Se o escolhido nas configurações sumiu ("Requested device not found": fone desconectado, outro
   * PC com a mesma conta), tenta o padrão do sistema; sem nenhum microfone, segue na chamada só ouvindo em vez de
   * derrubar a conexão. Devolve se o microfone abriu.
   */
  private async enableMic(room: Room): Promise<boolean> {
    try {
      await room.localParticipant.setMicrophoneEnabled(true, this.captureOpts());
      return true;
    } catch (e) {
      if (!isMissingDevice(e)) throw e;
      this.note(`mic-missing ${(e as Error).name}`);
    }
    if (this.prefs.inputDeviceId) {
      try {
        await room.localParticipant.setMicrophoneEnabled(true, this.captureOpts(true));
        this.cb.onMicFallback?.('default');
        return true;
      } catch (e) {
        if (!isMissingDevice(e)) throw e;
      }
    }
    this.cb.onMicFallback?.('none');
    return false;
  }

  private captureOpts(anyDevice = false) {
    return {
      echoCancellation: this.prefs.echoCancellation,
      noiseSuppression: this.prefs.noiseSuppression,
      // na sensibilidade automática o ganho vem depois do gate (o do navegador aumentaria o cantarolar)
      autoGainControl: this.autoGate ? false : this.prefs.autoGainControl,
      ...(this.prefs.inputDeviceId && !anyDevice ? { deviceId: this.prefs.inputDeviceId } : {}),
    };
  }

  private bind(room: Room) {
    const emit = () => this.emit();
    room
      .on(RoomEvent.ParticipantConnected, emit)
      .on(RoomEvent.Reconnecting, () => this.note('reconnecting'))
      .on(RoomEvent.SignalReconnecting, () => this.note('signal-reconnecting'))
      .on(RoomEvent.Reconnected, () => this.note('reconnected'))
      .on(RoomEvent.ParticipantDisconnected, (p: RemoteParticipant) => {
        this.note(`participant-left ${p.identity.slice(-4)}`);
        const owner = liveOwner(p.identity);
        // a live nativa saiu: a pessoa continua na chamada (e quem assistia continua "assistindo" se ela voltar)
        if (!owner) this.watching.delete(p.identity);
        this.previews.drop(owner ?? p.identity);
        if (owner && owner === room.localParticipant.identity && this.native) this.cb.onStreamEnded();
        emit();
      })
      .on(RoomEvent.TrackPublished, (pub: RemoteTrackPublication, p: RemoteParticipant) => {
        this.autoSubscribe(pub, p);
        emit();
      })
      .on(RoomEvent.TrackUnpublished, (pub: RemoteTrackPublication, p: RemoteParticipant) => {
        if (pub.source === Track.Source.ScreenShare) this.previews.drop(liveOwner(p.identity) ?? p.identity);
        emit();
      })
      .on(RoomEvent.TrackSubscribed, (t: RemoteTrack, pub: RemoteTrackPublication, p: RemoteParticipant) => {
        if (pub.kind === Track.Kind.Audio) {
          // o livekit-client só toca áudio remoto anexado a um elemento <audio>
          const el = t.attach();
          el.hidden = true;
          document.body.append(el);
          this.applyVolume(p);
        }
        // live: buffer de 200 ms dá tempo ao reenvio (NACK) de um pacote perdido chegar. Sem isso, cada perda vira
        // um congelamento de ~1 s até o próximo quadro-chave (relato real: "travadinhas de uns 20 quadros").
        if (pub.source === Track.Source.ScreenShare || pub.source === Track.Source.ScreenShareAudio) {
          const rx = t.receiver as (RTCRtpReceiver & { jitterBufferTarget?: number | null }) | undefined;
          if (rx && 'jitterBufferTarget' in rx) rx.jitterBufferTarget = LIVE_JITTER_BUFFER_MS;
        }
        // a própria live nativa (assinada só para a prévia na tela): as miniaturas saem dela
        if (
          pub.source === Track.Source.ScreenShare &&
          this.native &&
          liveOwner(p.identity) === room.localParticipant.identity &&
          !this.stopPreview
        ) {
          this.stopPreview = startPreviewSender(room, t.mediaStreamTrack, (img) => this.cb.onStreamPreview?.(img), {
            fresh: async () => {
              this.ownPulse++;
              this.syncOwnPreview();
              // a SFU volta a mandar a partir de um quadro-chave: espera um quadro novo (até 3 s)
              await new Promise<void>((resolve) => {
                const el = document.createElement('video');
                el.muted = true;
                el.srcObject = new MediaStream([t.mediaStreamTrack]);
                const end = setTimeout(done, 3000);
                function done() {
                  clearTimeout(end);
                  el.srcObject = null;
                  resolve();
                }
                el.requestVideoFrameCallback(() => setTimeout(done, 200));
                void el.play().catch(done);
              });
            },
            done: () => {
              this.ownPulse = Math.max(0, this.ownPulse - 1);
              this.syncOwnPreview();
            },
          });
          this.syncOwnPreview();
        }
        emit();
      })
      .on(RoomEvent.TrackUnsubscribed, (t: RemoteTrack) => {
        if (t.kind === Track.Kind.Audio) for (const el of t.detach()) el.remove();
        emit();
      })
      // navegador bloqueou autoplay: libera o áudio no próximo clique/tecla
      .on(RoomEvent.AudioPlaybackStatusChanged, () => {
        if (room.canPlaybackAudio) return;
        const unlock = () => {
          window.removeEventListener('pointerdown', unlock);
          window.removeEventListener('keydown', unlock);
          void room.startAudio().catch(() => undefined);
        };
        window.addEventListener('pointerdown', unlock);
        window.addEventListener('keydown', unlock);
      })
      .on(RoomEvent.TrackMuted, emit)
      .on(RoomEvent.TrackUnmuted, emit)
      .on(RoomEvent.LocalTrackPublished, (pub: LocalTrackPublication) => {
        // reconexão completa: o livekit-client despublica, reinicia e republica o microfone sozinho
        if (pub.source === Track.Source.Microphone && pub.track) {
          this.watchMicRestarts(pub.track);
          this.resyncMic();
        }
        emit();
      })
      .on(RoomEvent.LocalTrackUnpublished, (pub: LocalTrackPublication) => {
        if (pub.source === Track.Source.ScreenShare && this.screen) this.cb.onStreamEnded();
        emit();
      })
      .on(RoomEvent.ConnectionQualityChanged, emit)
      .on(RoomEvent.ActiveSpeakersChanged, (speakers: Participant[]) => {
        const now = new Set(speakers.map((s) => s.identity));
        const all = [room.localParticipant.identity, ...room.remoteParticipants.keys()];
        for (const id of all) {
          let d = this.speaking.get(id);
          if (!d) {
            d = new SpeakingDebouncer((v) => {
              if (v) this.speakingSet.add(id);
              else this.speakingSet.delete(id);
              this.emit();
            }, 350);
            this.speaking.set(id, d);
          }
          d.update(now.has(id));
        }
      })
      .on(RoomEvent.Reconnecting, () => this.cb.onConnectionLost())
      .on(RoomEvent.Reconnected, () => this.cb.onReconnected())
      .on(RoomEvent.Disconnected, (reason?: DisconnectReason) => {
        this.detachAudio(room);
        if (this.intentional) return;
        this.stopVad();
        if (reason === DisconnectReason.PARTICIPANT_REMOVED) this.cb.onDisconnected('removed');
        else if (reason === DisconnectReason.DUPLICATE_IDENTITY) this.cb.onDisconnected('replaced');
        else if (reason === DisconnectReason.ROOM_DELETED) this.cb.onDisconnected('ended');
        else this.cb.onDisconnected('failed', reason !== undefined ? DisconnectReason[reason] : undefined);
      });
  }

  private detachAudio(room: Room) {
    for (const p of room.remoteParticipants.values())
      for (const pub of p.audioTrackPublications.values()) for (const el of pub.track?.detach() ?? []) el.remove();
  }

  private autoSubscribe(pub: RemoteTrackPublication, p: RemoteParticipant) {
    const isStream = pub.source === Track.Source.ScreenShare || pub.source === Track.Source.ScreenShareAudio;
    const owner = liveOwner(p.identity);
    // a própria live nativa: só o vídeo (prévia na tela), nunca o áudio (seria o meu som voltando)
    if (owner && owner === this.room?.localParticipant.identity) {
      pub.setSubscribed(pub.source === Track.Source.ScreenShare && this.native !== null);
      return;
    }
    pub.setSubscribed(isStream ? this.watching.has(owner ?? p.identity) || this.recordAll : true);
  }

  /**
   * Prévia da própria live nativa só com a janela do OpenCord à vista (mesmo sem foco: dá para assistir a própria live
   * em outro monitor) ou na hora de tirar uma miniatura: minimizada ou na bandeja, a SFU não manda o vídeo de volta e o
   * WebView2 não decodifica 1080p60 à toa (medido: ~1,5 núcleo no processo da GPU e no da interface só com a prévia).
   */
  private syncOwnPreview = () => {
    const room = this.room;
    if (!room || !this.native) return;
    const pub = room.remoteParticipants
      .get(liveIdentity(room.localParticipant.identity))
      ?.getTrackPublication(Track.Source.ScreenShare) as RemoteTrackPublication | undefined;
    if (!pub?.isSubscribed) return;
    const shown = (bridge?.windowShown?.get() ?? true) && document.visibilityState === 'visible';
    const wanted = shown || this.ownPulse > 0;
    if (pub.isEnabled !== wanted) pub.setEnabled(wanted);
  };

  /** quem tem as trilhas da live de `identity`: o participante `<id>:live` (live nativa) ou a própria pessoa */
  private streamHolder(identity: string): RemoteParticipant | undefined {
    const r = this.room?.remoteParticipants;
    return r?.get(liveIdentity(identity)) ?? r?.get(identity);
  }

  // ---------- microfone / PTT / VAD ----------
  private get micTrack(): LocalAudioTrack | undefined {
    return this.room?.localParticipant.getTrackPublication(Track.Source.Microphone)?.track as
      LocalAudioTrack | undefined;
  }

  /** Estado efetivo do microfone: mute próprio sinalizado; gate (VAD/PTT) via enabled. */
  private async applyMic() {
    const t = this.micTrack;
    if (!t) return;
    if (this.selfMuted || this.deafened) {
      if (!t.isMuted) await t.mute();
    } else if (t.isMuted) await t.unmute();
    const open = this.prefs.inputMode === 'ptt' ? this.pttOpen : this.gateOpen;
    t.mediaStreamTrack.enabled = open && !this.selfMuted && !this.deafened;
    this.emit();
  }

  /** Sensibilidade automática em uso (null: limite fixo, "apertar para falar" ou navegador de celular). */
  private get autoGate(): { agc: boolean } | null {
    const on = !mobileWeb && !this.autoGateFailed && this.prefs.inputMode === 'vad' && this.prefs.vadAuto;
    return on ? { agc: this.prefs.autoGainControl } : null;
  }

  /**
   * RNNoise (junto com a supressão do navegador, se "Supressão de ruído" está ligada) e sensibilidade automática.
   * Falha da automática → limite fixo; falha do RNNoise → segue sem filtro, com aviso na tela.
   */
  private async applyMicProcessor() {
    const t = this.micTrack;
    if (!t || mobileWeb) return;
    const gate = this.autoGate;
    const denoise = this.prefs.noiseSuppression && !this.denoiseFailed;
    const want = micProcessorName(denoise, gate);
    if ((t.getProcessor()?.name ?? null) === want) return;
    try {
      if (!want) return await t.stopProcessor();
      await t.setProcessor(
        new MicProcessor({
          denoise,
          gate,
          onSpeaking: (speaking) => {
            if (!this.autoGate || speaking === this.localLoud) return;
            this.localLoud = speaking;
            this.emit();
          },
          onDenoiseFailed: (e) => this.denoiseBroke(e),
        }),
      );
    } catch (e) {
      if (!gate) return this.denoiseBroke(e);
      console.warn('sensibilidade automática do microfone indisponível', e);
      this.note('auto-gate-failed');
      this.autoGateFailed = true;
      // volta o ganho automático do navegador e tenta só o filtro
      await t.restartTrack(this.captureOpts()).catch(() => undefined);
      await this.applyMicProcessor();
      this.startVad();
    }
  }

  private denoiseBroke(error: unknown) {
    if (this.denoiseFailed) return;
    console.warn('supressão de ruído (RNNoise) indisponível', error);
    this.note('noise-filter-failed');
    this.denoiseFailed = true;
    this.cb.onNoiseFilterFailed?.();
    // um worklet que morreu deixa o microfone mudo: remonta sem ele
    void this.applyMicProcessor().then(() => this.resyncMic());
  }

  /**
   * O livekit-client reinicia o microfone sozinho: fone sem fio que desliga e volta (a trilha acaba e ele pega o padrão
   * do Windows), reconexão completa (despublica, reinicia e republica) ou desmutar depois de trocar de dispositivo. Com
   * o RNNoise, a trilha publicada passa a ser outra e nasce ligada, e o VAD seguia medindo a cópia da antiga, já muda: o
   * gate nunca mais fechava e todos ouviam o ruído de fundo da pessoa sem parar (relato real: chiado na chamada que
   * sumia ao silenciar uma pessoa). Se o gate estava aberto na hora, o contrário: fechava e o microfone morria.
   */
  private watchMicRestarts(track: LocalTrackPublication['track']) {
    if (!track || this.watchedMic?.track === track) return;
    this.watchedMic?.off();
    const onRestarted = () => this.resyncMic();
    track.on(TrackEvent.Restarted, onRestarted);
    this.watchedMic = { track, off: () => track.off(TrackEvent.Restarted, onRestarted) };
  }

  /** Refaz o VAD sobre a trilha atual do microfone e reaplica o gate (ver watchMicRestarts). */
  private resyncMic() {
    // ainda ligando (o connect faz isso no fim) ou fora da sala no meio da republicação (o LocalTrackPublished refaz)
    if (!this.micReady || !this.micTrack) return;
    this.note('mic-restarted');
    this.startVad();
    void this.applyMic();
  }

  /** Mede o nível do microfone: abre o gate no modo VAD e acende o próprio indicador de fala sem esperar a SFU. */
  private startVad() {
    this.stopVad();
    const t = this.micTrack;
    if (!t || mobileWeb) return;
    // na sensibilidade automática quem mede e corta é o processador do microfone
    if (this.autoGate && t.getProcessor()?.name.includes('gate')) return;
    const ctx = new AudioContext();
    this.vadCtx = ctx;
    // analisa uma cópia: o gate desabilita a trilha publicada, não a análise
    this.vadClone = t.mediaStreamTrack.clone();
    const src = ctx.createMediaStreamSource(new MediaStream([this.vadClone]));
    const an = ctx.createAnalyser();
    an.fftSize = 1024;
    src.connect(an);
    const buf = new Float32Array(an.fftSize);
    let lastLoud = 0;
    this.vadTimer = setInterval(() => {
      an.getFloatTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += v * v;
      const db = 20 * Math.log10(Math.sqrt(sum / buf.length) + 1e-12);
      const now = performance.now();
      if (db >= this.prefs.vadThresholdDb) lastLoud = now;
      const loud = now - lastLoud < 400;
      if (this.prefs.inputMode === 'vad' && loud !== this.gateOpen) {
        this.gateOpen = loud;
        this.localLoud = loud;
        void this.applyMic();
      } else if (loud !== this.localLoud) {
        this.localLoud = loud;
        this.emit();
      }
    }, 40);
  }

  private stopVad() {
    if (this.vadTimer) clearInterval(this.vadTimer);
    this.vadTimer = null;
    void this.vadCtx?.close().catch(() => undefined);
    this.vadCtx = null;
    this.vadClone?.stop();
    this.vadClone = null;
    this.gateOpen = true;
    this.localLoud = false;
  }

  setPtt(open: boolean) {
    this.pttOpen = open;
    void this.applyMic();
  }

  async setSelfMute(m: boolean) {
    this.selfMuted = m;
    await this.applyMic();
  }

  async setDeafen(d: boolean) {
    this.deafened = d;
    this.applyDeafen();
    await this.applyMic();
  }

  private applyDeafen() {
    if (!this.room) return;
    for (const p of this.room.remoteParticipants.values()) this.applyVolume(p);
  }

  private applyVolume(p: RemoteParticipant) {
    const v =
      this.deafened || this.mutedUsers.has(p.identity)
        ? 0
        : (this.volumes.get(p.identity) ?? 1) * (this.spatial.get(p.identity) ?? 1) * this.prefs.outputVolume;
    p.setVolume(v, Track.Source.Microphone);
    // áudio da transmissão: volume próprio por pessoa (menu da live), independente do volume da voz
    const sv = this.deafened
      ? 0
      : (this.screenVolumes.get(liveOwner(p.identity) ?? p.identity) ?? 1) * this.prefs.outputVolume;
    p.setVolume(sv, Track.Source.ScreenShareAudio);
    // iOS ignora o volume do <audio>: silenciar/ensurdecer vira muted no elemento
    if (mobileWeb)
      for (const pub of p.audioTrackPublications.values())
        for (const el of pub.track?.attachedElements ?? [])
          el.muted = (pub.source === Track.Source.ScreenShareAudio ? sv : v) === 0;
  }

  setScreenVolume(identity: string, v: number) {
    this.screenVolumes.set(identity, v);
    const p = this.room?.remoteParticipants.get(identity);
    if (p) this.applyVolume(p);
    const live = this.room?.remoteParticipants.get(liveIdentity(identity));
    if (live) this.applyVolume(live);
  }

  setUserMuted(identity: string, muted: boolean) {
    if (muted) this.mutedUsers.add(identity);
    else this.mutedUsers.delete(identity);
    const p = this.room?.remoteParticipants.get(identity);
    if (p) this.applyVolume(p);
  }

  /** Espaço 3D (ADR-0055): multiplicador da voz pela distância (1 = normal); null volta ao normal. */
  private spatial = new Map<string, number>();
  setSpatialGain(identity: string, g: number | null) {
    const prev = this.spatial.get(identity) ?? 1;
    const next = g ?? 1;
    if (Math.abs(prev - next) < 0.01) return;
    if (g === null || g >= 0.999) this.spatial.delete(identity);
    else this.spatial.set(identity, Math.max(0, Math.min(1, g)));
    const p = this.room?.remoteParticipants.get(identity);
    if (p) this.applyVolume(p);
  }
  clearSpatialGains() {
    const ids = [...this.spatial.keys()];
    this.spatial.clear();
    for (const id of ids) {
      const p = this.room?.remoteParticipants.get(id);
      if (p) this.applyVolume(p);
    }
  }

  setUserVolume(identity: string, v: number) {
    this.volumes.set(identity, v);
    const p = this.room?.remoteParticipants.get(identity);
    if (p) this.applyVolume(p);
  }

  async applyPrefs(prefs: AudioPrefs) {
    const prev = this.prefs;
    const autoBefore = JSON.stringify(this.autoGate);
    const captureBefore = JSON.stringify(this.captureOpts(true));
    this.prefs = prefs;
    // mexer na opção é pedir para tentar de novo
    if (prefs.noiseSuppression !== prev.noiseSuppression) this.denoiseFailed = false;
    if (prefs.vadAuto !== prev.vadAuto) this.autoGateFailed = false;
    if (!this.room) return;
    if (prefs.inputDeviceId !== prev.inputDeviceId && prefs.inputDeviceId)
      await this.room.switchActiveDevice('audioinput', prefs.inputDeviceId).catch(() => undefined);
    if (prefs.outputDeviceId !== prev.outputDeviceId && prefs.outputDeviceId)
      await this.room.switchActiveDevice('audiooutput', prefs.outputDeviceId).catch(() => undefined);
    const captureChanged = JSON.stringify(this.captureOpts(true)) !== captureBefore;
    const gateChanged = JSON.stringify(this.autoGate) !== autoBefore;
    if (captureChanged) await this.micTrack?.restartTrack(this.captureOpts()).catch(() => undefined);
    if (gateChanged || prefs.noiseSuppression !== prev.noiseSuppression) await this.applyMicProcessor();
    // trocar microfone ou a montagem também troca a trilha medida pelo VAD
    const micChanged = captureChanged || gateChanged || prefs.inputDeviceId !== prev.inputDeviceId;
    if (prefs.inputMode !== prev.inputMode || micChanged || prefs.noiseSuppression !== prev.noiseSuppression) {
      this.pttOpen = false;
      this.startVad();
    }
    this.applyDeafen();
    await this.applyMic();
  }

  // ---------- câmera ----------
  async setCamera(on: boolean, deviceId: string | null) {
    if (!this.room) return;
    if (!on) {
      // setCameraEnabled(false) só silencia a trilha (continua publicada) e o webhook do LiveKit não avisa
      // silêncio: a API seguia mostrando "câmera ligada". Despublicar gera track_unpublished e solta a câmera.
      const track = this.room.localParticipant.getTrackPublication(Track.Source.Camera)?.track;
      if (track) await this.room.localParticipant.unpublishTrack(track, true);
      this.emit();
      return;
    }
    await this.room.localParticipant.setCameraEnabled(
      on,
      on ? { ...(deviceId ? { deviceId } : {}), resolution: { width: 1280, height: 720, frameRate: 30 } } : undefined,
    );
    this.emit();
  }

  // ---------- Go Live ----------
  /** Inicia captura e publicação. Retorna se o áudio do sistema foi publicado. */
  async startStream(
    sourceId: string | null,
    withAudio: boolean,
    profileId: StreamProfileId,
    codec: VideoCodec,
    bitrate: StreamBitrateLevel = 'high',
    scene: Scene | null = null,
    opts: { hideCursor?: boolean } = {},
  ): Promise<{ audioPublished: boolean }> {
    if (!this.room) throw new Error('não conectado');
    // app em Tauri: a live sai do processo nativo (fora do WebView). Com cena, a composição é aqui (abaixo).
    if (bridge?.nativeLive && this.cb.liveToken && sourceId && !scene) {
      const r = await this.startNative(sourceId, withAudio, profileId, bitrate, opts).catch((e: unknown) => {
        // placa sem encoder H.264: segue pela captura do WebView, como antes
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.startsWith('no-hw-encoder') || msg === 'no-live-token') return null;
        throw e instanceof Error ? e : new Error(String(e));
      });
      if (r) return r;
    }
    const profile = effectiveProfile(profileId, { hardware: codec === 'h264' ? null : false });
    const maxBitrate = streamBitrate(profile.id, bitrate);
    // áudio do sistema: de preferência o oc-audio (tudo menos o OpenCord, ADR-0025); sem ele, o loopback do Chromium
    const system = withAudio && bridge && sourceId ? await SystemAudio.start() : null;
    // no app em Tauri o áudio do WebView2 não exclui o próprio OpenCord (as vozes da chamada iriam junto): sem o
    // oc-audio, a live sai sem áudio
    const chromiumAudio = withAudio && !system && !bridge?.nativeLive;
    if (bridge && sourceId) await bridge.capture.select({ sourceId, systemAudio: chromiumAudio });
    // app em Tauri com cena: a tela escolhida vem do oc-live (o getDisplayMedia do WebView2 abriria o seletor dele)
    const feedApi = scene && sourceId && canUseNativeFeed() ? bridge?.nativeLive?.feed : undefined;
    let feed: NativeFeed | null = null;
    if (feedApi && sourceId) {
      feed = await startNativeFeed(
        feedApi,
        {
          sourceId,
          maxWidth: profile.width,
          maxHeight: profile.height,
          // o fps da live, como na live nativa sem cena (o oc-live segura o ritmo com tolerância; o dobro pesaria na
          // placa e no IPC sem ganho)
          fps: profile.fps,
          bitrate: feedBitrate(maxBitrate),
          keyEverySec: 1,
          cursor: !opts.hideCursor,
        },
        () => this.cb.onStreamEnded(),
      ).catch((e: unknown) => {
        // placa sem encoder H.264: segue pelo getDisplayMedia (com o seletor do WebView2)
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.startsWith('no-hw-encoder')) return null;
        system?.stop();
        throw e instanceof Error ? e : new Error(msg);
      });
      if (feed) this.note(`cena com a captura nativa (${sourceId})`);
    }
    let stream: MediaStream;
    if (feed) stream = new MediaStream([feed.track]);
    else
      try {
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: {
            width: { ideal: profile.width },
            height: { ideal: profile.height },
            // captura no DOBRO do fps da live; o limite fica no envio (maxFramerate). Pedindo só 60, a captura olha a tela a
            // cada 1/60 s e, com a variação de tempo, perde quadros novos: medido no E2E golive-fps, 57,7 quadros distintos
            // no espectador com 60 pedidos × 59,5 com 120 (conteúdo a 60 e a 120 fps, com e sem cena).
            frameRate: { ideal: profile.fps * 2, max: profile.fps * 2 },
            // restrição padrão da captura de tela (`cursor`); navegador que não a conhece simplesmente ignora
            ...(opts.hideCursor ? { cursor: 'never' } : {}),
          } as MediaTrackConstraints,
          // restrictOwnAudio: exclui as vozes da chamada tocadas pelo próprio OpenCord (evita eco para quem assiste)
          audio: chromiumAudio
            ? ({
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false,
                restrictOwnAudio: true,
              } as MediaTrackConstraints)
            : false,
          // navegador (sem bridge): pede o áudio do sistema já marcado no seletor do Chrome/Edge e esconde a própria aba
          ...(bridge ? {} : { systemAudio: withAudio ? 'include' : 'exclude', selfBrowserSurface: 'exclude' }),
        } as DisplayMediaStreamOptions);
      } catch (e) {
        system?.stop();
        throw e;
      }
    const [v] = stream.getVideoTracks();
    if (!v) {
      system?.stop();
      feed?.stop();
      throw new Error('nenhuma trilha de vídeo capturada');
    }
    // Pensado para jogos: 'motion' mantém o fps de captura ('detail' põe o WebRTC em modo de tela e limitou um jogo
    // a 16 fps); a nitidez vem de maintain-resolution + bitrate alto (abaixo).
    v.contentHint = 'motion';
    const a = system?.track ?? stream.getAudioTracks()[0];
    // com cena (ADR-0015): a live é a composição do canvas (tela + câmera + imagens + texto), não a captura crua
    let published: MediaStreamTrack = v;
    if (scene) {
      try {
        this.compositor = new SceneCompositor(v, scene, profile.width, profile.height, profile.fps);
        published = await this.compositor.start();
      } catch (e) {
        this.compositor?.stop();
        this.compositor = null;
        for (const t of stream.getTracks()) t.stop();
        feed?.stop();
        system?.stop();
        throw e;
      }
      published.contentHint = 'motion';
    }
    const video = new LocalVideoTrack(published, undefined, false);
    const audio = a ? new LocalAudioTrack(a, undefined, false) : null;
    this.screen = { video, audio, stream, system, feed };
    // fonte encerrada (janela fechada/monitor removido) → parar a publicação imediatamente
    v.addEventListener('ended', () => this.cb.onStreamEnded(), { once: true });
    try {
      await this.room.localParticipant.publishTrack(video, {
        source: Track.Source.ScreenShare,
        videoCodec: codec,
        backupCodec: codec === 'vp8' ? false : { codec: 'vp8' },
        // Camada única: com simulcast, banda estimada baixa desligava a camada cheia e o espectador recebia só a
        // de meia resolução (960×540, texto borrado — relato real). Medido no E2E golive-real: com 'detail' +
        // maintain-resolution a camada única mantém 1920×1080 no espectador. Custo: sem camada leve para
        // espectadores com download fraco (aceitável para grupos pequenos).
        simulcast: false,
        // prioridade alta: na disputa de banda, o vídeo da live vem antes das câmeras
        screenShareEncoding: { maxBitrate, maxFramerate: profile.fps, priority: 'high' },
        // sob pressão cai o fps, não a resolução ("balanced" derrubava 1080p para 540p no espectador — E2E golive-real)
        degradationPreference: 'maintain-resolution',
      });
      if (audio) {
        await this.room.localParticipant.publishTrack(audio, {
          source: Track.Source.ScreenShareAudio,
          dtx: false,
          red: false,
          audioPreset: { maxBitrate: 128_000 },
        });
      }
    } catch (e) {
      await this.stopStream();
      throw e;
    }
    await lockFramerateAndResolution(video);
    if (profile.requiresHardware) this.checkEncoderFallback(video, profile, bitrate);
    this.stopPreview = startPreviewSender(this.room, published, (img) => this.cb.onStreamPreview?.(img));
    this.emit();
    return { audioPublished: Boolean(audio) };
  }

  /**
   * 1440p60 exige encoder por hardware, mas só dá para saber qual encoder o WebRTC escolheu depois de
   * publicar. Se for por software (OpenH264/libvpx), a live desce para o perfil seguro (1080p60) no próprio envio,
   * sem reiniciar: em software esse perfil derrubava o fps.
   */
  private checkEncoderFallback(video: LocalVideoTrack, profile: StreamProfile, bitrate: StreamBitrateLevel) {
    setTimeout(() => {
      void (async () => {
        if (this.screen?.video !== video || !video.sender) return;
        let impl: string | null = null;
        const rep = await video.getRTCStatsReport().catch(() => undefined);
        rep?.forEach((r: Record<string, unknown>) => {
          if (r.type === 'outbound-rtp' && r.kind === 'video' && typeof r.encoderImplementation === 'string')
            impl = r.encoderImplementation;
        });
        if (isHardwareEncoder(impl) !== false) return;
        const fb = fallbackFor(profile.id);
        const params = video.sender.getParameters();
        for (const e of params.encodings) {
          e.maxFramerate = fb.fps;
          e.scaleResolutionDownBy = profile.height / fb.height;
          e.maxBitrate = streamBitrate(fb.id, bitrate);
        }
        await video.sender.setParameters(params).catch(() => undefined);
        this.note(`encoder ${impl ?? '?'} em software: ${profile.id} → ${fb.id}`);
      })();
    }, 4000);
  }

  /**
   * Go Live nativo (ADR-0062): token da live (`<eu>:live`) na API, e o processo `oc-live` captura, codifica na placa e
   * publica. A prévia na tela é a própria live assinada (só o vídeo).
   */
  private async startNative(
    sourceId: string,
    withAudio: boolean,
    profileId: StreamProfileId,
    bitrate: StreamBitrateLevel,
    opts: { hideCursor?: boolean },
  ): Promise<{ audioPublished: boolean }> {
    const live = bridge?.nativeLive;
    if (!live || !this.cb.liveToken) throw new Error('live nativa indisponível');
    // o encoder é da placa: o perfil pedido vale (1440p60 inclusive)
    const profile = effectiveProfile(profileId, { hardware: true });
    // servidor sem a rota da live nativa (versão antiga): segue pelo WebView
    const t = await this.cb.liveToken().catch(() => {
      throw new Error('no-live-token');
    });
    const off = live.onEvent((e) => {
      if (!this.native) return;
      if (e.ev === 'stats') this.note(`live ${e.fps} fps ${e.kbps} kbps ${e.height ?? '?'}p`);
      if (e.ev === 'warn') this.note(`live ${e.message}`);
      // a janela fechou, a sala caiu ou o processo saiu: a live acabou
      if (e.ev === 'ended' || e.ev === 'exited') this.cb.onStreamEnded();
    });
    try {
      const r = await live.start({
        url: t.url,
        token: t.token,
        sourceId,
        width: profile.width,
        height: profile.height,
        fps: profile.fps,
        bitrate: streamBitrate(profile.id, bitrate),
        audio: withAudio,
        cursor: !opts.hideCursor,
      });
      const focus = () => this.syncOwnPreview();
      document.addEventListener('visibilitychange', focus);
      const offShown = bridge?.windowShown?.on(focus);
      this.native = {
        audio: r.audio,
        off: () => {
          off();
          document.removeEventListener('visibilitychange', focus);
          offShown?.();
        },
      };
      this.note(`live nativa: ${r.encoder}`);
    } catch (e) {
      off();
      throw e;
    }
    // a própria live já pode estar na sala: assina o vídeo para a prévia na tela
    const mine = this.room?.remoteParticipants.get(liveIdentity(this.room.localParticipant.identity));
    if (mine) this.autoSubscribeAll(mine);
    this.emit();
    return { audioPublished: this.native.audio };
  }

  async stopStream() {
    const n = this.native;
    if (n) {
      this.native = null;
      n.off();
      this.stopPreview?.();
      this.stopPreview = null;
      await bridge?.nativeLive?.stop().catch(() => undefined);
      this.emit();
    }
    const s = this.screen;
    this.screen = null;
    this.lastVideoBytes = null;
    this.stopPreview?.();
    this.stopPreview = null;
    this.compositor?.stop();
    this.compositor = null;
    if (!s) return;
    const lp = this.room?.localParticipant;
    if (lp) {
      await lp.unpublishTrack(s.video, true).catch(() => undefined);
      if (s.audio) await lp.unpublishTrack(s.audio, true).catch(() => undefined);
    }
    for (const t of s.stream.getTracks()) t.stop();
    s.feed?.stop();
    s.system?.stop();
    this.emit();
  }

  /** A live em andamento é uma composição de cena (dá para trocar de cena ao vivo). */
  /** volume da voz de alguém na chamada agora (0..1; 0 se não está na sala) */
  audioLevel(identity: string): number {
    const room = this.room;
    if (!room) return 0;
    const p =
      identity === room.localParticipant.identity ? room.localParticipant : room.remoteParticipants.get(identity);
    return p?.audioLevel ?? 0;
  }

  hasScene() {
    return this.compositor !== null;
  }

  /** Trilha da tela capturada (crua, antes da cena): prévia do editor de cenas. */
  screenTrack(): MediaStreamTrack | null {
    return this.screen?.stream.getVideoTracks()[0] ?? null;
  }

  /** Troca a cena da live em andamento (sem cena volta a mostrar só a tela, inteira). */
  async setScene(scene: Scene | null) {
    if (!this.compositor) return;
    await this.compositor.setScene(scene ?? { id: 'tela', name: 'Tela', layers: [screenLayer()] });
  }

  get streaming() {
    return this.screen !== null || this.native !== null;
  }

  /** Assinar/cancelar assinatura da stream de alguém. */
  watch(identity: string, on: boolean) {
    if (on) this.watching.add(identity);
    else this.watching.delete(identity);
    const p = this.streamHolder(identity);
    if (p) {
      for (const pub of p.trackPublications.values()) {
        if (pub.source === Track.Source.ScreenShare || pub.source === Track.Source.ScreenShareAudio)
          (pub as RemoteTrackPublication).setSubscribed(on || this.recordAll);
      }
    }
    this.emit();
  }

  /** Gravação da chamada (ADR-0023): liga/desliga o recebimento de todas as transmissões. */
  setRecordAll(on: boolean) {
    this.recordAll = on;
    for (const p of this.room?.remoteParticipants.values() ?? []) this.autoSubscribeAll(p);
  }

  private autoSubscribeAll(p: RemoteParticipant) {
    for (const pub of p.trackPublications.values()) this.autoSubscribe(pub as RemoteTrackPublication, p);
  }

  /** Todo o áudio da chamada para a gravação: meu microfone (já processado), vozes e som das transmissões. */
  callAudioTracks(): MediaStreamTrack[] {
    const room = this.room;
    if (!room) return [];
    const out: MediaStreamTrack[] = [];
    const mine = this.micTrack?.mediaStreamTrack;
    if (mine) out.push(mine);
    if (this.screen?.audio) out.push(this.screen.audio.mediaStreamTrack);
    for (const p of room.remoteParticipants.values())
      for (const pub of p.trackPublications.values())
        if (pub.kind === Track.Kind.Audio && pub.isSubscribed && pub.track) out.push(pub.track.mediaStreamTrack);
    return out;
  }

  /** Clipes (ADR-0024): o meu microfone (já processado) e, à parte, todo o som que chega dos outros. */
  micAudioTrack(): MediaStreamTrack | null {
    return this.micTrack?.mediaStreamTrack ?? null;
  }
  remoteAudioTracks(): MediaStreamTrack[] {
    const out: MediaStreamTrack[] = [];
    for (const p of this.room?.remoteParticipants.values() ?? [])
      for (const pub of p.trackPublications.values())
        if (pub.kind === Track.Kind.Audio && pub.isSubscribed && pub.track) out.push(pub.track.mediaStreamTrack);
    return out;
  }

  // ---------- trilhas para a UI ----------
  videoTrack(identity: string, source: 'camera' | 'screen'): MediaStreamTrack | null {
    const room = this.room;
    if (!room) return null;
    const src = source === 'camera' ? Track.Source.Camera : Track.Source.ScreenShare;
    if (identity === room.localParticipant.identity) {
      if (source === 'screen' && this.native) {
        const own = room.remoteParticipants.get(liveIdentity(identity))?.getTrackPublication(src);
        return own?.isSubscribed && own.track ? own.track.mediaStreamTrack : null;
      }
      if (source === 'screen') return this.screen?.video.mediaStreamTrack ?? null;
      return room.localParticipant.getTrackPublication(src)?.track?.mediaStreamTrack ?? null;
    }
    const pub = (
      source === 'screen' ? this.streamHolder(identity) : room.remoteParticipants.get(identity)
    )?.getTrackPublication(src);
    return pub?.isSubscribed && pub.track ? pub.track.mediaStreamTrack : null;
  }

  /** Anexa trilha remota a um elemento <video> (adaptiveStream usa o tamanho do elemento). */
  attach(identity: string, source: 'camera' | 'screen', el: HTMLVideoElement): () => void {
    const room = this.room;
    const src = source === 'camera' ? Track.Source.Camera : Track.Source.ScreenShare;
    if (!room) return () => undefined;
    if (identity === room.localParticipant.identity && !(source === 'screen' && this.native)) {
      const t = this.videoTrack(identity, source);
      el.srcObject = t ? new MediaStream([t]) : null;
      return () => {
        el.srcObject = null;
      };
    }
    const holder =
      source !== 'screen'
        ? room.remoteParticipants.get(identity)
        : identity === room.localParticipant.identity
          ? room.remoteParticipants.get(liveIdentity(identity))
          : this.streamHolder(identity);
    const track = holder?.getTrackPublication(src)?.track;
    if (!track) return () => undefined;
    track.attach(el);
    return () => track.detach(el);
  }

  /** Falando e de fato transmitindo (gate/PTT abertos, sem mute). */
  private localSpeaking() {
    const t = this.micTrack;
    const loud = mobileWeb ? this.speakingSet.has(this.room?.localParticipant.identity ?? '') : this.localLoud;
    return Boolean(loud && t && !t.isMuted && t.mediaStreamTrack.enabled && !this.selfMuted && !this.deafened);
  }

  private emit() {
    const room = this.room;
    if (!room) return this.cb.onParticipants([]);
    const views: ParticipantView[] = [];
    const lp = room.localParticipant;
    const toView = (p: Participant, isLocal: boolean): ParticipantView => {
      const mic = p.getTrackPublication(Track.Source.Microphone);
      return {
        identity: p.identity,
        name: p.name || p.identity,
        isLocal,
        speaking: isLocal ? this.localSpeaking() : this.speakingSet.has(p.identity),
        micMuted: !mic || mic.isMuted || (isLocal && (this.selfMuted || this.deafened)),
        hasCamera: Boolean(
          p.getTrackPublication(Track.Source.Camera) && !p.getTrackPublication(Track.Source.Camera)?.isMuted,
        ),
        hasScreen: isLocal
          ? this.streaming
          : Boolean(this.streamHolder(p.identity)?.getTrackPublication(Track.Source.ScreenShare)),
        screenAudio: isLocal
          ? Boolean(this.screen?.audio) || Boolean(this.native?.audio)
          : Boolean(this.streamHolder(p.identity)?.getTrackPublication(Track.Source.ScreenShareAudio)),
        watchingScreen: isLocal ? this.streaming : this.watching.has(p.identity),
        ...(isLocal ? {} : { previewUrl: this.previews.get(p.identity) }),
        quality: QUALITY[p.connectionQuality] ?? 'unknown',
      };
    };
    views.push(toView(lp, true));
    // a live nativa (`<id>:live`) não é uma pessoa: aparece como a live do dono
    for (const p of room.remoteParticipants.values()) if (!liveOwner(p.identity)) views.push(toView(p, false));
    this.cb.onParticipants(views);
  }

  /** Diagnóstico somente leitura (sem segredos): assinaturas e áudio recebido por participante. */
  async diagnostics() {
    const room = this.room;
    if (!room) return null;
    const remotes = [];
    for (const p of room.remoteParticipants.values()) {
      const pub = p.getTrackPublication(Track.Source.Microphone);
      let bytes: number | null = null;
      let level: number | null = null;
      const rep = await pub?.track?.getRTCStatsReport().catch(() => undefined);
      rep?.forEach((r: Record<string, unknown>) => {
        if (r.type === 'inbound-rtp' && r.kind === 'audio') {
          if (typeof r.bytesReceived === 'number') bytes = r.bytesReceived;
          if (typeof r.audioLevel === 'number') level = r.audioLevel;
        }
      });
      remotes.push({
        identity: p.identity,
        micPublished: Boolean(pub),
        micSubscribed: pub?.isSubscribed ?? false,
        micMuted: pub?.isMuted ?? null,
        bytesReceived: bytes,
        audioLevel: level,
        speaking: this.speakingSet.has(p.identity),
      });
    }
    const mic = this.micTrack;
    return {
      state: room.state,
      local: {
        identity: room.localParticipant.identity,
        micPublished: Boolean(mic),
        micEnabled: mic?.mediaStreamTrack.enabled ?? null,
        micMuted: mic?.isMuted ?? null,
        gateOpen: this.gateOpen,
        inputMode: this.prefs.inputMode,
        noiseFilter: mic?.getProcessor()?.name ?? null,
      },
      // saída de áudio em uso de fato (sinkId do AudioContext do webAudioMix; '' = padrão do sistema)
      outputSink: (room as unknown as { audioContext?: { sinkId?: unknown } }).audioContext?.sinkId ?? null,
      // cena do Go Live: quadros que chegam da captura × enviados (onde a composição para, se parar)
      compositor: this.compositor?.stats() ?? null,
      // cena no app em Tauri: quadros do oc-live decodificados × entregues ao compositor
      nativeFeed: this.screen?.feed?.stats() ?? null,
      roomEvents: this.roomEvents,
      remotes,
      pipeline: await this.pipeline(),
    };
  }

  /** Uma linha de taxas por etapa (diferença para a leitura anterior), enquanto há live enviada ou assistida. */
  private async sampleHistory() {
    if (!this.screen && this.watching.size === 0) {
      this.lastPipe = null;
      return;
    }
    const cur = (await this.pipeline()) as Record<string, unknown>;
    const prev = this.lastPipe;
    this.lastPipe = cur;
    if (!prev) return;
    const n = (o: unknown, k: string) => {
      const v = (o as Record<string, unknown> | null | undefined)?.[k];
      return typeof v === 'number' ? v : null;
    };
    const dt = ((n(cur, 't') ?? 0) - (n(prev, 't') ?? 0)) / 1000;
    if (dt <= 0) return;
    const rate = (k: string, f: string) => {
      const a = n(prev[k], f);
      const b = n(cur[k], f);
      return a !== null && b !== null && b >= a ? Math.round(((b - a) / dt) * 10) / 10 : null;
    };
    const mbps = (k: string, f: string) => {
      const r = rate(k, f);
      return r === null ? null : Math.round((r * 8) / 1e5) / 10;
    };
    const out = cur.outbound as Record<string, unknown> | undefined;
    this.liveHistory.push({
      at: new Date().toISOString().slice(11, 19),
      srcFps: rate('source', 'frames'),
      sceneFps: rate('compositor', 'written'),
      encFps: rate('outbound', 'framesEncoded'),
      sentMbps: mbps('outbound', 'bytesSent'),
      targetMbps: n(out, 'targetBitrate') !== null ? Math.round(n(out, 'targetBitrate')! / 1e5) / 10 : null,
      upMbps:
        n(cur.uplink, 'availableOutgoingBitrate') !== null
          ? Math.round(n(cur.uplink, 'availableOutgoingBitrate')! / 1e5) / 10
          : null,
      limit: typeof out?.qualityLimitationReason === 'string' ? out.qualityLimitationReason : null,
      res: out ? `${n(out, 'frameWidth') ?? '?'}x${n(out, 'frameHeight') ?? '?'}` : null,
      recvFps: rate('inbound', 'framesReceived'),
      decFps: rate('inbound', 'framesDecoded'),
      dropFps: rate('inbound', 'framesDropped'),
      recvMbps: mbps('inbound', 'bytesReceived'),
      lost: rate('inbound', 'packetsLost'),
      freezes: rate('inbound', 'freezeCount'),
    });
    if (this.liveHistory.length > 300) this.liveHistory.shift();
  }

  /** Histórico por etapa (cópia), para o diagnóstico da live. */
  liveTimeline() {
    return [...this.liveHistory];
  }

  /**
   * Contadores brutos da live, etapa por etapa (quem calcula taxas faz a diferença entre duas leituras):
   * captura (settings aplicados e quadros da fonte) → composição da cena → codificação → envio, e, na live assistida,
   * recepção → decodificação → descarte. Sem segredos nem conteúdo.
   */
  async pipeline() {
    const pick = (r: Record<string, unknown> | undefined, keys: string[]) =>
      r ? Object.fromEntries(keys.filter((k) => r[k] !== undefined).map((k) => [k, r[k]])) : null;
    const out: Record<string, unknown> = { t: performance.now() };
    if (this.screen) {
      const v = this.screen.stream.getVideoTracks()[0];
      out.captureSettings = v?.getSettings() ?? null;
      out.publishedSettings = this.screen.video.mediaStreamTrack.getSettings();
      out.compositor = this.compositor?.stats() ?? null;
      out.nativeFeed = this.screen.feed?.stats() ?? null;
      const params = this.screen.video.sender?.getParameters() as
        (RTCRtpSendParameters & { degradationPreference?: string }) | undefined;
      out.sender = params
        ? {
            degradationPreference: params.degradationPreference ?? null,
            encodings: params.encodings.map((e) => ({
              active: e.active,
              maxBitrate: e.maxBitrate,
              maxFramerate: e.maxFramerate,
              scaleResolutionDownBy: e.scaleResolutionDownBy,
            })),
          }
        : null;
      const rep = await this.screen.video.getRTCStatsReport().catch(() => undefined);
      rep?.forEach((r: Record<string, unknown>) => {
        if (r.type === 'media-source' && r.kind === 'video')
          out.source = pick(r, ['frames', 'framesPerSecond', 'width', 'height']);
        if (r.type === 'outbound-rtp' && r.kind === 'video') {
          out.outbound = pick(r, [
            'framesEncoded',
            'framesSent',
            'hugeFramesSent',
            'keyFramesEncoded',
            'totalEncodeTime',
            'totalEncodedBytesTarget',
            'bytesSent',
            'packetsSent',
            'retransmittedPacketsSent',
            'frameWidth',
            'frameHeight',
            'framesPerSecond',
            'targetBitrate',
            'qualityLimitationReason',
            'qualityLimitationDurations',
            'qualityLimitationResolutionChanges',
            'encoderImplementation',
            'powerEfficientEncoder',
            'nackCount',
            'pliCount',
          ]);
          const c =
            typeof r.codecId === 'string' ? (rep.get(r.codecId) as { mimeType?: string } | undefined) : undefined;
          out.codec = c?.mimeType ?? null;
        }
        if (r.type === 'candidate-pair' && r.nominated)
          out.uplink = {
            ...pick(r, ['availableOutgoingBitrate', 'currentRoundTripTime']),
            transport: transportOf(rep, r),
          };
      });
    }
    const id = [...this.watching][0];
    const pub = id ? this.streamHolder(id)?.getTrackPublication(Track.Source.ScreenShare) : undefined;
    const track = pub?.track as RemoteTrack | undefined;
    if (track) {
      out.watchingName = this.room?.remoteParticipants.get(id as string)?.name || id;
      const rep = await track.getRTCStatsReport().catch(() => undefined);
      rep?.forEach((r: Record<string, unknown>) => {
        if (r.type === 'inbound-rtp' && r.kind === 'video')
          out.inbound = pick(r, [
            'framesReceived',
            'framesDecoded',
            'framesDropped',
            'keyFramesDecoded',
            'totalDecodeTime',
            'framesPerSecond',
            'frameWidth',
            'frameHeight',
            'jitter',
            'packetsLost',
            'packetsReceived',
            'bytesReceived',
            'freezeCount',
            'totalFreezesDuration',
            'jitterBufferDelay',
            'jitterBufferEmittedCount',
            'decoderImplementation',
          ]);
        if (r.type === 'candidate-pair' && r.nominated)
          out.downlink = { ...pick(r, ['currentRoundTripTime']), transport: transportOf(rep, r) };
      });
    }
    return out;
  }

  // ---------- métricas (NFR-08) ----------
  private startStats() {
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.statsTimer = setInterval(() => {
      void this.collectStats();
      void this.sampleHistory();
      void this.checkStalls();
    }, 2000);
  }

  /** Lives assistidas cuja imagem parou: assina o vídeo de novo (ver stall-watch.ts). */
  private async checkStalls() {
    this.stalls.keep(this.watching);
    for (const id of this.watching) {
      const holder = this.streamHolder(id);
      const pub = holder?.getTrackPublication(Track.Source.ScreenShare) as RemoteTrackPublication | undefined;
      if (!pub) continue;
      const track = pub.track;
      let frames = 0;
      const report = await track?.getRTCStatsReport().catch(() => undefined);
      report?.forEach((x: Record<string, unknown>) => {
        if (x.type === 'inbound-rtp' && typeof x.framesDecoded === 'number') frames = x.framesDecoded;
      });
      const expected =
        this.room?.state === ConnectionState.Connected &&
        !pub.isMuted &&
        track?.streamState !== Track.StreamState.Paused &&
        (track?.attachedElements.some(onScreen) ?? false);
      if (!this.stalls.sample(id, { frames, expected }, performance.now())) continue;
      this.note(`live-stalled ${id.slice(-4)}`);
      pub.setSubscribed(false);
      setTimeout(() => {
        // pode ter deixado de assistir nesse meio tempo
        if (this.watching.has(id) || this.recordAll) pub.setSubscribed(true);
      }, RESUBSCRIBE_AFTER_MS);
    }
  }

  private async collectStats() {
    const mic = this.micTrack;
    const report = await mic?.getRTCStatsReport().catch(() => undefined);
    const s: MediaStats = { rttMs: null, jitterMs: null, lossPct: null, outKbps: null };
    report?.forEach((r: Record<string, unknown>) => {
      if (r.type === 'remote-inbound-rtp') {
        if (typeof r.roundTripTime === 'number') s.rttMs = Math.round(r.roundTripTime * 1000);
        if (typeof r.jitter === 'number') s.jitterMs = Math.round(r.jitter * 1000);
        if (typeof r.fractionLost === 'number') s.lossPct = Math.round(r.fractionLost * 1000) / 10;
      }
      if (r.type === 'candidate-pair' && r.nominated && typeof r.currentRoundTripTime === 'number' && s.rttMs === null)
        s.rttMs = Math.round(r.currentRoundTripTime * 1000);
      if (r.type === 'outbound-rtp' && typeof r.bytesSent === 'number') {
        const now = performance.now();
        if (this.lastBytes)
          s.outKbps = Math.round(((r.bytesSent - this.lastBytes.bytes) * 8) / (now - this.lastBytes.t));
        this.lastBytes = { t: now, bytes: r.bytesSent };
      }
    });
    if (this.screen) {
      const vr = await this.screen.video.getRTCStatsReport().catch(() => undefined);
      let best: Record<string, unknown> | null = null;
      let videoBytes = 0;
      let availableKbps: number | null = null;
      let captureFps: number | null = null;
      let transport: string | null = null;
      let rttMs: number | null = null;
      vr?.forEach((r: Record<string, unknown>) => {
        if (r.type === 'media-source' && r.kind === 'video' && typeof r.framesPerSecond === 'number')
          captureFps = Math.round(r.framesPerSecond);
        if (r.type === 'candidate-pair' && r.nominated) {
          if (typeof r.currentRoundTripTime === 'number') rttMs = Math.round(r.currentRoundTripTime * 1000);
          transport = transportOf(vr, r);
        }
        if (r.type === 'outbound-rtp' && r.kind === 'video' && typeof r.bytesSent === 'number')
          videoBytes += r.bytesSent;
        if (r.type === 'candidate-pair' && r.nominated && typeof r.availableOutgoingBitrate === 'number')
          availableKbps = Math.round(r.availableOutgoingBitrate / 1000);
        if (
          r.type === 'outbound-rtp' &&
          r.kind === 'video' &&
          (!best || Number(r.frameWidth ?? 0) > Number(best.frameWidth ?? 0))
        )
          best = r;
      });
      const now = performance.now();
      const prev = this.lastVideoBytes;
      const kbps =
        prev && videoBytes >= prev.bytes ? Math.round(((videoBytes - prev.bytes) * 8) / (now - prev.t)) : null;
      this.lastVideoBytes = { t: now, bytes: videoBytes };
      const encodings = this.screen.video.sender?.getParameters().encodings ?? [];
      const paused = encodings.length > 0 && encodings.every((e) => e.active === false);
      const b = best as Record<string, unknown> | null;
      if (b || paused) {
        const c =
          b && typeof b.codecId === 'string'
            ? (vr?.get(b.codecId) as { mimeType?: string; sdpFmtpLine?: string } | undefined)
            : undefined;
        const codec = c?.mimeType ?? null;
        const r: Record<string, unknown> = b ?? {};
        const encoder = typeof r.encoderImplementation === 'string' ? r.encoderImplementation : null;
        s.stream = {
          encoder,
          hardware: typeof r.powerEfficientEncoder === 'boolean' ? r.powerEfficientEncoder : isHardwareEncoder(encoder),
          fps: typeof r.framesPerSecond === 'number' ? Math.round(r.framesPerSecond) : null,
          width: typeof r.frameWidth === 'number' ? r.frameWidth : null,
          height: typeof r.frameHeight === 'number' ? r.frameHeight : null,
          limitation: typeof r.qualityLimitationReason === 'string' ? r.qualityLimitationReason : null,
          codec,
          fmtp: c?.sdpFmtpLine ?? null,
          kbps,
          availableKbps,
          paused,
          captureFps,
          transport,
          rttMs,
          degradation:
            (this.screen.video.sender?.getParameters() as { degradationPreference?: string } | undefined)
              ?.degradationPreference ?? null,
        };
      }
    }
    await this.collectWatching(s);
    this.cb.onStats(s);
  }

  /** Estatísticas de recepção da primeira live assistida (quem assiste vê no selo da live). */
  private async collectWatching(s: MediaStats) {
    const id = [...this.watching][0];
    const pub = id ? this.streamHolder(id)?.getTrackPublication(Track.Source.ScreenShare) : undefined;
    const track = pub?.track as RemoteTrack | undefined;
    if (!id || !track) {
      this.lastRecv = null;
      return;
    }
    const rep = await track.getRTCStatsReport().catch(() => undefined);
    let r: Record<string, unknown> | null = null;
    let transport: string | null = null;
    let rttMs: number | null = null;
    rep?.forEach((x: Record<string, unknown>) => {
      if (x.type === 'inbound-rtp' && x.kind === 'video') r = x;
      if (x.type === 'candidate-pair' && x.nominated) {
        if (typeof x.currentRoundTripTime === 'number') rttMs = Math.round(x.currentRoundTripTime * 1000);
        transport = transportOf(rep, x);
      }
    });
    const v = r as Record<string, unknown> | null;
    if (!v) return;
    const num = (k: string) => (typeof v[k] === 'number' ? (v[k] as number) : null);
    const now = performance.now();
    const bytes = num('bytesReceived') ?? 0;
    const lost = num('packetsLost') ?? 0;
    const got = num('packetsReceived') ?? 0;
    const prev = this.lastRecv?.id === id ? this.lastRecv : null;
    const dLost = prev ? lost - prev.lost : 0;
    const dGot = prev ? got - prev.got : 0;
    this.lastRecv = { id, t: now, bytes, lost, got };
    const c = typeof v.codecId === 'string' ? (rep?.get(v.codecId) as { mimeType?: string } | undefined) : undefined;
    s.watching = {
      identity: id,
      width: num('frameWidth'),
      height: num('frameHeight'),
      fps: num('framesPerSecond') !== null ? Math.round(num('framesPerSecond')!) : null,
      kbps: prev && bytes >= prev.bytes ? Math.round(((bytes - prev.bytes) * 8) / (now - prev.t)) : null,
      lossPct: prev && dGot + dLost > 0 ? Math.round((dLost / (dGot + dLost)) * 1000) / 10 : null,
      freezes: num('freezeCount'),
      decoder: typeof v.decoderImplementation === 'string' ? v.decoderImplementation : null,
      codec: c?.mimeType?.replace('video/', '') ?? null,
      dropped: num('framesDropped'),
      transport,
      rttMs,
    };
  }
}

/**
 * Encoder de GPU para H.264. O SFU escolhe H.264 Constrained Baseline (profile-level-id 42e0xx) quando ele é
 * oferecido, e o Chromium só codifica esse perfil em software (OpenH264). Medido no PC do mantenedor (RTX, Electron
 * 44): Baseline 42001f, Main 4d001f e High 64xxxx usam MediaFoundation/NVENC. Antes de cada oferta, os transceivers
 * de envio de vídeo deixam de oferecer 42e0xx, e o SFU responde com um perfil acelerável. Se este Chromium não
 * anuncia nenhum outro perfil H.264, nada muda.
 */
let h264Patched = false;
function preferHardwareH264() {
  if (h264Patched || typeof RTCPeerConnection === 'undefined' || !RTCRtpSender.getCapabilities) return;
  h264Patched = true;
  const codecs = RTCRtpSender.getCapabilities('video')?.codecs ?? [];
  const isH264 = (c: RTCRtpCodec) => c.mimeType.toLowerCase() === 'video/h264';
  const constrainedBaseline = (c: RTCRtpCodec) => isH264(c) && /profile-level-id=42e0/i.test(c.sdpFmtpLine ?? '');
  if (!codecs.some((c) => isH264(c) && !constrainedBaseline(c))) return;
  const prefs = codecs.filter((c) => !constrainedBaseline(c));
  const createOffer = RTCPeerConnection.prototype.createOffer;
  RTCPeerConnection.prototype.createOffer = function (this: RTCPeerConnection, ...args: unknown[]) {
    for (const t of this.getTransceivers()) {
      const sending = t.direction === 'sendonly' || t.direction === 'sendrecv';
      if (sending && t.sender.track?.kind === 'video') {
        try {
          t.setCodecPreferences(prefs);
        } catch {
          /* transceiver parado ou preferência recusada: segue com a oferta padrão */
        }
      }
    }
    return (createOffer as (...a: unknown[]) => Promise<RTCSessionDescriptionInit>).apply(this, args);
  } as typeof createOffer;
}

/**
 * A live sai exatamente no perfil escolhido: sem trocar fps nem resolução sob pressão (o encoder comprime mais o
 * quadro). Aplicado depois de publicar: se este Chromium não conhece o valor, a live segue em maintain-resolution.
 */
async function lockFramerateAndResolution(track: LocalVideoTrack) {
  const sender = track.sender;
  if (!sender) return;
  try {
    const params = sender.getParameters();
    await sender.setParameters({
      ...params,
      degradationPreference: 'maintain-framerate-and-resolution' as RTCDegradationPreference,
    });
  } catch {
    /* valor não suportado: fica o publicado (maintain-resolution) */
  }
}

/**
 * Caminho da mídia no par ICE escolhido: "UDP host IPv4", "TCP host IPv6", "UDP relay (TLS) IPv4"… A família vem do
 * endereço do servidor (o local de host costuma vir mascarado como .local): IPv6 com rota ruim do provedor até o SFU
 * dá atraso alto e banda estimada baixa mesmo com internet boa.
 */
function transportOf(rep: RTCStatsReport | undefined, pair: Record<string, unknown>): string | null {
  const get = (id: unknown) => (typeof id === 'string' ? rep?.get(id) : undefined);
  const l = get(pair.localCandidateId) as
    { protocol?: string; candidateType?: string; relayProtocol?: string } | undefined;
  const remote = get(pair.remoteCandidateId) as { address?: string; ip?: string } | undefined;
  if (!l?.protocol) return null;
  const addr = remote?.address ?? remote?.ip;
  const family = addr ? (addr.includes(':') ? ' IPv6' : ' IPv4') : '';
  return `${l.protocol.toUpperCase()} ${l.candidateType ?? '?'}${l.relayProtocol ? ` (${l.relayProtocol.toUpperCase()})` : ''}${family}`;
}

/** Folga do buffer de recepção das lives (ms): cobre o RTT do reenvio de pacotes perdidos. */
export const LIVE_JITTER_BUFFER_MS = 200;

/** o microfone pedido não existe (sumiu ou nunca houve um): NotFoundError/OverconstrainedError do getUserMedia */
function isMissingDevice(e: unknown): boolean {
  const name = e instanceof Error || e instanceof DOMException ? e.name : '';
  const msg = e instanceof Error ? e.message : '';
  return (
    name === 'NotFoundError' ||
    name === 'OverconstrainedError' ||
    name === 'DevicesNotFoundError' ||
    /requested device not found/i.test(msg)
  );
}
