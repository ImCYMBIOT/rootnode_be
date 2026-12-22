// State of one live stream. Holds the current text of every shared file so that
// late joiners can be sent a snapshot, and fans numbered events out to viewers.

const MAX_FILES = 200;
const MAX_TOTAL_CHARS = 5_000_000;
const MAX_VIEWERS = 500;
// A viewer whose unsent backlog passes this is skipped, then sent a snapshot
// once it catches up.
const MAX_BACKLOG_BYTES = 8_000_000;

// The host broke a rule that reconnecting will not fix.
class ProtocolError extends Error {}

const isPath = (p) => typeof p === "string" && p.length > 0 && p.length <= 1024;
const isIndex = (n) => Number.isSafeInteger(n) && n >= 0;

// Applies changes in order. Returns null if they do not fit the text.
function applyChanges(text, changes) {
  for (const [offset, length, insert] of changes) {
    if (offset + length > text.length) return null;
    text = text.slice(0, offset) + insert + text.slice(offset + length);
  }
  return text;
}

function parseChanges(changes) {
  const ok =
    Array.isArray(changes) &&
    changes.every(
      (c) => Array.isArray(c) && isIndex(c[0]) && isIndex(c[1]) && typeof c[2] === "string"
    );
  if (!ok) throw new ProtocolError("Invalid edit");
  return changes.map(([offset, length, insert]) => [offset, length, insert]);
}

function parseFile(file) {
  if (!file || !isPath(file.path) || typeof file.text !== "string") {
    throw new ProtocolError("Invalid file");
  }
  return { path: file.path, eol: file.eol === "\r\n" ? "\r\n" : "\n", text: file.text };
}

function parseCursor(cursor) {
  if (!cursor) return null;
  const { path, sel } = cursor;
  const ok =
    isPath(path) &&
    Array.isArray(sel) &&
    sel.length <= 1000 &&
    sel.every((s) => Array.isArray(s) && s.length === 4 && s.every(isIndex));
  if (!ok) throw new ProtocolError("Invalid cursor");
  return { path, sel };
}

class Session {
  constructor(id) {
    this.id = id;
    this.host = null;
    this.seq = 0;
    this.files = new Map(); // path -> { path, eol, text, awaitingResync }
    this.focus = null;
    this.cursor = null;
    this.viewers = new Set();
  }

  // --- viewers ---

  addViewer(socket) {
    if (this.viewers.size >= MAX_VIEWERS) return false;
    this.viewers.add(socket);
    this.sendSnapshot(socket);
    this.reportViewers();
    return true;
  }

  removeViewer(socket) {
    if (this.viewers.delete(socket)) this.reportViewers();
  }

  reportViewers() {
    this.toHost({ t: "viewers", n: this.viewers.size });
  }

  sendSnapshot(socket) {
    socket.needsSnapshot = false;
    socket.send(
      JSON.stringify({
        t: "snapshot",
        seq: this.seq,
        live: this.host !== null,
        files: [...this.files.values()].map(({ path, eol, text }) => ({ path, eol, text })),
        focus: this.focus,
        cursor: this.cursor,
      })
    );
  }

  // Called on a timer: catches up viewers that fell behind or asked to resync.
  flushSnapshots() {
    for (const viewer of this.viewers) {
      if (viewer.needsSnapshot && viewer.bufferedAmount === 0) this.sendSnapshot(viewer);
    }
  }

  broadcast(event) {
    const data = JSON.stringify({ ...event, seq: ++this.seq });
    for (const viewer of this.viewers) {
      if (viewer.needsSnapshot) continue;
      if (viewer.bufferedAmount > MAX_BACKLOG_BYTES) viewer.needsSnapshot = true;
      else viewer.send(data);
    }
  }

  // --- host ---

  toHost(message) {
    this.host?.send(JSON.stringify(message));
  }

  // A host sends its whole state on every (re)connect, which replaces ours.
  attachHost(socket, { files, focus, cursor }) {
    if (!Array.isArray(files)) throw new ProtocolError("Invalid start");
    const next = new Map(files.map(parseFile).map((f) => [f.path, f]));
    const nextCursor = parseCursor(cursor);
    this.checkLimits(next);

    this.host = socket;
    this.files = next;
    this.focus = isPath(focus) && next.has(focus) ? focus : null;
    this.cursor = nextCursor && next.has(nextCursor.path) ? nextCursor : null;
    this.seq++;
    for (const viewer of this.viewers) this.sendSnapshot(viewer);
    this.toHost({ t: "started", id: this.id });
    this.reportViewers();
  }

  detachHost() {
    this.host = null;
    this.broadcast({ t: "host", live: false });
  }

  checkLimits(files = this.files) {
    let total = 0;
    for (const file of files.values()) total += file.text.length;
    if (files.size > MAX_FILES) throw new ProtocolError("Too many files are open");
    if (total > MAX_TOTAL_CHARS) throw new ProtocolError("The open files are too large to stream");
  }

  handleHostMessage(message) {
    switch (message.t) {
      case "file": {
        const file = parseFile(message);
        this.files.set(file.path, file);
        this.checkLimits();
        return this.broadcast({ t: "file", ...file });
      }
      case "edit":
        return this.handleEdit(message);
      case "close":
        if (!this.files.delete(message.path)) return;
        if (this.focus === message.path) this.focus = null;
        if (this.cursor?.path === message.path) this.cursor = null;
        return this.broadcast({ t: "close", path: message.path });
      case "focus":
        // null means the host is looking at something that is not shared.
        this.focus = this.files.has(message.path) ? message.path : null;
        return this.broadcast({ t: "focus", path: this.focus });
      case "cursor": {
        const cursor = parseCursor(message);
        if (!this.files.has(cursor.path)) return;
        this.cursor = cursor;
        return this.broadcast({ t: "cursor", ...cursor });
      }
      default:
        throw new ProtocolError("Unknown message");
    }
  }

  handleEdit({ path, changes, len }) {
    const file = this.files.get(path);
    if (!file || file.awaitingResync) return;
    const parsed = parseChanges(changes);
    const text = applyChanges(file.text, parsed);
    // `len` is the host's length after the edit. A mismatch means we drifted.
    if (text === null || text.length !== len) {
      file.awaitingResync = true;
      return this.toHost({ t: "resync", path });
    }
    const grew = text.length > file.text.length;
    file.text = text;
    if (grew) this.checkLimits();
    this.broadcast({ t: "edit", path, changes: parsed, len });
  }
}

module.exports = { Session, ProtocolError, applyChanges };
