import { UserDiscordTransport } from "./user/index.mjs";
export { HttpError, splitMessage } from "./user/api.mjs";

// Transport boundary: currently user-account mode; Official Bot transport can plug in here later.
export function createTransport(cfg) {
  if (cfg.transportMode === "user") {
    return new UserDiscordTransport(cfg);
  }
  throw new Error(`Unsupported transport mode: ${cfg.transportMode}`);
}
