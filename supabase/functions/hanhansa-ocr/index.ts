// hanhansa-ocr: reads a receipt photo or delivery-app screenshot with a vision LLM behind an OpenAI-compatible
// gateway, or, with mode "qr-name", the account name printed on a payment QR. Only the room owner may call it. The gateway key never leaves the server.
// Secrets: GVT_ENDPOINT, GVT_API_KEY, AICP_OPENAI_DEPLOYMENT, AICP_API_VERSION, and optionally
// AICP_REASONING_EFFORT and GVT_KEY_HEADER (a second header the gateway reads the key from).
import { createClient } from 'npm:@supabase/supabase-js@2'

const ALLOWED_ORIGIN = 'https://inthatku2023.github.io'
const OCR_PER_ROOM_PER_HOUR = 20
const cors = {
  'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
  'Access-Control-Allow-Headers': 'apikey, authorization, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json',
}
const respond = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: cors })
const fail = (message: string, status = 400) => respond({ error: message }, status)
const READ_FAILED = 'อ่านใบเสร็จไม่สำเร็จ ลองใหม่หรือพิมพ์เมนูเอง'

const sha256 = async (text: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))))
    .map(x => x.toString(16).padStart(2, '0')).join('')
const numberOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null
  const n = typeof v === 'string' ? Number(v.replace(/,/g, '')) : Number(v)
  return Number.isFinite(n) && n >= 0 && n <= 10_000_000 ? n : null
}

const prompt = `Read the attached restaurant receipt or food-delivery order (Grab, LINE MAN, foodpanda, Robinhood, ShopeeFood, ...), in Thai or English. Return valid JSON only, no markdown:
{"restaurant":null,"date":null,"items":[{"name":"string","qty":1,"unit_price":0,"total":0}],"subtotal":null,"service_charge":null,"vat":null,"delivery_fee":null,"platform_fee":null,"discount":null,"grand_total":null,"currency":"THB"}
Keep menu names as printed. Numbers only (no commas/currency symbols). Do not invent menu items or values.
Items are food and drink lines only: never put totals, tax, fees or discounts in items.
delivery_fee is the delivery charge. platform_fee is any app service, small-order or packaging fee. discount is the sum of all discounts, promo codes and vouchers, as a positive number.
Use null when missing. If unreadable return items []. JSON only.`

