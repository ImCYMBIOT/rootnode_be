const test = require("node:test");
const assert = require("node:assert");
const WebSocket = require("ws");
const { createRelay, sessionId } = require("../server");
const { applyChanges } = require("../session");

const KEY = "k".repeat(43);
const ID = sessionId(KEY);
const file = (path, text, eol = "\n") => ({ path, text, eol });

async function startRelay(t, options) {
  const relay = createRelay(options);
  await new Promise((r) => relay.server.listen(0, "127.0.0.1", r));
  t.after(() => relay.close());
  return { ...relay, port: relay.server.address().port };
}

// A socket whose messages can be awaited one by one.
async function open(port, path) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  const queue = [];
  const waiting = [];
  ws.on("message", (data) => {
    const message = JSON.parse(data);
    waiting.length ? waiting.shift()(message) : queue.push(message);
  });
  ws.closed = new Promise((r) => ws.on("close", (code, reason) => r({ code, reason: reason.toString() })));
  ws.next = () => (queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => waiting.push(r)));
  ws.until = async (type) => {
    for (;;) {
      const message = await ws.next();
      if (message.t === type) return message;
    }
  };
  ws.tell = (message) => ws.send(JSON.stringify(message));
  await new Promise((r) => ws.on("open", r));
  return ws;
}

async function openHost(port, state = {}) {
  const host = await open(port, "/host");
  host.tell({ t: "start", key: KEY, files: [], ...state });
  return host;
}
const openViewer = (port) => open(port, `/watch?id=${ID}`);

test("a late joiner gets the current text, then live edits", async (t) => {
  const { port } = await startRelay(t);
  const host = await openHost(port, { files: [file("a.js", "hello")], focus: "a.js" });
  assert.equal((await host.until("started")).id, ID);
  host.tell({ t: "edit", path: "a.js", changes: [[5, 0, " world"]], len: 11 });
  host.tell({ t: "cursor", path: "a.js", sel: [[0, 11, 0, 11]] });

  const early = await openViewer(port);
  const snapshot = await early.next();
  assert.deepEqual(snapshot.files, [file("a.js", "hello world")]);
  assert.equal(snapshot.focus, "a.js");
  assert.deepEqual(snapshot.cursor.sel, [[0, 11, 0, 11]]);

  host.tell({ t: "edit", path: "a.js", changes: [[0, 1, "J"]], len: 11 });
  const edit = await early.next();
  assert.equal(edit.seq, snapshot.seq + 1);
  assert.deepEqual(edit.changes, [[0, 1, "J"]]);
});

test("viewers joining at any moment end up with the host's text", async (t) => {
  const { port, sessions } = await startRelay(t);
  let text = "const a = 1;\n".repeat(20);
  const host = await openHost(port, { files: [file("a.js", text)] });
  await host.until("started");

  const random = (n) => Math.floor(Math.random() * n);
  const viewers = [];
  for (let i = 0; i < 1000; i++) {
    if (i % 100 === 0) viewers.push(await openViewer(port));
    const offset = random(text.length + 1);
    const change = [offset, Math.min(random(4), text.length - offset), ["x", "é\n", "😀", "", "}\n"][random(5)]];
    text = applyChanges(text, [change]);
    host.tell({ t: "edit", path: "a.js", changes: [change], len: text.length });
  }
  host.tell({ t: "end" });

  for (const viewer of viewers) {
    const snapshot = await viewer.until("snapshot");
    let seen = snapshot.files[0].text;
    let seq = snapshot.seq;
    for (let m = await viewer.next(); m.t !== "ended"; m = await viewer.next()) {
      assert.equal(m.seq, ++seq);
      seen = applyChanges(seen, m.changes);
    }
    assert.equal(seen, text);
  }
  assert.equal(sessions.size, 0);
});

test("asks the host for the file when an edit does not fit", async (t) => {
  const { port } = await startRelay(t);
  const host = await openHost(port, { files: [file("a.js", "abc")] });
  const viewer = await openViewer(port);
  await viewer.until("snapshot");
  host.tell({ t: "edit", path: "a.js", changes: [[3, 0, "d"]], len: 99 });
  assert.equal((await host.until("resync")).path, "a.js");
  host.tell({ t: "file", ...file("a.js", "fixed") });
  const next = await viewer.next(); // the bad edit was never forwarded
  assert.deepEqual([next.t, next.text], ["file", "fixed"]);
});

