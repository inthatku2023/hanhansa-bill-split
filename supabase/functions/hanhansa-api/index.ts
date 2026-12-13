// hanhansa-api: rooms, bills and payments for the Hanhansa web app.
// Deployed with verify_jwt off: guests have no login. The room code is the guest's
// capability; owner actions need the owner token, stored here only as a SHA-256 hash.
// Slips are read by the same vision gateway as hanhansa-ocr (secrets GVT_ENDPOINT, GVT_API_KEY,
// AICP_OPENAI_DEPLOYMENT, ...). A slip whose amount, receiver and reference pass is confirmed
// without the owner. That reads the picture only: it cannot prove the money arrived.
import { createClient } from 'npm:@supabase/supabase-js@2'

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false },
})
const BUCKET = 'payment-files'
const ROOM_CODE_RE = /^(\d{4}|\d{8})$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const IMAGE_RE = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const SHORT_CODE_TRIES = 25

const cors = {
  'Access-Control-Allow-Origin': 'https://inthatku2023.github.io',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
}

class UserError extends Error {
  constructor(message: string, public status = 400) { super(message) }
}

const reply = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: cors })
const fail = (message: string, status = 400) => reply({ error: message }, status)

const sha256 = async (value: string) => {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))
  return Array.from(bytes).map(x => x.toString(16).padStart(2, '0')).join('')
}
const randomDigits = (n: number) => {
  const max = 10 ** n
  return String(crypto.getRandomValues(new Uint32Array(1))[0] % (max - max / 10) + max / 10)
}
// Half-up to satang, matching the web app. The epsilon absorbs float error.
const round2 = (n: number) => Math.sign(n) * Math.round(Math.abs(n) * 100 + 1e-6) / 100
const rate = (enabled: unknown, value: unknown, fallback: number) => {
  if (enabled === false) return 0
  const n = value === undefined || value === null || value === '' ? fallback : Number(value)
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new UserError('อัตรา Service/VAT ต้องอยู่ระหว่าง 0–100')
  return n
}
const price = (value: unknown) => {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0 || n > 1_000_000) throw new UserError('ราคาเมนูไม่ถูกต้อง')
  return round2(n)
}
const decodeImage = (dataUrl: unknown) => {
  const m = String(dataUrl || '').match(IMAGE_RE)
  if (!m) throw new UserError('แนบได้เฉพาะรูป JPEG, PNG หรือ WEBP')
  const bytes = Uint8Array.from(atob(m[2]), c => c.charCodeAt(0))
  if (bytes.length > MAX_IMAGE_BYTES) throw new UserError('รูปใหญ่เกิน 5 MB', 413)
  const ext = m[1] === 'jpeg' ? 'jpg' : m[1]
  return { bytes, ext, contentType: `image/${m[1]}` }
}
const signedUrl = async (path: string, seconds: number) => {
  const { data, error } = await db.storage.from(BUCKET).createSignedUrl(path, seconds)
  if (error) throw error
  return data.signedUrl
}

