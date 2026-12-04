/**
 * The ID of the over-the-air (OTA) JS update the app is running, as the app
 * passes it in (`otaId` / `Scout.setOtaId`). Scout matches a JS error from an
 * OTA update to the source map uploaded under the same ID; errors from the
 * bundle shipped in the store build keep matching by app version and build.
 *
 * The SDK does not read any OTA library itself: each one exposes the running
 * update differently (and the obvious call is sometimes the wrong one), so the
 * app passes the value and the docs show the line per library.
 */

/**
 * Longest ID kept. scout-api stores it in `artifact_metadata.debug_id`
 * (varchar(100)), so a longer one could never have a map to match.
 */
export const OTA_ID_MAX_LENGTH = 100;

// HotUpdater reports the all-zero UUID in debug builds (no update running).
const NIL_UUID = /^(?:0{8}-0{4}-0{4}-0{4}-0{12}|0{32})$/;

/**
 * The ID to report, or undefined for "no OTA update running". Non-strings,
 * blanks, the all-zero UUID and over-long values are all "none": a wrong ID is
 * worse than none, because none still says the frames came from an update.
 */
export function normalizeOtaId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const id = value.trim();
  if (!id || id.length > OTA_ID_MAX_LENGTH || NIL_UUID.test(id)) return undefined;
  return id;
}

/**
 * A `setOtaId` call made before `initialize()` built the core, applied to it
 * once it exists: a held ID wins over `config.otaId`, but a held "no update"
 * doesn't erase it. An async OTA library can answer before `initialize()` runs,
 * and a clear there is far more likely an early answer than a deliberate
 * override.
 */
export class HeldOtaId {
  private held: { value: unknown } | undefined;
  hold(value: unknown): void {
    this.held = { value };
  }
  /** Applies a held ID to `core`, then forgets it. */
  applyTo(core: { setOtaId(id: string | undefined): void }): void {
    const id = this.held ? normalizeOtaId(this.held.value) : undefined;
    this.held = undefined;
    if (id) core.setOtaId(id);
  }
  clear(): void {
    this.held = undefined;
  }
}
