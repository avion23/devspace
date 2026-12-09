import type { CodemodeSandbox, CodemodeWasmModule } from "@earendil-works/pi-codemode";

/** Cached `@earendil-works/pi-codemode` sandbox constructor and compiled QuickJS WASM module. */
export interface CachedCodemodeRuntime {
  CodemodeSandbox: typeof CodemodeSandbox;
  wasm: CodemodeWasmModule;
}

let cachedRuntime: Promise<CachedCodemodeRuntime> | undefined;

/**
 * Lazily imports `@earendil-works/pi-codemode` and compiles its QuickJS WASM module once,
 * sharing the cached promise across callers. Clears the cache on rejection so transient
 * failures are retryable.
 */
export function loadCachedCodemodeRuntime(): Promise<CachedCodemodeRuntime> {
  if (!cachedRuntime) {
    cachedRuntime = (async (): Promise<CachedCodemodeRuntime> => {
      try {
        const { CodemodeSandbox: Sandbox, loadQuickJSWasm } = await import("@earendil-works/pi-codemode");
        const wasm = await loadQuickJSWasm();

        return { CodemodeSandbox: Sandbox, wasm };
      } catch (error) {
        cachedRuntime = undefined;
        throw error;
      }
    })();
  }

  return cachedRuntime;
}