const clientKey = async (req: Request) => {
  const ip = (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown'
  return (await sha256('hanhansa:' + ip)).slice(0, 32)
}
// Counts a hit and returns the total for the current window. Fails open so a
// rate-limit problem never takes the app down.
const hits = async (key: string, windowSeconds: number, increment = true) => {
  const { data, error } = await db.rpc('rate_limit_hit', { p_key: key, p_window_seconds: windowSeconds, p_increment: increment })
  if (error) { console.error('rate limit', error.message); return 0 }
  return Number(data) || 0
}
const TOO_MANY = 'มีการใช้งานถี่เกินไป รอสักครู่แล้วลองใหม่'

const isOwner = async (room: any, supplied: unknown) =>
  typeof supplied === 'string' && supplied.length >= 30 && (await sha256(supplied)) === room.owner_token_hash
const requireOwner = async (room: any, supplied: unknown) => {
  if (!(await isOwner(room, supplied))) throw new UserError('ไม่มีสิทธิ์ทำรายการนี้ ต้องเป็นคนเปิดบิล', 403)
}

const findRoom = async (code: string) => {
  const { data, error } = await db.from('rooms').select('*').eq('room_code', code).maybeSingle()
  if (error) throw error
  return data
}
const memberList = async (roomId: string) => {
  const { data, error } = await db.from('members')
    .select('id,member_name,amount_to_pay,is_paid').eq('room_id', roomId).order('created_at').order('id')
  if (error) throw error
  return data || []
}
const paymentFor = async (memberId: string) => {
  const { data, error } = await db.from('payments').select('*').eq('member_id', memberId).maybeSingle()
  if (error) throw error
  return data
}

// Calls the vision model and returns its JSON answer, or null when it is unavailable.
async function readImage(prompt: string, dataUrl: string): Promise<any | null> {
  const apiKey = Deno.env.get('GVT_API_KEY')
  const endpoint = (Deno.env.get('GVT_ENDPOINT') || '').replace(/\/$/, '')
  const deployment = Deno.env.get('AICP_OPENAI_DEPLOYMENT')
  if (!apiKey || !endpoint || !deployment) { console.error('vision secrets missing'); return null }
  const version = Deno.env.get('AICP_API_VERSION') || '2024-10-21'
  const headers: Record<string, string> = { 'api-key': apiKey, 'Content-Type': 'application/json' }
  const extraKeyHeader = Deno.env.get('GVT_KEY_HEADER')
  if (extraKeyHeader) headers[extraKeyHeader] = apiKey
  const url = `${endpoint}/openai/deployments/${encodeURIComponent(deployment)}/chat/completions?api-version=${encodeURIComponent(version)}`
  const payload: Record<string, unknown> = {
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: dataUrl, detail: 'high' } }] }],
    response_format: { type: 'json_object' },
    max_completion_tokens: 2000,
    reasoning_effort: Deno.env.get('AICP_REASONING_EFFORT') || 'medium',
  }
  try {
    let answer: Response | null = null
    for (let i = 0; i < 4; i++) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 60_000)
      try {
        answer = await fetch(url, { method: 'POST', signal: controller.signal, headers, body: JSON.stringify(payload) })
      } finally { clearTimeout(timer) }
      if (answer.status === 400) {
        const text = await answer.text()
        const removable = ['reasoning_effort', 'response_format', 'max_completion_tokens'].find(k => k in payload && text.includes(k))
        if (removable) { delete payload[removable]; continue }
      }
      break
    }
    if (!answer || !answer.ok) { console.error('vision status', answer?.status); return null }
    const text = (await answer.json())?.choices?.[0]?.message?.content
    if (typeof text !== 'string') return null
    const first = text.indexOf('{'), last = text.lastIndexOf('}')
    return first >= 0 && last > first ? JSON.parse(text.slice(first, last + 1)) : null
  } catch (e) {
    console.error('vision', e instanceof Error ? e.name : 'unknown')
    return null
  }
}

const slipPrompt = (expected: string) => `The image should be a Thai bank or e-wallet transfer slip. Return valid JSON only, no markdown:
{"is_slip":true,"amount":null,"receiver_name":null,"receiver_account":null,"sender_name":null,"datetime":null,"ref":null,"receiver_matches":null}
amount: the amount transferred in THB, a number only.
receiver_name: the recipient (ผู้รับ / ไปยัง / To) exactly as printed, masked or cut-off letters included.
datetime: ISO 8601 with +07:00, Gregorian year (Buddhist 2569 or 69 is 2026).
ref: the transaction reference (เลขที่รายการ / รหัสอ้างอิง / Ref no.) as printed.
receiver_matches: true if the recipient could be the same person or account name as ${JSON.stringify(expected)} (Thai or English spelling, titles, masked or cut-off letters are fine), false if clearly someone else, null if unsure.
is_slip is false for anything that is not a completed transfer slip. Use null when missing. JSON only.`

const TITLE_RE = /^(นางสาว|นาง|นาย|น\.ส\.?|ด\.ช\.?|ด\.ญ\.?|mrs\.?|mr\.?|ms\.?|miss)\s*/i
const nameTokens = (value: string) =>
  value.toLowerCase().replace(TITLE_RE, '').replace(/[.*•×_-]+$/g, '').replace(/[.,]/g, ' ')
    .split(/\s+/).map(t => t.replace(/[*•×_]+/g, '')).filter(Boolean)
