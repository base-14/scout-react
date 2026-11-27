/**
 * Debug IDs pair a running JS bundle with its source map (TC39 source-map
 * "Debug ID" proposal). The Scout Metro serializer
 * (`@base-14/scout-react/metro`) gives every bundle a prelude that records
 * `new Error().stack` at load time under its debug ID in
 * `globalThis.__scoutDebugIds`. The stack's frames name the file the bundle
 * was loaded from — the APK asset, the iOS app bundle, or an OTA update in the
 * app's data directory — so an error's frames can be matched to the exact map,
 * whatever version or updater produced the bundle.
 */

export type DebugIdRegistry = Record<string, unknown>;

// Hermes bytecode: `at fn (address at FILE:1:9945)` / `at address at FILE:1:9945`.
const HERMES_FRAME = /address at (.+):\d+:\d+\)?\s*$/;
// V8/JSC: `at fn (FILE:12:34)` / `at FILE:12:34`.
const V8_FRAME = /^\s*at (?:.*? \()?(.+?):\d+:\d+\)?\s*$/;
// Safari/Firefox: `fn@FILE:12:34`.
const AT_SIGN_FRAME = /^[^@\s]*@(.+?):\d+:\d+\s*$/;

/** Files named by a stack's frames, in order, without duplicates. */
export function stackFiles(stack: string): string[] {
  const files: string[] = [];
  for (const line of stack.split('\n')) {
    const m = HERMES_FRAME.exec(line) ?? V8_FRAME.exec(line) ?? AT_SIGN_FRAME.exec(line);
    const file = m?.[1];
    if (file && !files.includes(file)) files.push(file);
  }
  return files;
}

/**
 * Maps each bundle file in `stack` to the debug ID its prelude registered.
 * Only files that appear in the stack are returned; `undefined` when there is
 * nothing to report (no registry, e.g. an app built without the Metro plugin).
 */
export function debugIdsForStack(
  stack: string | undefined,
  registry: DebugIdRegistry | undefined = (globalThis as { __scoutDebugIds?: DebugIdRegistry })
    .__scoutDebugIds,
): Record<string, string> | undefined {
  if (!stack || !registry || typeof registry !== 'object') return undefined;
  const byFile = new Map<string, string>();
  for (const [loadStack, id] of Object.entries(registry)) {
    if (typeof id !== 'string') continue;
    const file = stackFiles(loadStack)[0];
    if (file) byFile.set(file, id);
  }
  const out: Record<string, string> = {};
  for (const file of stackFiles(stack)) {
    const id = byFile.get(file);
    if (id) out[file] = id;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
