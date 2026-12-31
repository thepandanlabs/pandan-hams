# همس · Hams

Free Arabic dictation in the browser. Speech recognition runs on your device; audio is never uploaded.

Live: https://pandan-hams.pages.dev

- Press the button (or Space) and speak. Hold it to record only while holding.
- Drop a voice note, audio file or video to get a transcript.
- Edit, copy or download the text.
- Dialects: Gulf (default), Standard, Egyptian, Levantine, Iraqi and seven more.

## How it works

The page runs [TinyASR](https://github.com/dkaraush/tinyasr) (Telegram, Apache-2.0) as WebAssembly in a Web Worker.
The Arabic model (31 MB) is downloaded once from
[Hugging Face](https://huggingface.co/TelegramMessenger/TinyASR), pinned to one revision, and kept in Cache Storage.
After the first visit the page works offline. No analytics, no cookies, no account.

| Path | What |
|---|---|
| `site/` | The static site Cloudflare Pages serves (`_headers` turns on cross-origin isolation for threads) |
| `site/app.js` | UI, microphone, file decoding, model download |
| `site/engine/` | TinyASR WebAssembly builds and the worker, copied from TinyASR commit c2e03f2 |
| `tools/serve` | Local server with the same headers: `go run ./tools/serve`, then open http://localhost:8787 |

## Deploy

Pushing `main` deploys to Cloudflare Pages through GitHub Actions. Branches get preview URLs.

## Licence

Apache-2.0. See `NOTICE` for what comes from TinyASR. Hams is an independent project by Pandan Labs, not made or
endorsed by Telegram.

## Tester corrections

Testers tap **صحّح كلمة** under the transcript, tap the wrong word (or the first and last word of a phrase), type
what it should have been, and send. Only that text leaves the device: the marked words, the fix, up to five words
either side, the dialect setting, mic or file, and an optional name. No audio.

- Stored by `functions/api/feedback.js` in the Cloudflare D1 database `hams-feedback` (schema in `migrations/`).
- Read them at `https://pandan-hams.pages.dev/api/feedback?key=<reader key>` (add `&format=csv` for a spreadsheet).
  The reader key is the Pages secret `FEEDBACK_KEY`; the owner's copy is in `~/.config/hams/feedback-key`.
- Tests: `node --test tests/`. Local run with the function: `npx wrangler pages dev --d1 DB=<database id>`.
