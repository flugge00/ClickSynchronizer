# CLAUDE.md

Guidance for Claude Code when working in this repository.

## What this is

ClickSync is a shared metronome web app for bands and rehearsals. One device hosts a session and every other device joins and plays the same click on its own headphones. It is a static site (GitHub Pages, https://www.clicksync.se). The only server-side piece is a small Cloudflare Worker that issues TURN credentials. See [README.md](README.md) for the full feature set and [PLAN.md](PLAN.md) for the original design notes.

## Commands

```sh
npm install
npm run dev      # Vite dev server, http://localhost:5173 (--host for LAN)
npm run build    # tsc --noEmit, then vite build into dist/
npm run check    # typecheck only
npm run preview  # serve the built dist/
```

There is no test suite and no linter. `npm run build` (which typechecks) is the main verification step. For changes to audio or sync, also run the app with `npm run dev` and check it in a browser. Automated tests cannot cover real phone audio.

## Architecture

| File | Role |
|---|---|
| [src/main.ts](src/main.ts) | App state, UI, session flow, settings (the largest file) |
| [src/grid.ts](src/grid.ts) | Pure beat-grid math: next tick, change points, segments |
| [src/setlist.ts](src/setlist.ts) | Setlist songs: validation, share-link encoding (`#/setlist/…`), export file format |
| [src/metronome.ts](src/metronome.ts) | Web Audio lookahead scheduler, click synthesis, sample playback, watchdog and keep-alive |
| [src/clock.ts](src/clock.ts) | NTP-style clock-offset estimation (ping/pong every 2 s, lowest-RTT median) |
| [src/transport.ts](src/transport.ts) | PeerJS wrapper and Direct/Relay route detection. Swap this file to change transport. |
| [src/ice.ts](src/ice.ts) | Fetches TURN credentials from the Worker, falls back to STUN |
| [src/style.css](src/style.css) | All styling for the Classic style |
| [src/score.css](src/score.css) | The Score style (Settings → Style), scoped to `html[data-look="score"]`. Bundles Archivo from `src/assets/fonts/` |
| [src/sounds/](src/sounds/) | VCSL samples (CC0), inlined into the bundle |
| [worker/turn-worker.js](worker/turn-worker.js) | Cloudflare Worker that issues short-lived TURN credentials |
| [index.html](index.html) | Single page shell |
| [public/](public/) | Manifest, service worker (`sw.js`), icons |

### Key design rules

- **No click messages over the network.** The host sends a schedule (bpm, meter, start time in host-clock ms). Each device renders its own clicks with the Web Audio scheduler. Do not add per-beat network messages, because network jitter would then leak into the audio.
- **Changes take effect on a future downbeat**, at least 400 ms ahead, so every device switches on the same beat.
- **Per-device settings stay local**: accents, subdivision, sounds, volume, accent strength and latency offset. The host can push an override to listeners (*Override setting to listeners*), but this never changes the host's own settings.
- **Visuals follow the clock, not the audio.** Beat dots, flash, pocket lock and focus view must keep working even when sound fails.
- **Audio robustness is deliberate.** The watchdog, context rebuild, keep-alive tone and background scheduling in `metronome.ts` exist because phones break Web Audio silently. Change them only with care, and say in the summary what you could not verify on a device.
- **Latency and the tap test** are per headphone pair and saved locally.
- **Avoid unnecessary secondary labels and descriptions** Let the layout do the explaining
- **Never invent testimonials, logos, user counts or stats**

## Conventions

- TypeScript, ES modules (`"type": "module"`), strict mode via [tsconfig.json](tsconfig.json). Keep new code typed. Avoid `any`.
- `vite.config.ts` uses `base: './'`, so asset paths must be relative. Do not add absolute `/` paths.
- Keep the pure timing math in `grid.ts` free of DOM and Web Audio, so it stays easy to reason about.
- Keep dependencies minimal. The runtime dependencies are `peerjs` and `qrcode`.
- Do not add a backend. The app must stay static, apart from the Worker.

## Secrets and files not to commit

- `TURN_SERVER_KEYS.md` is gitignored and holds Cloudflare TURN credentials. Never read it into a response, copy it, or commit it. Keys live in the Worker's secrets.
- `dist/` and `node_modules/` are gitignored. Do not commit build output.
- The root `*.MOV` files (`IMG_0027*.MOV`) are untracked video assets for promo work, not part of the app. Do not commit them, and do not delete them.
- `src/fonts/` (Atkinson Hyperlegible and Barlow Condensed `.woff2` files) is untracked. Ask the user before committing it.
- Check `git status` before committing. There may be uncommitted work in `index.html` and `src/style.css` that is not yours to discard.

## Deployment

Every push to `main` runs [.github/workflows/deploy.yml](.github/workflows/deploy.yml). It runs `npm ci`, then `npm run build`, then publishes `dist/` to GitHub Pages. A push to `main` is therefore a production release. Treat it as one. The Worker is deployed separately in Cloudflare and is not part of this pipeline.

## Working with the user

- The app is used live by a real band. Prefer small, reversible changes, and describe any change to timing, audio or the session protocol clearly, because those are hard to check without a phone.
- When a change affects the public copy in `llms.txt` or the feature list in `README.md`, update those as well.
