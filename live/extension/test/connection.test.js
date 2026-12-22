const test = require("node:test");
const assert = require("node:assert");
const { once } = require("node:events");
const { WebSocketServer } = require("ws");
const { Connection } = require("../connection");

async function fakeRelay(t, port = 0) {
  const server = new WebSocketServer({ port, host: "127.0.0.1" });
  await once(server, "listening");
  t.after(() => server.close());
  return server;
}
const urlOf = (server) => `http://127.0.0.1:${server.address().port}`;
const nextMessage = async (ws) => JSON.parse((await once(ws, "message"))[0]);

test("sends a fresh snapshot with the same key on reconnect", async (t) => {
  const server = await fakeRelay(t);
  let text = "one";
  const connection = new Connection({
    relayUrl: urlOf(server), token: "", snapshot: () => ({ files: [{ path: "a", text }] }),
  });
  t.after(() => connection.stop());
  const [first] = await once(server, "connection");
  const start = await nextMessage(first);
  first.send('{"t":"started","id":"abc"}');
  assert.equal((await once(connection, "started"))[0], `${urlOf(server)}/s/abc`);

  text = "two";
  first.terminate();
  const [second] = await once(server, "connection");
  const again = await nextMessage(second);
  assert.equal(again.key, start.key);
  assert.equal(again.files[0].text, "two");
});

test("does not retry after being rejected", async (t) => {
  const server = await fakeRelay(t);
  const connection = new Connection({ relayUrl: urlOf(server), token: "", snapshot: () => ({}) });
  server.on("connection", (ws) => ws.close(4000, "bad token"));
  assert.equal((await once(connection, "rejected"))[0], "bad token");
  assert.ok(connection.stopped);
});
