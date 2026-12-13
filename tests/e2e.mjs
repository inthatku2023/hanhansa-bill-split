// End-to-end UI test: owner + guest on two iPhone-sized browsers.
// Runs against tests/mock-server.mjs (started automatically) unless E2E_BASE_URL is set.
//   npm test                         # 4-digit room codes
//   MOCK_CODE_DIGITS=8 npm test      # 8-digit codes (rooms made before V7)
//   E2E_SHOTS=./shots npm test       # also save screenshots
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const JSQR_PATH = require.resolve('jsqr/dist/jsQR.js');
const SHOTS = process.env.E2E_SHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });

let mock = null;
let BASE = process.env.E2E_BASE_URL;
if (!BASE) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  mock = spawn(process.execPath, [fileURLToPath(new URL('./mock-server.mjs', import.meta.url)), String(port)], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    mock.stdout.once('data', resolve);
    mock.once('exit', code => reject(Error('mock server exited with ' + code)));
  });
  BASE = `http://127.0.0.1:${port}/`;
}

const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: SHOTS ? 2 : 1, locale: 'th-TH' };
const log = (...a) => console.log('✔', ...a);
// Tells the mock what it should "read" from the next QR and slip images.
const setReads = reads => fetch(new URL('__mock/reads', BASE), { method: 'POST', body: JSON.stringify(reads) });
const errors = [];

