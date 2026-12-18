import { createHmac, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  PayloadTooLargeException,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import {
  hasPermission,
  liveIdentity,
  liveOwner,
  Permission,
  rooms,
  type ActivityState,
  type MusicState,
  type VoiceJoinRequest,
  type VoiceJoinResponse,
  type VoiceLiveResponse,
  type VoiceMemberState,
} from '@opencord/contracts';
import { AccessToken, RoomServiceClient, TrackSource, WebhookReceiver, type WebhookEvent } from 'livekit-server-sdk';
import type { Subscription } from 'rxjs';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DomainEvents } from '../common/domain-events.js';
import { PrismaService } from '../common/prisma.service.js';
import { systemUserIds } from '../common/serialize.js';
import { RedisService } from '../common/redis.service.js';
import { forbidden, notFound } from '../common/errors.js';
import { assertNotTimedOut, PermissionsService } from '../servers/permissions.service.js';
import { ServersService } from '../servers/servers.service.js';
import { RealtimeService } from '../realtime/realtime.service.js';

const MAX_PER_CHANNEL = 25;
const PREVIEW_MAX_BYTES = 256 * 1024;
const PREVIEW_TTL_SECONDS = 15 * 60;
/** Tempo para o cliente conectar à SFU após receber o token antes de ser considerado ausente. */
const CONNECT_GRACE_MS = 30_000;
const MOVE_GRACE_MS = 10_000;
/** quem a moderação silenciou neste servidor (não some ao sair da chamada; só MUTE_MEMBERS tira) */
const mutedKey = (serverId: string) => `voice:muted:${serverId}`;

interface StoredState extends VoiceMemberState {
  roomName: string;
  confirmed: boolean;
  /** conexão atual na SFU (sid do participante, vindo do webhook participant_joined); null até ela chegar */
  sid?: string | null;
  /** último /join (a carência de conexão do reconcile conta daqui, não do joinedAt, que sobrevive a reconexões) */
  connectAt?: string;
}

/** Gravação, soundboard, atividades e música pertencem a um servidor: em chamada privada (ADR-0038) não existem. */
export function requireServerId(serverId: string | null | undefined): string {
  if (!serverId) throw new BadRequestException('indisponível em chamada privada');
  return serverId;
}

export function sourcesFor(perms: number): TrackSource[] {
  const s: TrackSource[] = [];
  if (hasPermission(perms, Permission.SPEAK)) s.push(TrackSource.MICROPHONE);
  if (hasPermission(perms, Permission.VIDEO)) s.push(TrackSource.CAMERA);
  if (hasPermission(perms, Permission.STREAM)) s.push(TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO);
  return s;
}

/**
 * O que a pessoa pode publicar no canal: o silenciamento da moderação tira o microfone; o canal de ausentes
 * (ADR-0049) não tem áudio nem vídeo, ninguém publica nada lá.
 */
export function voiceSources(perms: number, opts: { serverMuted: boolean; afk: boolean }): TrackSource[] {
  if (opts.afk) return [];
  return sourcesFor(perms).filter((src) => !(opts.serverMuted && src === TrackSource.MICROPHONE));
}

/**
 * Dados na sala só para quem pode transmitir: a única mensagem do app é a prévia da live (miniatura JPEG, tópico
 * `stream-preview`, ADR-0012). Sem STREAM não há canal de dados (evita mensagens fora da moderação do chat).
 */
export function permissionFor(sources: TrackSource[]) {
  return {
    canPublish: sources.length > 0,
    canPublishSources: sources,
    canPublishData: sources.includes(TrackSource.SCREEN_SHARE),
    canSubscribe: true,
  };
}

const callKey = (userId: string) => `voice:call:${userId}`;
const CALL_ENDED = 'ended';
const CALL_TTL_SECONDS = 24 * 3600;
const isRoomNotFound = (e: unknown) => {
  const x = e as { code?: string; status?: number } | null;
  return x?.code === 'not_found' || x?.status === 404;
};

