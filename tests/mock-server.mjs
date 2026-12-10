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
    const room = { code, token: randomUUID(), members: [], published: false, qr: null, payments: [] };
    rooms.set(code, room);
    return [201, { room_code: code, owner_token: room.token }];
  },
  'save-bill'(body, room) {
    owner(body, room);
    if (room.published) return [409, { error: 'ห้องนี้บันทึกบิลไปแล้ว' }];
    const svc = body.service ? Number(body.service_rate) / 100 : 0;
    const vat = body.vat === false ? 0 : (body.vat_rate == null ? 7 : Number(body.vat_rate)) / 100;
    const mult = (1 + svc) * (1 + vat);
    room.members = body.members.map((name, i) => ({
      id: randomUUID(), name,
      amount: round2(body.items.reduce((s, f) => s + (f.eaters.includes(i) ? f.price / f.eaters.length : 0), 0) * mult),
      status: 'pending',
    }));
    room.grand_total = round2(body.items.reduce((s, f) => s + f.price, 0) * mult);
    room.published = true;
    return [200, { room_code: room.code }];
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
    room.payments = room.payments.filter(p => p.member_id !== m.id);
    room.payments.push({ member_id: m.id, slip: id });
    m.status = 'submitted';
    return [201, { message: 'ส่งสลิปแล้ว รอคนเปิดบิลเช็กยอด' }];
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
    return [200, { qr_url: room.qr ? signedUrl(room.qr) : null }];
  },
  'owner-slips'(body, room) {
    owner(body, room);
    return [200, {
      payments: room.payments.map(p => {
        const m = room.members.find(x => x.id === p.member_id);
        return { member_id: m.id, member_name: m.name, amount: m.amount, payment_status: m.status, slip_url: signedUrl(p.slip) };
      }),
    }];
  },
};

function owner(body, room) {
  if (body.owner_token !== room.token) throw Object.assign(Error('ไม่มีสิทธิ์ทำรายการนี้ ต้องเป็นคนเปิดบิล'), { status: 403 });
}

function decide(body, room, next) {
  owner(body, room);
  const m = room.members.find(x => x.id === body.member_id);
  if (!m || m.status !== 'submitted') return [404, { error: 'ไม่มีสลิปที่รอตรวจ' }];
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
    if (req.method === 'POST' && url.pathname === '/functions/v1/hanhansa-ocr') {
      return send(res, 200, {
        restaurant: 'ร้านทดสอบ', items_total: 420, subtotal: 420, grand_total: 494.34, service_charge: 42, vat: 32.34,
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
