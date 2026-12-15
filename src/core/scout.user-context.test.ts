import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Scout } from './scout';
import { ATTR } from './attributes';
import { makeRecorder, memoryPlatform } from '../test/recorder';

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

const userPart = (attrs: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(attrs).filter(([k]) => k.startsWith('user.')));

describe('Scout.userContext', () => {
  beforeEach(() => {
    makeRecorder();
  });

  it('is the user.* part of commonAttributes', async () => {
    const s = await makeScout();
    s.setUser('trainer-1', { name: 'Ash', 'user.email': 'ash@example.com', level: 7 });
    expect(s.userContext()).toEqual({
      [ATTR.USER_ID]: 'trainer-1',
      'user.name': 'Ash',
      'user.email': 'ash@example.com',
      'user.level': 7,
      [ATTR.USER_ANONYMOUS_ID]: s.anonymousId,
    });
    expect(s.userContext()).toEqual(userPart(s.commonAttributes()));
  });

  it('has only the anonymous id when no user is set', async () => {
    const s = await makeScout();
    expect(s.userContext()).toEqual({ [ATTR.USER_ANONYMOUS_ID]: s.anonymousId });
    expect(s.userContext()).toEqual(userPart(s.commonAttributes()));
  });
});

describe('Scout.setUserListener', () => {
  beforeEach(() => {
    makeRecorder();
  });

  it('is called after setUser and clearUser, with the new user in place', async () => {
    const s = await makeScout();
    const seen: Array<unknown> = [];
    s.setUserListener(() => seen.push(s.userContext()[ATTR.USER_ID]));
    s.setUser('trainer-1');
    s.setUser('trainer-2', { name: 'Misty' });
    s.clearUser();
    expect(seen).toEqual(['trainer-1', 'trainer-2', undefined]);
  });

  it('is replaced by a later listener and removed by null', async () => {
    const s = await makeScout();
    const first = vi.fn();
    const second = vi.fn();
    s.setUserListener(first);
    s.setUserListener(second);
    s.setUser('trainer-1');
    s.setUserListener(null);
    s.setUser('trainer-2');
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('a throwing listener does not break setUser', async () => {
    const s = await makeScout();
    s.setUserListener(() => {
      throw new Error('boom');
    });
    expect(() => s.setUser('trainer-1')).not.toThrow();
    expect(s.userId).toBe('trainer-1');
  });
});