test("a viewer that reports lost sync gets a new snapshot", async (t) => {
  const { port } = await startRelay(t);
  await openHost(port, { files: [file("a.js", "abc")] });
  const viewer = await openViewer(port);
  await viewer.until("snapshot");
  viewer.send("sync");
  assert.equal((await viewer.until("snapshot")).files[0].text, "abc");
});

test("the host can reconnect without viewers leaving", async (t) => {
  const { port } = await startRelay(t);
  const host = await openHost(port, { files: [file("a.js", "one")] });
  const viewer = await openViewer(port);
  await viewer.until("snapshot");
  host.terminate();
  assert.equal((await viewer.until("host")).live, false);
  await openHost(port, { files: [file("a.js", "two")] });
  const snapshot = await viewer.until("snapshot");
  assert.equal(snapshot.live, true);
  assert.equal(snapshot.files[0].text, "two");
});

test("a new host connection replaces a half-open one", async (t) => {
  const { port } = await startRelay(t);
  const old = await openHost(port, { files: [file("a.js", "one")] });
  await old.until("started");
  const viewer = await openViewer(port);
  await viewer.until("snapshot");
  const current = await openHost(port, { files: [file("a.js", "two")] });
  assert.equal((await viewer.next()).files[0].text, "two");
  await old.closed;
  current.tell({ t: "edit", path: "a.js", changes: [[3, 0, "!"]], len: 4 });
  assert.equal((await viewer.next()).t, "edit"); // no "host offline" in between
});

test("the stream ends if the host stays away", async (t) => {
  const { port, sessions } = await startRelay(t, { hostGraceMs: 20 });
  const host = await openHost(port);
  const viewer = await openViewer(port);
  await viewer.until("snapshot");
  host.terminate();
  await viewer.until("ended");
  assert.equal(sessions.size, 0);
});

test("a viewer link cannot be used to broadcast", async (t) => {
  const { port } = await startRelay(t);
  await (await openHost(port)).until("started");
  const attacker = await open(port, "/host");
  attacker.tell({ t: "start", key: ID, files: [] });
  assert.equal((await attacker.closed).code, 4000);
});

test("rejects bad tokens and malformed messages", async (t) => {
  const { port } = await startRelay(t, { token: "right" });
  assert.match((await (await openHost(port, { token: "wrong" })).closed).reason, /token/);
  assert.match((await (await openHost(port)).closed).reason, /token/);
  for (const bad of [
    "null", "{", '{"t":"nope"}', '{"t":"cursor"}', '{"t":"file","path":"a"}',
    '{"t":"edit","path":"a.js","changes":[[-1,0,"x"]],"len":1}',
  ]) {
    const host = await openHost(port, { token: "right", files: [file("a.js", "")] });
    await host.until("started");
    host.send(bad);
    assert.equal((await host.closed).code, 4000, bad);
  }
});

test("unknown streams are reported as not live", async (t) => {
  const { port } = await startRelay(t);
  assert.equal((await (await open(port, "/watch?id=nope")).closed).code, 4004);
});

test("a viewer that stops reading is caught up with a snapshot", async (t) => {
  const { port, sessions } = await startRelay(t);
  const host = await openHost(port, { files: [file("a.js", "")] });
  await host.until("started");
  const viewer = await openViewer(port);
  await viewer.until("snapshot");
  viewer._socket.pause();
  const chunk = "x".repeat(1_000_000);
  // Swap the file's content repeatedly so the backlog grows but the file does not.
  host.tell({ t: "file", ...file("a.js", chunk) });
  for (let i = 0; i < 40; i++) host.tell({ t: "edit", path: "a.js", changes: [[0, chunk.length, chunk]], len: chunk.length });
  host.tell({ t: "edit", path: "a.js", changes: [[0, chunk.length, "done"]], len: 4 });
  const session = sessions.get(ID);
  while (session.files.get("a.js").text !== "done") await new Promise((r) => setTimeout(r, 10));
  const [socket] = session.viewers;
  assert.ok(socket.needsSnapshot);
  assert.ok(socket.bufferedAmount < 12_000_000, "backlog is capped");
  viewer._socket.resume();
  assert.equal((await viewer.until("snapshot")).files[0].text, "done");
});
