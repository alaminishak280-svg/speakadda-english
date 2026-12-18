# SpeakAdda English

A free English speaking practice app: learners choose a level and topic, get
matched with a real partner, and talk live by audio with topic cards, phrase
help, and in-call text chat. Audio only, no camera, 18+ only.

This is an original prototype inspired by the general feature set of
English-practice talk apps. It does not copy any other app's name, logo,
design, or content. "SpeakAdda" is a provisional working name; do a full
trademark and store search before any public launch.

## What works in this version

- Premium mobile-first PWA (installable from Chrome on Android).
- Display name (optional), English level, and practice topic selection.
- Random partner matching that prefers the same level + topic, then widens.
- Private room-code mode for reliable two-phone testing.
- Live peer-to-peer audio with WebRTC: mute/unmute with partner sync,
  call timer, next partner, end call.
- In-call text chat over the WebRTC data channel.
- Conversation topic cards with questions and tap-to-use useful phrases.
- Connection quality badge (round-trip time based) from `getStats`.
- Safety: 18+ confirmation, community rules, block (persisted on device and
  avoided in future matching), report with reason (saved on device in this
  prototype), and clear personal-information warnings.

## Call reliability engineering

- **Perfect negotiation** with deterministic polite/impolite roles derived
  from client IDs, so simultaneous offers cannot deadlock the call.
- **Trickle ICE with candidate buffering** until the remote description is
  set; stale candidates are ignored safely.
- **Multiple free STUN servers** (Google x3, Cloudflare) and an ICE
  candidate pool for faster connection setup.
- **ICE restart with bounded retries** (3 attempts, backoff) on
  `disconnected`/`failed`, with clear searching / connecting / reconnecting /
  connected / failed UI states.
- **Match-claim race protection:** only the lower client ID claims, first
  claim wins, busy users reject, claim timeouts cool down per peer, so one
  user cannot be matched twice.
- **Presence heartbeat + expiry:** seekers announce every 2.5 seconds and
  stale queue entries expire after 8 seconds.
- **Partner-left detection:** explicit bye signal, data-channel close, ICE
  state, and ping/pong heartbeat.
- **Audio handling:** echo cancellation, noise suppression, and automatic
  gain control constraints; remote playback is attempted explicitly and a
  "Tap here to hear your partner" banner appears if autoplay is blocked.
- **Signaling resilience:** automatic broker reconnect with backoff,
  re-subscription after reconnect, and failover between two public brokers.

## How matching and signaling work

There is no app server and no signup. Signaling (queue presence, match
claims, WebRTC offers/answers/ICE candidates) travels over MQTT-over-WSS
through a public broker, using a small hand-written MQTT client
(`js/mqtt-lite.js`, no CDN or build step):

1. Primary broker: `wss://broker.hivemq.com:8884/mqtt`
2. Fallback broker: `wss://broker.emqx.io:8084/mqtt`

Topics are namespaced under `speakadda-english/v1/...` with random client
IDs. Payloads are minimized (display name, level, topic, and WebRTC
signaling data). Audio and chat are peer-to-peer and never pass through the
broker.

### Privacy limits of prototype signaling

A public broker namespace is **not production-private**. Anyone who knows
the topic namespace could observe signaling metadata such as display names
and room codes, or attempt to join queues. Treat display names and room
codes as non-secret, never share personal information in calls or chat, and
move to an authenticated backend before a public launch.

### TURN relay (v1.1)

Version 1.1 adds a free TURN relay so calls connect across symmetric NATs
and restrictive firewalls, after a live test matched but failed ICE with
STUN alone. The relay is the **Metered Open Relay Project**
(https://www.metered.ca/tools/openrelay/), which Metered provides free for
WebRTC applications (20 GB of TURN usage per month on the free tier, ports
80/443, UDP + TCP + TURNS). Short-lived credentials are derived in the
browser from the static-auth host/secret Metered publishes on that page for
public use, using the coturn REST API scheme; no account, signup, or payment
is involved, and no scraped credentials are used.

Limits: the free relay is a shared public service with a monthly cap, so it
can throttle or stop if the cap is hit, and Metered could change or retire
the public static-auth access. Before a public launch, create a free
Metered account (or run coturn) and issue per-user short-lived credentials
from an authenticated backend instead.

## Run it free

Microphone access requires HTTPS (or `localhost`). Any free static HTTPS
host works, for example GitHub Pages, Cloudflare Pages, Netlify, or Vercel
free tiers. Upload this folder as-is; there is no build step.

Local test on a computer:

```bash
cd talknest-english
python3 -m http.server 8000
# open http://localhost:8000 in Chrome
```

Developer signaling override (for local broker testing):
`http://localhost:8000/?broker=ws://127.0.0.1:9001/mqtt`

## Exact two-phone test steps

1. Host the folder on any free HTTPS static host (or use a tunnel to your
   local server for a quick test).
2. Open the link in Chrome on both Android phones. Optionally tap the
   install button / "Add to Home screen".
3. On both phones: enter a display name, pick the same level and topic,
   tick the 18+ rules box.
4. Phone A: tap "Create a room code for me", note the code, tap Join, and
   allow microphone permission.
5. Phone B: type the same room code, tap Join, allow microphone permission.
6. Both phones should show "Connected" with a quality badge and timer.
   Talk, test Mute/Unmute, send a chat message, tap a phrase, use
   "New question", then Next and End.
7. Random matching test: on both phones tap "Find a partner" with the same
   level/topic. With only two users online they should match each other.
8. Safety test: Block on one phone, then search again - the same partner
   must not be matched again on that device.

If a call stays on "Reconnecting" and then fails, tap "Retry call" first;
if it still fails, try the other phone on mobile data vs Wi-Fi.

## Automated tests

```bash
node tests/signaling-test.mjs          # local broker, real MQTT protocol
node tests/signaling-test.mjs --live   # public HiveMQ/EMQX brokers
```

The test connects three simulated learners, verifies exactly-once matching,
third-client race protection, offer/answer signal exchange, and bye
delivery.

## Production gaps before a public launch

- Authenticated backend for accounts, queue, and signaling (replace the
  public broker namespace).
- Own TURN account/credentials (the free public relay has a monthly cap).
- Real moderation: server-side reports, bans, rate limits, abuse detection,
  and a human review process. Current reports/blocks are device-local.
- Age assurance beyond a checkbox, privacy policy, terms, data-deletion
  flow, and Play Store data-safety declarations.
- Android wrapper (for example a Trusted Web Activity) plus a Play Store
  developer account (one-time fee, needs owner approval) if store
  distribution is wanted. The PWA itself is free to host and install.
- Full trademark/name clearance for the final brand.

## Project layout

- `index.html` - app screens (home, searching, call, rules, report)
- `css/styles.css` - premium mobile UI
- `js/app.js` - UI, WebRTC perfect negotiation, ICE restart, chat, safety
- `js/signaling.js` - matchmaking queue, claim race protection, presence
- `js/mqtt-lite.js` - dependency-free MQTT-over-WebSocket client
- `manifest.webmanifest`, `sw.js`, `icons/` - PWA install + offline shell
- `tests/` - automated signaling tests and a local test broker
