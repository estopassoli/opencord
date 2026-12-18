/** Volta automática depois de queda: a API aceita quem caiu e recusa quem saiu, foi removido ou trocou de aparelho. */
import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { VoiceJoinResponse } from '@opencord/contracts';
import { RoomServiceClient } from 'livekit-server-sdk';
import type { Socket } from 'socket.io-client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceService } from '../src/voice/voice.service.js';
import { TEST_ENV } from './env.js';
import { bootstrapOwner, connectSocket, Http, noEvent, prisma, register, resetDb, startApp } from './helpers.js';

let app: NestFastifyApplication;
let http: Http;
const sockets: Socket[] = [];

beforeAll(async () => {
  app = await startApp();
  http = new Http(app);
});
afterAll(async () => app.close());
beforeEach(resetDb);
afterEach(() => {
  vi.restoreAllMocks();
  for (const s of sockets.splice(0)) s.disconnect();
});

async function setup() {
  const b = await bootstrapOwner(http);
  const alice = await register(http);
  const voice = await prisma.channel.findFirstOrThrow({ where: { serverId: b.serverId, kind: 'voice' } });
  return { ...b, alice, path: `/voice/channels/${voice.id}/join`, svc: app.get(VoiceService) };
}
const join = (token: string, path: string, body?: { callId: string; resume?: boolean }) =>
  http.req<VoiceJoinResponse>('POST', path, { token, body });

/** a queda como o servidor a vê: ninguém na SFU depois da carência */
async function timeOut(svc: VoiceService, userId: string) {
  const key = `voice:user:${userId}`;
  const raw = JSON.parse((await svc['redis'].client.get(key)) as string) as { joinedAt: string; connectAt: string };
  raw.joinedAt = raw.connectAt = new Date(Date.now() - 60_000).toISOString();
  await svc['redis'].client.set(key, JSON.stringify(raw));
  await svc.reconcile();
  expect(await svc.stateOf(userId)).toBeNull();
}

describe('volta automática depois de queda', () => {
  it('quem caiu volta, mesmo depois de o servidor ter encerrado a sessão', async () => {
    const { alice, path, svc } = await setup();
    const callId = randomUUID();
    expect((await join(alice.token, path, { callId })).status).toBe(201);
    await timeOut(svc, alice.id);
    expect((await join(alice.token, path, { callId, resume: true })).status).toBe(201);
    expect(await svc.stateOf(alice.id)).not.toBeNull();
  });

  it('quem saiu não volta sozinho, mas entra de novo se quiser', async () => {
    const { alice, path } = await setup();
    const callId = randomUUID();
    await join(alice.token, path, { callId });
    await http.req('POST', '/voice/leave', { token: alice.token });
    expect((await join(alice.token, path, { callId, resume: true })).status).toBe(409);
    expect((await join(alice.token, path, { callId: randomUUID() })).status).toBe(201);
  });

  it('entrou por outro aparelho: o antigo é recusado e o novo continua', async () => {
    const { alice, path, svc } = await setup();
    const first = randomUUID();
    const second = randomUUID();
    await join(alice.token, path, { callId: first });
    await join(alice.token, path, { callId: second });
    expect((await join(alice.token, path, { callId: first, resume: true })).status).toBe(409);
    expect((await join(alice.token, path, { callId: second, resume: true })).status).toBe(201);
    // app antigo (sem corpo) continua entrando e também toma a chamada
    expect((await join(alice.token, path)).status).toBe(201);
    expect((await join(alice.token, path, { callId: second, resume: true })).status).toBe(409);
    expect(await svc.stateOf(alice.id)).not.toBeNull();
  });

  it('removido do servidor não volta', async () => {
    const { alice, owner, serverId, path } = await setup();
    const callId = randomUUID();
    await join(alice.token, path, { callId });
    await http.req('DELETE', `/servers/${serverId}/members/${alice.id}`, { token: owner.token });
    expect([403, 404, 409]).toContain((await join(alice.token, path, { callId, resume: true })).status);
  });

  it('chamada privada: volta sem tocar de novo para os outros', async () => {
    await bootstrapOwner(http);
    const ana = await register(http);
    const bruno = await register(http);
    const conv = await http.req<{ id: string }>('POST', '/conversations', {
      token: ana.token,
      body: { userIds: [bruno.id] },
    });
    const path = `/voice/conversations/${conv.body.id}/join`;
    const callId = randomUUID();
    await join(ana.token, path, { callId });
    await timeOut(app.get(VoiceService), ana.id);
    const sb = await connectSocket(bruno.token);
    sockets.push(sb);
    const quiet = noEvent(sb, 'notification:created');
    expect((await join(ana.token, path, { callId, resume: true })).status).toBe(201);
    await quiet;
  });

  it('servidor de voz sem responder não encerra a chamada de ninguém', async () => {
    const { alice, path, svc } = await setup();
    await join(alice.token, path, { callId: randomUUID() });
    const key = `voice:user:${alice.id}`;
    const raw = JSON.parse((await svc['redis'].client.get(key)) as string) as Record<string, unknown>;
    await svc['redis'].client.set(key, JSON.stringify({ ...raw, confirmed: true }));
    const spy = vi.spyOn(svc['rooms'], 'listParticipants').mockRejectedValue(new Error('connect ECONNREFUSED'));
    await svc.reconcile();
    expect(await svc.stateOf(alice.id)).not.toBeNull();
    spy.mockRestore();
    // respondendo de novo, sem a pessoa na sala: aí sim é saída
    await svc.reconcile();
    expect(await svc.stateOf(alice.id)).toBeNull();
  });

  it('sala inexistente na SFU não é tratada como servidor fora do ar', async () => {
    const lk = new RoomServiceClient(TEST_ENV.LIVEKIT_API_URL, TEST_ENV.LIVEKIT_API_KEY, TEST_ENV.LIVEKIT_API_SECRET);
    const result = await lk.listParticipants('sala_que_nao_existe').then(
      (l) => ({ list: l.length }),
      (e: { code?: string; status?: number }) => ({ code: e.code, status: e.status }),
    );
    expect('list' in result || result.code === 'not_found' || result.status === 404).toBe(true);
  });
});
