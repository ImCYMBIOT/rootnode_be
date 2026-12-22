const { EventEmitter } = require("events");
const crypto = require("crypto");
const WebSocket = require("ws");

const CLOSE_REJECTED = 4000;
// The relay pings every 20s. Silence for longer means the connection is dead.
const SILENCE_MS = 50_000;

// The host's link to the relay. It reconnects by itself and sends a fresh
// snapshot each time, so anything sent while offline can simply be dropped.
//
// Events: started(link), viewers(n), resync(path), offline(), rejected(reason)
class Connection extends EventEmitter {
  constructor({ relayUrl, token, snapshot }) {
    super();
    this.relayUrl = new URL(relayUrl);
    this.token = token;
    this.snapshot = snapshot;
    this.key = crypto.randomBytes(32).toString("base64url");
    this.retryMs = 500;
    this.stopped = false;
    this.connect();
  }

  connect() {
    const url = new URL("/host", this.relayUrl);
    url.protocol = this.relayUrl.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url, { handshakeTimeout: 10_000 });
    this.ws = ws;
    const alive = () => {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = setTimeout(() => ws.terminate(), SILENCE_MS);
    };

    ws.on("open", () => {
      alive();
      this.send({ t: "start", key: this.key, token: this.token, ...this.snapshot() });
    });
    ws.on("ping", alive);
    ws.on("message", (data) => {
      const message = JSON.parse(data);
      if (message.t === "started") {
        this.retryMs = 500;
        this.emit("started", new URL(`/s/${message.id}`, this.relayUrl).href);
      } else if (message.t === "viewers") {
        this.emit("viewers", message.n);
      } else if (message.t === "resync") {
        this.emit("resync", message.path);
      }
    });
    ws.on("error", () => {}); // "close" always follows
    ws.on("close", (code, reason) => {
      clearTimeout(this.silenceTimer);
      if (this.stopped) return;
      if (code === CLOSE_REJECTED) {
        this.stopped = true;
        this.emit("rejected", reason.toString());
        return;
      }
      this.emit("offline");
      this.retryTimer = setTimeout(() => this.connect(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, 10_000);
    });
  }

  send(message) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    if (this.ws.readyState === WebSocket.OPEN) {
      this.send({ t: "end" });
      this.ws.close();
    } else {
      this.ws.terminate();
    }
  }
}

module.exports = { Connection };
