# หารหรรษา: API contract

The web app calls one Edge Function, `hanhansa-api`, with
`POST {SUPABASE_URL}/functions/v1/hanhansa-api`, headers `Content-Type: application/json`
and `apikey: <publishable key>`, and a JSON body that names an `action`.
Errors come back as a non-2xx response with `{ "error": "<Thai message shown to the user>" }`.

The source is in [`supabase/functions/hanhansa-api`](../supabase/functions/hanhansa-api/index.ts);
`tests/mock-server.mjs` mirrors it for the UI tests, and `tests/api-smoke.mjs` checks a deployed copy.

| action | request (besides `action`) | response |
|---|---|---|
| `create-room` | – | `201 { room_code, owner_token }` |
| `save-bill` | `room_code, owner_token, members: string[], bills: Bill[]` (see below) | `{ saved, room_code, grand_total }` |
| `join-room` / `status` | `room_code` | `{ room_code, restaurant_name, grand_total, members: [{id, member_name, amount_to_pay, is_paid, payment_status}] }` |
| `upload-qr` | `room_code, owner_token, image_data_url` | `{ saved, qr_url }` |
| `get-qr` | `room_code` | `{ qr_url }`, `null` when none |
| `owner-slips` | `room_code, owner_token` | `{ payments: [{id, member_id, member_name, amount, payment_status, submitted_at, slip_url}] }` |
| `submit-payment` | `room_code, member_id, slip_base64` | `201 { submitted, status, message }` |
| `confirm-payment` | `room_code, owner_token, member_id` | `{ confirmed: true }` |
| `reject-payment` | `room_code, owner_token, member_id` | `{ rejected: true }` |

`payment_status` is one of `pending | submitted | confirmed | rejected`.
Images are data URLs (`image/jpeg`, `png` or `webp`), at most 5 MB after decoding.
Signed URLs last one hour for payment QRs and ten minutes for slips; the app asks again when one expires.

A `Bill` is one receipt or one delivery order:

```js
{
  kind: 'restaurant' | 'delivery', name, app,           // app: 'Grab', 'LINE MAN', ... (delivery only)
  items: [{ name, price, eaters: number[] }],           // eaters are indexes into members
  service, service_rate, vat, vat_rate,                 // dine-in only
  delivery_fee, platform_fee,                           // delivery only, in baht
  discount, discount_type: 'baht' | 'percent',          // delivery only
}
```

Up to 10 bills and 100 items per room. Older clients that send `items` + `service`/`vat` at the top level
are treated as one dine-in bill.

## Rules

- **Room codes** are 4 digits for new rooms; 8-digit codes from before V7 keep working.
  Rooms expire 14 days after creation (`410`), and an expired room's code is freed for reuse.
- **Bill maths**, per bill, then summed per person and rounded half-up to satang:
  - dine-in: `share = Σ(price / eaters) × (1 + service%) × (1 + vat%)`. A rate counts as 0 when its toggle
    is `false`; no `vat` field means 7%.
  - delivery: food shares as above with no Service/VAT (app prices include VAT). The discount (baht, or a
    percent of the food total) becomes a percentage of the food total and comes off everyone's food at that
    rate. `delivery_fee + platform_fee` is split equally among the people who ordered from that bill.
    A discount larger than the food comes off the fees.
- `save-bill` writes everything in one transaction (`save_room_bills()` in SQL) and returns `409` once saved.
  Each bill's settings and totals are kept in `rooms.bills`; `items.bill_no` links items to their bill.
  Every item needs at least one eater; the app gives free items to everyone.
- **Payments:** one row per member. Sending a new slip replaces the old one (the old file is deleted)
  unless the payment is already `confirmed` (`409`). The owner can confirm or reject only a `submitted` slip.
- **Rate limits** (per IP unless noted): 30 room creations an hour, 30 unknown room codes per 10 minutes,
  20 slips per 10 minutes, 20 receipt scans per room an hour. Over the limit: `429`.

## hanhansa-ocr

`POST {SUPABASE_URL}/functions/v1/hanhansa-ocr` with `{ room_code, owner_token, image_data_url }`.
Only the room owner may call it, and only from the GitHub Pages origin.
Works on paper receipts and delivery-app screenshots. Returns `{ restaurant, date, items: [{name, qty, unit_price, total}], subtotal, service_charge, vat, delivery_fee, platform_fee, discount, grand_total, items_total, warnings }`.
The app shows the items for review before adding them.

## Database

Migrations live in [`supabase/migrations`](../supabase/migrations). Every table has row-level security
on with no policies, so only the service role (used by the Edge Functions) can read or write.
The `payment-files` bucket is private.
