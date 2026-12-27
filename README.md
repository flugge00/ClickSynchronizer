# ClickSync

A metronome that keeps a whole group on the **same, tightly synced click**, each musician on their own phone and headphones. It is a static web app (GitHub Pages) with no backend of its own.

## How it works

- **One host, many listeners.** The host connects to each listener over a WebRTC data channel (PeerJS). The free PeerJS cloud is used only to introduce the devices to each other.
- **Clock sync, not "click now" messages.** Each listener estimates the host's clock with NTP-style ping/pong every 2 s. It uses the lowest-RTT samples and takes their median.
- **Scheduled beat grid.** The host sends a short list of segments (`bpm`, meter, start time in host-clock ms). Accents (accent, normal or muted per beat), subdivision and sounds are not shared: each player picks their own, and they are laid over the shared beats on their device. A change takes effect on the next downbeat at least 400 ms ahead, so every device switches on the same beat. Each device plays its own clicks with the Web Audio scheduler.
- **Resilient.** If the host drops, listeners keep playing the grid they already have, and they reconnect automatically. If the host reloads, it reclaims its session code.
- **Latency calibration.** Each device has a latency-offset slider and a tap-along test. The output latency the browser reports is already taken into account. If that reported latency later changes by 20 ms or more, or the audio output device changes, the app shows a warning to re-check.
- **Override setting to listeners.** The host can press and hold a beat, a subdivision or a sound in Settings on a phone, or right-click it on a computer, and pick *Override setting to listeners*. On a beat this sends the host's whole accent pattern; on a subdivision or sound it sends the option pressed. It goes to every listener, including anyone who joins later, and the host's own settings stay as they are. A listener can still change it back, and can turn off *Enable host setting changes* in Settings to keep their own settings.
- **Who's here.** The host sends a roster to every listener, so everyone can see who is in the session and who is muted.
- **Setlist.** *Save current as song* stores the tempo, beats per bar, subdivision and accents under a name, on this device. Tap a song to load it. While playing, it switches on a coming downbeat like any other change, so it needs nothing new in the protocol: listeners get the tempo and beats per bar, and the subdivision and accents only change on the host's own device. If you change a loaded song, a *Save* button appears on it. *Edit* lets you rename, reorder and delete songs, and *Share link*, *Export* and *Import* move a setlist between devices. The link carries the whole setlist in the URL (`#/setlist/…`). Importing a file or opening a link replaces the whole setlist with the imported songs, in their order. The setlist you had is kept on this device, and *Restore previous setlist* (under *Edit*) brings it back. Listeners don't see the setlist.
- **Styles.** Settings → *Style* switches between *Classic* and *Score*. Score looks like sheet music: paper and ink with square corners, the tempo written as ♩ = 120, and the beat row drawn as one bar of notation, with an accent mark (>) on accented beats and a rest on muted ones. The beat being played turns red and gets a bar under it. It works with the light, dark and system themes. Its font, Archivo (SIL Open Font License), is bundled in [src/assets/fonts/](src/assets/fonts/) and only downloads when Score is in use. All of it lives in [src/score.css](src/score.css), scoped to `html[data-look="score"]`, so the classic style is unchanged. It is a per-device setting, like the theme.
- **Keyboard shortcuts.** Space start/stop, ↑/↓ tempo (Shift for ±5), T tap tempo, 1–9 pick a song, Page Down/N and Page Up/P next and previous song (Bluetooth page-turner pedals send these), M mute, F focus view, ? lists them all.

## Sound

