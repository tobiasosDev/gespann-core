import { after, before } from "node:test";
import { createServer, type ViteDevServer } from "vite";

export const settle = () => new Promise<void>((r) => setImmediate(r));
/** The text a reader sees, without tags. */
export const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

/** Starts a single Vite SSR server for the current test file and closes it after. */
export function useWebModules(init?: (load: (path: string) => Promise<Record<string, any>>) => Promise<void>) {
  let vite: ViteDevServer;
  const load = (path: string): Promise<Record<string, any>> => vite.ssrLoadModule(path);
  before(async () => {
    vite = await createServer({
      configFile: false,
      root: "web",
      logLevel: "silent",
      appType: "custom",
      server: { middlewareMode: true, hmr: false, watch: null },
      optimizeDeps: { noDiscovery: true, include: [] },
    });
    await init?.(load);
  });
  after(() => vite?.close());
  return load;
}
