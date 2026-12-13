// Local mock of the hanhansa-api / hanhansa-ocr Edge Functions, for UI testing only.
// It follows supabase/functions/hanhansa-api closely enough for UI tests; it is not the real backend.
// Usage: node tests/mock-server.mjs [port]   then open http://127.0.0.1:<port>/
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID, randomInt } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.argv[2] || process.env.PORT || 8787);
const CODE_DIGITS = Number(process.env.MOCK_CODE_DIGITS || 4);
const SIGNED_URL_TTL_MS = Number(process.env.MOCK_SIGNED_TTL_MS || 60 * 60 * 1000);

const rooms = new Map();   // room_code -> room
const files = new Map();   // file id -> { mime, buffer }

// What the mock "reads" from images. Tests change it through POST /__mock/reads.
// slip: null reads every slip as paying the full amount to the room's receiver name.
let reads = { qrName: null, slip: null };

const round2 = n => Math.sign(n) * Math.round(Math.abs(n) * 100 + 1e-6) / 100;

function storeDataUrl(dataUrl) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) throw Object.assign(Error('รูปไม่ถูกต้อง'), { status: 400 });
  const buffer = Buffer.from(m[2], 'base64');
  if (buffer.length > 5 * 1024 * 1024) throw Object.assign(Error('รูปใหญ่เกินไป'), { status: 413 });
  const id = randomUUID();
  files.set(id, { mime: m[1], buffer });
  return id;
}
const signedUrl = id => `http://127.0.0.1:${PORT}/signed/${id}?exp=${Date.now() + SIGNED_URL_TTL_MS}`;

function memberView(room) {
  return room.members.map(m => ({ id: m.id, member_name: m.name, amount_to_pay: m.amount, payment_status: m.status }));
}

const actions = {
  'create-room'() {
    let code;
    do { code = String(randomInt(0, 10 ** CODE_DIGITS)).padStart(CODE_DIGITS, '0'); } while (rooms.has(code));
    const room = { code, token: randomUUID(), members: [], published: false, qr: null, payments: [], receiver: null, created: Date.now() };
    rooms.set(code, room);
    return [201, { room_code: code, owner_token: room.token }];
  },
  'save-bill'(body, room) {
    owner(body, room);
    if (room.published) return [409, { error: 'ห้องนี้บันทึกบิลไปแล้ว' }];
    const n = body.members.length;
    const bills = (Array.isArray(body.bills) ? body.bills
      : [{ kind: 'restaurant', items: body.items, service: body.service, service_rate: body.service_rate, vat: body.vat, vat_rate: body.vat_rate }])
      .map(b => billCalc(b, n));
    room.members = body.members.map((name, i) => ({
      id: randomUUID(), name, amount: round2(bills.reduce((t, c) => t + c.shares[i], 0)), status: 'pending',
    }));
    room.grand_total = round2(bills.reduce((t, c) => t + c.total, 0));
    room.published = true;
    return [200, { saved: true, room_code: room.code, grand_total: room.grand_total }];
  },
  'join-room'(body, room) {
    return actions.status(body, room);
  },
  status(body, room) {
    return [200, { room_code: room.code, members: memberView(room), grand_total: room.grand_total || 0 }];
  },
  'submit-payment'(body, room) {
    const m = room.members.find(x => x.id === body.member_id);
    if (!m) return [404, { error: 'ไม่พบชื่อนี้ในห้อง' }];
    if (m.status === 'confirmed') return [409, { error: 'คนเปิดบิลยืนยันยอดนี้แล้ว ไม่ต้องส่งสลิปอีก' }];
    const id = storeDataUrl(body.slip_base64);
    const check = checkSlip(room, m);
    room.payments = room.payments.filter(p => p.member_id !== m.id);
    room.payments.push({ member_id: m.id, slip: id, ref: check.ref, reasons: check.reasons, verified_by: check.passed ? 'auto' : null });
    if (check.passed) {
      m.status = 'confirmed';
      return [201, { status: 'confirmed', verified_by: 'auto', message: 'ยอดและชื่อผู้รับตรง จ่ายเรียบร้อย ✅' }];
    }
    m.status = 'submitted';
    return [201, { status: 'submitted', reasons: check.reasons, message: 'ส่งสลิปแล้ว รอคนเปิดบิลเช็กยอด' }];
  },
  'confirm-payment'(body, room) {
    return decide(body, room, 'confirmed');
  },
  'reject-payment'(body, room) {
    return decide(body, room, 'rejected');
  },
  'upload-qr'(body, room) {
    owner(body, room);
    room.qr = storeDataUrl(body.image_data_url);
    return [200, { qr_url: signedUrl(room.qr) }];
  },
  'get-qr'(body, room) {
    return [200, { qr_url: room.qr ? signedUrl(room.qr) : null, receiver_name: room.receiver }];
  },
  'set-receiver'(body, room) {
    owner(body, room);
    room.receiver = String(body.receiver_name || '').replace(/\s+/g, ' ').trim() || null;
    return [200, { saved: true, receiver_name: room.receiver }];
  },
  'owner-slips'(body, room) {
    owner(body, room);
    return [200, {
      payments: room.payments.map(p => {
        const m = room.members.find(x => x.id === p.member_id);
        return {
          member_id: m.id, member_name: m.name, amount: m.amount, payment_status: m.status, slip_url: signedUrl(p.slip),
          verified_by: m.status === 'confirmed' ? p.verified_by : null, check_reasons: p.reasons || [],
        };
      }),
      receiver_name: room.receiver,
    }];
  },
};

