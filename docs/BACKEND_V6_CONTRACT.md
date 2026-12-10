# หารหรรษา: API contract that the frontend expects (V6.1)

The frontend (`index.html`) calls **one** Edge Function, `hanhansa-api`, with
`POST {SUPABASE_URL}/functions/v1/hanhansa-api`, headers `Content-Type: application/json`
and `apikey: <publishable key>`, and a JSON body containing `action`.
Errors must be returned as a non-2xx response with `{ "error": "<Thai message for users>" }`.

> The deployed backend source is **not in this repo yet**. The frontend was tested
> against `tests/mock-server.mjs`, which implements this contract. It was not tested against production.

| action | request (besides `action`) | response used by the UI |
|---|---|---|
| `create-room` | – | `{ room_code, owner_token }` |
| `save-bill` | `room_code, owner_token, members: string[], items: [{name, price, eaters: number[]}], service: bool, service_rate: number, vat: bool, vat_rate: number` | `{ room_code }` |
| `join-room` | `room_code` | `{ room_code, members: [{id, member_name, amount_to_pay, payment_status}], grand_total }` |
| `status` | `room_code` | `{ members: [...same...], grand_total }` (`room_code` optional) |
| `submit-payment` | `room_code, member_id, slip_base64` (data URL, always `image/jpeg` now, ≤ ~1 MB) | `{ message }` |
| `confirm-payment` | `room_code, owner_token, member_id` | any 2xx |
| `upload-qr` | `room_code, owner_token, image_data_url` (data URL, `image/jpeg`) | `{ qr_url }` (signed URL) |
| `get-qr` | `room_code` | `{ qr_url }` or `{ qr_url: null }` when not uploaded |
| `owner-slips` | `room_code, owner_token` | `{ payments: [{member_id, member_name, amount, payment_status, slip_url}] }` |

`payment_status` ∈ `pending | submitted | confirmed | rejected`.

## New in V6.1 frontend (backend should follow)

1. **`vat` / `vat_rate` are now sent by `save-bill`.** Previously the UI ignored the VAT
   toggle and always used 7%. The backend must compute
   `share = Σ(price / eaters) × (1 + service_rate%) × (1 + vat_rate%)`, using 0 when a toggle is off.
   After publishing, the UI compares the server `grand_total` with its own total and shows a
   warning if they differ, so a backend that ignores `vat` will be visible right away.
2. **Join link / QR:** `https://<pages-host>/hanhansa-bill-split/?room=<code>` opens the guest
   view and calls `join-room` automatically. No backend change is needed.
3. **Room codes:** the UI accepts **4 or 8 digits**. Changing generation to 4 digits is a backend change (below).

## Planned backend changes (next step, after the deployed source is in the repo)

- **4-digit room codes.** Only 10,000 codes exist, so we need all of these together:
  generate unique codes among *active* rooms only (retry on collision), expire rooms
  (e.g. 7 days after creation), and rate-limit `join-room`/`status`/`get-qr` per IP so codes
  can't be enumerated. The QR join link means people rarely type the code anyway.
- `reject-payment` action (owner), so the guest can re-submit; the UI already displays `rejected`.
- Prevent duplicate `submit-payment` rows (upsert per member; refuse when `confirmed`).
- Make `save-bill` transactional (an RPC/SQL function) and refuse when already published.
- Use the `vat`/`vat_rate` fields; round each share to satang consistently.

## How to put the deployed backend into this repo (owner runs this once)

```bash
npm i -g supabase            # or: brew install supabase/tap/supabase
supabase login
supabase functions download hanhansa-api --project-ref <PROJECT_REF>
supabase functions download hanhansa-ocr --project-ref <PROJECT_REF>
```

This creates `supabase/functions/<name>/index.ts`. Check that it contains **no secrets**
(GVT_API_KEY must come from `Deno.env.get`), then commit it.
The database schema (no data) can be exported with `supabase db dump --schema public -f supabase/schema.sql`.