// The slip shows the receiver's first name and part of the surname, e.g. "นาย สมชาย ใ".
const sameName = (expected: string, printed: string) => {
  const want = nameTokens(expected), got = nameTokens(printed)
  if (!want.length || !got.length) return false
  const prefix = (a: string, b: string) => a.length >= 2 && b.length >= 2 && (a.startsWith(b) || b.startsWith(a))
  if (!(want[0] === got[0] || prefix(want[0], got[0]))) return false
  return want.length < 2 || got.length < 2 || want[1].startsWith(got[1]) || got[1].startsWith(want[1])
}
const slipRef = (value: unknown) => {
  const ref = String(value ?? '').replace(/[\s-]/g, '').toUpperCase()
  return ref.length >= 6 && ref.length <= 64 ? ref : null
}

async function checkSlip(room: any, member: any, dataUrl: string) {
  const reasons: string[] = []
  const expected = String(room.receiver_name || '').trim()
  // Without the owner's account name a slip can never pass, so skip the read.
  if (!expected) return { passed: false, ref: null, check: { reasons: ['คนเปิดบิลยังไม่ได้ใส่ชื่อบัญชีรับเงิน'] } }
  const read = await readImage(slipPrompt(expected), dataUrl)
  if (!read) return { passed: false, ref: null, check: { reasons: ['ระบบตรวจสลิปไม่ว่าง รอคนเปิดบิลเช็ก'] } }

  const amount = Number(String(read.amount ?? '').replace(/,/g, ''))
  const printed = typeof read.receiver_name === 'string' ? read.receiver_name.slice(0, 120) : null
  const ref = slipRef(read.ref)
  const when = read.datetime ? new Date(String(read.datetime)) : null
  if (read.is_slip === false) reasons.push('รูปนี้ไม่ใช่สลิปโอนเงิน')
  else {
    const due = Number(member.amount_to_pay)
    if (!Number.isFinite(amount) || amount <= 0) reasons.push('อ่านยอดในสลิปไม่ได้')
    else if (amount + 0.009 < due) reasons.push(`ยอดในสลิป ${amount.toFixed(2)} บาท น้อยกว่ายอดที่ต้องจ่าย ${due.toFixed(2)} บาท`)
    if (!printed) reasons.push('อ่านชื่อผู้รับในสลิปไม่ได้')
    else if (!sameName(expected, printed) && read.receiver_matches !== true) reasons.push(`ชื่อผู้รับในสลิป (${printed}) ไม่ตรงกับ ${expected}`)
    if (when && Number.isFinite(when.getTime())) {
      if (when.getTime() < new Date(room.created_at).getTime() - 86_400_000) reasons.push('สลิปนี้เก่ากว่าวันที่เปิดบิล')
      else if (when.getTime() > Date.now() + 86_400_000) reasons.push('วันที่ในสลิปไม่ถูกต้อง')
    }
    if (ref) {
      const { data, error } = await db.from('payments').select('id').eq('slip_ref', ref).neq('member_id', member.id).limit(1)
      if (error) throw error
      if (data?.length) reasons.push('สลิปนี้เคยใช้จ่ายไปแล้ว')
    }
  }
  return {
    passed: reasons.length === 0,
    ref,
    check: { reasons, amount: Number.isFinite(amount) ? amount : null, receiver_name: printed, datetime: read.datetime ?? null, ref },
  }
}

async function createRoom(req: Request) {
  if ((await hits('create:' + await clientKey(req), 3600)) > 30) throw new UserError(TOO_MANY, 429)
  const ownerToken = crypto.randomUUID() + crypto.randomUUID()
  const owner_token_hash = await sha256(ownerToken)
  for (let i = 0; i < SHORT_CODE_TRIES + 8; i++) {
    const code = randomDigits(i < SHORT_CODE_TRIES ? 4 : 8)
    // An expired room gives its code back: rename it to something no lookup matches.
    const { data: old, error: oldError } = await db.from('rooms').select('id,expires_at').eq('room_code', code).maybeSingle()
    if (oldError) throw oldError
    if (old) {
      if (new Date(old.expires_at).getTime() > Date.now()) continue
      const { error: renameError } = await db.from('rooms')
        .update({ room_code: 'x' + old.id.replace(/-/g, '').slice(0, 7), status: 'expired' }).eq('id', old.id)
      if (renameError) { if (renameError.code === '23505') continue; throw renameError }
    }
    const { data, error } = await db.from('rooms')
      .insert({ room_code: code, owner_token_hash, status: 'active' }).select('room_code').single()
    if (!error) return reply({ room_code: data.room_code, owner_token: ownerToken }, 201)
    if (error.code !== '23505') throw error
  }
  throw new UserError('สร้างห้องไม่ได้ตอนนี้ ลองใหม่อีกครั้ง', 503)
}

