// Compares what one viewer receives when a host types into a file, sending
// only the changes versus resending the whole file. Bytes are read from the
// viewer's real socket, so WebSocket framing is included (TCP/IP headers are not).
const fs = require("fs");
const path = require("path");
const { once } = require("events");
const WebSocket = require("ws");
const { createRelay, sessionId } = require("./server");

const KEYS = 2000;
const KEYS_PER_SECOND = 5; // about 60 words per minute
const seconds = KEYS / KEYS_PER_SECOND;

const source = fs.readFileSync(path.join(__dirname, "server.js"), "utf8");
const typed = source.slice(0, KEYS);
const start = source.indexOf("\n", source.length / 2) + 1;
const key = "bench".repeat(8);

async function run(messagesFor) {
  const relay = createRelay();
  relay.server.listen(0, "127.0.0.1");
  await once(relay.server, "listening");
  const base = `ws://127.0.0.1:${relay.server.address().port}`;
  const host = new WebSocket(`${base}/host`);
  await once(host, "open");
  host.send(JSON.stringify({ t: "start", key, files: [{ path: "server.js", eol: "\n", text: source }] }));
  await once(host, "message");
  const viewer = new WebSocket(`${base}/watch?id=${sessionId(key)}`);
  await once(viewer, "message");
  const before = viewer._socket.bytesRead;

  const latencies = [];
  let text = source;
  for (let i = 0; i < KEYS; i++) {
    const at = start + i;
    text = text.slice(0, at) + typed[i] + text.slice(at);
    const messages = messagesFor(i, at, text);
    if (!messages.length) continue;
    const sentAt = performance.now();
    const received = once(viewer, "message");
    host.send(JSON.stringify(messages[0]));
    await received;
    latencies.push(performance.now() - sentAt);
    for (const message of messages.slice(1)) {
      const more = once(viewer, "message");
      host.send(JSON.stringify(message));
      await more;
    }
  }
  const bytes = viewer._socket.bytesRead - before;
  await relay.close();
  latencies.sort((a, b) => a - b);
  return { bytes, p50: latencies[latencies.length >> 1], p99: latencies[Math.floor(latencies.length * 0.99)] };
}

const changes = (i, at, text) => {
  const line = text.slice(0, at + 1).split("\n");
  const position = [line.length - 1, line.at(-1).length];
  return [
    { t: "edit", path: "server.js", changes: [[at, 0, typed[i]]], len: text.length },
    { t: "cursor", path: "server.js", sel: [[...position, ...position]] },
  ];
};
const wholeFile = (every) => (i, at, text) =>
  i % every === every - 1 ? [{ t: "file", path: "server.js", eol: "\n", text }] : [];

(async () => {
  console.log(`${KEYS} keystrokes at ${KEYS_PER_SECOND}/s into a ${(source.length / 1024).toFixed(1)} KB file, one viewer\n`);
  const results = {
    "changes + cursor": await run(changes),
    "whole file, every key": await run(wholeFile(1)),
    "whole file, once a second": await run(wholeFile(KEYS_PER_SECOND)),
  };
  const baseline = results["changes + cursor"].bytes;
  console.table(
    Object.fromEntries(
      Object.entries(results).map(([name, r]) => [name, {
        "total KB": +(r.bytes / 1024).toFixed(1),
        "kbit/s": +((r.bytes * 8) / 1000 / seconds).toFixed(2),
        "vs changes": `${(r.bytes / baseline).toFixed(1)}x`,
        "relay ms p50": +r.p50.toFixed(2),
        "relay ms p99": +r.p99.toFixed(2),
      }])
    )
  );
  console.log("Relay times are on this machine and leave out network travel time.");
})();
