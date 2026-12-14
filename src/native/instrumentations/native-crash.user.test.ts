import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Scout } from '../../core/scout';
import { ATTR } from '../../core/attributes';
import { SPAN } from '../../core/spans';
import { makeRecorder, memoryPlatform, type Recorder } from '../../test/recorder';
import { EXIT_SPAN_KEY, installNativeCrashReader } from './native-crash';

type Report = Record<string, unknown>;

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

function fakeCrashModule(reports: Report[]) {
  const pending = [...reports];
  return {
    getPendingCrashes: vi.fn(async () => [...pending]),
    clearPendingCrashes: vi.fn(async () => {
      pending.length = 0;
    }),
    isInstalled: async () => true,
  };
}

function nativeCrash(extra: Report = {}): Report {
  return {
    'crash.type': 'SIGSEGV',
    'crash.reason': 'segfault',
    'crash.stack_trace': '#00 pc 0000',
    'crash.previous_session_id': 'crashed-session',
    'crash.session_started_at': '2026-12-01T10:00:00.000Z',
    ...extra,
  };
}

const userContext = (attrs: Record<string, unknown>) => ({
  'crash.user_context': JSON.stringify(attrs),
});

describe('crash replayed under the user who crashed', () => {
  let rec: Recorder;
  beforeEach(() => {
    rec = makeRecorder();
  });
  const crashSpan = () => {
    const spans = rec.spans().filter((x) => x.name === SPAN.NATIVE_CRASH);
    expect(spans).toHaveLength(1);
    return spans[0]!.attributes;
  };

  it('credits the crash to the user saved with it, not the one logged in now', async () => {
    const s = await makeScout();
    s.setUser('trainer-now', { name: 'Now' });
    const report = nativeCrash(
      userContext({
        'user.id': 'trainer-crashed',
        'user.name': 'Crashed',
        'user.anonymous_id': 'anon-crashed',
      }),
    );
    await installNativeCrashReader(s, fakeCrashModule([report]));
    const attrs = crashSpan();
    expect(attrs[ATTR.USER_ID]).toBe('trainer-crashed');
    expect(attrs['user.name']).toBe('Crashed');
    expect(attrs[ATTR.USER_ANONYMOUS_ID]).toBe('anon-crashed');
    expect(attrs[ATTR.SESSION_ID]).toBe('crashed-session');
  });

  it('drops current user fields the crashed user did not have', async () => {
    const s = await makeScout();
    s.setUser('trainer-now', { email: 'now@example.com' });
    const report = nativeCrash(userContext({ 'user.id': 'trainer-crashed' }));
    await installNativeCrashReader(s, fakeCrashModule([report]));
    const attrs = crashSpan();
    expect(attrs[ATTR.USER_ID]).toBe('trainer-crashed');
    expect(attrs['user.email']).toBeUndefined();
    expect(attrs[ATTR.USER_ANONYMOUS_ID]).toBeUndefined();
  });

  it('a crash while nobody was logged in has no user, even if someone is now', async () => {
    const s = await makeScout();
    s.setUser('trainer-now');
    const report = nativeCrash(userContext({ 'user.anonymous_id': 'anon-crashed' }));
    await installNativeCrashReader(s, fakeCrashModule([report]));
    const attrs = crashSpan();
    expect(attrs[ATTR.USER_ID]).toBeUndefined();
    expect(attrs[ATTR.USER_ANONYMOUS_ID]).toBe('anon-crashed');
  });

  it('keeps the current user for a report from an SDK that saved none', async () => {
    const s = await makeScout();
    s.setUser('trainer-now', { name: 'Now' });
    await installNativeCrashReader(s, fakeCrashModule([nativeCrash()]));
    const attrs = crashSpan();
    expect(attrs[ATTR.USER_ID]).toBe('trainer-now');
    expect(attrs['user.name']).toBe('Now');
    expect(attrs[ATTR.USER_ANONYMOUS_ID]).toBe(s.anonymousId);
  });

  it('keeps the current user when the saved user cannot be read', async () => {
    for (const bad of ['{not json', '[]', '"trainer"', 'null']) {
      rec = makeRecorder();
      const s = await makeScout();
      s.setUser('trainer-now');
      const report = nativeCrash({ 'crash.user_context': bad });
      await installNativeCrashReader(s, fakeCrashModule([report]));
      expect(crashSpan()[ATTR.USER_ID]).toBe('trainer-now');
    }
  });

  it('takes only user.* values of a plain type from the saved user', async () => {
    const s = await makeScout();
    const report = nativeCrash(
      userContext({
        'user.id': 'trainer-crashed',
        'user.level': 7,
        'user.pro': true,
        'user.nested': { a: 1 },
        'session.id': 'forged',
        name: 'unprefixed',
      }),
    );
    await installNativeCrashReader(s, fakeCrashModule([report]));
    const attrs = crashSpan();
    expect(attrs[ATTR.USER_ID]).toBe('trainer-crashed');
    expect(attrs['user.level']).toBe(7);
    expect(attrs['user.pro']).toBe(true);
    expect(attrs['user.nested']).toBeUndefined();
    expect(attrs[ATTR.SESSION_ID]).toBe('crashed-session');
    expect(attrs['name']).toBeUndefined();
  });

  it('does not export the saved user as a crash attribute', async () => {
    const s = await makeScout();
    const report = nativeCrash(userContext({ 'user.id': 'trainer-crashed' }));
    await installNativeCrashReader(s, fakeCrashModule([report]));
    expect(crashSpan()['crash.user_context']).toBeUndefined();
  });

  it('applies to app_exit spans too', async () => {
    const s = await makeScout();
    s.setUser('trainer-now');
    const report: Report = {
      ...nativeCrash(userContext({ 'user.id': 'trainer-crashed' })),
      'crash.type': 'low_memory',
      [EXIT_SPAN_KEY]: SPAN.APP_EXIT,
    };
    await installNativeCrashReader(s, fakeCrashModule([report]));
    const exits = rec.spans().filter((x) => x.name === SPAN.APP_EXIT);
    expect(exits).toHaveLength(1);
    expect(exits[0]!.attributes[ATTR.USER_ID]).toBe('trainer-crashed');
    expect(exits[0]!.attributes['exit.user_context']).toBeUndefined();
  });
});