const MAX_BILLS = 10
const MAX_ITEMS = 100
const fee = (value: unknown, label: string) => {
  const n = value === undefined || value === null || value === '' ? 0 : Number(value)
  if (!Number.isFinite(n) || n < 0 || n > 100_000) throw new UserError(label + 'ไม่ถูกต้อง')
  return round2(n)
}

type Item = { name: string, total: number, eaters: number[], share: number }
type Bill = {
  kind: 'restaurant' | 'delivery', name: string, app: string, items: Item[],
  serviceRate: number, vatRate: number, deliveryFee: number, platformFee: number,
  discount: number, discountType: 'baht' | 'percent',
}

function parseBill(raw: any, memberCount: number): Bill {
  const items = Array.isArray(raw?.items) ? raw.items : []
  if (!items.length) throw new UserError('มีบิลที่ยังไม่มีเมนู')
  const rows: Item[] = items.map((item: any) => {
    const eaters = [...new Set((Array.isArray(item?.eaters) ? item.eaters : []).map(Number))] as number[]
    const total = price(item?.price)
    return { name: String(item?.name || '').trim().slice(0, 100), total, eaters, share: eaters.length ? round2(total / eaters.length) : 0 }
  })
  if (rows.some(x => !x.name || !x.eaters.length || x.eaters.some(i => !Number.isInteger(i) || i < 0 || i >= memberCount))) {
    throw new UserError('ยังมีเมนูที่ไม่ได้เลือกคนกิน')
  }
  const kind = raw?.kind === 'delivery' ? 'delivery' : 'restaurant'
  const discountType = raw?.discount_type === 'percent' ? 'percent' : 'baht'
  return {
    kind,
    name: String(raw?.name || '').trim().slice(0, 60),
    app: String(raw?.app || '').trim().slice(0, 30),
    items: rows,
    serviceRate: kind === 'restaurant' ? rate(raw?.service, raw?.service_rate, 0) : 0,
    vatRate: kind === 'restaurant' ? rate(raw?.vat, raw?.vat_rate, 7) : 0,
    deliveryFee: kind === 'delivery' ? fee(raw?.delivery_fee, 'ค่าส่ง') : 0,
    platformFee: kind === 'delivery' ? fee(raw?.platform_fee, 'ค่าบริการ') : 0,
    discount: kind !== 'delivery' ? 0 : discountType === 'percent' ? rate(true, raw?.discount ?? 0, 0) : fee(raw?.discount, 'ส่วนลด'),
    discountType,
  }
}

// Must match billCalc() in index.html.
// Dine-in: each share × (1 + service) × (1 + VAT).
// Delivery: the discount is a percentage of the food total and comes off everyone's
// food by that same percentage; delivery and app fees are split equally among the
// people who ordered. A discount bigger than the food comes off the fees.
function billCalc(bill: Bill, n: number) {
  const food = Array(n).fill(0)
  let sub = 0
  for (const item of bill.items) {
    sub += item.total
    for (const i of item.eaters) food[i] += item.total / item.eaters.length
  }
  if (bill.kind === 'delivery') {
    let payers = food.map((_, i) => i).filter(i => food[i] > 0)
    if (!payers.length) payers = [...new Set(bill.items.flatMap(x => x.eaters))]
    const fees = bill.deliveryFee + bill.platformFee
    const asked = bill.discountType === 'percent' ? sub * bill.discount / 100 : bill.discount
    const discount = Math.min(asked, sub + fees)
    const foodOff = Math.min(discount, sub)
    const keep = sub > 0 ? 1 - foodOff / sub : 1
    const feeEach = (fees - (discount - foodOff)) / payers.length
    const shares = food.map((v, i) => v * keep + (payers.includes(i) ? feeEach : 0))
    return { sub, service: 0, vat: 0, fees, discount, total: sub + fees - discount, shares }
  }
  const s = bill.serviceRate / 100, v = bill.vatRate / 100
  const mult = (1 + s) * (1 + v)
  return { sub, service: sub * s, vat: sub * (1 + s) * v, fees: 0, discount: 0, total: sub * mult, shares: food.map(x => x * mult) }
}

