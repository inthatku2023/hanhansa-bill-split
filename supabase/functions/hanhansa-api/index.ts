// hanhansa-api: rooms, bills and payments for the Hanhansa web app.
// Deployed with verify_jwt off: guests have no login. The room code is the guest's
// capability; owner actions need the owner token, stored here only as a SHA-256 hash.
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

async function saveBill(room: any, body: any) {
  await requireOwner(room, body.owner_token)
  const members = body.members, items = body.items
  if (!Array.isArray(members) || !Array.isArray(items) || members.length < 1 || members.length > 12 || items.length < 1 || items.length > 100) {
    throw new UserError('รายชื่อหรือเมนูไม่ถูกต้อง')
  }
  if (members.some((m: unknown) => typeof m !== 'string' || !m.trim() || m.length > 60)) throw new UserError('ชื่อคนไม่ถูกต้อง')
  const rows = items.map((item: any) => {
    const eaters = [...new Set((Array.isArray(item?.eaters) ? item.eaters : []).map(Number))] as number[]
    const total = price(item?.price)
    return { name: String(item?.name || '').trim().slice(0, 100), total, eaters, share: eaters.length ? round2(total / eaters.length) : 0 }
  })
  if (rows.some(x => !x.name || !x.eaters.length || x.eaters.some(i => !Number.isInteger(i) || i < 0 || i >= members.length))) {
    throw new UserError('ยังมีเมนูที่ไม่ได้เลือกคนกิน')
  }
  const serviceRate = rate(body.service, body.service_rate, 0)
  const vatRate = rate(body.vat, body.vat_rate, 7)
  const multiplier = (1 + serviceRate / 100) * (1 + vatRate / 100)
  const subtotal = round2(rows.reduce((s, x) => s + x.total, 0))
  const service = round2(subtotal * serviceRate / 100)
  const vat = round2(subtotal * (1 + serviceRate / 100) * vatRate / 100)
  const grand = round2(subtotal * multiplier)
  const amounts = members.map((_: string, i: number) =>
    round2(rows.reduce((s, x) => s + (x.eaters.includes(i) ? x.total / x.eaters.length : 0), 0) * multiplier))

  const { error } = await db.rpc('save_bill', {
    p_room_id: room.id,
    p_members: members.map((m: string) => m.trim()),
    p_amounts: amounts,
    p_items: rows,
    p_subtotal: subtotal,
    p_service: service,
    p_vat: vat,
    p_grand: grand,
    p_service_enabled: serviceRate > 0,
    p_service_rate: serviceRate,
    p_vat_enabled: vatRate > 0,
    p_vat_rate: vatRate,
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
  return reply({ qr_url: room.payment_qr_path ? await signedUrl(room.payment_qr_path, 3600) : null })
}

async function ownerSlips(room: any, body: any) {
  await requireOwner(room, body.owner_token)
  const members = await memberList(room.id)
  const names = new Map(members.map((m: any) => [m.id, m.member_name]))
  const { data: payments, error } = await db.from('payments')
    .select('id,member_id,amount,payment_status,slip_path,submitted_at').eq('room_id', room.id).order('submitted_at')
  if (error) throw error
  const output = await Promise.all((payments || []).map(async (p: any) => {
    let slip_url: string | null = null
    if (p.slip_path) { try { slip_url = await signedUrl(p.slip_path, 600) } catch { /* file missing */ } }
    return {
      id: p.id, member_id: p.member_id, member_name: names.get(p.member_id) || '',
      amount: p.amount, payment_status: p.payment_status, submitted_at: p.submitted_at, slip_url,
    }
  }))
  return reply({ payments: output })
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
    submitted_at: new Date().toISOString(), confirmed_at: null,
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
  return reply({ submitted: true, status: 'submitted', message: 'ส่งสลิปแล้ว รอคนเปิดบิลเช็กยอด' }, 201)
}

async function setPaymentStatus(room: any, body: any, next: 'confirmed' | 'rejected') {
  await requireOwner(room, body.owner_token)
  if (!UUID_RE.test(String(body.member_id || ''))) throw new UserError('ไม่พบชื่อนี้ในห้อง', 404)
  const now = new Date().toISOString()
  const { data, error } = await db.from('payments')
    .update({ payment_status: next, confirmed_at: next === 'confirmed' ? now : null })
    .eq('room_id', room.id).eq('member_id', body.member_id).eq('payment_status', 'submitted').select('id')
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
