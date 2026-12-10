// End-to-end UI test against tests/mock-server.mjs (owner + guest on two "phones").
// Usage: node tests/e2e.mjs <baseUrl> <path-to-jsQR.js> [screenshotDir]
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const [BASE, JSQR_PATH, SHOTS] = process.argv.slice(2);
if (!BASE || !JSQR_PATH) { console.error('usage: node tests/e2e.mjs <baseUrl> <jsQR.js> [shotDir]'); process.exit(2); }
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: SHOTS ? 2 : 1, locale: 'th-TH' };
const log = (...a) => console.log('✔', ...a);
const errors = [];

const browser = await chromium.launch();
try {
  const ownerCtx = await browser.newContext(phone);
  const guestCtx = await browser.newContext(phone);
  const owner = await ownerCtx.newPage();
  const guest = await guestCtx.newPage();
  for (const [name, p] of [['owner', owner], ['guest', guest]]) {
    p.on('pageerror', e => errors.push(`${name} pageerror: ${e.message}`));
    p.on('console', m => { if (m.type() === 'error' && !/403|Failed to load resource/.test(m.text())) errors.push(`${name} console: ${m.text()}`); });
    p.on('dialog', d => d.accept());
  }
  const shot = async (p, name) => { if (SHOTS) await p.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }); };

  // ---- 1. Menu classification ----
  await owner.goto(BASE);
  const cases = {
    'ข้าวกะเพราไข่ดาว': ['🍚', 'food'], 'ราเมงหมูชาชู': ['🍜', 'food'], 'ชาไทยเย็น': ['🧋', 'drink'],
    'เฟรนช์ฟรายส์': ['🍟', 'food'], 'ชานมไข่มุก': ['🧋', 'drink'], 'ชาบูหมู': ['🍲', 'food'], 'ชาบู': ['🍲', 'food'],
    'ต้มยำกุ้ง': ['🍲', 'food'], 'ก๋วยเตี๋ยวต้มยำ': ['🍜', 'food'], 'ยำวุ้นเส้น': ['🥗', 'food'], 'น้ำตกหมู': ['🥗', 'food'],
    'น้ำพริกปลาทู': ['🐟', 'food'], 'น้ำแข็งไส': ['🍨', 'food'], 'น้ำแข็ง': ['🧊', 'drink'], 'น้ำเปล่า': ['💧', 'drink'],
    '2x น้ำเปล่า': ['💧', 'drink'], 'โค้ก': ['🥤', 'drink'], 'Coke Zero': ['🥤', 'drink'], 'Thai Iced Tea': ['🍵', 'drink'],
    'Fried Rice': ['🍚', 'food'], 'Steamed Fish': ['🐟', 'food'], 'Mango Smoothie': ['🧃', 'drink'], 'แตงโมปั่น': ['🧃', 'drink'],
    'ข้าวเหนียวมะม่วง': ['🥭', 'food'], 'Watermelon': ['🍉', 'food'], 'Iced Latte': ['☕', 'drink'], 'Ice cream': ['🍨', 'food'],
    'เบียร์สิงห์': ['🍺', 'drink'], 'ไวน์แดง': ['🍷', 'drink'], 'น้ำลิ้นจี่': ['🧃', 'drink'], 'น้ำมะพร้าว': ['🧃', 'drink'],
    'ข้าวผัดกุ้ง': ['🍚', 'food'], 'ข้าวแกงกะหรี่': ['🍛', 'food'], 'ขนมจีนน้ำยา': ['🍜', 'food'], 'ขนมปังปิ้ง': ['🍞', 'food'],
    'Chocolate cake': ['🍰', 'food'], 'Hot chocolate': ['🧋', 'drink'], 'ไก่ทอด': ['🍗', 'food'], 'หมูกระทะ': ['🍖', 'food'],
    'Salmon Sashimi': ['🍣', 'food'], 'ข้าวซอยไก่': ['🍜', 'food'], 'ชาเขียวมัทฉะ': ['🧋', 'drink'], 'Lemon tea': ['🍵', 'drink'],
    'Mineral water': ['💧', 'drink'], 'Set A': ['🍽️', 'food'],
  };
  const got = await owner.evaluate(names => Object.fromEntries(names.map(n => {
    const r = window.HanhansaMenu.classify(n); return [n, [r.emoji, r.group]];
  })), Object.keys(cases));
  const wrong = Object.keys(cases).filter(n => got[n][0] !== cases[n][0] || got[n][1] !== cases[n][1]);
  assert.deepEqual(wrong.map(n => `${n}: got ${got[n]} want ${cases[n]}`), []);
  log(`menu classification: ${Object.keys(cases).length} cases`);

  // ---- 2. Owner creates room, menu grouped ----
  await owner.click('#hostRole');
  await owner.waitForSelector('#host:not(.hidden)');
  const code = (await owner.textContent('#code')).trim();
  assert.match(code, /^(\d{4}|\d{8})$/);
  const groups = await owner.$$eval('#foodList .v6-group', els => els.map(e => e.textContent));
  assert.deepEqual(groups, ['🍱 อาหาร (3)', '🧋 เครื่องดื่ม (1)']);
  log('room created', code, 'groups', groups.join(' / '));

  // VAT toggle actually changes totals (433 food; svc 10% + VAT 7% = 509.641)
  const totalText = () => owner.textContent('#summary .total');
  assert.equal(await totalText(), 'รวม ฿509.64');
  await owner.uncheck('#vat');
  assert.equal(await totalText(), 'รวม ฿476.30');
  await owner.uncheck('#service');
  assert.equal(await totalText(), 'รวม ฿433.00');
  await owner.check('#service');
  log('VAT/service toggles recalculate totals');

  // add an unassigned item + a zero-price item
  await owner.fill('#foodName', 'ชานมไข่มุก');
  await owner.fill('#foodPrice', '60');
  await owner.click('#addFood');
  await owner.fill('#foodName', 'น้ำแข็ง');
  await owner.fill('#foodPrice', '0');
  await owner.click('#addFood');
  assert.ok((await owner.textContent('#summary')).includes('ยังมี 1 จาน'));
  await shot(owner, '01-owner-menu');

  // publishing with an unassigned dish sends the owner to Food Quest on that dish
  await owner.click('#publish');
  await owner.waitForSelector('#quest:not(.hidden)');
  assert.equal(await owner.textContent('#title'), 'ชานมไข่มุก');
  assert.match(await owner.textContent('#step'), /^🧋 เครื่องดื่ม · จานที่ 5 \/ 5$/); // drinks after food, zero-price skipped
  await owner.click('#eaters .chip:has-text("ทุกคน")');
  assert.equal(await owner.$$eval('#eaters .chip.on', e => e.length), 4);
  await shot(owner, '02-food-quest');
  await owner.click('#next');
  await owner.waitForSelector('#host:not(.hidden)');
  log('Food Quest: food first, zero-price skipped, "everyone" chip');

  const expected = await totalText();
  await owner.click('#publish');
  await owner.waitForSelector('#joinQrCard:not(.hidden)');
  await owner.waitForFunction(() => document.querySelector('#hostMessage').textContent.startsWith('✅ บันทึกออนไลน์แล้ว'));
  assert.equal(await totalText(), expected.replace('รวม', 'ยอดรวม'));
  assert.equal(await owner.$$eval('#summary .notice', e => e.length), 0, 'server total matches local total');
  log('published; server total matches', expected);

  // ---- 3. Join QR decodes to the room link ----
  const qrSrc = await owner.getAttribute('#joinQrImage', 'src');
  const decoder = await browser.newPage();
  await decoder.addScriptTag({ path: JSQR_PATH });
  const decoded = await decoder.evaluate(async src => {
    const img = new Image(); img.src = src; await img.decode();
    const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
    const ctx = c.getContext('2d'); ctx.drawImage(img, 0, 0);
    const d = ctx.getImageData(0, 0, c.width, c.height);
    return window.jsQR(d.data, c.width, c.height)?.data || null;
  }, qrSrc);
  await decoder.close();
  assert.equal(decoded, new URL(`?room=${code}`, BASE).toString());
  log('join QR decodes to', decoded);

  // ---- 4. Owner uploads payment QR (use the join QR image as a stand-in PNG) ----
  const qrPng = Buffer.from(qrSrc.split(',')[1], 'base64');
  await owner.setInputFiles('#v6QrFile', { name: 'promptpay.png', mimeType: 'image/png', buffer: qrPng });
  await owner.click('#v6QrSave');
  await owner.waitForFunction(() => document.querySelector('#v6QrStatus').textContent.startsWith('✅'));
  await owner.waitForFunction(() => document.querySelector('#v6QrPreview img')?.naturalWidth > 0);
  log('payment QR uploaded + preview loaded');

  // ---- 5. Guest scans the join QR -> lands in the room directly ----
  await guest.goto(decoded);
  await guest.waitForSelector('#guestRoom:not(.hidden)');
  await guest.waitForFunction(() => document.querySelector('#v6GuestQR img')?.naturalWidth > 0);
  assert.equal(await guest.textContent('#guestCode'), code);
  assert.ok(await guest.isDisabled('#submit'), 'must pick a name first');
  await guest.selectOption('#guestMember', { label: 'มิน' });
  assert.match(await guest.textContent('#due'), /มิน ต้องจ่าย/);
  await shot(guest, '03-guest-room');
  await guest.setInputFiles('#slip', { name: 'slip.png', mimeType: 'image/png', buffer: qrPng });
  await guest.click('#submit');
  await guest.waitForFunction(() => document.querySelector('#guestMessage').textContent.startsWith('✅'));
  assert.match(await guest.textContent('#due'), /ส่งสลิปแล้ว รอตรวจ/);
  log('guest joined via link, saw payment QR, submitted slip');

  // ---- 6. Owner reviews slip and confirms ----
  await owner.click('#refresh');
  await owner.waitForSelector('#summary button:has-text("ดูสลิป")');
  await owner.click('#summary button:has-text("ดูสลิป")');
  await owner.waitForFunction(() => document.querySelector('#v6ReviewList img')?.naturalWidth > 0);
  await shot(owner, '04-owner-slip-review');
  await owner.click('#v6ReviewList button:has-text("ยืนยันการจ่าย")');
  await owner.waitForSelector('#v6ReviewList .pill.confirmed');
  log('owner viewed slip image and confirmed');

  // ---- 7. Guest sees confirmed, cannot resubmit; choice remembered after reload ----
  await guest.click('#guestRefresh');
  await guest.waitForSelector('#due .pill.confirmed');
  assert.ok(await guest.isDisabled('#submit'));
  await guest.reload();
  await guest.waitForSelector('#guestRoom:not(.hidden) #due .pill.confirmed');
  assert.equal(await guest.$eval('#guestMember', s => s.selectedOptions[0].textContent), 'มิน');
  await shot(guest, '05-guest-confirmed');
  log('guest: confirmed, resubmit disabled, name remembered after reload');

  // ---- 8. Owner reload keeps access to the room ----
  await owner.reload();
  await owner.waitForSelector('#resumeHost:not(.hidden)');
  assert.ok((await owner.textContent('#resumeHost')).includes(code));
  await owner.click('#resumeHost');
  await owner.waitForFunction(() => document.querySelector('#v6QrPreview img')?.naturalWidth > 0);
  assert.ok(await owner.isVisible('#joinQrCard'));
  await shot(owner, '06-owner-resumed');
  log('owner resumed room after reload');

  // ---- 9. Manual code entry + bad code message ----
  const g2 = await guestCtx.newPage();
  await g2.goto(BASE);
  await g2.click('#guestRole');
  await g2.fill('#joinCode', '123');
  await g2.click('#join');
  assert.match(await g2.textContent('#joinMessage'), /4 หรือ 8 หลัก/);
  await g2.fill('#joinCode', code);
  await g2.click('#join');
  await g2.waitForSelector('#guestRoom:not(.hidden)');
  log('manual code entry works');

  assert.deepEqual(errors, []);
  console.log('\nALL E2E CHECKS PASSED');
} finally {
  await browser.close();
}
