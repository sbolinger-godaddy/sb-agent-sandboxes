import type { SbBridge } from "../../shared/ipc.js";

declare global {
  interface Window {
    readonly sb: SbBridge;
  }
}
