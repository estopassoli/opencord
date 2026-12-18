import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** motor de voz falso: guarda as chamadas e expõe os avisos que a SFU mandaria */
const sfu = vi.hoisted(() => ({
  callbacks: null as null | Record<string, (...a: unknown[]) => void>,
  connects: [] as { selfMute: boolean; selfDeaf: boolean }[],
  room: null as null | { state: string },
}));
vi.mock('../src/voice/engine', () => ({
  VoiceEngine: class {
    room: { state: string } | null = null;
    constructor(cb: Record<string, (...a: unknown[]) => void>) {
      sfu.callbacks = cb;
    }
    async connect(_u: string, _t: string, o: { selfMute: boolean; selfDeaf: boolean }) {
      sfu.connects.push(o);
      this.room = sfu.room;
    }
    async disconnect() {}
    async setDeafen() {}
    async setSelfMute() {}
    async stopStream() {}
    setUserMuted() {}
    setScreenVolume() {}
    hasScene() {
      return false;
    }
  },
}));
vi.mock('../src/voice/remote-control', () => ({
  attachRemoteControl: () => undefined,
  detachRemoteControl: () => undefined,
  remoteControl: () => null,
}));
vi.mock('../src/lib/sounds', () => ({ playSound: () => undefined }));

import { ApiError } from '../src/lib/api';
import * as session from '../src/store/session';
import { useActivity } from '../src/store/activity';
import { useMusic } from '../src/store/music';
import { useVoice } from '../src/store/voice';

const calls: { method: string; path: string; body: unknown; at: number }[] = [];
let joinFails: () => Error | null = () => null;
const request = vi.fn(async (method: string, path: string, body?: unknown) => {
  calls.push({ method, path, body, at: Date.now() });
  if (!path.endsWith('/join')) return undefined;
  const err = joinFails();
  if (err) throw err;
  return { url: 'wss://sfu', token: 't', channelId: 'c1', canSpeak: true, canVideo: true, canStream: true };
});

const state = () => useVoice.getState();
const joins = () => calls.filter((c) => c.path.endsWith('/join'));
const drop = (reason = 'failed') => sfu.callbacks!.onDisconnected!(reason);
const run = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(session, 'api').mockReturnValue({ request } as never);
  useActivity.setState({ load: async () => undefined });
  useMusic.setState({ load: async () => undefined });
  calls.length = 0;
  sfu.connects.length = 0;
  sfu.room = null;
  joinFails = () => null;
});
afterEach(async () => {
  await state().leave();
  useVoice.setState({ selfMute: false, selfDeaf: false });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const offlineFor = (ms: number) => {
  const until = Date.now() + ms;
  joinFails = () => (Date.now() < until ? new TypeError('Failed to fetch') : null);
};

describe.each([
  ['canal de voz', () => state().join('c1', 's1'), '/voice/channels/c1/join'],
  ['chamada privada', () => state().joinConversation('c1'), '/voice/conversations/c1/join'],
])('reconexão em %s', (_name, enter, path) => {
  it('insiste durante 3 minutos fora do ar e volta mudo para o mesmo lugar', async () => {
    await enter();
    const { callId } = joins()[0]!.body as { callId: string };
    await state().toggleMute();
    offlineFor(180_000);
    calls.length = 0;
    drop();
    await run(170_000);
    expect(state().machine.status).toBe('reconnecting');
    await run(30_000);
    expect(state().machine).toMatchObject({ status: 'connected', channelId: 'c1' });
    expect(joins().every((c) => c.path === path)).toBe(true);
    expect(joins().at(-1)!.body).toEqual({ callId, resume: true });
    expect(sfu.connects.at(-1)).toMatchObject({ selfMute: true, selfDeaf: false });
    expect(calls.filter((c) => c.path === '/voice/state').at(-1)!.body).toEqual({ selfMute: true, selfDeaf: false });
  });
});

describe('quando não deve voltar', () => {
  it.each(['removed', 'replaced'])('%s pela SFU com a chamada estável', async (reason) => {
    await state().join('c1', 's1');
    calls.length = 0;
    drop(reason);
    await run(60_000);
    expect(joins()).toHaveLength(0);
    expect(state().machine.status).toBe('disconnected');
  });

  it('saiu durante a reconexão', async () => {
    await state().join('c1', 's1');
    offlineFor(600_000);
    drop();
    await run(20_000);
    await state().leave();
    calls.length = 0;
    await run(300_000);
    expect(joins()).toHaveLength(0);
    expect(state().machine.status).toBe('disconnected');
  });

  it.each([403, 404, 409])('a API recusa a volta (%s)', async (status) => {
    await state().join('c1', 's1');
    joinFails = () => new ApiError(status, 'recusado');
    calls.length = 0;
    drop();
    await run(60_000);
    expect(joins()).toHaveLength(1);
    expect(state().machine.status).toBe('disconnected');
    // recusada porque outro aparelho assumiu: não pode mandar "sair" e derrubar o outro
    expect(calls.some((c) => c.path === '/voice/leave')).toBe(false);
  });

  it('desiste depois da janela, com aviso', async () => {
    await state().join('c1', 's1');
    offlineFor(3_600_000);
    drop();
    await run(5 * 60_000);
    expect(state().machine.status).toBe('failed');
    expect(state().machine.error).toContain('Não foi possível reconectar');
  });
});

it('avisos repetidos de queda não abrem dois laços', async () => {
  await state().join('c1', 's1');
  offlineFor(30_000);
  calls.length = 0;
  drop();
  drop();
  drop('ended');
  await run(60_000);
  const times = joins().map((c) => c.at);
  expect(new Set(times).size).toBe(times.length);
  expect(state().machine.status).toBe('connected');
});

it('"removido" durante uma queda é conferido com a API, que decide', async () => {
  await state().join('c1', 's1');
  sfu.callbacks!.onConnectionLost!();
  calls.length = 0;
  drop('removed');
  await run(10_000);
  expect(joins()).toHaveLength(1);
  expect(state().machine.status).toBe('connected');
});
