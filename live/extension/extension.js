const vscode = require("vscode");
const { Connection } = require("./connection");
const { isSensitive } = require("./sensitive");

const MAX_FILE_CHARS = 1_000_000;
const CURSOR_INTERVAL_MS = 50;

let stream = null;

const eolOf = (doc) => (doc.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n");

// The path viewers see, or null if the document must not be shared.
function sharedPath(doc) {
  if (doc.uri.scheme !== "file" && doc.uri.scheme !== "vscode-remote") return null;
  if (!vscode.workspace.getWorkspaceFolder(doc.uri)) return null;
  const path = vscode.workspace.asRelativePath(doc.uri);
  if (isSensitive(path) || doc.getText().length > MAX_FILE_CHARS) return null;
  return path;
}

class Stream {
  constructor(relayUrl, token) {
    this.link = null;
    this.viewers = 0;
    this.online = false;
    this.warnedOffline = false;
    this.focus = null;
    // Only documents the host has brought on screen are shared.
    this.shared = new Map(); // document -> { path, eol }

    this.setFocus(vscode.window.activeTextEditor);
    this.connection = new Connection({ relayUrl, token, snapshot: () => this.snapshot() });
    this.connection.on("started", (link) => this.onStarted(link));
    this.connection.on("viewers", (n) => {
      this.viewers = n;
      this.updateStatus();
    });
    this.connection.on("resync", (path) => {
      for (const [doc, entry] of this.shared) if (entry.path === path) this.sendFile(doc);
    });
    this.connection.on("offline", () => this.onOffline(relayUrl));
    this.connection.on("rejected", (reason) => {
      stopStream();
      vscode.window.showErrorMessage(`RootNode Live stopped: ${reason}`);
    });

    this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
    this.status.command = "rootnodeLive.copyLink";
    this.updateStatus();
    this.status.show();

    this.disposables = [
      this.status,
      vscode.workspace.onDidChangeTextDocument((e) => this.onEdit(e)),
      vscode.workspace.onDidCloseTextDocument((doc) => this.onClose(doc)),
      // Changing a file's language closes and reopens it while it stays on screen.
      vscode.workspace.onDidOpenTextDocument((doc) => {
        const editor = vscode.window.activeTextEditor;
        if (editor?.document === doc) this.setFocus(editor);
      }),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        // Briefly undefined while switching between editors.
        if (editor) this.setFocus(editor);
      }),
      vscode.window.onDidChangeTextEditorSelection((e) => {
        if (e.textEditor === vscode.window.activeTextEditor) this.queueCursor();
      }),
    ];
  }

  // --- outgoing state ---

  fileMessage(doc) {
    const entry = this.shared.get(doc);
    entry.eol = eolOf(doc);
    return { path: entry.path, eol: entry.eol, text: doc.getText() };
  }

  sendFile(doc) {
    this.connection?.send({ t: "file", ...this.fileMessage(doc) });
  }

  cursor() {
    const editor = vscode.window.activeTextEditor;
    const entry = editor && this.shared.get(editor.document);
    if (!entry) return null;
    const sel = editor.selections.map(({ anchor, active }) => [
      anchor.line, anchor.character, active.line, active.character,
    ]);
    return { path: entry.path, sel };
  }

  snapshot() {
    return {
      files: [...this.shared.keys()].map((doc) => this.fileMessage(doc)),
      focus: this.focus,
      cursor: this.cursor(),
    };
  }

  // --- editor events ---

  setFocus(editor) {
    const doc = editor?.document;
    const path = doc ? sharedPath(doc) : null;
    if (path && !this.shared.has(doc)) {
      this.shared.set(doc, { path });
      this.sendFile(doc);
    }
    this.focus = path;
    this.connection?.send({ t: "focus", path });
    this.queueCursor();
    this.updateStatus();
  }

  onEdit({ document, contentChanges }) {
    const entry = this.shared.get(document);
    if (!entry) return;
    if (entry.eol !== eolOf(document)) return this.sendFile(document);
    if (!contentChanges.length) return; // only the unsaved marker changed
    this.connection.send({
      t: "edit",
      path: entry.path,
      changes: contentChanges.map((c) => [c.rangeOffset, c.rangeLength, c.text]),
      len: document.getText().length,
    });
  }

  onClose(doc) {
    const entry = this.shared.get(doc);
    if (!entry) return;
    this.shared.delete(doc);
    this.connection.send({ t: "close", path: entry.path });
  }

  // Positions are read when the timer fires, so they always match the text
  // that has already been sent.
  queueCursor() {
    this.cursorTimer ??= setTimeout(() => {
      this.cursorTimer = null;
      const cursor = this.cursor();
      if (cursor) this.connection.send({ t: "cursor", ...cursor });
    }, CURSOR_INTERVAL_MS);
  }

  // --- connection events ---

  async onStarted(link) {
    const first = !this.link;
    this.link = link;
    this.online = true;
    this.updateStatus();
    if (first) await copyLink("You're live. Viewer link copied.");
  }

  onOffline(relayUrl) {
    this.online = false;
    this.updateStatus();
    if (!this.link && !this.warnedOffline) {
      this.warnedOffline = true;
      vscode.window.showWarningMessage(`RootNode Live can't reach the relay at ${relayUrl}. Still trying.`);
    }
  }

  updateStatus() {
    if (!this.status) return;
    if (!this.online) this.status.text = "$(sync~spin) Live: connecting";
    else if (!this.focus) this.status.text = `$(eye-closed) Live: this file is hidden (${this.viewers} watching)`;
    else this.status.text = `$(broadcast) Live: ${this.viewers} watching`;
    this.status.tooltip = "Copy viewer link";
  }

  dispose() {
    clearTimeout(this.cursorTimer);
    this.disposables.forEach((d) => d.dispose());
    this.connection.stop();
  }
}

async function copyLink(message = "Viewer link copied.") {
  if (!stream?.link) return vscode.window.showInformationMessage("You're not streaming yet.");
  await vscode.env.clipboard.writeText(stream.link);
  vscode.window.showInformationMessage(`${message} ${stream.link}`);
}

function startStream() {
  if (stream) return copyLink();
  const config = vscode.workspace.getConfiguration("rootnodeLive");
  const relayUrl = config.get("relayUrl");
  if (!/^https?:\/\//.test(relayUrl) || !URL.canParse(relayUrl)) {
    return vscode.window.showErrorMessage("Set rootnodeLive.relayUrl to an http:// or https:// address.");
  }
  stream = new Stream(relayUrl, config.get("relayToken"));
}

function stopStream() {
  stream?.dispose();
  stream = null;
}

function activate(context) {
  context.subscriptions.push(
    vscode.commands.registerCommand("rootnodeLive.start", startStream),
    vscode.commands.registerCommand("rootnodeLive.stop", stopStream),
    vscode.commands.registerCommand("rootnodeLive.copyLink", () => copyLink())
  );
}

module.exports = { activate, deactivate: stopStream };
