# 🐸 หารหรรษา (Hanhansa)

กินด้วยกัน หารกันง่าย ๆ — a small web app for splitting restaurant bills with friends, made for phones. No sign-up, nothing to install.

[![Deploy](https://github.com/inthatku2023/hanhansa-bill-split/actions/workflows/deploy.yml/badge.svg)](https://github.com/inthatku2023/hanhansa-bill-split/actions/workflows/deploy.yml)
&nbsp;**Live:** https://inthatku2023.github.io/hanhansa-bill-split/

![Screens: menu with Service/VAT, Food Quest, room QR, guest payment](docs/images/screens.png)

---

## Contents

- [Features](#features)
- [How it works](#how-it-works)
- [Architecture](#architecture)
- [Project structure](#project-structure)
- [Getting started](#getting-started)
- [Configuration](#configuration)
- [Deployment](#deployment)
- [Testing](#testing)
- [Security & privacy](#security--privacy)
- [Roadmap](#roadmap)

## Features

**For the person who paid**
- Five short steps: people, menu, who ate what, summary, collect money. The next action always sits in a bar at the bottom of the screen.
- Scan the receipt with the camera. Items, prices, service charge and VAT are read on the server, and you check them before they are added.
- Menu items get an emoji from Thai or English keywords and are grouped into food and drinks.
- Food Quest: go through the dishes one at a time and tap who ate each one. There is an "everyone" chip, and free items are skipped.
- Service charge (10%) and VAT (7%) are on by default and can be turned off or changed.
- Upload your PromptPay or bank QR, let friends scan the room QR, then check each slip and confirm the payment.

**For everyone else**
- Scan the room QR, tap your name, and see what you owe next to the payment QR.
- Attach the transfer slip from the bottom bar and follow the status: pending, submitted, confirmed or rejected.

**Details**
- Thai UI built for iPhone Safari: large tap targets, safe-area insets, reduced-motion support.
- Photos (HEIC included) are shrunk to JPEG in the browser before upload.
- Reloading, or iOS discarding the tab, brings you back to the same room and step. The home screen lists your last 10 rooms, and a private owner link opens a room in another browser or device.
- Payment status refreshes when you return to the app, and every 30 seconds on the collect-money screen.

## How it works

```mermaid
sequenceDiagram
    autonumber
    actor Owner as 👑 Owner
    participant App as Web app (GitHub Pages)
    participant API as hanhansa-api (Edge Function)
    actor Guest as 💸 Participant
    Owner->>App: Create room, add people & menu, assign eaters
    App->>API: create-room / save-bill
    Owner->>App: Upload payment QR
    App->>API: upload-qr (private storage)
    Owner-->>Guest: Share join QR / link (?room=CODE)
    Guest->>App: Open link, tap own name
    App->>API: join-room, get-qr (signed URL)
    Guest->>App: Attach transfer slip
    App->>API: submit-payment (private storage)
    Owner->>App: Review slip, check bank app, confirm
    App->>API: owner-slips / confirm-payment
```

## Architecture

| Layer | Technology |
|---|---|
| Frontend | Static HTML, CSS and vanilla JavaScript (`index.html`), hosted on GitHub Pages |
| API | Supabase Edge Functions (TypeScript/Deno): `hanhansa-api`, `hanhansa-ocr` |
| Database | Supabase PostgreSQL: `rooms`, `members`, `items`, `item_shares`, `payments` |
| Files | Supabase Storage, private bucket `payment-files` (payment QRs and slips) |
| OCR | OpenAI-compatible vision LLM behind an API gateway, called only from `hanhansa-ocr` |
| CI/CD | GitHub Actions: builds `config.js` from secrets and deploys to Pages |

```
Browser ──► GitHub Pages (index.html, config.js, vendor/)
   │
   ├──► /functions/v1/hanhansa-api ──► PostgreSQL + Storage (private)
   └──► /functions/v1/hanhansa-ocr ──► LLM gateway (server-side key)
```

The request and response formats for every API action are in [`docs/API_CONTRACT.md`](docs/API_CONTRACT.md).

## Project structure

```
.
├── index.html                  # The whole frontend (markup, styles, script)
├── vendor/qrcode-generator.js  # QR encoder for join codes (MIT, Kazuhiko Arase)
├── docs/
│   ├── API_CONTRACT.md         # Edge Function API contract + backend plan
│   └── images/                 # README screenshots
├── tests/
│   ├── mock-server.mjs         # Local mock of the Edge Functions
│   └── e2e.mjs                 # Playwright end-to-end test (owner + guest)
├── .github/workflows/deploy.yml
├── .env.example                # Configuration template (no real values)
└── package.json                # Dev tooling only (tests, local server)
```

> The Edge Function sources are not in this repository yet. See [Roadmap](#roadmap).

## Getting started

Requirements: **Node.js 20+**.

```bash
npm install
npx playwright install chromium
```

Run the app against the local mock backend (no Supabase account needed):

```bash
npm run dev
```

Then open http://127.0.0.1:8787/. The mock keeps data in memory and also simulates OCR.

## Configuration

| Name | Where | Purpose |
|---|---|---|
| `SUPABASE_URL` | GitHub Actions secret | Project URL, written to `config.js` |
| `SUPABASE_PUBLISHABLE_KEY` | GitHub Actions secret | Publishable (public) key, written to `config.js` |
| `GVT_ENDPOINT`, `GVT_API_KEY`, `AICP_OPENAI_DEPLOYMENT`, `AICP_API_VERSION` | Supabase Edge Function secrets | OCR gateway settings, **server-side only** |

Copy `.env.example` to `.env` for local use. `.env` and `config.js` are git-ignored and must never be committed.

## Deployment

**Frontend:** every push to `main` runs [`deploy.yml`](.github/workflows/deploy.yml). The workflow generates `config.js` from the repository secrets and publishes `index.html` and `vendor/` to GitHub Pages.

**Edge Functions** (from a checkout that contains `supabase/functions/`):

```bash
supabase secrets set --env-file .env
supabase functions deploy hanhansa-api
supabase functions deploy hanhansa-ocr
```

## Testing

```bash
npm test               # full owner + guest flow, 8-digit room codes
npm run test:4digit    # same flow with 4-digit room codes
E2E_SHOTS=shots npm test   # also save screenshots
```

The end-to-end test drives two iPhone-sized browsers (owner and guest) against the mock backend: menu classification (45 names), Service/VAT totals, Food Quest, saving the bill, payment QR upload, decoding the room QR, slip upload, confirmation and reload recovery.

The tests do not touch the real Supabase project, so check the live site after each backend deployment.

## Security & privacy

- There are no accounts. The owner's browser keeps an `owner_token` in local storage, and owner-only actions require it.
- The owner link puts the token in the URL fragment (`#owner=…&key=…`), which browsers do not send to servers. The app strips it from the address bar and checks it with an owner-only call before replacing a saved token. Anyone with the link can act as the owner, so the app warns against sharing it.
- Payment QRs and slips live in a private bucket and are shown through short-lived signed URLs, refreshed when they expire.
- The browser only gets the publishable key. The OCR gateway key and the service-role key stay in Edge Function secrets.
- A slip does not prove the money arrived. The confirm button asks the owner to check their bank app first.

## Roadmap

- [ ] Add the deployed Edge Function sources and database schema to `supabase/`
- [ ] 4-digit room codes, with uniqueness among active rooms, room expiry and rate limiting
- [ ] Use the `vat` / `vat_rate` fields in `save-bill`; consistent satang rounding
- [ ] `reject-payment` action; one active slip per member (no duplicate submissions)
- [ ] Transactional `save-bill`; refuse edits after publishing
- [ ] Rate limiting and stronger guest authorisation on public actions

## Acknowledgements

- [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) by Kazuhiko Arase (MIT), used to draw join QR codes
- [jsQR](https://github.com/cozmo/jsQR) (Apache-2.0), used only in tests to verify the generated QR codes