const browser = await chromium.launch();
try {
  const ownerCtx = await browser.newContext({ ...phone, permissions: ['clipboard-read', 'clipboard-write'] });
  const guestCtx = await browser.newContext(phone);
  const owner = await ownerCtx.newPage();
  const guest = await guestCtx.newPage();
  for (const [name, p] of [['owner', owner], ['guest', guest]]) {
    p.on('pageerror', e => errors.push(`${name} pageerror: ${e.message}`));
    p.on('console', m => { if (m.type() === 'error' && !/403|Failed to load resource/.test(m.text())) errors.push(`${name} console: ${m.text()}`); });
    p.on('dialog', d => d.accept());
  }
  const shot = async (p, name) => { if (SHOTS) await p.screenshot({ path: `${SHOTS}/${name}.png` }); };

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

  // helpers for the sticky action bar
  const main = p => p.locator('#actionMain');
  const hint = p => p.textContent('#actionHint');
  const nowStep = p => p.getAttribute('#stepper li.now', 'data-step');
  const inViewport = (p, sel) => p.$eval(sel, e => { const r = e.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; });

  // ---- 2. Step 1: people ----
  await owner.click('#hostRole');
  await owner.waitForSelector('#loader:not(.hidden)');
  assert.match(await owner.textContent('#loaderText'), /จัดโต๊ะ/);
  if (SHOTS) { await owner.waitForTimeout(450); await shot(owner, '00-loading'); }
  await owner.waitForSelector('#host:not(.hidden)');
  await owner.waitForSelector('#loader', { state: 'hidden' });
  const code = (await owner.textContent('#code')).trim();
  assert.match(code, /^(\d{4}|\d{8})$/);
  assert.equal(await nowStep(owner), '1');
  assert.ok(await inViewport(owner, '#actionMain'), 'action bar visible without scrolling');
  await owner.fill('#names .member-row:nth-child(2) input', 'มิน');
  await owner.click('#plus');
  await owner.keyboard.type('บีม');
  await owner.keyboard.press('Tab');
  assert.equal(await owner.textContent('#count'), '3');
  await shot(owner, '01-step1-people');
  assert.match(await main(owner).textContent(), /ใส่เมนู/);
  await main(owner).click();
  log('step 1: room', code, 'members added');

  // ---- 3. Step 2: menu with Service/VAT in the same block (both ticked) ----
  assert.equal(await nowStep(owner), '2');
  assert.ok(await main(owner).isDisabled(), 'cannot continue without menu');
  assert.ok(await owner.isChecked('#vat'));
  assert.ok(await owner.isChecked('#service'));
  for (const [n, p] of [['ข้าวกะเพราไข่ดาว', '89'], ['ราเมงหมูชาชู', '159'], ['ชาไทยเย็น', '65'], ['เฟรนช์ฟรายส์', '120'], ['น้ำแข็ง', '0']]) {
    await owner.fill('#foodName', n);
    await owner.fill('#foodPrice', p);
    await owner.press('#foodPrice', 'Enter');
  }
  const groups = await owner.$$eval('#foodList .menu-group', els => els.map(e => e.textContent));
  assert.deepEqual(groups, ['🍱 อาหาร (3)', '🧋 เครื่องดื่ม (2)']);
  // 433 food; svc 10% + VAT 7% = 509.641
  assert.equal(await owner.textContent('#grandTotal'), '฿509.64');
  await owner.uncheck('#vat');
  assert.equal(await owner.textContent('#grandTotal'), '฿476.30');
  assert.match(await hint(owner), /476\.30/);
  await owner.check('#vat');
  await shot(owner, '02-step2-menu');
  await main(owner).click();
  log('step 2: menu grouped, Service/VAT in menu block, totals update');

  // OCR via the scan button (auto-starts after choosing a photo)
  // (checked separately below so the main flow stays deterministic)

  // ---- 4. Step 3: Food Quest, one dish per screen ----
  assert.equal(await nowStep(owner), '3');
  assert.match(await owner.textContent('#questStep'), /^🍱 อาหาร · 1\/4$/);
  assert.ok(await main(owner).isDisabled(), 'must pick eaters first');
  const assign = { 'ข้าวกะเพราไข่ดาว': ['เรา'], 'ราเมงหมูชาชู': ['มิน'], 'เฟรนช์ฟรายส์': ['ทุกคน'], 'ชาไทยเย็น': ['เรา', 'มิน'] };
  for (let i = 0; i < 4; i++) {
    const title = await owner.textContent('#title');
    for (const who of assign[title]) await owner.click(`#eaters .chip:has-text("${who}")`);
    if (i === 3) { assert.match(await owner.textContent('#questStep'), /^🧋 เครื่องดื่ม/); await shot(owner, '03-step3-quest'); }
    assert.match(await hint(owner), /เลือกแล้ว/);
    await main(owner).click();
  }
  log('step 3: Food Quest food → drinks, zero-price skipped');

  // ---- 5. Step 4: summary + publish ----
  assert.equal(await nowStep(owner), '4');
  const expected = await owner.textContent('#summary .sum-total');
  assert.equal(expected, '฿509.64');
  assert.equal(await owner.isVisible('#summary .person .names'), false);
  await owner.click('#summary .person summary');
  assert.equal(await owner.isVisible('#summary .person .names'), true);
  await owner.click('#summary .person summary');
  await shot(owner, '04-step4-summary');
  assert.match(await main(owner).textContent(), /บันทึกบิล/);
  await main(owner).click();
  await owner.waitForFunction(() => document.querySelector('#stepper li.now')?.dataset.step === '5');
  await owner.waitForSelector('.tabs button.on[data-tab="qr"]');   // no payment QR yet -> QR tab first
  await owner.waitForFunction(() => document.querySelector('#actionMain').textContent.includes('เลือกรูป QR'));
  assert.equal(await owner.$$eval('#hostMessage', e => e[0].textContent.includes('ไม่ตรง')), false, 'server total matches');
  log('step 4: published; next action = upload payment QR');

  // ---- 6. Step 5: payment QR -> auto switches to invite tab ----
  const decoder = await browser.newPage();
  await decoder.addScriptTag({ path: JSQR_PATH });
  const decode = src => decoder.evaluate(async s => {
    const img = new Image(); img.src = s; await img.decode();
    const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
    const ctx = c.getContext('2d'); ctx.drawImage(img, 0, 0);
    const d = ctx.getImageData(0, 0, c.width, c.height);
    return window.jsQR(d.data, c.width, c.height)?.data || null;
  }, src);
  const qrSrc = await owner.getAttribute('#joinQrImage', 'src');
  const qrPng = Buffer.from(qrSrc.split(',')[1], 'base64');
  await setReads({ qrName: 'สมชาย ใจดี', slip: { amount: 100 } });
  await owner.setInputFiles('#payQrFile', { name: 'promptpay.png', mimeType: 'image/png', buffer: qrPng });
  await owner.waitForSelector('.tabs button.on[data-tab="invite"]');
  await owner.click('.tabs button[data-tab="qr"]');
  assert.equal(await owner.inputValue('#receiverName'), 'สมชาย ใจดี');
  assert.match(await owner.textContent('#receiverHint'), /อ่านชื่อจาก QR แล้ว/);
  await owner.locator('#receiverName').scrollIntoViewIfNeeded();
  await shot(owner, '05b-qr-receiver');
  await owner.click('.tabs button[data-tab="invite"]');
  await owner.waitForSelector('#joinQrCard:not(.hidden)');
  const decoded = await decode(qrSrc);
  assert.equal(decoded, new URL(`?room=${code}`, BASE).toString());
  await shot(owner, '05-step5-invite');
  log('payment QR uploaded → account name read from it → invite tab; join QR decodes to', decoded);

  // ---- 7. Guest scans join QR -> taps own name -> attaches slip from the action bar ----
  await guest.goto(decoded);
  await guest.waitForSelector('#guestRoom:not(.hidden) #pickName:not(.hidden)');
  assert.equal(await guest.textContent('#guestCode'), code);
  assert.deepEqual(await guest.$$eval('#nameChips button', b => b.map(x => x.innerText.replace(/\s+/g, ' '))),
    ['เรา ฿190.09', 'มิน ฿272.48', 'บีม ฿47.08']);
  assert.equal(await main(owner).textContent(), '📤 ส่งลิงก์ให้เพื่อน');
  await shot(guest, '06-guest-pick-name');
  await guest.click('#nameChips button:has-text("มิน")');
  await guest.waitForFunction(() => document.querySelector('#guestQr img')?.naturalWidth > 0);
  assert.equal(await guest.textContent('#guestReceiver'), 'โอนเข้า: สมชาย ใจดี');
  assert.match(await guest.textContent('#due'), /มิน ต้องจ่าย/);
  assert.match(await main(guest).textContent(), /แนบสลิป/);
  assert.ok(await inViewport(guest, '#actionMain'));
  await shot(guest, '07-guest-pay');
  const [chooser] = await Promise.all([guest.waitForEvent('filechooser'), main(guest).click()]);
  await chooser.setFiles({ name: 'slip.png', mimeType: 'image/png', buffer: qrPng });
  await guest.waitForFunction(() => document.querySelector('#guestMessage').textContent.includes('เช็กอัตโนมัติไม่ผ่าน'));
  assert.match(await guest.textContent('#guestMessage'), /ยอดในสลิป 100\.00 บาท น้อยกว่ายอดที่ต้องจ่าย 272\.48 บาท/);
  assert.match(await guest.textContent('#due'), /รอตรวจสลิป/);
  assert.match(await main(guest).textContent(), /ส่งสลิปใหม่/);
  log('guest: scan → tap name → attach slip; a short amount waits for the owner');

  // ---- 8. Owner: status tab shows a badge, inline slip, confirm ----
  // coming back to the app refreshes the status by itself (no button press)
  await owner.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await owner.waitForSelector('.tabs button[data-tab="status"] .badge');
  await owner.click('.tabs button[data-tab="status"]');
  assert.match(await owner.textContent('#statusList .check-note'), /น้อยกว่ายอดที่ต้องจ่าย/);
  await owner.click('#statusList button:has-text("ดูสลิป")');
  await owner.waitForFunction(() => document.querySelector('#statusList img')?.naturalWidth > 0);
  await shot(owner, '08-step5-status');
  await owner.click('#statusList button:has-text("สลิปไม่ถูก")');
  await owner.waitForSelector('#statusList .pill.rejected');
  await guest.click('#actionBack');   // 🔄
  await guest.waitForSelector('#due .pill.rejected');
  assert.match(await main(guest).textContent(), /แนบสลิปใหม่/);
  const resend = async name => {
    const [c] = await Promise.all([guest.waitForEvent('filechooser'), main(guest).click()]);
    await c.setFiles({ name, mimeType: 'image/png', buffer: qrPng });
  };
  // full amount to the right name: paid at once, no owner needed
  await setReads({ slip: { amount: 272.48, receiver_name: 'นาย สมชาย ใ' } });
  await resend('slip2.png');
  await guest.waitForSelector('#due .pill.confirmed');
  assert.match(await guest.textContent('#guestMessage'), /จ่ายเรียบร้อย/);
  assert.ok(await guest.$('.confetti'), 'paid slip throws confetti');
  assert.ok(await main(guest).isDisabled());
  await owner.click('#actionBack');   // 🔄 refresh status
  await owner.waitForSelector('#statusList .pill.confirmed');
  assert.match(await owner.textContent('#statusList'), /🤖 อัตโนมัติ/);
  assert.match(await owner.textContent('#statusList .sum-hero'), /เก็บแล้ว 1\/3 คน฿272\.48จากยอดรวม ฿509\.64/);
  await shot(owner, '08b-step5-auto');
  // the owner can still undo it
  await owner.click('#statusList button:has-text("ดูสลิป")');
  await owner.click('#statusList button:has-text("ยกเลิก เงินไม่เข้า")');
  await owner.waitForSelector('#statusList .pill.rejected');
  await guest.click('#actionBack');
  await guest.waitForSelector('#due .pill.rejected');
  // wrong receiver: waits for the owner, who confirms by hand
  await setReads({ slip: { receiver_name: 'นาย สมศักดิ์ ม' } });
  await resend('slip3.png');
  await guest.waitForFunction(() => document.querySelector('#guestMessage').textContent.includes('ชื่อผู้รับในสลิป'));
  await guest.waitForSelector('#due .pill.submitted');
  await owner.click('#actionBack');
  assert.match(await owner.textContent('#statusList .check-note'), /ชื่อผู้รับในสลิป \(นาย สมศักดิ์ ม\) ไม่ตรงกับ สมชาย ใจดี/);
  await owner.click('#statusList button:has-text("ดูสลิป")');
  await owner.click('#statusList button:has-text("เงินเข้าแล้ว")');
  await owner.waitForSelector('#statusList .pill.confirmed');
  assert.doesNotMatch(await owner.textContent('#statusList'), /🤖/);
  assert.match(await hint(owner), /จ่ายแล้ว 1 จาก 3 คน/);
  await setReads({});
  log('slip check: short amount → owner rejects; match → paid at once; owner undo; wrong name → owner confirms');

  // ---- 9. Guest sees confirmed; remembered after reload ----
  await guest.click('#actionBack');   // 🔄
  await guest.waitForSelector('#due .pill.confirmed');
  assert.ok(await main(guest).isDisabled());
  await guest.reload();
  await guest.waitForSelector('#payView:not(.hidden) #due .pill.confirmed');
  log('guest: confirmed, button disabled, name remembered after reload');

  // ---- 10. Owner reload lands back in the same room; "my rooms" on a new tab ----
  await owner.reload();
  await owner.waitForFunction(() => !document.querySelector('#host').classList.contains('hidden')
    && document.querySelector('#stepper li.now')?.dataset.step === '5');
  await owner.click('.tabs button[data-tab="status"]');
  await owner.waitForSelector('#statusList .pill.confirmed');
  const tab2 = await ownerCtx.newPage();
  await tab2.goto(BASE);
  await tab2.click(`#myRoomList button:has-text("${code}")`);
  await tab2.waitForSelector('.tabs button.on[data-tab="invite"]');
  await tab2.close();
  log('owner: reload stays in the room; new tab lists "my rooms"');

  // ---- 11. Owner recovery link restores the room on another device ----
  await owner.click('#ownerLinkCard summary');
  await owner.click('#copyOwnerLink');
  const ownerLink = await owner.evaluate(() => navigator.clipboard.readText());
  assert.match(ownerLink, /#owner=\d+&key=/);
  const device2 = await browser.newContext(phone);
  const d2 = await device2.newPage();
  await d2.goto(ownerLink);
  await d2.waitForSelector('#statusList, #host:not(.hidden)');
  await d2.waitForFunction(() => document.querySelector('#hostMessage').textContent.includes('เปิดห้องนี้ต่อได้แล้ว'));
  assert.equal(new URL(d2.url()).hash, '', 'key removed from the address bar');
  await d2.click('.tabs button[data-tab="status"]');
  await d2.waitForSelector('#statusList .pill.confirmed');
  await shot(d2, '09-owner-restored');
  // a wrong key is refused and does not overwrite the saved key
  let alertText = '';
  const d3 = await device2.newPage();
  d3.on('dialog', d => { alertText = d.message(); d.accept(); });
  await d3.goto(ownerLink.replace(/key=[^&]+/, 'key=wrong-key'));
  await d3.waitForFunction(() => !document.querySelector('#home').classList.contains('hidden'));
  for (let i = 0; i < 20 && !alertText; i++) await d3.waitForTimeout(100);
  assert.match(alertText, /เปิดลิงก์เจ้าของห้องไม่ได้/);
  const savedKey = await d3.evaluate(() => JSON.parse(localStorage.getItem('hanhansa_owner_rooms'))[0].owner_token);
  assert.equal(savedKey, new URLSearchParams(new URL(ownerLink).hash.slice(1)).get('key'));
  await device2.close();
  log('owner recovery link works on a new device; wrong key refused');

  // ---- 12. Guest: manual code entry survives reload; "last room" on home ----
  const g2 = await guestCtx.newPage();
  await g2.goto(BASE);
  await g2.click('#guestRole');
  await g2.fill('#joinCode', '123');
  await g2.click('#join');
  assert.match(await g2.textContent('#joinMessage'), /4 หรือ 8 หลัก/);
  await g2.fill('#joinCode', code);
  await g2.click('#join');
  await g2.waitForSelector('#guestRoom:not(.hidden)');
  await g2.reload();
  await g2.waitForSelector('#guestRoom:not(.hidden) #payView:not(.hidden)');
  await g2.click('#guestRoom [data-home]');
  await g2.waitForSelector('#resumeGuest:not(.hidden)');
  await g2.click('#resumeGuest');
  await g2.waitForSelector('#guestRoom:not(.hidden)');
  log('guest: reload stays in room; home offers the last room');

  // ---- 13. A second room keeps the first one; OCR auto-scan ----
  await owner.click('[data-home]');
  await owner.click('#hostRole');
  await owner.waitForFunction(c => document.querySelector('#code').textContent !== c, code);
  await main(owner).click();
  await owner.setInputFiles('#receiptImage', { name: 'receipt.png', mimeType: 'image/png', buffer: qrPng });
  await owner.waitForSelector('#receiptScanReview:not(.hidden)');
  await owner.click('#receiptApply');
  assert.deepEqual(await owner.$$eval('#foodList .menu-group', e => e.map(x => x.textContent)), ['🍱 อาหาร (2)', '🧋 เครื่องดื่ม (1)']);
  log('second room keeps the first; OCR starts right after choosing a photo');

  // ---- 14. Two bills in one room: dine-in receipt + Grab order with fees and a code ----
  await owner.click('#billTabs button:has-text("เพิ่มบิล")');
  await owner.click('#billKind button[data-kind="delivery"]');
  await owner.waitForSelector('#deliveryCharges:not(.hidden)');
  await owner.click('#deliveryApps button:has-text("Grab")');
  for (const [name, price] of [['ส้มตำ', '80'], ['ไก่ทอด', '100']]) {
    await owner.fill('#foodName', name);
    await owner.fill('#foodPrice', price);
    await owner.press('#foodPrice', 'Enter');
  }
  await owner.fill('#deliveryFee', '30');
  await owner.fill('#platformFee', '10');
  await owner.fill('#discount', '40');
  assert.equal(await owner.textContent('#billTotal'), '฿180.00');
  assert.equal(await owner.textContent('#discountNote'), 'ลด ฿40.00 = 22.22% ของค่าอาหาร');
  await owner.click('#discountUnit');
  await owner.fill('#discount', '10');
  assert.equal(await owner.textContent('#billTotal'), '฿202.00', '10% of 180 food = 18 off');
  await owner.click('#discountUnit');
  await owner.fill('#discount', '40');
  assert.equal(await owner.textContent('#grandLabel'), 'รวมทุกบิล');
  assert.equal(await owner.textContent('#grandTotal'), '฿674.34');
  assert.deepEqual(await owner.$$eval('#billTabs button', b => b.map(x => x.textContent)), ['🍽️ ร้านทดสอบ', '🛵 Grab', '+ เพิ่มบิล']);
  await shot(owner, '10-delivery-bill');
  await owner.click('#billTabs button:has-text("ร้านทดสอบ")');
  assert.ok(await owner.isVisible('#restaurantCharges'));
  assert.equal(await owner.textContent('#billTotal'), '฿494.34');

  await main(owner).click();
  const assign2 = { 'ข้าวผัดกุ้ง': ['เรา'], 'ชาบูหมู': ['ทุกคน'], 'ชานมไข่มุก': ['คนที่ 2'], 'ส้มตำ': ['เรา'], 'ไก่ทอด': ['ทุกคน'] };
  for (let i = 0; i < 5; i++) {
    const title = await owner.textContent('#title');
    for (const who of assign2[title]) await owner.click(`#eaters .chip:has-text("${who}")`);
    if (title === 'ส้มตำ') assert.match(await owner.textContent('#questBill'), /Grab/);
    await main(owner).click();
  }
  assert.equal(await nowStep(owner), '4');
  assert.equal(await owner.textContent('#summary .sum-total'), '฿674.34');
  assert.deepEqual(await owner.$$eval('#summary .bill-pills span', s => s.map(x => x.textContent)), ['🍽️ ร้านทดสอบ ฿494.34', '🛵 Grab ฿180.00']);
  const shares = await owner.$$eval('#summary .person', rows => rows.map(r => r.querySelector('b').textContent + r.querySelector('.amt').textContent));
  assert.deepEqual(shares, ['เรา฿362.40', 'คนที่ 2฿311.94']);
  await shot(owner, '11-two-bill-summary');
  await owner.click('#summary .how > summary');
  const grab = await owner.$$eval('#summary .receipt', r => r[1].innerText.replace(/\s+/g, ' '));
  assert.match(grab, /ค่าอาหาร ฿180\.00 ส่วนลด \(22\.22%\) −฿40\.00 ค่าส่ง ฿30\.00 ค่าบริการในแอป ฿10\.00 รวม ฿180\.00 ทุกคนได้ลด 22\.22% · ค่าส่ง\+ค่าบริการ คนละ ฿20\.00/);
  await shot(owner, '12-two-bill-how');
  await main(owner).click();
  await owner.waitForSelector('.tabs button.on');
  await owner.click('.tabs button[data-tab="status"]');
  await owner.waitForFunction(() => /฿362\.40/.test(document.querySelector('#statusList').textContent));
  assert.equal(await owner.$$eval('#hostMessage', e => e[0].textContent.includes('ไม่ตรง')), false, 'server agrees with the app');
  log('two bills: dine-in + Grab (delivery, app fee, code) split and saved');

  // ---- 15. A room saved before multi-bill support still opens ----
  const legacyCtx = await browser.newContext(phone);
  const legacy = await legacyCtx.newPage();
  legacy.on('pageerror', e => errors.push(`legacy pageerror: ${e.message}`));
  await legacy.goto(BASE);
  await legacy.evaluate(() => localStorage.setItem('hanhansa_owner_rooms', JSON.stringify([{
    room_code: '4321', owner_token: 'x'.repeat(40), members: ['เรา', 'ฝน'], step: 2, published: false,
    items: [{ name: 'ข้าวมันไก่', price: 50, eaters: [0] }], service: true, rate: 10, vat: false, vat_rate: 7,
  }])));
  await legacy.reload();
  await legacy.click('#myRoomList button:has-text("4321")');
  await legacy.waitForSelector('#foodList .menuitem');
  assert.equal(await legacy.textContent('#grandTotal'), '฿55.00');
  await legacyCtx.close();
  log('old saved rooms move into the multi-bill format');

  await owner.click('[data-home]');
  assert.equal(await owner.$$eval('#myRoomList button', b => b.length), 2, 'old room still listed');
  await decoder.close();

  assert.deepEqual(errors, []);
  console.log('\nALL E2E CHECKS PASSED');
} finally {
  await browser.close();
  if (mock) mock.kill();
}
