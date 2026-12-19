// Base class matching the transport contract both upstream transports expose.
//
// `connect()` is polymorphic on purpose. proxy-transports (Scramjet 2.x) calls
// it as connect(url, protocols, headers, onopen, onmessage, onclose, onerror)
// while bare-mux era code inserts an origin as the second argument. VaultClient
// accepts both so a build on either generation can swap it in unchanged.
//
// The bare-mux transport interface (init, ready, connect, request, meta) is
// what bare-mux's SharedWorker instantiates. proxy-transports dropped meta and
// added nothing, so implementing the superset satisfies both.

export class TransportClient {
  constructor(options = {}) {
    this.options = options;
    this.ready = false;
    this.state = {};
  }

  async init() {
    await this.readyPromise;
    this.ready = true;
  }

  meta() {
    return {
      name: "vault",
      version: "1.0.0",
      protocol: "vault.v1",
      supports: ["http", "websocket", "flow-control", "priority", "cfshield"],
    };
  }

  setState(state) {
    this.state = { ...this.state, ...state };
  }

  getState() {
    return { ...this.state };
  }

  /** Normalise the two connect() call shapes into one argument object. */
  normaliseConnect(args) {
    const list = [...args];
    const url = new URL(String(list.shift()));
    let origin = url.origin;
    if (typeof list[0] === "string") origin = list.shift();
    const protocols = list.shift() ?? [];
    const requestHeaders = list.shift() ?? {};
    const handlers = {
      onopen: list.shift() ?? (() => {}),
      onmessage: list.shift() ?? (() => {}),
      onclose: list.shift() ?? (() => {}),
      onerror: list.shift() ?? (() => {}),
    };
    return { url, origin, protocols, requestHeaders, handlers };
  }

  async connect() {
    throw new Error("vault: connect() not implemented");
  }

  async request() {
    throw new Error("vault: request() not implemented");
  }
}

export default TransportClient;