async function saveBill(room: any, body: any) {
  await requireOwner(room, body.owner_token)
  const members = body.members
  if (!Array.isArray(members) || members.length < 1 || members.length > 12) throw new UserError('รายชื่อไม่ถูกต้อง')
  if (members.some((m: unknown) => typeof m !== 'string' || !m.trim() || m.length > 60)) throw new UserError('ชื่อคนไม่ถูกต้อง')
  // Older clients send one bill as top-level items + service/VAT fields.
  const rawBills = Array.isArray(body.bills) ? body.bills
    : [{ kind: 'restaurant', items: body.items, service: body.service, service_rate: body.service_rate, vat: body.vat, vat_rate: body.vat_rate }]
  if (!rawBills.length || rawBills.length > MAX_BILLS) throw new UserError('จำนวนบิลไม่ถูกต้อง')
  const bills = rawBills.map((b: any) => parseBill(b, members.length))
  if (bills.reduce((n: number, b: Bill) => n + b.items.length, 0) > MAX_ITEMS) throw new UserError('ใส่เมนูได้ไม่เกิน ' + MAX_ITEMS + ' รายการ')

  const results = bills.map((b: Bill) => billCalc(b, members.length))
  const sum = (pick: (r: ReturnType<typeof billCalc>) => number) => results.reduce((t: number, r: ReturnType<typeof billCalc>) => t + pick(r), 0)
  const grand = round2(sum(r => r.total))
  const amounts = members.map((_: string, i: number) => round2(sum(r => r.shares[i])))

  const { error } = await db.rpc('save_room_bills', {
    p_room_id: room.id,
    p_members: members.map((m: string) => m.trim()),
    p_amounts: amounts,
    p_items: bills.flatMap((b: Bill, bill: number) => b.items.map(item => ({ ...item, bill }))),
    p_bills: bills.map((b: Bill, i: number) => ({
      kind: b.kind, name: b.name, app: b.app,
      service_rate: b.serviceRate, vat_rate: b.vatRate,
      delivery_fee: b.deliveryFee, platform_fee: b.platformFee, discount: round2(results[i].discount),
      discount_input: b.discount, discount_type: b.discountType,
      subtotal: round2(results[i].sub), total: round2(results[i].total),
    })),
    p_subtotal: round2(sum(r => r.sub)),
    p_service: round2(sum(r => r.service)),
    p_vat: round2(sum(r => r.vat)),
    p_grand: grand,
  })
  if (error) {
    if (String(error.message).includes('already_published')) throw new UserError('ห้องนี้บันทึกบิลไปแล้ว', 409)
    throw error
  }
  return reply({ saved: true, room_code: room.room_code, grand_total: grand })
}

async function roomStatus(room: any) {
  const members = await memberList(room.id)
  const { data: payments, error } = await db.from('payments').select('member_id,payment_status').eq('room_id', room.id)
  if (error) throw error
  const status = new Map((payments || []).map((p: any) => [p.member_id, p.payment_status]))
  return reply({
    room_code: room.room_code,
    restaurant_name: room.restaurant_name,
    grand_total: room.grand_total,
    members: members.map((m: any) => ({ ...m, payment_status: status.get(m.id) || 'pending' })),
  })
}

async function uploadQr(room: any, body: any) {
  await requireOwner(room, body.owner_token)
  const image = decodeImage(body.image_data_url)
  const path = `${room.id}/qr/${crypto.randomUUID()}.${image.ext}`
  const { error: uploadError } = await db.storage.from(BUCKET).upload(path, image.bytes, { contentType: image.contentType, upsert: false })
  if (uploadError) throw uploadError
  const { error: updateError } = await db.from('rooms').update({ payment_qr_path: path, updated_at: new Date().toISOString() }).eq('id', room.id)
  if (updateError) throw updateError
  if (room.payment_qr_path) await db.storage.from(BUCKET).remove([room.payment_qr_path])
  return reply({ saved: true, qr_url: await signedUrl(path, 3600) })
}

