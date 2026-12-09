# UI harness

Runs the real popup app against an in-memory fake of the `wts:ui` port,
without building the extension or starting the background agent.

```bash
cd apps/extension
npx vite --config lib/ui/testing/vite.config.ts
```

- `http://localhost:5180/harness.html` — the popup (440 px wide; there is no other layout).
- `?scenario=fresh` — first run, nothing installed. `?tab=models|settings|transcripts` opens a tab.
- `?cache=1` — also uses the localStorage snapshot cache, like the real popup.
- `http://localhost:5180/harness.html?theme=dark` — forces dark for that load.
- `http://localhost:5180/mock-whatsapp.html` — an invented WhatsApp Web chat with
the real inline transcript in six voice bubbles (done, long/collapsed, pending,
error and idle), so the bubble look can be judged in context.
- The dev buttons simulate the background disconnecting and reload the page.

The fake serves a synthetic catalog (Portuguese models, one heavy, one that
cannot fit), simulated downloads/dumps and synthetic transcripts. No real chat
data is involved. It is development-only: it is not referenced by any
entrypoint and is not packaged in the extension.

## Screenshots

`lib/ui/testing/screenshots.mjs` starts this Vite server, drives headless Chrome
over the harness and the mock chat, and writes light/dark PNGs (2× scale) for the
model picker, settings, transcripts, popup and the WhatsApp chat:

```bash
cd apps/extension
node lib/ui/testing/screenshots.mjs
# CHROME_PATH=/path/to/chrome SHOTS_DIR=/tmp/shots node lib/ui/testing/screenshots.mjs
```

The default output is `<project>/.cache/design/shots/` — outside the repository,
not committed. All names, messages and audio players are invented; the inline UI
is the real one, imported from `packages/whatsapp/src/content/ui.ts` (a dev-only
import, not shipped in the extension).