@Injectable()
export class VoiceService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Voice');
  private readonly rooms: RoomServiceClient;
  private readonly webhooks: WebhookReceiver;
  private sub: Subscription | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    @Inject(APP_CONFIG) private readonly cfg: AppConfig,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly perms: PermissionsService,
    private readonly realtime: RealtimeService,
    private readonly events: DomainEvents,
    private readonly servers: ServersService,
  ) {
    this.rooms = new RoomServiceClient(cfg.LIVEKIT_API_URL, cfg.LIVEKIT_API_KEY, cfg.LIVEKIT_API_SECRET);
    this.webhooks = new WebhookReceiver(cfg.LIVEKIT_API_KEY, cfg.LIVEKIT_API_SECRET);
  }

  /** Prazos do "mover" (ver moveMember); cancelados ao desligar, para não tocar no Redis já fechado. */
  private readonly moveTimers = new Set<NodeJS.Timeout>();

  onModuleInit() {
    this.sub = this.events.stream.subscribe((e) => {
      const run = async () => {
        if (e.type === 'member.removed') {
          if (e.userId === '*') await this.disconnectServer(e.serverId, 'revoked');
          else await this.forceDisconnectIfInServer(e.userId, e.serverId, e.reason === 'kicked' ? 'kicked' : 'revoked');
        } else if (e.type === 'member.timeout') await this.forceDisconnectIfInServer(e.userId, e.serverId, 'revoked');
        else if (e.type === 'permissions.changed') await this.reevaluateServer(e.serverId);
        else if (e.type === 'channel.deleted') await this.disconnectChannel(e.channelId);
      };
      run().catch((err: unknown) => this.log.error(`evento ${e.type}: ${String(err)}`));
    });
    if (this.cfg.VOICE_RECONCILE_INTERVAL_MS > 0) {
      this.timer = setInterval(
        () => void this.reconcile().catch((err: unknown) => this.log.warn(`reconcile: ${String(err)}`)),
        this.cfg.VOICE_RECONCILE_INTERVAL_MS,
      );
    }
  }

  onModuleDestroy() {
    for (const t of this.moveTimers) clearTimeout(t);
    this.moveTimers.clear();
    this.sub?.unsubscribe();
    if (this.timer) clearInterval(this.timer);
  }

  private get r() {
    return this.redis.client;
  }

  /** Sala do realtime que acompanha esta sessão: canal do servidor ou conversa (chamada privada, ADR-0038). */
  private roomOf(s: { channelId: string; conversationId?: string | null | undefined }): string {
    return s.conversationId ? rooms.conversation(s.conversationId) : rooms.channel(s.channelId);
  }

  /** Nome de sala opaco: não revela IDs internos à SFU nem a terceiros. */
  roomNameFor(channelId: string): string {
    return `vc_${createHmac('sha256', this.cfg.LIVEKIT_API_SECRET).update(channelId).digest('base64url').slice(0, 22)}`;
  }

  async stateOf(userId: string): Promise<StoredState | null> {
    const raw = await this.r.get(`voice:user:${userId}`);
    return raw ? (JSON.parse(raw) as StoredState) : null;
  }

  private async save(s: StoredState) {
    await this.r
      .multi()
      .set(`voice:user:${s.userId}`, JSON.stringify(s))
      .sadd(`voice:channel:${s.channelId}`, s.userId)
      .sadd('voice:channels', s.channelId)
      .set(`voice:room:${s.roomName}`, s.channelId)
      .exec();
  }

  /**
   * Quem iniciou o "Assistir juntos" saiu da chamada: a sessão passa para alguém que continua nela
   * (chamada vazia encerra logo abaixo).
   */
  private async handOffActivity(s: StoredState) {
    const raw = await this.r.get(`activity:${s.channelId}`);
    if (!raw) return;
    const a = JSON.parse(raw) as ActivityState;
    if (a.startedBy !== s.userId) return;
    const [next] = await this.r.smembers(`voice:channel:${s.channelId}`);
    if (!next) return;
    const now = Date.now();
    // congela a posição atual no novo dono
    const pos = a.playing ? a.positionSec + (now - a.updatedAt) / 1000 : a.positionSec;
    const out: ActivityState = {
      ...a,
      startedBy: next,
      updatedBy: next,
      positionSec: Math.round(pos * 10) / 10,
      updatedAt: now,
      revision: a.revision + 1,
      serverNow: now,
    };
    await this.r.set(`activity:${s.channelId}`, JSON.stringify(out), 'KEEPTTL');
    this.realtime.emit(this.roomOf(s), 'activity:state', out);
  }

  /** DJ da música saiu: quem está na chamada há mais tempo assume a fila (decisão do mantenedor, ADR-0014). */
  private async handOffMusic(s: StoredState) {
    const raw = await this.r.get(`music:${s.channelId}`);
    if (!raw) return;
    const m = JSON.parse(raw) as Omit<MusicState, 'serverNow'>;
    if (m.djId !== s.userId) return;
    let next: { userId: string; joinedAt: string } | null = null;
    for (const uid of await this.r.smembers(`voice:channel:${s.channelId}`)) {
      const o = await this.stateOf(uid);
      if (o && o.channelId === s.channelId && (!next || o.joinedAt < next.joinedAt))
        next = { userId: uid, joinedAt: o.joinedAt };
    }
    if (!next) return; // ninguém ficou: a chamada vazia encerra a música logo abaixo
    const now = Date.now();
    const out = {
      ...m,
      djId: next.userId,
      positionSec: m.playing ? m.positionSec + (now - m.updatedAt) / 1000 : m.positionSec,
      updatedAt: now,
      updatedBy: next.userId,
      revision: m.revision + 1,
    };
    await this.r.set(`music:${s.channelId}`, JSON.stringify(out), 'KEEPTTL');
    this.realtime.emit(this.roomOf(s), 'music:state', { ...out, serverNow: now });
  }

  private async clear(s: StoredState) {
    await this.r.multi().del(`voice:user:${s.userId}`).srem(`voice:channel:${s.channelId}`, s.userId).exec();
    await this.handOffActivity(s);
    await this.handOffMusic(s);
    if ((await this.r.scard(`voice:channel:${s.channelId}`)) === 0) {
      await this.r.srem('voice:channels', s.channelId);
      // chamada vazia: as atividades (Assistir juntos e música) acabam junto
      const serverId = s.serverId;
      if ((await this.r.del(`activity:${s.channelId}`)) > 0 && serverId)
        this.realtime.emit(this.roomOf(s), 'activity:ended', { channelId: s.channelId, serverId });
      if ((await this.r.del(`music:${s.channelId}`)) > 0 && serverId)
        this.realtime.emit(this.roomOf(s), 'music:ended', { channelId: s.channelId, serverId });
      // telão do Espaço 3D (ADR-0055)
      if ((await this.r.del(`space:${s.channelId}`)) > 0 && serverId)
        this.realtime.emit(this.roomOf(s), 'space:ended', { channelId: s.channelId, serverId });
    }
  }

  // ---------- prévia da live (ADR-0012): última imagem de quem transmite, para quem está fora da chamada ----------
  /** Guarda a prévia (JPEG até 256 KB) de quem está transmitindo; vale 15 min e some quando a live acaba. */
  async setStreamPreview(userId: string, file: AsyncIterable<Buffer> & { truncated?: boolean }) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of file) {
      size += c.length;
      if (size > PREVIEW_MAX_BYTES) throw new PayloadTooLargeException('prévia passa de 256 KB');
      chunks.push(c);
    }
    if (file.truncated) throw new PayloadTooLargeException('prévia passa de 256 KB');
    const buf = Buffer.concat(chunks);
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff)
      throw new BadRequestException('a prévia precisa ser JPEG');
    const s = await this.stateOf(userId);
    if (!s?.streaming) throw new BadRequestException('você não está transmitindo');
    await this.r.set(`voice:preview:${userId}`, buf, 'EX', PREVIEW_TTL_SECONDS);
    s.previewAt = new Date().toISOString();
    await this.save(s);
    this.realtime.emit(this.roomOf(s), 'voice:state:changed', this.publicState(s));
  }

  /** Prévia de alguém: só para quem pode ver o canal em que a pessoa está transmitindo. */
  async streamPreview(viewerId: string, userId: string): Promise<Buffer> {
    const s = await this.stateOf(userId);
    if (!s?.streaming || !s.previewAt) throw notFound('prévia');
    await this.perms.requireChannel(s.channelId, viewerId, Permission.VIEW_CHANNEL);
    const buf = await this.r.getBuffer(`voice:preview:${userId}`);
    if (!buf) throw notFound('prévia');
    return buf;
  }

  /**
   * Início da chamada no canal: quem já estava continua com o seu; quem chega herda o mais antigo dos presentes;
   * canal vazio começa agora. Assim o contador não zera quando quem abriu a chamada sai.
   */
  private async callStartFor(channelId: string, current: StoredState | null): Promise<string> {
    if (current?.channelId === channelId) return current.callStartedAt ?? current.joinedAt;
    let start: string | null = null;
    for (const uid of await this.r.smembers(`voice:channel:${channelId}`)) {
      const o = uid === current?.userId ? null : await this.stateOf(uid);
      if (o?.channelId !== channelId) continue;
      const t = o.callStartedAt ?? o.joinedAt;
      if (!start || t < start) start = t;
    }
    return start ?? new Date().toISOString();
  }

  private publicState(s: StoredState): VoiceMemberState {
    const { roomName: _r, confirmed: _c, sid: _s, connectAt: _a, ...pub } = s;
    return pub;
  }

  /** canal de ausentes do servidor (ADR-0049): sem áudio nem vídeo */
  private async isAfkChannel(serverId: string, channelId: string): Promise<boolean> {
    const srv = await this.prisma.server.findUnique({ where: { id: serverId }, select: { afkChannelId: true } });
    return srv?.afkChannelId === channelId;
  }

  /** Volta automática depois de uma queda: só se ninguém encerrou nem assumiu a chamada desde então. */
  private async assertCanResume(userId: string, req: VoiceJoinRequest) {
    if (!req.resume) return;
    const owner = await this.r.get(callKey(userId));
    if (!owner || owner === req.callId) return;
    throw new ConflictException(
      owner === CALL_ENDED ? 'Você saiu desta chamada.' : 'Você entrou em uma chamada em outro aparelho.',
    );
  }

  private async claimCall(userId: string, callId: string) {
    await this.r.set(callKey(userId), callId, 'EX', CALL_TTL_SECONDS);
  }

  async join(userId: string, channelId: string, req: VoiceJoinRequest = {}): Promise<VoiceJoinResponse> {
    await this.assertCanResume(userId, req);
    const access = await this.perms.requireChannel(channelId, userId, Permission.CONNECT);
    if (access.kind !== 'voice') throw new BadRequestException('não é um canal de voz');
    // em castigo (ADR-0034) não entra em voz
    assertNotTimedOut(access);
    // invisível (ADR-0013) não entra em voz: a chamada mostraria a pessoa
    if (access.hidden) throw forbidden('fique visível no servidor para entrar em voz');
    // criador de salas (ADR-0029): a pessoa entra numa sala temporária nova, não no criador
    const hub = await this.prisma.channel.findUnique({
      where: { id: channelId },
      select: { roomHub: true, userLimit: true, ownerId: true },
    });
    if (hub?.roomHub) return this.join(userId, (await this.servers.createTemporaryRoom(channelId, userId)).id, req);
    const current = await this.stateOf(userId);
    const occupants = await this.r.scard(`voice:channel:${channelId}`);
    if (occupants >= MAX_PER_CHANNEL && current?.channelId !== channelId)
      throw new BadRequestException('canal de voz cheio');
    // limite de vagas da sala (ADR-0040): a dona e quem move gente passam mesmo cheia
    if (
      hub?.userLimit &&
      occupants >= hub.userLimit &&
      current?.channelId !== channelId &&
      hub.ownerId !== userId &&
      !hasPermission(access.perms, Permission.MOVE_MEMBERS)
    )
      throw new BadRequestException('sala cheia');
    // Uma sessão de voz por usuário: trocar de canal encerra a anterior na SFU. Se a anterior era em outro aparelho,
    // ele fica sabendo o motivo ("replaced"); o próprio aparelho que trocou ignora (o canal do aviso não é o dele).
    if (current && current.channelId !== channelId) await this.endSession(current, 'moved', 'replaced');

    const roomName = this.roomNameFor(channelId);
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { displayName: true } });
    // o silenciamento da moderação vale no servidor todo e sobrevive a sair e entrar de novo
    const serverMuted = await this.isServerMuted(access.serverId, userId);
    const afk = await this.isAfkChannel(access.serverId, channelId);
    const sources = voiceSources(access.perms, { serverMuted, afk });
    const at = new AccessToken(this.cfg.LIVEKIT_API_KEY, this.cfg.LIVEKIT_API_SECRET, {
      identity: userId,
      name: user.displayName,
      ttl: this.cfg.LIVEKIT_TOKEN_TTL_SECONDS,
      metadata: JSON.stringify({ channelId, serverId: access.serverId }),
    });
    at.addGrant({
      room: roomName,
      roomJoin: true,
      roomCreate: true,
      ...permissionFor(sources),
      canUpdateOwnMetadata: false,
      hidden: false,
    });
    const token = await at.toJwt();
    const state: StoredState = {
      userId,
      channelId,
      serverId: access.serverId,
      conversationId: null,
      // no canal de ausentes o microfone fica desligado para todo mundo
      selfMute: afk || (current?.channelId === channelId ? current.selfMute : false),
      selfDeaf: current?.channelId === channelId ? current.selfDeaf : false,
      serverMute: serverMuted,
      video: false,
      streaming: false,
      previewAt: null,
      joinedAt: current?.channelId === channelId ? current.joinedAt : new Date().toISOString(),
      callStartedAt: await this.callStartFor(channelId, current),
      roomName,
      // cada /join abre uma conexão nova na SFU: ela ainda não foi vista (o aviso atrasado da conexão antiga não a derruba)
      confirmed: false,
      sid: null,
      connectAt: new Date().toISOString(),
    };
    await this.claimCall(userId, req.callId ?? randomUUID());
    await this.save(state);
    if (current?.channelId !== channelId)
      this.realtime.emit(this.roomOf(state), 'voice:member:joined', this.publicState(state));
    return {
      url: this.cfg.LIVEKIT_URL,
      token,
      roomName,
      expiresAt: new Date(Date.now() + this.cfg.LIVEKIT_TOKEN_TTL_SECONDS * 1000).toISOString(),
      channelId,
      canSpeak: sources.includes(TrackSource.MICROPHONE),
      canVideo: sources.includes(TrackSource.CAMERA),
      canStream: sources.includes(TrackSource.SCREEN_SHARE),
    };
  }

  /**
   * Chamada privada (ADR-0038): quem é da conversa entra; todos podem falar, ligar câmera e transmitir. A sala da
   * SFU é derivada do id da conversa; os eventos vão para a sala da conversa no realtime. Quem abre a chamada
   * (ninguém dentro) "toca" para os outros membros (notificação `call`).
   */
  async joinConversation(
    userId: string,
    conversationId: string,
    req: VoiceJoinRequest = {},
  ): Promise<VoiceJoinResponse> {
    await this.assertCanResume(userId, req);
    const conv = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      include: { members: { select: { userId: true } } },
    });
    const memberIds = conv?.members.map((m) => m.userId) ?? [];
    if (!conv || !memberIds.includes(userId)) throw notFound('conversa');
    const others = memberIds.filter((m) => m !== userId);
    // conta de avisos (ADR-0045): sem chamada
    if (others.some((m) => systemUserIds.has(m))) throw forbidden('esta conversa é só de avisos');
    const block = await this.prisma.block.findFirst({
      where: {
        OR: [
          { blockerId: userId, blockedId: { in: others } },
          { blockedId: userId, blockerId: { in: others } },
        ],
      },
      select: { blockerId: true },
    });
    if (block) throw forbidden('há um bloqueio entre os participantes');
    const current = await this.stateOf(userId);
    const occupants = await this.r.scard(`voice:channel:${conversationId}`);
    if (occupants >= MAX_PER_CHANNEL && current?.channelId !== conversationId)
      throw new BadRequestException('chamada cheia');
    if (current && current.channelId !== conversationId) await this.endSession(current, 'moved', 'replaced');
    const roomName = this.roomNameFor(`conv:${conversationId}`);
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { displayName: true } });
    const sources = [
      TrackSource.MICROPHONE,
      TrackSource.CAMERA,
      TrackSource.SCREEN_SHARE,
      TrackSource.SCREEN_SHARE_AUDIO,
    ];
    const at = new AccessToken(this.cfg.LIVEKIT_API_KEY, this.cfg.LIVEKIT_API_SECRET, {
      identity: userId,
      name: user.displayName,
      ttl: this.cfg.LIVEKIT_TOKEN_TTL_SECONDS,
      metadata: JSON.stringify({ channelId: conversationId, conversationId }),
    });
    at.addGrant({
      room: roomName,
      roomJoin: true,
      roomCreate: true,
      ...permissionFor(sources),
      canUpdateOwnMetadata: false,
      hidden: false,
    });
    const token = await at.toJwt();
    const same = current?.channelId === conversationId;
    const state: StoredState = {
      userId,
      channelId: conversationId,
      serverId: null,
      conversationId,
      selfMute: same ? current.selfMute : false,
      selfDeaf: same ? current.selfDeaf : false,
      serverMute: false,
      video: false,
      streaming: false,
      previewAt: null,
      joinedAt: same ? current.joinedAt : new Date().toISOString(),
      callStartedAt: await this.callStartFor(conversationId, current),
      roomName,
      confirmed: false,
      sid: null,
      connectAt: new Date().toISOString(),
    };
    await this.claimCall(userId, req.callId ?? randomUUID());
    await this.save(state);
    if (!same) {
      this.realtime.emit(this.roomOf(state), 'voice:member:joined', this.publicState(state));
      // chamada começando: toca para os outros (notificação; o app mostra "Atender")
      // voltando de uma queda não "toca" de novo para os outros
      if (occupants === 0 && !req.resume)
        for (const uid of others)
          this.realtime.toUser(uid, 'notification:created', {
            kind: 'call',
            title: `${user.displayName} está chamando`,
            body: 'Toque para entrar na chamada.',
            conversationId,
          });
    }
    return {
      url: this.cfg.LIVEKIT_URL,
      token,
      roomName,
      expiresAt: new Date(Date.now() + this.cfg.LIVEKIT_TOKEN_TTL_SECONDS * 1000).toISOString(),
      channelId: conversationId,
      conversationId,
      canSpeak: true,
      canVideo: true,
      canStream: true,
    };
  }

  /**
   * Token da live nativa (ADR-0062): o `oc-live` do app em Tauri entra na sala da chamada como `<userId>:live`, um
   * participante à parte (a SFU não aceita duas conexões com a mesma identidade). Só para quem está na chamada e pode
   * transmitir nela (mesmas regras do token de voz); o token só publica tela e áudio da tela, não assina nada, não
   * publica dados e não cria sala (a chamada já existe).
   */
  async liveToken(userId: string): Promise<VoiceLiveResponse> {
    const s = await this.stateOf(userId);
    if (!s) throw new BadRequestException('não está em um canal de voz');
    // chamada privada (ADR-0038): todos podem transmitir
    if (!s.conversationId) {
      const access = await this.perms.requireChannel(s.channelId, userId, Permission.CONNECT);
      assertNotTimedOut(access);
      const sources = voiceSources(access.perms, {
        serverMuted: s.serverMute,
        afk: await this.isAfkChannel(access.serverId, s.channelId),
      });
      if (!sources.includes(TrackSource.SCREEN_SHARE)) throw forbidden('sem permissão para transmitir neste canal');
    }
    const identity = liveIdentity(userId);
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { displayName: true } });
    const at = new AccessToken(this.cfg.LIVEKIT_API_KEY, this.cfg.LIVEKIT_API_SECRET, {
      identity,
      name: user.displayName,
      ttl: this.cfg.LIVEKIT_TOKEN_TTL_SECONDS,
      metadata: JSON.stringify({ live: true, owner: userId, channelId: s.channelId }),
    });
    at.addGrant({
      room: s.roomName,
      roomJoin: true,
      roomCreate: false,
      ...permissionFor([TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO]),
      // a live só envia: quem assiste continua sendo a conexão de voz do app
      canSubscribe: false,
      // a prévia da live (ADR-0012) continua saindo da conexão de voz
      canPublishData: false,
      canUpdateOwnMetadata: false,
      hidden: false,
    });
    return {
      url: this.cfg.LIVEKIT_URL,
      token: await at.toJwt(),
      roomName: s.roomName,
      identity,
      expiresAt: new Date(Date.now() + this.cfg.LIVEKIT_TOKEN_TTL_SECONDS * 1000).toISOString(),
    };
  }

  /** Quem está na chamada privada desta conversa (só para membros dela). */
  async listConversation(userId: string, conversationId: string): Promise<VoiceMemberState[]> {
    const member = await this.prisma.conversationMember.findFirst({
      where: { conversationId, userId },
      select: { userId: true },
    });
    if (!member) throw notFound('conversa');
    const out: VoiceMemberState[] = [];
    for (const uid of await this.r.smembers(`voice:channel:${conversationId}`)) {
      const s = await this.stateOf(uid);
      if (s?.channelId === conversationId) out.push(this.publicState(s));
    }
    return out;
  }

  async isServerMuted(serverId: string, userId: string): Promise<boolean> {
    return (await this.r.sismember(mutedKey(serverId), userId)) === 1;
  }

  async leave(userId: string) {
    await this.claimCall(userId, CALL_ENDED);
    const s = await this.stateOf(userId);
    if (s) await this.endSession(s, 'left');
  }

  /** Conta suspensa pelo super admin (ADR-0020): sai da chamada na hora. */
  async forceLeave(userId: string) {
    const s = await this.stateOf(userId);
    if (s) await this.endSession(s, 'kicked', 'revoked');
  }

  /** Quantas pessoas estão em chamada agora (painel do super admin). */
  /** Pessoas por canal de voz agora (painel do super admin: "em voz" por servidor). */
  async countByChannel(): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const channelId of await this.r.smembers('voice:channels')) {
      const n = await this.r.scard(`voice:channel:${channelId}`);
      if (n > 0) out.set(channelId, n);
    }
    return out;
  }

  async countInVoice(): Promise<number> {
    let n = 0;
    for (const channelId of await this.r.smembers('voice:channels'))
      n += await this.r.scard(`voice:channel:${channelId}`);
    return n;
  }

  /** Remove da SFU (não apenas do banco/Redis) e notifica. */
  private async endSession(
    s: StoredState,
    reason: 'left' | 'kicked' | 'timeout' | 'moved',
    notifyUser?: 'kicked' | 'revoked' | 'replaced',
  ) {
    this.log.log(
      `voz: fim da sessão de ${s.userId} em ${s.channelId} (${reason}${notifyUser ? `, aviso ${notifyUser}` : ''})`,
    );
    await this.clear(s);
    // removida por alguém: a volta automática fica recusada mesmo se o aviso se perder na queda
    if (reason === 'kicked') await this.claimCall(s.userId, CALL_ENDED);
    // o aviso vai antes de tirar da SFU: o app mostra o motivo certo em vez de "removido da chamada"
    if (notifyUser)
      this.realtime.toUser(s.userId, 'voice:force-disconnect', { channelId: s.channelId, reason: notifyUser });
    await this.rooms.removeParticipant(s.roomName, s.userId).catch(() => undefined);
    // a live nativa (ADR-0062) cai junto com a chamada
    await this.rooms.removeParticipant(s.roomName, liveIdentity(s.userId)).catch(() => undefined);
    this.realtime.emit(this.roomOf(s), 'voice:member:left', {
      userId: s.userId,
      channelId: s.channelId,
      serverId: s.serverId,
      conversationId: s.conversationId ?? null,
      reason,
    });
    // sala temporária vazia some (ADR-0029); com gente, a dona que saiu passa a sala adiante (ADR-0040)
    if (s.serverId) {
      const remaining = await this.r.smembers(`voice:channel:${s.channelId}`);
      if (remaining.length === 0) await this.servers.deleteTemporaryRoom(s.channelId).catch(() => undefined);
      else await this.servers.handOffRoom(s.channelId, s.userId, remaining).catch(() => undefined);
    }
  }

  /** Dona da sala (ADR-0040) tira alguém da própria sala; quem não está nela não é afetado. */
  async kickFromChannel(channelId: string, targetId: string) {
    const s = await this.stateOf(targetId);
    if (!s || s.channelId !== channelId) return;
    await this.endSession(s, 'kicked', 'kicked');
  }

  /** Quem está na sala agora (ADR-0040: trancar libera quem já está dentro). */
  occupants(channelId: string): Promise<string[]> {
    return this.r.smembers(`voice:channel:${channelId}`);
  }

  async updateSelf(
    userId: string,
    dto: { selfMute?: boolean | undefined; selfDeaf?: boolean | undefined },
  ): Promise<VoiceMemberState> {
    const s = await this.stateOf(userId);
    if (!s) throw new BadRequestException('não está em um canal de voz');
    if (dto.selfMute !== undefined) s.selfMute = dto.selfMute;
    if (dto.selfDeaf !== undefined) {
      s.selfDeaf = dto.selfDeaf;
      if (dto.selfDeaf) s.selfMute = true;
    }
    // no canal de ausentes ninguém fala: o microfone continua desligado
    if (s.serverId && (await this.isAfkChannel(s.serverId, s.channelId))) s.selfMute = true;
    await this.save(s);
    this.realtime.emit(this.roomOf(s), 'voice:state:changed', this.publicState(s));
    return this.publicState(s);
  }

  async serverMute(actorId: string, targetId: string, muted: boolean) {
    const s = await this.stateOf(targetId);
    if (!s) throw new BadRequestException('membro não está em voz');
    // moderação de voz é do servidor; numa chamada privada não há moderador (ADR-0038)
    const serverId = requireServerId(s.serverId);
    const actor = await this.perms.requireServer(serverId, actorId, Permission.MUTE_MEMBERS);
    this.perms.assertAbove(actor, await this.perms.memberTop(serverId, targetId, actor.ownerId));
    s.serverMute = muted;
    await this.save(s);
    if (muted) await this.r.sadd(mutedKey(serverId), targetId);
    else await this.r.srem(mutedKey(serverId), targetId);
    const access = await this.perms.channel(s.channelId, targetId);
    const sources = voiceSources(access.perms, {
      serverMuted: muted,
      afk: await this.isAfkChannel(serverId, s.channelId),
    });
    await this.rooms
      .updateParticipant(s.roomName, targetId, {
        permission: permissionFor(sources),
      })
      .catch((e: unknown) => this.log.warn(`serverMute: ${String(e)}`));
    this.realtime.emit(this.roomOf(s), 'voice:state:changed', this.publicState(s));
  }

  async disconnectMember(actorId: string, targetId: string) {
    const s = await this.stateOf(targetId);
    if (!s) return;
    const serverId = requireServerId(s.serverId);
    const actor = await this.perms.requireServer(serverId, actorId, Permission.MOVE_MEMBERS);
    this.perms.assertAbove(actor, await this.perms.memberTop(serverId, targetId, actor.ownerId));
    await this.endSession(s, 'kicked', 'kicked');
  }

  /**
   * Arrastar para outra chamada: quem move precisa de MOVE_MEMBERS no servidor e de CONNECT no destino;
   * o membro movido precisa poder entrar no destino. O app do membro reentra sozinho (token emitido para
   * ele pelo join normal); se não reentrar em MOVE_GRACE_MS, sai da chamada antiga do mesmo jeito.
   */
  async moveMember(actorId: string, targetId: string, channelId: string) {
    const s = await this.stateOf(targetId);
    if (!s) throw new BadRequestException('membro não está em voz');
    if (s.channelId === channelId) return;
    const serverId = requireServerId(s.serverId);
    const actor = await this.perms.requireServer(serverId, actorId, Permission.MOVE_MEMBERS);
    this.perms.assertAbove(actor, await this.perms.memberTop(serverId, targetId, actor.ownerId));
    const dest = await this.perms.requireChannel(channelId, actorId, Permission.CONNECT);
    if (dest.kind !== 'voice' || dest.serverId !== serverId)
      throw new BadRequestException('não é um canal de voz deste servidor');
    const theirs = await this.perms.channel(channelId, targetId).then(
      (a) => a.perms,
      () => 0,
    );
    if (!hasPermission(theirs, Permission.CONNECT)) throw forbidden('o membro não tem acesso a esse canal');
    if ((await this.r.scard(`voice:channel:${channelId}`)) >= MAX_PER_CHANNEL)
      throw new BadRequestException('canal de voz cheio');
    this.realtime.toUser(targetId, 'voice:force-move', { serverId, channelId, byUserId: actorId });
    const t = setTimeout(() => {
      this.moveTimers.delete(t);
      void this.stateOf(targetId)
        .then(async (cur) => {
          // ainda na chamada antiga (app fechado ou desatualizado): tira de lá
          if (cur && cur.channelId === s.channelId && cur.joinedAt === s.joinedAt) await this.endSession(cur, 'moved');
        })
        .catch((e: unknown) => this.log.warn(`moveMember: ${String(e)}`));
    }, MOVE_GRACE_MS);
    t.unref();
    this.moveTimers.add(t);
  }

  /** Quem está em cada canal de voz que a pessoa pode ver (canal oculto não revela quem está nele). */
  async listServer(userId: string, serverId: string): Promise<VoiceMemberState[]> {
    const access = await this.perms.server(serverId, userId);
    const channels = await this.prisma.channel.findMany({
      where: { serverId, kind: 'voice' },
      select: { id: true, overrides: true },
    });
    const visible = await this.perms.channelsFor(access, channels);
    const out: VoiceMemberState[] = [];
    for (const c of channels) {
      if (!hasPermission(visible.get(c.id) ?? 0, Permission.VIEW_CHANNEL)) continue;
      for (const uid of await this.r.smembers(`voice:channel:${c.id}`)) {
        const s = await this.stateOf(uid);
        if (s && s.channelId === c.id) out.push(this.publicState(s));
      }
    }
    return out;
  }

  private async forceDisconnectIfInServer(userId: string, serverId: string, reason: 'kicked' | 'revoked') {
    const s = await this.stateOf(userId);
    if (s && s.serverId === serverId) await this.endSession(s, 'kicked', reason);
  }

  private async disconnectChannel(channelId: string) {
    for (const uid of await this.r.smembers(`voice:channel:${channelId}`)) {
      const s = await this.stateOf(uid);
      if (s) await this.endSession(s, 'kicked', 'revoked');
    }
  }

  private async disconnectServer(serverId: string, reason: 'revoked') {
    for (const channelId of await this.r.smembers('voice:channels')) {
      for (const uid of await this.r.smembers(`voice:channel:${channelId}`)) {
        const s = await this.stateOf(uid);
        if (s?.serverId === serverId) await this.endSession(s, 'kicked', reason);
      }
    }
  }

  /** Após mudança de cargos/overrides: revoga quem perdeu CONNECT e ajusta fontes publicáveis na SFU. */
  async reevaluateServer(serverId: string) {
    for (const channelId of await this.r.smembers('voice:channels')) {
      for (const uid of await this.r.smembers(`voice:channel:${channelId}`)) {
        const s = await this.stateOf(uid);
        if (!s || s.serverId !== serverId) continue;
        const perms = await this.perms.channel(s.channelId, uid).then(
          (a) => a.perms,
          () => 0,
        );
        if (!hasPermission(perms, Permission.CONNECT)) {
          await this.endSession(s, 'kicked', 'revoked');
          continue;
        }
        const sources = voiceSources(perms, {
          serverMuted: s.serverMute,
          afk: await this.isAfkChannel(serverId, s.channelId),
        });
        await this.rooms
          .updateParticipant(s.roomName, uid, {
            permission: permissionFor(sources),
          })
          .catch(() => undefined);
        // perdeu STREAM: a live nativa (ADR-0062) sai da sala (o token dela não muda de permissão)
        if (!sources.includes(TrackSource.SCREEN_SHARE))
          await this.rooms.removeParticipant(s.roomName, liveIdentity(uid)).catch(() => undefined);
      }
    }
  }

  /** Concilia estado lógico (Redis) com participantes reais da SFU. */
  async reconcile(): Promise<{ removed: number }> {
    let removed = 0;
    for (const channelId of await this.r.smembers('voice:channels')) {
      const uids = await this.r.smembers(`voice:channel:${channelId}`);
      const states = new Map<string, StoredState | null>();
      for (const uid of uids) states.set(uid, await this.stateOf(uid));
      const any = [...states.values()].find((x) => x?.channelId === channelId);
      const roomName = any?.roomName ?? this.roomNameFor(channelId);
      // SFU sem resposta não é "todo mundo saiu": encerrar aqui derrubaria a chamada de quem só perdeu o servidor
      const listed = await this.rooms.listParticipants(roomName).catch((err: unknown) => {
        if (isRoomNotFound(err)) return [];
        this.log.warn(`reconcile: SFU sem resposta para ${roomName}: ${String(err)}`);
        return null;
      });
      if (!listed) continue;
      const present = new Set(listed.map((p) => p.identity));
      for (const uid of uids) {
        // a conexão de voz é a que conta: a live nativa (`<userId>:live`) não confirma nem mantém a sessão
        const s = states.get(uid) ?? null;
        if (!s || s.channelId !== channelId) {
          await this.r.srem(`voice:channel:${channelId}`, uid);
          continue;
        }
        if (present.has(uid)) {
          if (!s.confirmed) await this.save({ ...s, confirmed: true });
          continue;
        }
        const age = Date.now() - new Date(s.connectAt ?? s.joinedAt).getTime();
        if (s.confirmed || age > CONNECT_GRACE_MS) {
          this.log.log(`voz: ${uid} fora da SFU em ${channelId} (${s.confirmed ? 'saiu sem aviso' : 'não conectou'})`);
          await this.endSession(s, 'timeout');
          removed++;
        }
      }
      // live nativa (ADR-0062) cujo dono não está mais nesta chamada (o endSession falhou ao tirá-la): sai da sala
      for (const identity of present) {
        const owner = liveOwner(identity);
        if (!owner) continue;
        if ((await this.stateOf(owner))?.channelId === channelId) continue;
        this.log.log(`voz: live de ${owner} em ${channelId} sem o dono na chamada; removida`);
        await this.rooms.removeParticipant(roomName, identity).catch(() => undefined);
      }
    }
    return { removed };
  }

  // ---------- Webhooks LiveKit (fonte confiável de estado de mídia) ----------
  async handleWebhook(rawBody: string, authHeader: string | undefined): Promise<void> {
    let ev: WebhookEvent;
    try {
      ev = await this.webhooks.receive(rawBody, authHeader);
    } catch {
      throw forbidden('assinatura de webhook inválida');
    }
    const roomName = ev.room?.name;
    const identity = ev.participant?.identity;
    if (!roomName) return;
    const channelId = await this.r.get(`voice:room:${roomName}`);
    if (!channelId) return;
    if (ev.event === 'room_finished') {
      for (const uid of await this.r.smembers(`voice:channel:${channelId}`)) {
        const s = await this.stateOf(uid);
        // quem está reconectando (novo /join, conexão ainda não vista) não sai junto com a sala antiga: o reconcile cuida
        if (s?.channelId === channelId && s.confirmed) await this.endSession(s, 'left');
      }
      return;
    }
    if (!identity) return;
    const owner = liveOwner(identity);
    if (owner) return this.handleLiveWebhook(ev, roomName, channelId, identity, owner);
    const s = await this.stateOf(identity);
    if (!s || s.channelId !== channelId) {
      // participante na SFU sem autorização lógica atual: remover
      if (ev.event === 'participant_joined') {
        this.log.log(`voz: ${identity} entrou na SFU (${roomName}) sem estar na chamada; removido`);
        await this.rooms.removeParticipant(roomName, identity).catch(() => undefined);
      }
      return;
    }
    switch (ev.event) {
      case 'participant_joined':
        await this.save({ ...s, confirmed: true, sid: ev.participant?.sid ?? null });
        break;
      case 'participant_left':
        // só a conexão atual encerra a sessão: numa reconexão, o aviso da conexão antiga chega depois de a nova entrar
        // (ou entre o /join e a entrada dela) e derrubava a nova. Saída real sem conexão confirmada: o reconcile pega.
        if (!s.sid || s.sid !== ev.participant?.sid) {
          this.log.log(
            `voz: saída ignorada de ${identity} em ${roomName} (conexão antiga ${ev.participant?.sid ?? '?'})`,
          );
          break;
        }
        await this.endSession(s, 'left');
        break;
      case 'track_published':
      case 'track_unpublished': {
        const on = ev.event === 'track_published';
        const source = ev.track?.source;
        if (source === TrackSource.CAMERA) s.video = on;
        else if (source === TrackSource.SCREEN_SHARE) {
          s.streaming = on;
          if (!on) {
            s.previewAt = null;
            await this.r.del(`voice:preview:${s.userId}`);
          }
        } else break;
        await this.save(s);
        this.realtime.emit(this.roomOf(s), 'voice:state:changed', this.publicState(s));
        break;
      }
      default:
        break;
    }
  }

  /**
   * Eventos da live nativa (`<owner>:live`, ADR-0062): valem para o estado do dono. A conexão da live não confirma nem
   * encerra a sessão de voz (isso é da conexão de voz); sair da live só desliga o "transmitindo".
   */
  private async handleLiveWebhook(
    ev: WebhookEvent,
    roomName: string,
    channelId: string,
    identity: string,
    owner: string,
  ): Promise<void> {
    const s = await this.stateOf(owner);
    if (!s || s.channelId !== channelId) {
      // live de quem não está nesta chamada: remover
      if (ev.event === 'participant_joined') {
        this.log.log(`voz: live ${identity} entrou na SFU (${roomName}) sem o dono na chamada; removida`);
        await this.rooms.removeParticipant(roomName, identity).catch(() => undefined);
      }
      return;
    }
    let on: boolean;
    if (ev.event === 'participant_left') {
      if (!s.streaming) return;
      on = false;
    } else if (ev.event === 'track_published' || ev.event === 'track_unpublished') {
      if (ev.track?.source !== TrackSource.SCREEN_SHARE) return;
      on = ev.event === 'track_published';
    } else return;
    if (!on) {
      // o `oc-live` reabriu (mesma identidade, conexão nova): o aviso atrasado da conexão antiga não desliga a live nova
      const cur = await this.rooms.getParticipant(roomName, identity).catch(() => null);
      if (cur && cur.sid !== ev.participant?.sid) {
        this.log.log(
          `voz: fim de live ignorado de ${identity} em ${roomName} (conexão antiga ${ev.participant?.sid ?? '?'})`,
        );
        return;
      }
    }
    s.streaming = on;
    if (!on) {
      s.previewAt = null;
      await this.r.del(`voice:preview:${s.userId}`);
    }
    await this.save(s);
    this.realtime.emit(this.roomOf(s), 'voice:state:changed', this.publicState(s));
  }
}
