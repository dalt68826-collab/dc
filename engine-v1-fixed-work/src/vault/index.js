// Public entry point. The default export is the class itself, matching
// epoxy-transport and libcurl-transport so a dynamic import is a drop-in:
//
//   const { default: VaultClient } = await import("/vault/index.mjs");
//   const transport = new VaultClient({ wisp: wispUrl });
//   const controller = new Controller({ serviceworker, transport });

export { VaultClient as default, VaultClient } from "./client.js";
export { TransportClient } from "./base.js";
export { Scheduler, priorityForType } from "./scheduler.js";
export { Pool, Connection } from "./pool.js";
export * from "./constants.js";
export * as codec from "./codec.js";
