import { lazy, type ComponentType, type LazyExoticComponent } from "react";

/**
 * A tab opened before a deployment still asks for the old build's page files. Those files are gone, so the import
 * fails ("Failed to fetch dynamically imported module", or the HTML fallback answering a .js request). Reloading once
 * loads the current build. Only the page shell reloads: browser storage (Case Workspace files and reports) is untouched.
 * A second failure soon after a reload is shown by the error boundary instead of reloading in a loop.
 */
export const CHUNK_RELOAD_KEY = "cyfsa:chunk-reload-at";
const RELOAD_WINDOW_MS = 60_000;
const CHUNK_ERROR = /dynamically imported module|Importing a module script failed|error loading dynamically imported module|Failed to load module script|ChunkLoadError|Loading chunk [\w-]+ failed/i;

export const isChunkLoadError = (error: unknown): boolean =>
  CHUNK_ERROR.test(error instanceof Error ? `${error.name} ${error.message}` : String(error ?? ""));

export function reloadOnceForNewBuild(now = Date.now(), storage: Pick<Storage, "getItem" | "setItem"> = sessionStorage, reload = () => window.location.reload()): boolean {
  let last = 0;
  try { last = Number(storage.getItem(CHUNK_RELOAD_KEY) || 0); } catch { return false; }
  if (now - last < RELOAD_WINDOW_MS) return false;
  try { storage.setItem(CHUNK_RELOAD_KEY, String(now)); } catch { return false; }
  reload();
  return true;
}

export function lazyWithReload<T extends ComponentType<any>>(load: () => Promise<{ default: T }>): LazyExoticComponent<T> {
  return lazy(() => load().catch((error: unknown) => {
    if (isChunkLoadError(error) && reloadOnceForNewBuild()) return new Promise<never>(() => undefined);
    throw error;
  }));
}
