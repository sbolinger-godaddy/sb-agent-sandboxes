/**
 * The renderer's Content Security Policy. The built app loads only its own
 * bundled script and stylesheet and connects nowhere: everything goes
 * through the preload bridge. `pnpm dev` additionally needs the Vite dev
 * server's inline React-refresh preamble, injected styles and HMR socket.
 */
export function contentSecurityPolicy(devServerOrigin?: string): string {
  const dev = devServerOrigin !== undefined;
  return [
    "default-src 'none'",
    dev ? "script-src 'self' 'unsafe-inline'" : "script-src 'self'",
    dev ? "style-src 'self' 'unsafe-inline'" : "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    dev ? `connect-src 'self' ${devServerOrigin.replace(/^http/, "ws")}` : "connect-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "object-src 'none'",
  ].join("; ");
}
