/** Metro's config object (kept loose so the SDK doesn't depend on Metro's types). */
type MetroConfig = { serializer?: { customSerializer?: unknown; [key: string]: unknown }; [key: string]: unknown };

/**
 * Returns `config` with its serializer wrapped so every release bundle gets a
 * debug ID (TC39 source-map Debug ID): a prelude that registers it at runtime,
 * `//# debugId=` in the code, and `debugId` in the source map.
 */
export declare function withScoutConfig<T extends MetroConfig>(config: T): T;
/** The serializer behind `withScoutConfig`, wrapping `inner` (null for Metro's default). */
export declare function createScoutSerializer(inner: unknown): (...args: unknown[]) => Promise<{ code: string; map: string }>;
/** UUID v4-shaped debug ID derived from a bundle's code. */
export declare function debugIdFor(code: string): string;
export declare const DEBUG_ID_PLACEHOLDER: string;
export declare const DEBUG_ID_MODULE_PATH: string;