// Same maths as billCalc() in supabase/functions/hanhansa-api/index.ts.
function billCalc(bill, n) {
  const food = Array(n).fill(0);
  let sub = 0;
  for (const f of bill.items) {
    sub += Number(f.price);
    for (const i of f.eaters) food[i] += Number(f.price) / f.eaters.length;
  }
  if (bill.kind === 'delivery') {
    let payers = food.map((_, i) => i).filter(i => food[i] > 0);
    if (!payers.length) payers = [...new Set(bill.items.flatMap(f => f.eaters))];
    const fees = Number(bill.delivery_fee || 0) + Number(bill.platform_fee || 0);
    const asked = bill.discount_type === 'percent' ? sub * Number(bill.discount || 0) / 100 : Number(bill.discount || 0);
    const discount = Math.min(asked, sub + fees);
    const foodOff = Math.min(discount, sub);
    const keep = sub > 0 ? 1 - foodOff / sub : 1;
    const feeEach = (fees - (discount - foodOff)) / payers.length;
    return { total: sub + fees - discount, shares: food.map((v, i) => v * keep + (payers.includes(i) ? feeEach : 0)) };
  }
  const svc = bill.service ? Number(bill.service_rate) / 100 : 0;
  const vat = bill.vat === false ? 0 : (bill.vat_rate == null ? 7 : Number(bill.vat_rate)) / 100;
  const mult = (1 + svc) * (1 + vat);
  return { total: sub * mult, shares: food.map(x => x * mult) };
}

function owner(body, room) {
  if (body.owner_token !== room.token) throw Object.assign(Error('ไม่มีสิทธิ์ทำรายการนี้ ต้องเป็นคนเปิดบิล'), { status: 403 });
}

// Same rules as checkSlip() in the real function, with the image "read" from `reads`.
const TITLE_RE = /^(นางสาว|นาง|นาย|น\.ส\.?|ด\.ช\.?|ด\.ญ\.?|mrs\.?|mr\.?|ms\.?|miss)\s*/i;
const nameTokens = v => v.toLowerCase().replace(TITLE_RE, '').replace(/[.*•×_-]+$/g, '').replace(/[.,]/g, ' ')
  .split(/\s+/).map(t => t.replace(/[*•×_]+/g, '')).filter(Boolean);
function sameName(expected, printed) {
  const want = nameTokens(expected), got = nameTokens(printed);
  if (!want.length || !got.length) return false;
  const prefix = (a, b) => a.length >= 2 && b.length >= 2 && (a.startsWith(b) || b.startsWith(a));
  if (!(want[0] === got[0] || prefix(want[0], got[0]))) return false;
  return want.length < 2 || got.length < 2 || want[1].startsWith(got[1]) || got[1].startsWith(want[1]);
}
function checkSlip(room, m) {
  if (!room.receiver) return { passed: false, ref: null, reasons: ['คนเปิดบิลยังไม่ได้ใส่ชื่อบัญชีรับเงิน'] };
  const read = { is_slip: true, amount: m.amount, receiver_name: room.receiver, ref: randomUUID().slice(0, 12), ...(reads.slip || {}) };
  const reasons = [];
  const ref = read.ref ? String(read.ref).replace(/[\s-]/g, '').toUpperCase() : null;
  if (read.is_slip === false) reasons.push('รูปนี้ไม่ใช่สลิปโอนเงิน');
  else {
    if (!(read.amount > 0)) reasons.push('อ่านยอดในสลิปไม่ได้');
    else if (read.amount + 0.009 < m.amount) reasons.push(`ยอดในสลิป ${read.amount.toFixed(2)} บาท น้อยกว่ายอดที่ต้องจ่าย ${m.amount.toFixed(2)} บาท`);
    if (!read.receiver_name) reasons.push('อ่านชื่อผู้รับในสลิปไม่ได้');
    else if (!sameName(room.receiver, read.receiver_name)) reasons.push(`ชื่อผู้รับในสลิป (${read.receiver_name}) ไม่ตรงกับ ${room.receiver}`);
    if (ref && [...rooms.values()].some(r => r.payments.some(p => p.ref === ref && p.member_id !== m.id))) reasons.push('สลิปนี้เคยใช้จ่ายไปแล้ว');
  }
  return { passed: !reasons.length, ref, reasons };
}

