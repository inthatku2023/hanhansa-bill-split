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
- Several bills in one room, for when the night moves from dinner to dessert, or someone orders in. Each bill keeps its own charges and the totals are added up per person.
- Dine-in bills take Service charge and VAT. Delivery bills (Grab, LINE MAN, foodpanda, Robinhood, ShopeeFood, …) take the delivery fee, the app's service fee and a discount code (in baht or %). The discount is worked out as a percentage of the food total and taken off everyone's food at that same rate; the fees are split equally among the people who ordered.
- Scan a receipt or a screenshot from a delivery app. Items, prices and charges are read on the server, and you check them before they are added, either into the current bill or as a new one.
- Menu items get an emoji from Thai or English keywords and are grouped into food and drinks.
- Food Quest: go through the dishes one at a time and tap who ate each one. There is an "everyone" chip, and free items are skipped.
- Service charge (10%) and VAT (7%) are on by default for dine-in bills and can be turned off or changed.
- Upload your PromptPay or bank QR (the account name is read from it) and let friends scan the room QR. Slips with the right amount and receiver are marked paid automatically; the rest wait for you, with the reason shown.

**For everyone else**
- Scan the room QR, tap your name, and see what you owe next to the payment QR.
- Attach the transfer slip from the bottom bar. If the amount and receiver match, it shows as paid right away; otherwise it waits for the owner.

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
    App->>API: submit-payment (private storage, automatic check)
    Owner->>App: Review slips that did not pass, confirm or undo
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
├── supabase/
│   ├── functions/hanhansa-api/ # Rooms, bills, payments
│   ├── functions/hanhansa-ocr/ # Receipt reading
│   └── migrations/             # Database changes, in order
├── docs/
│   ├── API_CONTRACT.md         # Edge Function API contract + backend plan
│   └── images/                 # README screenshots
├── tests/
│   ├── mock-server.mjs         # Local mock of the Edge Functions
│   ├── e2e.mjs                 # Playwright end-to-end test (owner + guest)
│   └── api-smoke.mjs           # Checks a deployed hanhansa-api against the contract
├── .github/workflows/deploy.yml
├── .env.example                # Configuration template (no real values)
└── package.json                # Dev tooling only (tests, local server)
```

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

**Database:** run the files in `supabase/migrations/` in order (SQL editor or `supabase db push`). They are safe to run again.

**Edge Functions:** both run with JWT verification off, because guests have no login.

```bash
supabase secrets set --env-file .env
supabase functions deploy hanhansa-api --no-verify-jwt
supabase functions deploy hanhansa-ocr --no-verify-jwt
```

After deploying, run the API check against the live project. It creates four throwaway rooms and prints their codes so you can delete them:

```bash
API_URL=https://<project-ref>.supabase.co/functions/v1/hanhansa-api npm run test:api
```

Add `SLIP_TEST=1` to also send a few rendered test slips through the automatic check, and `OCR_URL=…/hanhansa-ocr` to read a receipt and a QR account name. Both make real model calls.

## Testing

```bash
npm test                   # full owner + guest flow, 4-digit room codes
npm run test:8digit        # same flow with 8-digit codes (rooms made before V7)
E2E_SHOTS=shots npm test   # also save screenshots
```

The end-to-end test drives two iPhone-sized browsers (owner and guest) against the mock backend: menu classification (45 names), Service/VAT totals, Food Quest, saving the bill, payment QR upload, decoding the room QR, slip upload, the automatic slip check (passing, short amount, wrong receiver, owner undo), rejecting and confirming a slip, and reload recovery.

These tests never touch the real Supabase project; `npm run test:api` is the one that does.

## Security & privacy

- Room codes are 4 digits and rooms expire after 14 days, so a code can be reused later. Each IP gets 30 wrong codes per 10 minutes, which keeps people from scanning for rooms. Room creation, slip uploads and receipt scans are rate-limited too.
- There are no accounts. The owner's browser keeps an `owner_token` in local storage, and owner-only actions require it.
- The owner link puts the token in the URL fragment (`#owner=…&key=…`), which browsers do not send to servers. The app strips it from the address bar and checks it with an owner-only call before replacing a saved token. Anyone with the link can act as the owner, so the app warns against sharing it.
- Payment QRs and slips live in a private bucket and are shown through short-lived signed URLs, refreshed when they expire.
- The browser only gets the publishable key. The OCR gateway key and the service-role key stay in Edge Function secrets.
- The automatic check reads the slip picture only: it compares the amount, the receiver's name, the date and the reference number, and refuses a reference used before. It cannot tell an edited slip from a real one, so it does not prove the money arrived. The owner can undo any confirmation, and confirming by hand still asks them to check their bank app.

## Roadmap

- [x] Edge Function sources and migrations in `supabase/`
- [x] 4-digit room codes with expiry and rate limiting
- [x] Service/VAT settings saved with the bill; satang rounding matches the app
- [x] Owner can reject a slip; one slip per person, locked once confirmed
- [x] `save-bill` runs in one transaction and refuses a second save
- [ ] Remove photos of expired rooms from storage
- [x] Several bills per room; delivery bills with fees and discount codes
- [x] Automatic slip check (amount, receiver name, date, reused slips)
- [ ] Check slips with the bank through a slip-verification service
- [ ] Let the owner edit a bill after saving it

## Acknowledgements

- [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) by Kazuhiko Arase (MIT), used to draw join QR codes
- [jsQR](https://github.com/cozmo/jsQR) (Apache-2.0), used only in tests to verify the generated QR codes
