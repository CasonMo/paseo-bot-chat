import { setDefaultResultOrder } from "node:dns";
import { setDefaultAutoSelectFamily } from "node:net";

/**
 * The plugin server runs inside Paseo's Electron Node runtime, where `fetch`
 * stalls on the unreachable IPv6 address of api.telegram.org (ETIMEDOUT).
 * Prefer IPv4 and let DNS order win over family auto-selection so Telegram's
 * long polling, sends and replies work. Called once, before channels start.
 */
export function configureOutboundNetwork(): void {
  setDefaultResultOrder("ipv4first");
  setDefaultAutoSelectFamily(false);
}