function decide(body, room, next) {
  owner(body, room);
  const m = room.members.find(x => x.id === body.member_id);
  const allowed = next === 'confirmed' ? ['submitted'] : ['submitted', 'confirmed'];
  if (!m || !allowed.includes(m.status)) return [404, { error: 'ไม่มีสลิปที่รอตรวจ' }];
  const p = room.payments.find(x => x.member_id === m.id);
  if (p) p.verified_by = next === 'confirmed' ? 'owner' : null;
  m.status = next;
  return [200, next === 'confirmed' ? { confirmed: true } : { rejected: true }];
}

async function readJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

const send = (res, status, body, type = 'application/json') => {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return send(res, 200, await readFile(path.join(ROOT, 'index.html')), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/config.js') {
      const cfg = { SUPABASE_URL: `http://127.0.0.1:${PORT}`, SUPABASE_PUBLISHABLE_KEY: 'mock-publishable-key' };
      return send(res, 200, 'window.APP_CONFIG = ' + JSON.stringify(cfg) + ';', 'text/javascript');
    }
    if (req.method === 'GET' && url.pathname === '/vendor/qrcode-generator.js') {
      return send(res, 200, await readFile(path.join(ROOT, 'vendor/qrcode-generator.js')), 'text/javascript');
    }
    if (req.method === 'GET' && url.pathname.startsWith('/signed/')) {
      const file = files.get(url.pathname.slice('/signed/'.length));
      if (!file || Number(url.searchParams.get('exp')) < Date.now()) return send(res, 403, { error: 'expired' });
      return send(res, 200, file.buffer, file.mime);
    }
    if (req.method === 'POST' && url.pathname === '/__mock/reads') {
      reads = { qrName: null, slip: null, ...(await readJson(req)) };
      return send(res, 200, reads);
    }
    if (req.method === 'POST' && url.pathname === '/functions/v1/hanhansa-ocr') {
      const body = await readJson(req);
      if (body.mode === 'qr-name') return send(res, 200, { account_name: reads.qrName });
      return send(res, 200, {
        restaurant: 'ร้านทดสอบ', items_total: 420, subtotal: 420, grand_total: 494.34, service_charge: 42, vat: 32.34,
        delivery_fee: null, platform_fee: null, discount: null,
        items: [{ name: 'ข้าวผัดกุ้ง', qty: 1, total: 120 }, { name: 'ชานมไข่มุก', qty: 2, total: 130 }, { name: 'ชาบูหมู', qty: 1, total: 170 }],
        warnings: [],
      });
    }
    if (req.method === 'POST' && url.pathname === '/functions/v1/hanhansa-api') {
      if (req.headers.apikey !== 'mock-publishable-key') return send(res, 401, { error: 'unauthorized' });
      const body = await readJson(req);
      const handler = actions[body.action];
      if (!handler) return send(res, 400, { error: 'ไม่รู้จักคำสั่งนี้' });
      const room = body.action === 'create-room' ? null : rooms.get(String(body.room_code || ''));
      if (body.action !== 'create-room' && !room) return send(res, 404, { error: 'ไม่พบห้องนี้ เช็กรหัสอีกครั้ง' });
      const [status, out] = handler(body, room);
      return send(res, status, out);
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    send(res, e.status || 500, { error: e.status ? e.message : 'mock error' });
  }
});

server.listen(PORT, '127.0.0.1', () => console.log(`mock ready http://127.0.0.1:${PORT}/`));
