import type { UserSettings, VoiceJoinResponse, VoiceLiveResponse } from '@opencord/contracts';
import {
  initialStreamState,
  initialVoiceState,
  PushToTalk,
  runReconnect,
  streamReducer,
  voiceReducer,
  type StreamEvent,
  type StreamProfileId,
  type StreamState,
  type VoiceEvent,
  type VoiceState,
} from '@opencord/media';
import { create } from 'zustand';
import { bridge } from '../lib/bridge';
import { VoiceEngine, type AudioPrefs, type MediaStats, type ParticipantView } from '../voice/engine';
import { useData } from './data';
import { api, describeError } from './session';
import { ApiError } from '../lib/api';
import { useUi } from './ui';
import { playSound } from '../lib/sounds';
import { useActivity } from './activity';
import { useMusic } from './music';
import { useScenes } from './scenes';
import { nameFor } from '../lib/names';
import { useGames } from './games';
import { useSpace } from './space';
import { attachRemoteControl, detachRemoteControl, remoteControl } from '../voice/remote-control';
import { isAutoSensitivity } from '../voice/sensitivity';

interface VoiceStore {
  machine: VoiceState;
  stream: StreamState;
  serverId: string | null;
  /** chamada privada (ADR-0038): id da conversa; null em canal de servidor */
  conversationId: string | null;
  participants: ParticipantView[];
  selfMute: boolean;
  selfDeaf: boolean;
  camera: boolean;
  pttActive: boolean;
  stats: MediaStats | null;
  /** nome da janela/tela que eu estou transmitindo (para o cabeçalho) */
  streamSource: string | null;
  perms: { canSpeak: boolean; canVideo: boolean; canStream: boolean };
  join(channelId: string, serverId: string): Promise<void>;
  /** chamada privada (ADR-0038): entra na chamada da conversa direta/grupo */
  joinConversation(conversationId: string): Promise<void>;
  leave(): Promise<void>;
  forcedOut(reason: string): void;
  toggleMute(): Promise<void>;
  toggleDeafen(): Promise<void>;
  toggleCamera(): Promise<void>;
  setPtt(down: boolean): void;
  setUserVolume(userId: string, v: number): void;
  /** silenciados só para mim nesta sessão do app */
  localMuted: Record<string, boolean>;
  setUserMuted(userId: string, muted: boolean): void;
  /** volume do áudio da transmissão de cada pessoa nesta sessão (0–2) */
  screenVolume: Record<string, number>;
  setScreenVolume(userId: string, v: number): void;
  openStreamPicker(): void;
  cancelStreamPicker(): void;
  startStream(
    sourceId: string | null,
    withAudio: boolean,
    profile: StreamProfileId,
    sourceName?: string | null,
  ): Promise<void>;
  stopStream(): Promise<void>;
  watch(identity: string, on: boolean): void;
  applySettings(s: UserSettings): void;
  engine(): VoiceEngine | null;
}

let engine: VoiceEngine | null = null;
/** identifica esta chamada neste aparelho: a API recusa a volta automática se outro aparelho entrou depois */
let callId = '';
/** quando a conexão voltou por último (um "removido" logo em seguida ainda é efeito da queda) */
let recoveredAt = 0;
const RECOVERY_GRACE_MS = 60_000;
/** geração que já tem um laço de reconexão rodando (a tentativa que falha também emite "desconectado") */
let reconnectingGen: number | null = null;
// trocar de cena (ou editar a ativa) durante a live atualiza a composição sem reiniciar a transmissão
useScenes.setState({ onLiveChange: (scene) => void engine?.setScene(scene) });
let ptt: PushToTalk | null = null;
/** sair da sala também encerra o controle remoto (dos dois lados) */
async function disconnectEngine() {
  detachRemoteControl();
  await engine?.disconnect();
}

function prefsFrom(s: UserSettings | null): AudioPrefs {
  const a = s?.audio;
  return {
    inputDeviceId: a?.inputDeviceId ?? null,
    outputDeviceId: a?.outputDeviceId ?? null,
    echoCancellation: a?.echoCancellation ?? true,
    noiseSuppression: a?.noiseSuppression ?? true,
    autoGainControl: a?.autoGainControl ?? true,
    inputMode: a?.inputMode ?? 'vad',
    vadAuto: isAutoSensitivity(a),
    vadThresholdDb: a?.vadThreshold ?? -50,
    inputVolume: a?.inputVolume ?? 1,
    outputVolume: a?.outputVolume ?? 1,
  };
}

