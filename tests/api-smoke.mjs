// Smoke test for the deployed hanhansa-api (and optionally hanhansa-ocr) Edge Functions.
// Creates throwaway rooms; prints their codes so they can be removed afterwards.
//   API_URL=https://<ref>.supabase.co/functions/v1/hanhansa-api-staging node tests/api-smoke.mjs
//   OCR_URL=... also runs one real receipt read (costs one LLM call)
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';

const API_URL = process.env.API_URL;
const OCR_URL = process.env.OCR_URL;
const KEY = process.env.SUPABASE_PUBLISHABLE_KEY || '';
const ORIGIN = 'https://inthatku2023.github.io';
if (!API_URL) { console.error('Set API_URL'); process.exit(2); }

const headers = { 'Content-Type': 'application/json', Origin: ORIGIN, ...(KEY ? { apikey: KEY } : {}) };
async function call(url, body) {
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  return { status: res.status, data };
}
const api = body => call(API_URL, body);
const ok = async (body, status = 200) => {
  const r = await api(body);
  assert.equal(r.status, status, `${body.action} → ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
};
const isThai = s => /[฀-๿]/.test(String(s));

function png(width, height, rgb) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = buf => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) raw.set(rgb, y * (width * 3 + 1) + 1 + x * 3);
  return 'data:image/png;base64,' + Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

const created = [];
try {
  // create + empty status
  const room = await ok({ action: 'create-room' }, 201);
  created.push(room.room_code);
  assert.match(room.room_code, /^\d{4}$/, 'new rooms get 4-digit codes');
  assert.ok(room.owner_token.length >= 30);
  const empty = await ok({ action: 'status', room_code: room.room_code });
  assert.deepEqual(empty.members, []);
  console.log('✔ create-room gives a 4-digit code', room.room_code);

  // save-bill with VAT off, service 10%
  const owner = { room_code: room.room_code, owner_token: room.owner_token };
  const bill = {
    action: 'save-bill', ...owner,
    members: ['เรา', 'มิน', 'บีม'],
    items: [
      { name: 'ข้าวผัด', price: 100, eaters: [0] },
      { name: 'ต้มยำ', price: 233, eaters: [0, 1, 2] },
      { name: 'น้ำแข็ง', price: 0, eaters: [0, 1, 2] },
    ],
    service: true, service_rate: 10, vat: false, vat_rate: 7,
  };
  const saved = await ok(bill);
  assert.equal(saved.grand_total, 366.3);
  assert.equal((await api(bill)).status, 409, 'second save is refused');
  const joined = await ok({ action: 'join-room', room_code: room.room_code });
  assert.deepEqual(joined.members.map(m => m.member_name), ['เรา', 'มิน', 'บีม'], 'member order kept');
  assert.deepEqual(joined.members.map(m => Number(m.amount_to_pay)), [195.43, 85.43, 85.43]);
  assert.equal(Number(joined.grand_total), 366.3);
  console.log('✔ save-bill honours VAT off; refuses a second save; order kept');

  // VAT default (old clients send no vat fields) = 7%
  const room2 = await ok({ action: 'create-room' }, 201);
  created.push(room2.room_code);
  const s2 = await ok({ action: 'save-bill', room_code: room2.room_code, owner_token: room2.owner_token,
    members: ['a'], items: [{ name: 'x', price: 100, eaters: [0] }], service: true, service_rate: 10 });
  assert.equal(s2.grand_total, 117.7);
  console.log('✔ VAT defaults to 7% when the client sends no VAT fields');

  // two bills: dine-in + delivery with fees and a discount
  const room3 = await ok({ action: 'create-room' }, 201);
  created.push(room3.room_code);
  const s3 = await ok({ action: 'save-bill', room_code: room3.room_code, owner_token: room3.owner_token,
    members: ['เรา', 'คนที่ 2'],
    bills: [
      { kind: 'restaurant', name: 'ร้านทดสอบ', service: true, service_rate: 10, vat: true, vat_rate: 7, items: [
        { name: 'ข้าวผัดกุ้ง', price: 120, eaters: [0] }, { name: 'ชานมไข่มุก', price: 130, eaters: [1] },
        { name: 'ชาบูหมู', price: 170, eaters: [0, 1] }] },
      { kind: 'delivery', name: 'Grab', app: 'Grab', delivery_fee: 30, platform_fee: 10, discount: 40, items: [
        { name: 'ส้มตำ', price: 80, eaters: [0] }, { name: 'ไก่ทอด', price: 100, eaters: [0, 1] }] },
    ] });
  assert.equal(s3.grand_total, 674.34);
  const j3 = await ok({ action: 'join-room', room_code: room3.room_code });
  assert.deepEqual(j3.members.map(m => Number(m.amount_to_pay)), [362.40, 311.94]);
  const room4 = await ok({ action: 'create-room' }, 201);
  created.push(room4.room_code);
  const s4 = await ok({ action: 'save-bill', room_code: room4.room_code, owner_token: room4.owner_token, members: ['a', 'b'],
    bills: [{ kind: 'delivery', delivery_fee: 20, discount: 10, discount_type: 'percent', items: [
      { name: 'x', price: 150, eaters: [0] }, { name: 'y', price: 50, eaters: [1] }] }] });
  assert.equal(s4.grand_total, 200);
  const j4 = await ok({ action: 'join-room', room_code: room4.room_code });
  assert.deepEqual(j4.members.map(m => Number(m.amount_to_pay)), [145, 55]);
  const emptyBill = await api({ action: 'save-bill', room_code: room.room_code, owner_token: room.owner_token, members: ['a'], bills: [{ kind: 'delivery', items: [] }] });
  assert.equal(emptyBill.status, 400);
  console.log('✔ two bills split correctly; delivery discount in baht and in %');

  // owner checks
  const bad = await api({ action: 'owner-slips', room_code: room.room_code, owner_token: 'x'.repeat(40) });
  assert.equal(bad.status, 403); assert.ok(isThai(bad.data.error));
  const missing = await api({ action: 'status', room_code: '0000' });
  assert.ok([404, 410].includes(missing.status)); assert.ok(isThai(missing.data.error));
  const junk = await api({ action: 'status', room_code: '12' });
  assert.equal(junk.status, 404);
  console.log('✔ wrong owner key 403, unknown room 404, Thai messages');

  // payment QR
  assert.equal((await ok({ action: 'get-qr', room_code: room.room_code })).qr_url, null);
  const qr1 = await ok({ action: 'upload-qr', ...owner, image_data_url: png(4, 4, [0, 0, 0]) });
  const qr2 = await ok({ action: 'upload-qr', ...owner, image_data_url: png(4, 4, [255, 0, 0]) });
  assert.ok(qr1.qr_url && qr2.qr_url);
  assert.equal((await fetch(qr2.qr_url)).status, 200, 'signed QR url downloads');
  assert.equal((await fetch(qr1.qr_url)).status === 200, false, 'replaced QR file is removed');
  const badImg = await api({ action: 'upload-qr', ...owner, image_data_url: 'data:text/plain;base64,aGk=' });
  assert.equal(badImg.status, 400); assert.ok(isThai(badImg.data.error));
  console.log('✔ upload-qr / get-qr; old QR removed; non-images refused');

  // slips: submit twice, reject, resubmit, confirm, refuse after confirm
  const [me, min] = joined.members;
  const slip = (m, color) => ({ action: 'submit-payment', room_code: room.room_code, member_id: m.id, slip_base64: png(3, 3, color) });
  await ok(slip(min, [1, 2, 3]), 201);
  await ok(slip(min, [4, 5, 6]), 201);
  let slips = (await ok({ action: 'owner-slips', ...owner })).payments;
  assert.equal(slips.length, 1, 'one payment row per member');
  assert.equal(slips[0].payment_status, 'submitted');
  assert.equal((await fetch(slips[0].slip_url)).status, 200);
  await ok({ action: 'reject-payment', ...owner, member_id: min.id });
  let st = await ok({ action: 'status', room_code: room.room_code });
  assert.equal(st.members.find(m => m.id === min.id).payment_status, 'rejected');
  await ok(slip(min, [7, 8, 9]), 201);
  await ok({ action: 'confirm-payment', ...owner, member_id: min.id });
  const again = await api(slip(min, [1, 1, 1]));
  assert.equal(again.status, 409, 'no new slip after confirmation');
  st = await ok({ action: 'status', room_code: room.room_code });
  assert.equal(st.members.find(m => m.id === min.id).payment_status, 'confirmed');
  assert.equal(st.members.find(m => m.id === me.id).payment_status, 'pending');
  assert.equal((await api({ action: 'confirm-payment', ...owner, member_id: me.id })).status, 404);
  assert.equal((await api({ action: 'submit-payment', room_code: room.room_code, member_id: 'nope', slip_base64: png(1, 1, [0, 0, 0]) })).status, 404);
  console.log('✔ slips: replace, reject, resubmit, confirm, locked after confirm');

  if (OCR_URL) {
    const denied = await call(OCR_URL, { room_code: room.room_code, owner_token: 'x'.repeat(40), image_data_url: png(2, 2, [0, 0, 0]) });
    assert.equal(denied.status, 403);
    const read = await call(OCR_URL, { ...owner, image_data_url: process.env.OCR_IMAGE || png(40, 40, [255, 255, 255]) });
    assert.equal(read.status, 200, JSON.stringify(read.data));
    assert.ok(Array.isArray(read.data.items));
    console.log('✔ OCR reachable; items read:', read.data.items.map(i => `${i.name} ${i.total}`).join(', ') || '(none)',
      '| delivery', read.data.delivery_fee, 'app fee', read.data.platform_fee, 'discount', read.data.discount);
  }
  console.log('\nALL API CHECKS PASSED');
} finally {
  console.log('test rooms:', created.join(' '));
}
