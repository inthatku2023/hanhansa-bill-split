# 🐸 หารหรรษา (Hanhansa)

**กินด้วยกัน หารกันง่ายนิดเดียว.** A mobile-first web app for splitting restaurant bills with friends. No sign-up and no app install.

[![Deploy](https://github.com/inthatku2023/hanhansa-bill-split/actions/workflows/deploy.yml/badge.svg)](https://github.com/inthatku2023/hanhansa-bill-split/actions/workflows/deploy.yml)
&nbsp;**Live:** https://inthatku2023.github.io/hanhansa-bill-split/

![Hanhansa screens: menu with Service/VAT, Food Quest, invite QR, guest payment](docs/images/screens.png)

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

**Bill owner 👑**
- **Step-by-step flow:** People → Menu → Who ate → Summary → Collect money. Each screen shows one primary action in a sticky bottom bar.
- **Receipt scanning:** take a photo and the server-side OCR extracts items, prices, service charge, VAT and totals. The owner reviews everything before it is used.
- **Food & drink grouping:** native emoji icons from Thai/English keywords (🍱 food first, then 🧋 drinks).
- **Food Quest:** assign eaters one dish at a time, with a progress bar and an "everyone" shortcut. Zero-price items are skipped.
- **Optional Service charge (10%) and VAT (7%)**, both on by default, with a live bill total.
- **Collect money:** upload a payment QR (PromptPay or bank), share a **join QR or link**, review slips inline and confirm each payment.

**Participant 💸**
- Scan the join QR, tap your own name, see the amount you owe and the owner's payment QR.
- Attach a transfer slip from the bottom bar (sent automatically) and follow the status: `pending → submitted → confirmed / rejected`.

**General**
- Thai UI optimised for iPhone Safari: large tap targets, safe-area aware, honours reduced motion.
- Images are resized to compact JPEG in the browser (HEIC supported) before upload.
- **Never lose a room:** after a reload (or when iOS reloads the tab) the app returns to the same room and step. Home lists up to 10 **"my rooms"**, and a private **owner recovery link** restores owner access in another browser or on another device.
- The status refreshes automatically when you come back to the app, and every 30 s while the owner is on the collect-money screen.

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

The end-to-end test runs two iPhone-sized browsers against the mock backend. It covers emoji/group classification (45 menu names), Service/VAT totals, Food Quest, publishing, payment QR upload, decoding the join QR, slip submission, owner confirmation and reload recovery.

> These tests use the **mock** backend. Check behaviour against the real Supabase project separately after each deployment.

## Security & privacy

- No user accounts. The bill owner holds an `owner_token` in the browser's local storage, which authorises owner-only actions.
- The owner recovery link carries the token in the URL **fragment** (`#owner=…&key=…`). Browsers never send the fragment to a server, and the app removes it from the address bar after opening. The key is checked with an owner-only call before it replaces a saved one. Anyone holding this link can act as the owner, so the UI tells the owner not to share it.
- Payment QRs and slips are stored in a **private** bucket and served via short-lived signed URLs. Expired links are fetched again automatically.
- Only the publishable key is sent to the browser. LLM gateway keys and the service-role key stay in Edge Function secrets.
- **A slip is not proof of payment.** The owner must check the actual bank transaction before confirming, and the UI says so at the point of confirmation.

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