async function getQr(room: any) {
  return reply({ qr_url: room.payment_qr_path ? await signedUrl(room.payment_qr_path, 3600) : null, receiver_name: room.receiver_name || null })
}

async function setReceiver(room: any, body: any) {
  await requireOwner(room, body.owner_token)
  const name = String(body.receiver_name ?? '').replace(/\s+/g, ' ').trim()
  if (name.length > 80) throw new UserError('ชื่อบัญชียาวเกินไป')
  const { error } = await db.from('rooms').update({ receiver_name: name || null, updated_at: new Date().toISOString() }).eq('id', room.id)
  if (error) throw error
  return reply({ saved: true, receiver_name: name || null })
}

async function ownerSlips(room: any, body: any) {
  await requireOwner(room, body.owner_token)
  const members = await memberList(room.id)
  const names = new Map(members.map((m: any) => [m.id, m.member_name]))
  const { data: payments, error } = await db.from('payments')
    .select('id,member_id,amount,payment_status,slip_path,submitted_at,verified_by,slip_check').eq('room_id', room.id).order('submitted_at')
  if (error) throw error
  const output = await Promise.all((payments || []).map(async (p: any) => {
    let slip_url: string | null = null
    if (p.slip_path) { try { slip_url = await signedUrl(p.slip_path, 600) } catch { /* file missing */ } }
    return {
      id: p.id, member_id: p.member_id, member_name: names.get(p.member_id) || '',
      amount: p.amount, payment_status: p.payment_status, submitted_at: p.submitted_at, slip_url,
      verified_by: p.verified_by, check_reasons: p.slip_check?.reasons || [],
    }
  }))
  return reply({ payments: output, receiver_name: room.receiver_name || null })
}

async function submitPayment(req: Request, room: any, body: any) {
  if ((await hits('slip:' + await clientKey(req), 600)) > 20) throw new UserError(TOO_MANY, 429)
  if (!UUID_RE.test(String(body.member_id || ''))) throw new UserError('ไม่พบชื่อนี้ในห้อง', 404)
  const member = (await memberList(room.id)).find((m: any) => m.id === body.member_id)
  if (!member) throw new UserError('ไม่พบชื่อนี้ในห้อง', 404)
  if (!(Number(member.amount_to_pay) > 0)) throw new UserError('ชื่อนี้ไม่มียอดต้องจ่าย')
  const existing = await paymentFor(member.id)
  if (existing?.payment_status === 'confirmed') throw new UserError('คนเปิดบิลยืนยันยอดนี้แล้ว ไม่ต้องส่งสลิปอีก', 409)

  const image = decodeImage(body.slip_base64)
  const path = `${room.id}/${member.id}/${crypto.randomUUID()}.${image.ext}`
  const { error: uploadError } = await db.storage.from(BUCKET).upload(path, image.bytes, { contentType: image.contentType, upsert: false })
  if (uploadError) throw uploadError

  const fields = {
    amount: member.amount_to_pay, payment_status: 'submitted', slip_path: path,
    submitted_at: new Date().toISOString(), confirmed_at: null, verified_by: null, slip_ref: null, slip_check: null,
  }
  let saved = false
  if (!existing) {
    const { error } = await db.from('payments').insert({ room_id: room.id, member_id: member.id, ...fields })
    if (!error) saved = true
    else if (error.code !== '23505') throw error
  }
  let previousSlip: string | null = existing?.slip_path || null
  if (!saved) {
    // Never overwrite a payment the owner has already confirmed.
    const current = existing || await paymentFor(member.id)
    previousSlip = current?.slip_path || null
    const { data, error } = await db.from('payments').update(fields)
      .eq('member_id', member.id).neq('payment_status', 'confirmed').select('id')
    if (error) throw error
    if (!data?.length) {
      await db.storage.from(BUCKET).remove([path])
      throw new UserError('คนเปิดบิลยืนยันยอดนี้แล้ว ไม่ต้องส่งสลิปอีก', 409)
    }
  }
  if (previousSlip && previousSlip !== path) await db.storage.from(BUCKET).remove([previousSlip])

  // The slip is saved as waiting for the owner; a passing check then confirms it.
  const waiting = { submitted: true, status: 'submitted', message: 'ส่งสลิปแล้ว รอคนเปิดบิลเช็กยอด', reasons: [] as string[] }
  if ((await hits('slipcheck:' + room.id, 3600)) > 60) return reply(waiting, 201)
  const result = await checkSlip(room, member, String(body.slip_base64))
  const passed = result.passed
  const { data: updated, error: checkError } = await db.from('payments').update({
    slip_check: result.check, slip_ref: result.ref,
    ...(passed ? { payment_status: 'confirmed', verified_by: 'auto', confirmed_at: new Date().toISOString() } : {}),
  }).eq('member_id', member.id).eq('slip_path', path).eq('payment_status', 'submitted').select('id')
  if (checkError) throw checkError
  if (passed && updated?.length) {
    const { error } = await db.from('members').update({ is_paid: true }).eq('room_id', room.id).eq('id', member.id)
    if (error) throw error
    return reply({ submitted: true, status: 'confirmed', verified_by: 'auto', message: 'ยอดและชื่อผู้รับตรง จ่ายเรียบร้อย ✅' }, 201)
  }
  return reply({ ...waiting, reasons: result.check.reasons }, 201)
}

