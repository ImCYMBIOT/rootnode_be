const http = require("http");
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const compression = require("compression");
const { WebSocketServer } = require("ws");
const { Session, ProtocolError } = require("./session");

const MAX_SESSIONS = 1000;
// Close codes. The host does not reconnect after CLOSE_REJECTED.
const CLOSE_REJECTED = 4000;
const CLOSE_NOT_LIVE = 4004;

const sha256 = (value) => crypto.createHash("sha256").update(value).digest();

// The public id is a hash of the host's secret key. Knowing a viewer link does
// not let anyone broadcast, and a stream keeps its link if the relay restarts.
const sessionId = (key) => sha256(key).toString("base64url").slice(0, 22);

function createRelay({ token = "", hostGraceMs = 120_000, heartbeatMs = 20_000 } = {}) {
  const sessions = new Map();

  const app = express();
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    res.set({
      "Content-Security-Policy":
        "default-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; " +
        "img-src 'self' data:; worker-src 'self' blob:; connect-src 'self' ws: wss:; frame-ancestors 'none'",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    });
    next();
  });
  app.use(compression());
  const monacoDir = path.join(path.dirname(require.resolve("monaco-editor/package.json")), "min/vs");
  app.use("/vs", express.static(monacoDir, { maxAge: "7d" }));
  const publicDir = path.join(__dirname, "public");
  app.use(express.static(publicDir, { index: false }));
  app.get("/s/:id", (req, res) => res.sendFile("index.html", { root: publicDir }));
  app.get("/", (req, res) => res.type("text").send("RootNode Live relay is running.\n"));

  const server = http.createServer(app);
  const hostServer = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  const viewerServer = new WebSocketServer({ noServer: true, maxPayload: 1024 });

  server.on("upgrade", (req, socket, head) => {
    const url = URL.parse(req.url, "http://relay");
    if (url?.pathname === "/host") {
      hostServer.handleUpgrade(req, socket, head, onHost);
    } else if (url?.pathname === "/watch") {
      viewerServer.handleUpgrade(req, socket, head, (ws) => onViewer(ws, url.searchParams.get("id")));
    } else {
      socket.destroy();
    }
  });

  function endSession(session) {
    clearTimeout(session.graceTimer);
    if (sessions.get(session.id) === session) sessions.delete(session.id);
    session.broadcast({ t: "ended" });
    for (const viewer of session.viewers) viewer.close(1000);
  }

  function startSession(ws, message) {
    if (token && !crypto.timingSafeEqual(sha256(String(message.token)), sha256(token))) {
      throw new ProtocolError("The relay token is missing or wrong");
    }
    if (typeof message.key !== "string" || message.key.length < 32) {
      throw new ProtocolError("Invalid stream key");
    }
    const id = sessionId(message.key);
    let session = sessions.get(id);
    if (!session) {
      if (sessions.size >= MAX_SESSIONS) throw new ProtocolError("The relay is full");
      session = new Session(id);
    }
    // The previous connection may be half-open, so the newest one wins.
    const previous = session.host;
    session.attachHost(ws, message);
    sessions.set(id, session);
    clearTimeout(session.graceTimer);
    previous?.terminate();
    return session;
  }

  function onHost(ws) {
    let session = null;
    trackLiveness(ws);
    ws.on("message", (data) => {
      if (session && session.host !== ws) return; // replaced by a newer connection
      try {
        const message = parse(data);
        if (!session) {
          if (message.t !== "start") throw new ProtocolError("Expected start");
          session = startSession(ws, message);
        } else if (message.t === "end") {
          endSession(session);
          session = null;
          ws.close(1000);
        } else {
          session.handleHostMessage(message);
        }
      } catch (error) {
        if (!(error instanceof ProtocolError)) throw error;
        ws.close(CLOSE_REJECTED, error.message);
      }
    });
    ws.on("close", () => {
      if (session?.host !== ws || sessions.get(session.id) !== session) return;
      session.detachHost();
      session.graceTimer = setTimeout(endSession, hostGraceMs, session);
    });
  }

  function onViewer(ws, id) {
    trackLiveness(ws);
    const session = sessions.get(id);
    if (!session) return ws.close(CLOSE_NOT_LIVE, "Not live");
    if (!session.addViewer(ws)) return ws.close(1013, "Stream is full");
    // The only thing a viewer can say is "I lost sync". Any message means that.
    ws.on("message", () => (ws.needsSnapshot = true));
    ws.on("close", () => session.removeViewer(ws));
  }

  function trackLiveness(ws) {
    ws.isAlive = true;
    ws.on("pong", () => (ws.isAlive = true));
    ws.on("error", () => ws.terminate());
  }

  const heartbeat = setInterval(() => {
    for (const ws of [...hostServer.clients, ...viewerServer.clients]) {
      if (!ws.isAlive) ws.terminate();
      else {
        ws.isAlive = false;
        ws.ping();
      }
    }
  }, heartbeatMs);
  const flush = setInterval(() => {
    for (const session of sessions.values()) session.flushSnapshots();
  }, 500);

  server.on("close", () => {
    clearInterval(heartbeat);
    clearInterval(flush);
  });

  function close() {
    for (const session of sessions.values()) clearTimeout(session.graceTimer);
    for (const ws of [...hostServer.clients, ...viewerServer.clients]) ws.terminate();
    sessions.clear();
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  }

  return { server, sessions, close };
}

function parse(data) {
  try {
    const message = JSON.parse(data);
    if (message && typeof message === "object") return message;
  } catch {
    // handled below
  }
  throw new ProtocolError("Invalid message");
}

if (require.main === module) {
  const port = Number(process.env.PORT || 4000);
  const host = process.env.HOST || "127.0.0.1";
  const token = process.env.RELAY_TOKEN || "";
  createRelay({ token }).server.listen(port, host, () => {
    console.log(`RootNode Live relay on http://${host}:${port}`);
    if (!token && host !== "127.0.0.1" && host !== "localhost") {
      console.warn("RELAY_TOKEN is not set: anyone who can reach this relay can stream through it.");
    }
  });
}

module.exports = { createRelay, sessionId };
