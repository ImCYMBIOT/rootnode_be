# RootNode Live

Stream code, not pixels. A VS Code extension sends your edits, cursor and open file to a small relay.
Viewers open a link in any browser and see your editor update as you type. They need no login.

```
VS Code extension  --edits-->  relay  --edits-->  browser viewers (read-only Monaco)
   extension/                  relay/             relay/public/
```

## Try it

Needs Node 22+ and VS Code 1.90+.

```sh
cd live/relay && npm install && npm start      # http://localhost:4000
cd live/extension && npm install && code --extensionDevelopmentPath="$PWD"
```

In the new VS Code window, open a folder and a file, then run **RootNode Live: Start Streaming**.
The viewer link is copied to your clipboard.

To install the extension properly, run `npx @vscode/vsce package --skip-license --allow-missing-repository`
in `live/extension` and install the `.vsix` it creates.

## Streaming to other people

The relay listens on localhost only by default. Settings are environment variables:

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `4000` | Port |
| `HOST` | `127.0.0.1` | Set to `0.0.0.0` to accept outside connections |
| `RELAY_TOKEN` | none | Hosts must set the same value in `rootnodeLive.relayToken`. Set it on any public relay |

Put it behind HTTPS and set `rootnodeLive.relayUrl` to the public address.

## How it works

- **Snapshots:** the relay keeps the current text of each shared file, so late joiners start from the present.
- **Sequence numbers:** every event is numbered. A viewer that sees a gap asks for a new snapshot.
- **Drift check:** each edit carries the resulting file length. If it doesn't match, the file is sent again.
- **Reconnects:** the host sends a full snapshot each time, so the same link survives network drops and relay
  restarts. A stream ends two minutes after its host disappears.
- **Slow viewers:** they are skipped and later caught up with a snapshot, so they can't slow anyone else.
- **Links:** the viewer id is a hash of the host's secret key, so a link can't be used to broadcast.

## What viewers can see

The full text of each workspace file you bring on screen while streaming, until you close it. Files outside the
workspace, files over 1 million characters, and names that usually hold secrets (`extension/sensitive.js`) are
never sent. This goes by file name only: a secret pasted into an ordinary file **is** streamed.
Anyone with the link can watch.

## Tests and benchmark

```sh
cd live/relay && npm test && npm run bench
cd live/extension && npm test
```

## Limits

There is no voice, terminal output or replay yet, and scrolling without moving the cursor isn't mirrored.
Streams live in the memory of one relay process.