// --- lembrado neste computador (localStorage; falhar só perde a lembrança) ---
const SCREEN_VOLUME_KEY = 'oc-screen-volume';
const LAST_CALL_KEY = 'oc-last-call';
const readLocal = <T>(key: string, fallback: T): T => {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : (JSON.parse(v) as T);
  } catch {
    return fallback;
  }
};
const writeLocal = (key: string, v: unknown) => {
  try {
    if (v === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* vale só nesta sessão */
  }
};

/** Chamada em que eu estava quando o app fechou (para oferecer reconectar ao abrir de novo). */
export interface LastCall {
  serverId: string;
  channelId: string;
  at: number;
}
/** Some depois de 12 h: ninguém quer voltar para a chamada de ontem. */
const LAST_CALL_MAX_AGE = 12 * 3600_000;
export function readLastCall(): LastCall | null {
  const c = readLocal<LastCall | null>(LAST_CALL_KEY, null);
  return c && typeof c.channelId === 'string' && Date.now() - c.at < LAST_CALL_MAX_AGE ? c : null;
}
export const forgetLastCall = () => writeLocal(LAST_CALL_KEY, null);

/** a chamada atual é no canal de ausentes do servidor (ADR-0049) */
function inAfkChannel(): boolean {
  const { serverId, machine, conversationId } = useVoice.getState();
  if (!serverId || conversationId || !machine.channelId) return false;
  return useData.getState().details[serverId]?.afkChannelId === machine.channelId;
}

/** microfone de antes de entrar no canal de ausentes; ao sair de lá, volta a ele (null = não está no AFK) */
let micBeforeAfk: boolean | null = null;

export const useVoice = create<VoiceStore>()((set, get) => {
  const dispatch = (e: VoiceEvent) => set((s) => ({ machine: voiceReducer(s.machine, e) }));
  const sdispatch = (e: StreamEvent) => set((s) => ({ stream: streamReducer(s.stream, e) }));

  const syncTray = () => {
    const s = get();
    void bridge
      ?.setTrayVoiceState({ inVoice: s.machine.status !== 'disconnected', muted: s.selfMute, deafened: s.selfDeaf })
      .catch(() => undefined);
  };

  const pushState = () => {
    const { selfMute, selfDeaf, machine } = get();
    if (machine.status === 'disconnected') return;
    void api()
      .request('PATCH', '/voice/state', { selfMute, selfDeaf })
      .catch(() => undefined);
    syncTray();
  };

  /** quem estava na sala na última atualização (outros participantes) → sons de entrada/saída/transmissão */
  let seen: Map<string, boolean> | null = null;
  function soundsFor(participants: ParticipantView[]) {
    const remote = participants.filter((p) => !p.isLocal);
    // lista vazia = desconectei/estou reconectando: zera a referência sem tocar nada
    if (!participants.length) {
      seen = null;
      return;
    }
    const now = new Map(remote.map((p) => [p.identity, p.hasScreen]));
    if (seen) {
      if ([...now.keys()].some((id) => !seen!.has(id))) playSound('peerJoin');
      else if ([...seen.keys()].some((id) => !now.has(id))) playSound('peerLeave');
      if ([...now].some(([id, screen]) => screen && seen!.get(id) === false)) playSound('streamStart');
    }
    seen = now;
  }

  async function connectWith(j: VoiceJoinResponse, generation: number) {
    const s = get();
    engine ??= new VoiceEngine(
      {
        onParticipants: (raw) => {
          // apelido que dei à pessoa (só eu vejo) no lugar do nome que veio da sala
          const participants = raw.map((p) => ({ ...p, name: nameFor(p.identity, p.name) }));
          soundsFor(participants);
          set({ participants });
        },
        onConnectionLost: () => {
          playSound('disconnect');
          dispatch({ type: 'CONNECTION_LOST' });
        },
        onReconnected: () => {
          recoveredAt = Date.now();
          playSound('reconnect');
          dispatch({ type: 'RECONNECTED' });
        },
        onDisconnected: (reason, detail) => void handleDisconnect(reason, detail),
        onHangupRequested: () => void get().leave(),
        onMicFallback: (kind) =>
          useUi
            .getState()
            .toast(
              'info',
              kind === 'default'
                ? 'O microfone escolhido não foi encontrado: entrei com o padrão do sistema. Troque em Configurações > Voz.'
                : 'Nenhum microfone encontrado: você entrou só ouvindo. Conecte um microfone e entre de novo para falar.',
            ),
        onNoiseFilterFailed: () =>
          useUi
            .getState()
            .toast(
              'error',
              'A supressão de ruído não ligou: seu microfone está indo sem filtro. Para tentar de novo, desligue e ligue a opção em Configurações > Voz.',
            ),
        onStreamEnded: () => {
          sdispatch({ type: 'SOURCE_ENDED' });
          void get().stopStream();
        },
        onStats: (stats) => set({ stats }),
        // live nativa do app em Tauri (ADR-0062): token do participante `<eu>:live`
        liveToken: () => api().request<VoiceLiveResponse>('POST', '/voice/live'),
        // prévia também na API, para o card "Em atividade" de quem está fora da chamada (falha não afeta a live)
        onStreamPreview: (image) =>
          void api()
            .upload('/voice/stream-preview', new File([image], 'preview.jpg', { type: 'image/jpeg' }))
            .catch(() => undefined),
      },
      prefsFrom(useData.getState().settings),
    );
    for (const [id, m] of Object.entries(s.localMuted)) engine.setUserMuted(id, m);
    for (const [id, v] of Object.entries(s.screenVolume)) engine.setScreenVolume(id, v);
    const reconnecting = get().machine.status === 'reconnecting';
    await engine.connect(j.url, j.token, { canSpeak: j.canSpeak, selfMute: s.selfMute, selfDeaf: s.selfDeaf });
    // controle remoto (ADR-0026): só com a tela inteira ao vivo, sem cena
    if (engine.room)
      attachRemoteControl(engine.room, () => {
        const { stream } = get();
        if (!bridge?.remoteInput) return { reason: 'platform' };
        if (stream.status !== 'live') return { reason: 'no-stream' };
        if (stream.sourceKind !== 'screen' || !stream.sourceId?.startsWith('screen:')) return { reason: 'window' };
        if (engine?.hasScene()) return { reason: 'scene' };
        return { sourceId: stream.sourceId };
      });
    dispatch({ type: 'CONNECTED', generation });
    const { serverId: sid, machine: m } = get();
    if (sid && m.channelId)
      writeLocal(LAST_CALL_KEY, { serverId: sid, channelId: m.channelId, at: Date.now() } satisfies LastCall);
    // atividade já em andamento nesta chamada (Assistir juntos)
    // atividades e música são do servidor; em chamada privada (ADR-0038) não existem
    if (j.channelId && !j.conversationId) void useActivity.getState().load(j.channelId);
    if (j.channelId && !j.conversationId) void useMusic.getState().load(j.channelId);
    if (!reconnecting) playSound('join');
  }

  /**
   * SFU caiu sem ser intencional: reentrar com token novo por alguns minutos, no canal ou na chamada privada.
   * Saída própria, remoção e outro aparelho não voltam.
   */
  async function handleDisconnect(reason: 'removed' | 'replaced' | 'failed' | 'ended', detail?: string) {
    const { machine, serverId, conversationId } = get();
    if (reason === 'replaced') return get().forcedOut('Você entrou nesta chamada em outro dispositivo.');
    // "removido" no meio de uma queda pode ser a limpeza do servidor: quem decide é a API na volta (moderador = 409)
    const recovering = machine.status === 'reconnecting' || Date.now() - recoveredAt < RECOVERY_GRACE_MS;
    if (reason === 'removed' && !recovering) return get().forcedOut('Você foi removido da chamada.');
    const { channelId, generation } = machine;
    if (!channelId || (!serverId && !conversationId)) return;
    // ainda entrando: a falha é tratada por quem está entrando
    if (machine.status !== 'connected' && machine.status !== 'reconnecting') return;
    if (reconnectingGen === generation) return;
    reconnectingGen = generation;

    const path = conversationId ? `/voice/conversations/${conversationId}/join` : `/voice/channels/${channelId}/join`;
    const wanted = () => get().machine.generation === generation;
    /** a pessoa saiu enquanto a tentativa estava no ar: desfaz a entrada que o servidor acabou de registrar */
    const undoIfLeft = async () => {
      if (get().machine.status !== 'disconnected') return;
      await disconnectEngine().catch(() => undefined);
      await withApiSafe((a) => a.request('POST', '/voice/leave'));
    };
    const hadVideo = get().camera || get().stream.status !== 'idle';
    sdispatch({ type: 'RESET' });
    set({ camera: false, streamSource: null });
    playSound('disconnect');

    try {
      const result = await runReconnect({
        wanted,
        // 403 sem permissão, 404 canal/conversa apagados, 409 saiu, foi removida ou entrou em outro aparelho
        isFinal: (e) => e instanceof ApiError && [403, 404, 409].includes(e.status),
        onWait: () => dispatch({ type: 'CONNECTION_LOST' }),
        attempt: async () => {
          await disconnectEngine();
          if (!wanted()) return;
          const j = await api().request<VoiceJoinResponse>(
            'POST',
            path,
            { callId, resume: true },
            { signal: AbortSignal.timeout(10_000) },
          );
          if (!wanted()) return undoIfLeft();
          set({ perms: { canSpeak: j.canSpeak, canVideo: j.canVideo, canStream: j.canStream } });
          await connectWith(j, generation);
          if (!wanted()) return undoIfLeft();
          if (engine?.room?.state === 'disconnected') throw new Error('a conexão caiu de novo');
          // quem mudou o mudo/fone durante a tentativa vale; o servidor recebe o estado de novo
          await engine?.setDeafen(get().selfDeaf);
          await engine?.setSelfMute(get().selfMute);
          pushState();
        },
      });

      if (result.outcome === 'connected') {
        dispatch({ type: 'RECONNECTED' });
        recoveredAt = Date.now();
        playSound('reconnect');
        if (hadVideo) useUi.getState().toast('info', 'Você voltou à chamada. Câmera e transmissão ficaram desligadas.');
      } else if (result.outcome === 'refused') {
        get().forcedOut(describeError(result.error));
      } else if (result.outcome === 'gave-up') {
        // o motivo técnico vai no aviso final: sem ele não dá para saber por que alguém cai da chamada
        const last = result.error instanceof Error ? result.error.message : (detail ?? '');
        dispatch({ type: 'FAILED', error: `Não foi possível reconectar à chamada.${last ? ` (${last})` : ''}` });
        await disconnectEngine();
      }
    } finally {
      if (reconnectingGen === generation) reconnectingGen = null;
    }
  }

  /** saiu do canal de ausentes: o microfone volta ao que era antes (ensurdecido continua mudo); true se mudou */
  function restoreMicAfterAfk(): boolean {
    if (micBeforeAfk === null) return false;
    const selfMute = micBeforeAfk || get().selfDeaf;
    micBeforeAfk = null;
    if (selfMute === get().selfMute) return false;
    set({ selfMute });
    return true;
  }

  return {
    machine: initialVoiceState,
    stream: initialStreamState,
    serverId: null,
    conversationId: null,
    participants: [],
    selfMute: false,
    selfDeaf: false,
    camera: false,
    pttActive: false,
    stats: null,
    streamSource: null,
    perms: { canSpeak: false, canVideo: false, canStream: false },
    engine: () => engine,

    async join(channelId, serverId) {
      const prev = get().machine;
      if (
        prev.channelId === channelId &&
        (prev.status === 'connected' || prev.status === 'connecting' || prev.status === 'authorizing')
      )
        return;
      if (engine && prev.status !== 'disconnected') {
        await get()
          .stopStream()
          .catch(() => undefined);
        await engine.disconnect();
      }
      dispatch({ type: 'JOIN', channelId });
      const gen = get().machine.generation;
      callId = crypto.randomUUID();
      recoveredAt = 0;
      set({ serverId, conversationId: null, camera: false, stream: initialStreamState });
      try {
        const j = await api().request<VoiceJoinResponse>('POST', `/voice/channels/${channelId}/join`, { callId });
        if (get().machine.generation !== gen) return; // usuário trocou/saiu nesse meio-tempo
        set({ perms: { canSpeak: j.canSpeak, canVideo: j.canVideo, canStream: j.canStream } });
        dispatch({ type: 'AUTHORIZED', generation: gen, channelId: j.channelId });
        // canal de ausentes (ADR-0049): entra com o microfone desligado (o servidor não deixa falar lá) e guarda
        // como estava, para devolver ao sair
        let restored = false;
        if (inAfkChannel()) {
          if (micBeforeAfk === null) micBeforeAfk = get().selfMute;
          if (!get().selfMute) set({ selfMute: true });
        } else restored = restoreMicAfterAfk();
        await connectWith(j, gen);
        if (restored || get().selfMute || get().selfDeaf) pushState();
        syncTray();
      } catch (e) {
        dispatch({ type: 'FAILED', error: describeError(e), generation: gen });
        await disconnectEngine().catch(() => undefined);
        await api()
          .request('POST', '/voice/leave')
          .catch(() => undefined);
        useUi.getState().toast('error', `Falha ao entrar na chamada: ${describeError(e)}`);
      }
    },

    async joinConversation(conversationId) {
      const prev = get().machine;
      if (
        prev.channelId === conversationId &&
        (prev.status === 'connected' || prev.status === 'connecting' || prev.status === 'authorizing')
      )
        return;
      if (engine && prev.status !== 'disconnected') {
        await get()
          .stopStream()
          .catch(() => undefined);
        await engine.disconnect();
      }
      dispatch({ type: 'JOIN', channelId: conversationId });
      const gen = get().machine.generation;
      callId = crypto.randomUUID();
      recoveredAt = 0;
      set({ serverId: null, conversationId, camera: false, stream: initialStreamState });
      const restored = restoreMicAfterAfk();
      try {
        const j = await api().request<VoiceJoinResponse>('POST', `/voice/conversations/${conversationId}/join`, {
          callId,
        });
        if (get().machine.generation !== gen) return;
        set({ perms: { canSpeak: j.canSpeak, canVideo: j.canVideo, canStream: j.canStream } });
        dispatch({ type: 'AUTHORIZED', generation: gen, channelId: j.channelId });
        await connectWith(j, gen);
        if (restored || get().selfMute || get().selfDeaf) pushState();
        syncTray();
      } catch (e) {
        dispatch({ type: 'FAILED', error: describeError(e), generation: gen });
        await disconnectEngine().catch(() => undefined);
        await api()
          .request('POST', '/voice/leave')
          .catch(() => undefined);
        useUi.getState().toast('error', `Falha ao entrar na chamada: ${describeError(e)}`);
      }
    },

    async leave() {
      ptt?.reset();
      await disconnectEngine().catch(() => undefined);
      const wasIn = get().machine.status !== 'disconnected';
      dispatch({ type: 'LEAVE' });
      // saiu por vontade própria: não oferece voltar ao reabrir
      forgetLastCall();
      useActivity.getState().reset();
      useSpace.getState().callEnded();
      useMusic.getState().reset();
      if (wasIn) playSound('leave');
      restoreMicAfterAfk();
      set({
        serverId: null,
        conversationId: null,
        participants: [],
        camera: false,
        stream: initialStreamState,
        stats: null,
      });
      if (wasIn) await withApiSafe((a) => a.request('POST', '/voice/leave'));
      syncTray();
    },

    forcedOut(reason) {
      ptt?.reset();
      void disconnectEngine();
      dispatch({ type: 'FORCED_OUT', reason });
      useSpace.getState().callEnded();
      forgetLastCall();
      playSound('leave');
      restoreMicAfterAfk();
      set({ serverId: null, conversationId: null, participants: [], camera: false, stream: initialStreamState });
      useUi.getState().toast('error', reason);
      syncTray();
    },

    async toggleMute() {
      // canal de ausentes (ADR-0049): ninguém fala lá; o servidor também não deixa publicar o microfone
      if (get().selfMute && inAfkChannel()) {
        useUi
          .getState()
          .toast('info', 'No canal de ausentes o microfone fica desligado. Entre em outro canal para falar.');
        return;
      }
      const selfMute = !get().selfMute;
      // desmutar enquanto ensurdecido também remove o ensurdecer
      const selfDeaf = selfMute ? get().selfDeaf : false;
      set({ selfMute, selfDeaf });
      playSound(selfMute ? 'mute' : 'unmute');
      await engine?.setDeafen(selfDeaf);
      await engine?.setSelfMute(selfMute);
      pushState();
      syncTray();
    },

    async toggleDeafen() {
      const selfDeaf = !get().selfDeaf;
      const selfMute = selfDeaf || inAfkChannel();
      set({ selfDeaf, selfMute });
      playSound(selfDeaf ? 'deafen' : 'undeafen');
      await engine?.setDeafen(selfDeaf);
      await engine?.setSelfMute(selfMute);
      pushState();
      syncTray();
    },

    async toggleCamera() {
      const on = !get().camera;
      try {
        await engine?.setCamera(on, useData.getState().settings?.video.cameraDeviceId ?? null);
        set({ camera: on });
      } catch (e) {
        useUi.getState().toast('error', `Câmera indisponível: ${describeError(e)}`);
      }
    },

    setPtt(down) {
      ptt ??= new PushToTalk((open) => {
        engine?.setPtt(open);
        set({ pttActive: open });
      }, useData.getState().settings?.audio.pttReleaseDelayMs ?? 200);
      if (down) ptt.down();
      else ptt.up();
    },

    setUserVolume(userId, v) {
      engine?.setUserVolume(userId, v);
    },

    // volume do áudio da transmissão de cada pessoa: lembrado neste computador
    screenVolume: readLocal<Record<string, number>>(SCREEN_VOLUME_KEY, {}),
    setScreenVolume(userId, v) {
      set((s) => ({ screenVolume: { ...s.screenVolume, [userId]: v } }));
      writeLocal(SCREEN_VOLUME_KEY, get().screenVolume);
      engine?.setScreenVolume(userId, v);
    },

    localMuted: {},
    setUserMuted(userId, muted) {
      set((s) => ({ localMuted: { ...s.localMuted, [userId]: muted } }));
      engine?.setUserMuted(userId, muted);
    },

    openStreamPicker() {
      if (get().machine.status !== 'connected')
        return useUi.getState().toast('info', 'Entre em um canal de voz para transmitir.');
      if (!get().perms.canStream)
        return useUi.getState().toast('error', 'Você não tem permissão para transmitir neste canal.');
      sdispatch({ type: 'OPEN_PICKER' });
      useUi.getState().openModal({ kind: 'screen-picker' });
    },

    cancelStreamPicker() {
      sdispatch({ type: 'CANCEL' });
      useUi.getState().openModal(null);
    },

    async startStream(sourceId, withAudio, profile, sourceName = null) {
      set({ streamSource: sourceName });
      sdispatch({
        type: 'START',
        sourceId: sourceId ?? 'browser',
        sourceKind: sourceId?.startsWith('window:') ? 'window' : 'screen',
        withAudio,
      });
      useUi.getState().openModal(null);
      try {
        const video = useData.getState().settings?.video;
        const codec = video?.preferredCodec ?? 'h264';
        const r = await (engine as VoiceEngine).startStream(
          sourceId,
          withAudio,
          profile,
          codec,
          video?.streamBitrate ?? 'medium',
          useScenes.getState().active(),
          // com um jogo aberto o cursor sai da transmissão (jogos de tiro escondem o mouse, mas a captura do Windows
          // ainda o desenha); na área de trabalho ele continua aparecendo
          { hideCursor: useGames.getState().mine !== null },
        );
        // `live` só após a publicação ser confirmada pela SFU
        sdispatch({ type: 'PUBLISHED', audioPublished: r.audioPublished });
        playSound('streamStart');
        // a própria transmissão abre em destaque (dá para voltar à grade)
        const me = get().participants.find((p) => p.isLocal);
        if (me) useUi.getState().focusStream(me.identity);
        if (withAudio && !r.audioPublished)
          useUi.getState().toast('info', 'Transmitindo sem áudio: o áudio do sistema não pôde ser capturado.');
      } catch (e) {
        sdispatch({ type: 'ERROR', error: describeError(e) });
        useUi.getState().toast('error', `Não foi possível iniciar a transmissão: ${describeError(e)}`);
      }
    },

    async stopStream() {
      if (get().stream.status === 'idle') return;
      sdispatch({ type: 'STOP' });
      remoteControl()?.stopHosting('stream');
      await engine?.stopStream();
      sdispatch({ type: 'STOPPED' });
      playSound('streamStop');
      set({ streamSource: null });
      const err = get().stream.error;
      if (err) useUi.getState().toast('info', `Transmissão encerrada: ${err}`);
    },

    watch(identity, on) {
      engine?.watch(identity, on);
      if (on) useUi.getState().focusStream(identity);
    },

    applySettings(s) {
      void engine?.applyPrefs(prefsFrom(s));
      ptt?.setReleaseDelay(s.audio.pttReleaseDelayMs);
      for (const [id, v] of Object.entries(s.perUserVolume)) engine?.setUserVolume(id, v);
    },
  };
});

async function withApiSafe(fn: (a: ReturnType<typeof api>) => Promise<unknown>) {
  try {
    await fn(api());
  } catch {
    /* sem sessão/servidor: o servidor encerra por timeout/reconcile */
  }
}

export const isInCall = (s: VoiceState) => s.status !== 'disconnected' && s.status !== 'failed';
export type { MediaStats, ParticipantView };