- **Volume goes to 300%.** Each click is rendered in advance into a short buffer. 100% is a clean click at full scale. Above that, the click is driven into a soft limiter. The peak can't go past what the phone can output, but the click holds its full level for longer and gets denser, so it is much louder in practice.
- **Sounds.** The default is *Cowbell* on the beats with a *Shaker* on the eighth notes, a setup that sounds like part of the band. *Sharp* (a square-ish 2 kHz click with a crisp edge, made to cut through a band), *Beep* and *Tick* are synthesised electronic clicks. *Wood* (woodblock), *Cowbell* and *Clave* are recordings of real instruments, which sound like part of the band and are easier to groove with. Cowbell cuts through best.
- **Subdivision sound** (per device). *Same* plays a lower, softer copy of the beat sound between the beats. *Shaker*, *Cabasa* (crisper) and *Tamb* (tambourine) run as their own steady layer on every subdivision, a little louder on the beat, under the beat sound, the way a percussionist would play. Cowbell on the beats with a shaker on eighths is a common click setup in studios. **Subdivision volume** sets how loud the subdivisions are.
- **Samples.** The recordings come from the [Versilian Community Sample Library](https://github.com/sgossner/VCSL) (CC0, public domain). They live in [src/sounds/](src/sounds/) as short mono 16-bit WAVs, trimmed to start right on the hit so they are not heard late, and are inlined into the JS bundle so they are always available, offline too. On an accent a recording is pitched up only slightly (at most about 4 semitones), so it still sounds natural.
- **Accent strength** (per device, 0–100%). Sets how much accented beats, normally the 1, stand out: the accent goes up to an octave higher and the other beats down to half volume. 0% makes every beat the same.

## Audio robustness

Phones pause or break Web Audio without telling the page: on iOS, calls, other apps, Siri or headphones connecting can do it. Some devices even keep saying "running" while the audio clock has stopped. The metronome guards against this:

- **Watchdog.** Twice a second it checks that the audio clock is really moving. If not, it resumes the audio, and after 1.5 s it rebuilds the audio context (up to 3 times per incident). If the browser insists on a tap, a red **"Sound is paused"** banner appears, and any tap on the page fixes it.
- **Visuals don't depend on audio.** The beat dots, flash, lock screen and focus view follow the clock directly. If sound fails you still see the beat, and you see that sound is the problem.
- **Keep-alive.** During a session, an inaudible 15 Hz tone at -70 dBFS keeps the audio output open between songs. This stops Chrome from parking the output after silence, keeps Bluetooth from changing latency when it goes idle, and stops Android handing audio focus back to other apps (such as Spotify) every time the click stops.
- **Background.** Scheduling runs from a worker timer. When the page is hidden, it schedules 1.5 s ahead instead of 0.12 s. On Android this lets the click survive a switched-off screen in many cases. iOS always suspends web audio when the screen locks, so use the **pocket lock** instead.
- **Pocket lock.** The padlock button covers the screen in black, blocks every touch, and keeps the screen awake. It shows the current beat and BPM. Slide the knob all the way across to unlock.
- **Focus view.** The button next to the padlock (or the F key) swaps the controls for one big visual beat that fills the screen, for following it while playing. *Pattern* shows one large circle per beat: accents are big and orange, normal beats smaller, muted beats dashed, with the subdivision as small dots. *Pendulum* (the default) is a classic metronome stick that reaches the end of its swing on every beat, with the accent pattern in a row above it. Both are drawn from the shared grid, like the other visuals. On Android the page also goes full screen.

| File | Role |
|---|---|
| [src/grid.ts](src/grid.ts) | Pure beat-grid math: next tick, change points, segments |
| [src/setlist.ts](src/setlist.ts) | Setlist songs: validation, share-link encoding, export file format |
| [src/metronome.ts](src/metronome.ts) | Web Audio lookahead scheduler and click sounds |
| [src/sounds/](src/sounds/) | Instrument samples (VCSL, CC0) |
| [src/clock.ts](src/clock.ts) | Clock-offset estimation |
| [src/transport.ts](src/transport.ts) | PeerJS wrapper and connection-route detection (swap this file to change the transport) |
| [src/ice.ts](src/ice.ts) | Fetches TURN credentials from the Worker, with STUN fallback |
| [worker/turn-worker.js](worker/turn-worker.js) | Cloudflare Worker that issues TURN credentials |
| [src/main.ts](src/main.ts) | App state and UI |

## Develop

```sh
npm install
npm run dev      # http://localhost:5173 (also on your LAN with --host)
npm run build    # typecheck + build to dist/
```

## Deploy

Every push to `main` builds and publishes the app with [.github/workflows/deploy.yml](.github/workflows/deploy.yml). One-time setup: in the repository, go to **Settings → Pages → Source** and select **GitHub Actions**.

The app is served at **https://www.clicksync.se**. The domain is set in **Settings → Pages → Custom domain**, and [public/CNAME](public/CNAME) records it in the repo. The DNS at the registrar has a `CNAME` record for `www` pointing to `flugge00.github.io`, plus `A` records for the bare `clicksync.se` pointing to GitHub's Pages IPs (`185.199.108.153`, `185.199.109.153`, `185.199.110.153`, `185.199.111.153`), so it redirects to `www`.

## Deploying the TURN Worker

Most phones connect straight to each other. On some networks (school or office Wi-Fi, some mobile carriers) that is blocked, and the traffic has to go through a **TURN relay**. ClickSync uses Cloudflare's free TURN service. The TURN secret must not live in the web app, so a tiny Cloudflare Worker ([worker/turn-worker.js](worker/turn-worker.js)) hands out short-lived credentials.

Without the Worker the app still works, using STUN only. Devices that can't connect directly then fail to join.

1. In the Cloudflare dashboard, go to **Realtime → TURN** and create a TURN key. Note the **Token ID** and the **API token**. Keep them out of git. `TURN_SERVER_KEYS.md` is gitignored for this purpose.
2. Go to **Workers & Pages → Create → Worker**, paste in [worker/turn-worker.js](worker/turn-worker.js) and deploy.
3. In the Worker's **Settings → Variables and Secrets**, add these as secrets: `TURN_KEY_ID` (the Token ID) and `TURN_KEY_API_TOKEN` (the API token).
4. Point the app at your Worker. Edit the default in [src/ice.ts](src/ice.ts), or set `VITE_TURN_URL` at build time, for example `VITE_TURN_URL=https://your-worker.workers.dev npm run build`.
5. **Custom domain or fork?** The Worker only answers requests from `https://www.clicksync.se`, `https://flugge00.github.io` and local dev addresses (`localhost`, `192.168.x.x`, `10.x.x.x`). For any other site, add a plain variable `ALLOWED_ORIGINS` to the Worker, e.g. `https://metronome.example.com` (comma-separated for several). Otherwise the request is refused and the app silently falls back to STUN only.

The app asks the Worker once per device per day and caches the credentials in `localStorage`.

### Relay indicator

Each connection shows a small pill: **Direct** (straight between devices, lowest delay) or **Relay** (through Cloudflare, which adds some delay and jitter). The host sees one per listener, and a listener sees its own. If many listeners show Relay and sync looks loose, try another network or the host's hotspot.

## Tips for rehearsals

- Put all phones on the same Wi-Fi (or the host's hotspot).
- Use wired headphones. Bluetooth adds 150–300 ms, so calibrate those devices with the tap test or the slider.
- Mute is remembered on each device, and the host sees who is muted.
- Keep screens on. The app holds a wake lock, but on iPhone the clicks stop if the phone is locked. Tap the **padlock** before the phone goes in a pocket instead of pressing the power button.
- Hard to hear? Turn the phone's media volume all the way up, try the *Sharp* sound, and raise the volume above 100%.
- Can't tell where the 1 is? Raise **Accent strength** in Settings.
- Android and Spotify: if Spotify starts playing when the click stops, force-stop it during rehearsal (Settings → Apps → Spotify → Force stop).
