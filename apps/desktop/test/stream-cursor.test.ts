import { describe, expect, it, vi } from 'vitest';

const stream = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => ({ audioPublished: false })));
vi.mock('../src/voice/engine', () => ({
  VoiceEngine: class {
    room = null;
    startStream = stream;
    async connect() {}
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

import * as session from '../src/store/session';
import { useActivity } from '../src/store/activity';
import { useGames } from '../src/store/games';
import { useMusic } from '../src/store/music';
import { useVoice } from '../src/store/voice';

describe('cursor na transmissão', () => {
  it('não é escondido por causa de um jogo detectado', async () => {
    vi.spyOn(session, 'api').mockReturnValue({
      request: async () => ({ url: 'wss://sfu', token: 't', channelId: 'c1', canSpeak: true, canStream: true }),
    } as never);
    useActivity.setState({ load: async () => undefined });
    useMusic.setState({ load: async () => undefined });
    useGames.setState({ mine: { name: 'Path of Exile 2', steamAppId: 2694490, startedAt: 0 } });
    await useVoice.getState().join('c1', 's1');
    await useVoice.getState().startStream('screen:1', false, '1080p60');
    expect(stream).toHaveBeenCalledTimes(1);
    // o 7º parâmetro pedia para esconder o cursor; o motor agora sempre manda o cursor
    expect(stream.mock.calls[0]).toHaveLength(6);
    await useVoice.getState().leave();
  });
});