const qrPrompt = `The image is a Thai payment QR (PromptPay or a bank app's "receive money" QR). Return valid JSON only, no markdown:
{"account_name":null}
account_name is the receiving person or shop name printed on the image, as printed, without the bank name or account number. Use null if no name is printed. JSON only.`

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors })
  if (req.method !== 'POST') return fail('ใช้ได้เฉพาะ POST', 405)
  try {
    if (req.headers.get('origin') !== ALLOWED_ORIGIN) return fail('ไม่อนุญาตให้เรียกจากที่นี่', 403)
    let body: any
    try { body = await req.json() } catch { return fail('ข้อมูลที่ส่งมาไม่ถูกต้อง') }
    const code = String(body?.room_code ?? '')
    if (!/^(\d{4}|\d{8})$/.test(code)) return fail('รหัสห้องไม่ถูกต้อง')
    if (typeof body.owner_token !== 'string' || body.owner_token.length < 30) return fail('ไม่มีสิทธิ์ทำรายการนี้', 403)

    const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } })
    const { data: room, error: lookupError } = await db.from('rooms').select('owner_token_hash,expires_at').eq('room_code', code).maybeSingle()
    if (lookupError) throw lookupError
    if (!room || (await sha256(body.owner_token)) !== room.owner_token_hash) return fail('ไม่มีสิทธิ์ทำรายการนี้', 403)
    if (room.expires_at && new Date(room.expires_at).getTime() <= Date.now()) return fail('ห้องนี้หมดอายุแล้ว', 410)

    const { data: used, error: limitError } = await db.rpc('rate_limit_hit', { p_key: 'ocr:' + code, p_window_seconds: 3600, p_increment: true })
    if (limitError) console.error('rate limit', limitError.message)
    else if (Number(used) > OCR_PER_ROOM_PER_HOUR) return fail('สแกนใบเสร็จบ่อยเกินไป รอสักพักหรือพิมพ์เมนูเอง', 429)

    const qrMode = body.mode === 'qr-name'
    const dataUrl = body.image_data_url
    if (typeof dataUrl !== 'string' || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(dataUrl)) return fail('แนบได้เฉพาะรูป JPEG, PNG หรือ WEBP')
    if (dataUrl.length > 9_000_000) return fail('รูปใหญ่เกินไป', 413)

    const apiKey = Deno.env.get('GVT_API_KEY')
    const endpoint = (Deno.env.get('GVT_ENDPOINT') || '').replace(/\/$/, '')
    const deployment = Deno.env.get('AICP_OPENAI_DEPLOYMENT')
    if (!apiKey || !endpoint || !deployment) {
      console.error('OCR secrets missing')
      return fail('ตอนนี้ยังสแกนใบเสร็จไม่ได้ พิมพ์เมนูเองไปก่อน', 503)
    }
    const version = Deno.env.get('AICP_API_VERSION') || '2024-10-21'
    const effort = Deno.env.get('AICP_REASONING_EFFORT') || 'medium'
    const headers: Record<string, string> = { 'api-key': apiKey, 'Content-Type': 'application/json' }
    const extraKeyHeader = Deno.env.get('GVT_KEY_HEADER')
    if (extraKeyHeader) headers[extraKeyHeader] = apiKey
    const url = `${endpoint}/openai/deployments/${encodeURIComponent(deployment)}/chat/completions?api-version=${encodeURIComponent(version)}`
    const payload: Record<string, unknown> = {
      messages: [{ role: 'user', content: [{ type: 'text', text: qrMode ? qrPrompt : prompt }, { type: 'image_url', image_url: { url: dataUrl, detail: 'high' } }] }],
      response_format: { type: 'json_object' },
      max_completion_tokens: 4000,
      reasoning_effort: effort,
    }

    // Some deployments reject optional parameters; drop the one named in the error and retry.
    let answer: Response | null = null
    for (let i = 0; i < 4; i++) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 65_000)
      try {
        answer = await fetch(url, {
          method: 'POST',
          signal: controller.signal,
          headers,
          body: JSON.stringify(payload),
        })
      } finally { clearTimeout(timer) }
      if (answer.status === 400) {
        const text = await answer.text()
        const removable = ['reasoning_effort', 'response_format', 'max_completion_tokens'].find(k => k in payload && text.includes(k))
        if (removable) { delete payload[removable]; continue }
      }
      break
    }
    if (!answer || !answer.ok) {
      console.error('OCR gateway status', answer?.status)
      return fail(READ_FAILED, 502)
    }

    const completion = await answer.json()
    const text = completion?.choices?.[0]?.message?.content
    const first = typeof text === 'string' ? text.indexOf('{') : -1
    const last = typeof text === 'string' ? text.lastIndexOf('}') : -1
    if (first < 0 || last <= first) return fail(READ_FAILED, 502)
    const parsed = JSON.parse(text.slice(first, last + 1))
    if (qrMode) {
      const name = typeof parsed.account_name === 'string' ? parsed.account_name.replace(/\s+/g, ' ').trim().slice(0, 80) : ''
      return respond({ account_name: name || null })
    }
    if (!Array.isArray(parsed.items)) return fail(READ_FAILED, 502)

    const items = parsed.items.slice(0, 100).flatMap((item: any) => {
      if (!item || typeof item !== 'object') return []
      const qty = numberOrNull(item.qty) ?? 1
      const unit = numberOrNull(item.unit_price)
      const total = numberOrNull(item.total) ?? (unit === null ? null : qty * unit)
      if (qty <= 0 || qty > 100 || total === null || total > 1_000_000) return []
      return [{ name: String(item.name || 'เมนู').slice(0, 120), qty, unit_price: unit, total }]
    })
    const subtotal = numberOrNull(parsed.subtotal)
    const service = numberOrNull(parsed.service_charge)
    const vat = numberOrNull(parsed.vat)
    const deliveryFee = numberOrNull(parsed.delivery_fee)
    const platformFee = numberOrNull(parsed.platform_fee)
    const discount = numberOrNull(parsed.discount)
    const grand = numberOrNull(parsed.grand_total)
    const itemsTotal = items.reduce((sum: number, item: any) => sum + item.total, 0)
    const expected = itemsTotal + (service ?? 0) + (vat ?? 0) + (deliveryFee ?? 0) + (platformFee ?? 0) - (discount ?? 0)
    const warnings: string[] = []
    if (subtotal !== null && Math.abs(itemsTotal - subtotal) > 1.01) warnings.push('ราคารวมเมนูไม่ตรงกับยอดก่อน Service/VAT')
    if (grand !== null && Math.abs(expected - grand) > 1.01) warnings.push('ยอดสุทธิไม่ตรงกับใบเสร็จ')
    return respond({
      restaurant: typeof parsed.restaurant === 'string' ? parsed.restaurant.slice(0, 150) : null,
      date: parsed.date ?? null,
      items, subtotal, service_charge: service, vat, delivery_fee: deliveryFee, platform_fee: platformFee, discount, grand_total: grand,
      items_total: Math.round(itemsTotal * 100) / 100,
      warnings,
    })
  } catch (e) {
    console.error('hanhansa-ocr', e instanceof Error ? e.name : 'unknown')
    return fail(READ_FAILED, 502)
  }
})
