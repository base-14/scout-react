import type { Scout } from '../core/scout';

/** The part of the native ScoutCrash module this uses; absent before 0.1.28. */
export interface CrashUserContextSink {
  setUserContext?: (json: string) => Promise<void> | void;
}

/**
 * Keeps the native crash writers holding the current user (`user.*`
 * attributes, as JSON), so a crash they write carries the user it happened
 * under. Pushed at once and after every `setUser` / `clearUser`. A native
 * module without `setUserContext` writes reports without a user, which are
 * sent under the user current at that time, as before. Returns a disposer.
 */
export function installCrashUserContext(
  core: Scout,
  module: CrashUserContextSink | null,
): () => void {
  const sink = module?.setUserContext;
  if (typeof sink !== 'function') return () => {};
  const push = () => {
    try {
      void Promise.resolve(sink.call(module, JSON.stringify(core.userContext()))).catch(
        () => {},
      );
    } catch {}
  };
  push();
  core.setUserListener(push);
  return () => core.setUserListener(null);
}
