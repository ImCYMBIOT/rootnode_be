require.config({ paths: { vs: "/vs" } });
require(["vs/editor/editor.main"], () => {
  const byId = (id) => document.getElementById(id);
  const statusEl = byId("status");
  const filesEl = byId("files");
  const followEl = byId("follow");
  const noticeEl = byId("notice");

  // Viewers only read, so skip the language services. They are several MB.
  const { typescript, json, css, html } = monaco.languages;
  for (const defaults of [
    typescript.typescriptDefaults, typescript.javascriptDefaults, json.jsonDefaults,
    css.cssDefaults, css.scssDefaults, css.lessDefaults,
    html.htmlDefaults, html.handlebarDefaults, html.razorDefaults,
  ]) {
    defaults.setModeConfiguration({});
  }

  const editor = monaco.editor.create(byId("editor"), {
    model: null,
    readOnly: true,
    domReadOnly: true,
    theme: "vs-dark",
    automaticLayout: true,
    fontSize: 14,
    minimap: { enabled: false },
    wordBasedSuggestions: "off",
    links: false,
    occurrencesHighlight: "off",
  });
  const hostCursor = editor.createDecorationsCollection();

  const models = new Map(); // path -> model
  let shown = null; // file on this viewer's screen
  let focus = null; // file on the host's screen
  let cursor = null;
  let following = true;
  let synced = false;
  let seq = 0;

  // --- file contents ---

  function setFile({ path, eol, text }) {
    let model = models.get(path);
    if (!model) {
      // The language is picked from the file name in the URI.
      const uri = monaco.Uri.from({ scheme: "live", path: "/" + path });
      model = monaco.editor.createModel(text, undefined, uri);
      models.set(path, model);
    } else if (model.getValue() !== text) {
      model.setValue(text);
    }
    // Offsets count line endings, so ours must match the host's exactly.
    const { LF, CRLF } = monaco.editor.EndOfLineSequence;
    model.setEOL(eol === "\r\n" ? CRLF : LF);
  }

  function removeFile(path) {
    models.get(path)?.dispose();
    models.delete(path);
    if (shown === path) shown = null;
  }

  function applyEdit({ path, changes, len }) {
    const model = models.get(path);
    if (!model) return false;
    for (const [offset, length, text] of changes) {
      const range = monaco.Range.fromPositions(
        model.getPositionAt(offset),
        model.getPositionAt(offset + length)
      );
      model.applyEdits([{ range, text, forceMoveMarkers: true }]);
    }
    return model.getValueLength() === len;
  }

  // --- rendering ---

  function render() {
    if (following && focus) shown = focus;
    if (!shown && !following) shown = models.keys().next().value ?? null;
    const model = models.get(shown) ?? null;
    if (editor.getModel() !== model) editor.setModel(model);

    filesEl.replaceChildren(
      ...[...models.keys()].map((path) => {
        const tab = document.createElement("button");
        tab.type = "button";
        tab.textContent = path.split("/").pop();
        tab.title = path;
        tab.classList.toggle("focused", path === focus);
        tab.setAttribute("aria-current", String(path === shown));
        tab.onclick = () => {
          shown = path;
          setFollowing(false);
        };
        return tab;
      })
    );
    followEl.textContent = following ? "Following" : "Follow host";
    followEl.setAttribute("aria-pressed", String(following));
    if (synced) {
      noticeEl.textContent =
        following && !focus
          ? "The host is looking at something that isn't shared."
          : model ? "" : "No files are open yet.";
    }
    renderCursor();
  }

  function renderCursor() {
    if (!cursor || cursor.path !== shown || !models.has(shown)) return hostCursor.clear();
    hostCursor.set(
      cursor.sel.flatMap(([anchorLine, anchorChar, line, char]) => {
        const caret = new monaco.Range(line + 1, char + 1, line + 1, char + 1);
        const selection = monaco.Range.fromPositions(
          ...[
            { lineNumber: anchorLine + 1, column: anchorChar + 1 },
            { lineNumber: line + 1, column: char + 1 },
          ].sort(monaco.Position.compare)
        );
        return [
          { range: caret, options: { beforeContentClassName: "host-caret" } },
          { range: selection, options: { className: "host-selection" } },
        ];
      })
    );
    if (following && cursor.sel.length) {
      const [, , line, char] = cursor.sel[0];
      editor.revealPositionInCenterIfOutsideViewport({ lineNumber: line + 1, column: char + 1 });
    }
  }

  function setFollowing(value) {
    following = value;
    render();
  }
  followEl.onclick = () => setFollowing(!following);

  function setStatus(state, label) {
    statusEl.dataset.state = state;
    statusEl.textContent = label;
  }
  const showLive = (live) =>
    live ? setStatus("live", "Live") : setStatus("waiting", "Host reconnecting");

  // --- connection ---

  const id = location.pathname.split("/").pop();
  let retryMs = 500;
  let ended = false;

  function connect() {
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${scheme}://${location.host}/watch?id=${encodeURIComponent(id)}`);
    const resync = () => {
      synced = false;
      ws.send("sync");
    };

    ws.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      if (message.t === "snapshot") {
        const paths = new Set(message.files.map((f) => f.path));
        for (const path of [...models.keys()]) if (!paths.has(path)) removeFile(path);
        message.files.forEach(setFile);
        ({ seq, focus, cursor } = message);
        synced = true;
        retryMs = 500;
        showLive(message.live);
        return render();
      }
      if (!synced) return; // a snapshot is on its way
      if (message.seq !== ++seq) return resync();

      switch (message.t) {
        case "edit":
          if (!applyEdit(message)) resync();
          return;
        case "cursor":
          cursor = message;
          return renderCursor();
        case "file":
          setFile(message);
          return render();
        case "close":
          removeFile(message.path);
          if (focus === message.path) focus = null;
          return render();
        case "focus":
          focus = message.path;
          return render();
        case "host":
          return showLive(message.live);
        case "ended":
          ended = true;
          return setStatus("ended", "Stream ended");
      }
    };

    ws.onclose = ({ code }) => {
      synced = false;
      if (ended) return;
      if (code === 4004) {
        setStatus("waiting", "Not live");
        if (!models.size) noticeEl.textContent = "This stream isn't live. The page will update if it starts.";
        retryMs = 3000;
      } else {
        setStatus("waiting", "Reconnecting");
        retryMs = Math.min(retryMs * 2, 10_000);
      }
      setTimeout(connect, retryMs * (0.75 + Math.random() / 2));
    };
  }
  connect();
});