async function setPaymentStatus(room: any, body: any, next: 'confirmed' | 'rejected') {
  await requireOwner(room, body.owner_token)
  if (!UUID_RE.test(String(body.member_id || ''))) throw new UserError('ไม่พบชื่อนี้ในห้อง', 404)
  const now = new Date().toISOString()
  // Rejecting also undoes a confirmation, e.g. an automatic one the owner does not trust.
  const { data, error } = await db.from('payments')
    .update(next === 'confirmed'
      ? { payment_status: 'confirmed', confirmed_at: now, verified_by: 'owner' }
      : { payment_status: 'rejected', confirmed_at: null, verified_by: null })
    .eq('room_id', room.id).eq('member_id', body.member_id)
    .in('payment_status', next === 'confirmed' ? ['submitted'] : ['submitted', 'confirmed']).select('id')
  if (error) throw error
  if (!data?.length) throw new UserError('ไม่มีสลิปที่รอตรวจ', 404)
  const { error: memberError } = await db.from('members').update({ is_paid: next === 'confirmed' }).eq('room_id', room.id).eq('id', body.member_id)
  if (memberError) throw memberError
  return reply(next === 'confirmed' ? { confirmed: true } : { rejected: true })
}

Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors })
  if (req.method !== 'POST') return fail('ใช้ได้เฉพาะ POST', 405)
  try {
    let body: any
    try { body = await req.json() } catch { throw new UserError('ข้อมูลที่ส่งมาไม่ถูกต้อง') }
    if (!body || typeof body !== 'object') throw new UserError('ข้อมูลที่ส่งมาไม่ถูกต้อง')
    const action = String(body.action || '')
    if (action === 'create-room') return await createRoom(req)

    // Unknown codes count against the caller so short codes can't be scanned.
    const missKey = 'miss:' + await clientKey(req)
    if ((await hits(missKey, 600, false)) >= 30) throw new UserError(TOO_MANY, 429)
    const code = String(body.room_code || '')
    const room = ROOM_CODE_RE.test(code) ? await findRoom(code) : null
    if (!room) { await hits(missKey, 600); throw new UserError('ไม่พบห้องนี้ เช็กรหัสอีกครั้ง', 404) }
    if (new Date(room.expires_at).getTime() <= Date.now()) throw new UserError('ห้องนี้หมดอายุแล้ว', 410)

    switch (action) {
      case 'save-bill': return await saveBill(room, body)
      case 'join-room':
      case 'status': return await roomStatus(room)
      case 'upload-qr': return await uploadQr(room, body)
      case 'get-qr': return await getQr(room)
      case 'set-receiver': return await setReceiver(room, body)
      case 'owner-slips': return await ownerSlips(room, body)
      case 'submit-payment': return await submitPayment(req, room, body)
      case 'confirm-payment': return await setPaymentStatus(room, body, 'confirmed')
      case 'reject-payment': return await setPaymentStatus(room, body, 'rejected')
      default: return fail('ไม่รู้จักคำสั่งนี้', 400)
    }
  } catch (err) {
    if (err instanceof UserError) return fail(err.message, err.status)
    console.error('hanhansa-api', err)
    return fail('ระบบมีปัญหาชั่วคราว ลองใหม่อีกครั้ง', 500)
  }
})
