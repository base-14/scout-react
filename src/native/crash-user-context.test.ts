import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Scout } from '../core/scout';
import { ATTR } from '../core/attributes';
import { makeRecorder, memoryPlatform } from '../test/recorder';
import { installCrashUserContext } from './crash-user-context';

async function makeScout() {
  const s = new Scout(
    {
      serviceName: 'test-svc',
      endpoint: 'http://localhost:4318',
      secure: false,
      sessionSampleRate: 100,
    } as never,
    memoryPlatform(),
  );
  await s.bootstrap();
  return s;
}

const pushed = (fn: ReturnType<typeof vi.fn>) =>
  fn.mock.calls.map((c) => JSON.parse(c[0] as string) as Record<string, unknown>);

describe('installCrashUserContext', () => {
  beforeEach(() => {
    makeRecorder();
  });

  it('pushes the current user to the native crash writers at once', async () => {
    const s = await makeScout();
    s.setUser('trainer-1', { name: 'Ash' });
    const setUserContext = vi.fn(async () => {});
    installCrashUserContext(s, { setUserContext });
    expect(pushed(setUserContext)).toEqual([
      {
        [ATTR.USER_ID]: 'trainer-1',
        'user.name': 'Ash',
        [ATTR.USER_ANONYMOUS_ID]: s.anonymousId,
      },
    ]);
  });

  it('pushes again on every setUser and clearUser', async () => {
    const s = await makeScout();
    const setUserContext = vi.fn(async () => {});
    installCrashUserContext(s, { setUserContext });
    s.setUser('trainer-1');
    s.clearUser();
    expect(pushed(setUserContext).map((u) => u[ATTR.USER_ID])).toEqual([
      undefined,
      'trainer-1',
      undefined,
    ]);
    // No user is still a user context: the crash is credited to nobody.
    expect(pushed(setUserContext)[2]).toEqual({
      [ATTR.USER_ANONYMOUS_ID]: s.anonymousId,
    });
  });

  it('stops pushing once disposed', async () => {
    const s = await makeScout();
    const setUserContext = vi.fn(async () => {});
    const dispose = installCrashUserContext(s, { setUserContext });
    dispose();
    s.setUser('trainer-1');
    expect(setUserContext).toHaveBeenCalledTimes(1);
  });

  it('does nothing with a native module that predates setUserContext', async () => {
    const s = await makeScout();
    const dispose = installCrashUserContext(s, {});
    expect(() => s.setUser('trainer-1')).not.toThrow();
    dispose();
    installCrashUserContext(s, null)();
  });

  it('a failing native call does not break setUser', async () => {
    const s = await makeScout();
    installCrashUserContext(s, {
      setUserContext: () => {
        throw new Error('bridge gone');
      },
    });
    expect(() => s.setUser('trainer-1')).not.toThrow();
    const rejecting = vi.fn(() => Promise.reject(new Error('rejected')));
    installCrashUserContext(s, { setUserContext: rejecting });
    s.setUser('trainer-2');
    await Promise.resolve();
    expect(rejecting).toHaveBeenCalledTimes(2);
  });
});
