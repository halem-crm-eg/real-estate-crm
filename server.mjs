// Egyptian real-estate marketing CRM. Zero dependencies: Node 22 + node:sqlite.
import http from 'node:http';
import crypto from 'node:crypto';
import pg from 'pg';
import zlib from 'node:zlib';
// PORT is injected by the host (Render sets it).
const PORT = +process.env.PORT || 3000;
pg.types.setTypeParser(20, v => parseInt(v, 10)); // bigint -> number
pg.types.setTypeParser(1700, v => parseFloat(v)); // numeric -> number
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) { console.error('DATABASE_URL is required'); process.exit(1); }
const local = /@(localhost|127\.0\.0\.1)(:|\/)/.test(DATABASE_URL);
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 5, ssl: local ? false : { rejectUnauthorized: true } });
pool.on('error', e => console.error('pg pool error', e.message));
const conv = sql => { let i = 0; return sql.replace(/\?/g, () => '$' + (++i)); };
const q = async (sql, ...a) => (await pool.query(conv(sql), a)).rows;
const one = async (sql, ...a) => (await q(sql, ...a))[0];
const run = async (sql, ...a) => pool.query(conv(sql), a);
const ins = async (sql, ...a) => (await pool.query(conv(sql) + ' RETURNING id', a)).rows[0].id;
await pool.query(`
CREATE TABLE IF NOT EXISTS companies(id BIGSERIAL PRIMARY KEY, name TEXT, slug TEXT UNIQUE, whatsapp TEXT DEFAULT '', sla_minutes INTEGER DEFAULT 15, rr_index INTEGER DEFAULT 0, showcase_on INTEGER DEFAULT 0, created_at BIGINT);
CREATE TABLE IF NOT EXISTS users(id BIGSERIAL PRIMARY KEY, company_id BIGINT REFERENCES companies(id), name TEXT, email TEXT UNIQUE, pass TEXT, role TEXT, active INTEGER DEFAULT 1, created_at BIGINT);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id BIGINT REFERENCES users(id), created_at BIGINT);
CREATE TABLE IF NOT EXISTS units(id BIGSERIAL PRIMARY KEY, company_id BIGINT REFERENCES companies(id), title TEXT, project TEXT, area TEXT, bedrooms INTEGER, sqm INTEGER, price BIGINT, down_payment BIGINT, years INTEGER, delivery TEXT, status TEXT DEFAULT 'متاح', published INTEGER DEFAULT 1, created_at BIGINT);
CREATE TABLE IF NOT EXISTS leads(id BIGSERIAL PRIMARY KEY, company_id BIGINT REFERENCES companies(id), name TEXT, phone TEXT, source TEXT, campaign TEXT DEFAULT '', stage TEXT DEFAULT 'جديد', lost_reason TEXT DEFAULT '', owner_id BIGINT, assigned_at BIGINT, first_contact_at BIGINT, note TEXT DEFAULT '', unit_id BIGINT, created_at BIGINT, UNIQUE(company_id, phone));
CREATE TABLE IF NOT EXISTS activities(id BIGSERIAL PRIMARY KEY, lead_id BIGINT REFERENCES leads(id), company_id BIGINT, user_id BIGINT, kind TEXT, body TEXT, created_at BIGINT);
CREATE TABLE IF NOT EXISTS tasks(id BIGSERIAL PRIMARY KEY, lead_id BIGINT REFERENCES leads(id), company_id BIGINT, user_id BIGINT, title TEXT, due_at BIGINT, done INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS leads_co ON leads(company_id, owner_id);
CREATE INDEX IF NOT EXISTS act_lead ON activities(lead_id);
ALTER TABLE units ADD COLUMN IF NOT EXISTS image BYTEA;
ALTER TABLE units ADD COLUMN IF NOT EXISTS image_mime TEXT;
ALTER TABLE units ADD COLUMN IF NOT EXISTS image_at BIGINT;
ALTER TABLE companies ADD COLUMN IF NOT EXISTS is_demo INTEGER DEFAULT 0;
ALTER TABLE companies ADD COLUMN IF NOT EXISTS demo_expires_at BIGINT;
CREATE TABLE IF NOT EXISTS resets(token TEXT PRIMARY KEY, user_id BIGINT REFERENCES users(id), expires_at BIGINT, used INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS backups(id BIGSERIAL PRIMARY KEY, company_id BIGINT, created_at BIGINT, data JSONB);
CREATE INDEX IF NOT EXISTS backups_co ON backups(company_id, created_at DESC);
`);
const STAGES = ['جديد', 'تم التواصل', 'معاينة', 'حجز', 'تعاقد', 'خسارة'];
const SOURCES = ['فيسبوك', 'إنستجرام', 'واتساب', 'اتصال', 'معرض الوحدات', 'موقع', 'إحالة', 'أخرى'];
const DEMO_SLUG = 'demo';
const now = () => Math.floor(Date.now() / 1000);

// ---------- helpers
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const normPhone = p => { let d = String(p || '').replace(/[٠-٩]/g, c => '٠١٢٣٤٥٦٧٨٩'.indexOf(c)).replace(/\D/g, ''); if (d.startsWith('0020')) d = d.slice(4); else if (d.startsWith('20') && d.length >= 12) d = d.slice(2); if (d.length === 10 && d[0] === '1') d = '0' + d; return /^01[0125]\d{8}$/.test(d) ? d : null; };
const waLink = (p, text = '') => `https://wa.me/20${p.slice(1)}${text ? '?text=' + encodeURIComponent(text) : ''}`;
const fmtDate = t => t ? new Date(t * 1000).toLocaleString('ar-EG', { timeZone: 'Africa/Cairo', dateStyle: 'medium', timeStyle: 'short' }) : '—';
const money = n => n ? Number(n).toLocaleString('ar-EG') + ' ج.م' : '—';
const hash = (pw, salt = crypto.randomBytes(16).toString('hex')) => salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex');
const verify = (pw, h) => { const [s, k] = h.split(':'); const x = crypto.scryptSync(pw, s, 32); return crypto.timingSafeEqual(x, Buffer.from(k, 'hex')); };
const cairoToEpoch = v => { const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)/.exec(v || ''); if (!m) return 0; const utc = Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5]); const f = new Intl.DateTimeFormat('en-US', { timeZone: 'Africa/Cairo', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }); const p = Object.fromEntries(f.formatToParts(new Date(utc)).map(x => [x.type, +x.value])); const off = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - utc; return Math.floor((utc - off) / 1000); };
const slugify = s => (s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'co') + '-' + crypto.randomBytes(2).toString('hex');

async function nextSales(companyId, excludeId) {
  let pool = await q(`SELECT id FROM users WHERE company_id=? AND active=1 AND role='sales' ORDER BY id`, companyId);
  if (!pool.length) pool = await q(`SELECT id FROM users WHERE company_id=? AND active=1 AND role='owner' ORDER BY id`, companyId);
  if (excludeId && pool.length > 1) pool = pool.filter(u => u.id !== excludeId);
  const c = await one('SELECT rr_index FROM companies WHERE id=?', companyId);
  const pick = pool[c.rr_index % pool.length];
  await run('UPDATE companies SET rr_index=rr_index+1 WHERE id=?', companyId);
  return pick.id;
}
async function addLead(companyId, { name, phone, source, campaign = '', note = '', unit_id = null }) {
  const p = normPhone(phone);
  if (!p) return { error: 'رقم الموبايل غير صحيح. اكتب رقم مصري مثل 01012345678' };
  const dup = await one('SELECT l.*, u.name AS owner_name FROM leads l LEFT JOIN users u ON u.id=l.owner_id WHERE l.company_id=? AND l.phone=?', companyId, p);
  if (dup) {
    await run('INSERT INTO activities(lead_id,company_id,user_id,kind,body,created_at) VALUES(?,?,?,?,?,?)', dup.id, companyId, null, 'نظام', `العميل رجع تاني من ${source}${campaign ? ' / ' + campaign : ''}${note ? ': ' + note : ''}`, now());
    return { dup };
  }
  const owner = await nextSales(companyId);
  const lid = await ins('INSERT INTO leads(company_id,name,phone,source,campaign,note,unit_id,owner_id,assigned_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)', companyId, name.trim() || 'بدون اسم', p, source, campaign, note, unit_id, owner, now(), now());
  return { id: lid };
}
// auto-reassign leads nobody contacted within the SLA
async function sweep() {
  for (const d of await q('SELECT id FROM companies WHERE is_demo=1 AND slug<>? AND demo_expires_at IS NOT NULL AND demo_expires_at < ?', DEMO_SLUG, now())) await wipeCompany(d.id);
  for (const c of await q('SELECT * FROM companies')) {
    const n = (await q(`SELECT COUNT(*) n FROM users WHERE company_id=? AND active=1 AND role='sales'`, c.id))[0].n;
    if (n < 2) continue;
    for (const l of await q(`SELECT * FROM leads WHERE company_id=? AND first_contact_at IS NULL AND stage='جديد' AND assigned_at < ?`, c.id, now() - c.sla_minutes * 60)) {
      const to = await nextSales(c.id, l.owner_id);
      await run('UPDATE leads SET owner_id=?, assigned_at=? WHERE id=?', to, now(), l.id);
      await run('INSERT INTO activities(lead_id,company_id,kind,body,created_at) VALUES(?,?,?,?,?)', l.id, c.id, 'نظام', `اتحوّل تلقائي لزميل تاني لأن محدش رد خلال ${c.sla_minutes} دقيقة`, now());
    }
  }
}
let lastSweep = 0; const lazySweep = async () => { if (Date.now() - lastSweep > 20000) { lastSweep = Date.now(); await sweep().catch(e => console.error('sweep', e.message)); await lazySnapshot().catch(e => console.error('snap', e.message)); } };
if (!process.env.VERCEL) setInterval(lazySweep, 30000);

// ---------- http plumbing
const rate = new Map();
const limited = (ip, key, max, win = 60000) => { const k = ip + key, t = Date.now(); const a = (rate.get(k) || []).filter(x => t - x < win); a.push(t); rate.set(k, a); return a.length > max; };
const parseCookies = h => Object.fromEntries((h || '').split(';').map(s => s.trim().split('=')).filter(a => a[0]).map(([k, ...v]) => [k, v.join('=')]));
const readBody = req => new Promise(res => { let b = ''; req.on('data', d => { b += d; if (b.length > 1e5) req.destroy(); }); req.on('end', () => res(Object.fromEntries(new URLSearchParams(b)))); });
// single-file multipart reader (unit photos), capped at 4MB
const readFilePart = (req, ctype) => new Promise((resolve, reject) => {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ctype); if (!m) return resolve(null);
  const boundary = '--' + (m[1] || m[2]).trim();
  const chunks = []; let size = 0;
  req.on('data', d => { size += d.length; if (size > 4 * 1024 * 1024) { req.destroy(); return reject(new Error('too big')); } chunks.push(d); });
  req.on('end', () => {
    const buf = Buffer.concat(chunks);
    const text = buf.toString('latin1');
    let idx = text.indexOf(boundary);
    while (idx !== -1) {
      const start = idx + boundary.length;
      const next = text.indexOf(boundary, start);
      if (next === -1) break;
      const part = buf.subarray(start + 2, next - 2);
      const sep = part.indexOf('\r\n\r\n');
      if (sep !== -1) {
        const head = part.subarray(0, sep).toString('utf8');
        if (/filename=/i.test(head) && /name="(photo|file)"/i.test(head)) {
          const mime = (/content-type:\s*([^\r\n]+)/i.exec(head) || [])[1] || 'application/octet-stream';
          return resolve({ mime: mime.trim(), data: part.subarray(sep + 4) });
        }
      }
      idx = next;
    }
    resolve(null);
  });
  req.on('error', reject);
});

const CSS = `
:root{--bg:#f4f6fa;--card:#fff;--ink:#16202e;--mut:#66758a;--pri:#0b5ed7;--ok:#13795b;--bad:#c0392b;--line:#e2e7ef}
*{box-sizing:border-box}body{margin:0;font-family:Tahoma,"Segoe UI",system-ui,sans-serif;background:var(--bg);color:var(--ink);line-height:1.6}
a{color:var(--pri);text-decoration:none}header{background:#0f2744;color:#fff;padding:6px 20px;display:flex;align-items:center;gap:10px 18px;min-height:54px;flex-wrap:wrap}
header a{color:#cfe0ff}header a.on{color:#fff;font-weight:700}header .sp{flex:1}header b{font-size:18px}
main{max-width:1280px;margin:20px auto;padding:0 16px}h1{font-size:22px;margin:0 0 14px}h2{font-size:17px;margin:0 0 10px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px;margin-bottom:16px}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:end}.row>*{flex:1;min-width:140px}
label{display:block;font-size:13px;color:var(--mut);margin-bottom:3px}
input,select,textarea{width:100%;padding:9px 10px;border:1px solid #c9d2df;border-radius:7px;font:inherit;background:#fff}
button,.btn{background:var(--pri);color:#fff;border:0;border-radius:7px;padding:9px 16px;font:inherit;cursor:pointer;display:inline-block}
button.sec,.btn.sec{background:#e8eef9;color:var(--pri)}button.red{background:var(--bad)}button.sm{padding:4px 10px;font-size:13px}
.board{display:grid;grid-template-columns:repeat(6,minmax(190px,1fr));gap:10px;overflow-x:auto;align-items:start}
.col{background:#e9eef6;border-radius:10px;padding:8px;min-height:120px}.col h3{font-size:14px;margin:2px 4px 8px;display:flex;justify-content:space-between}
.lead{background:#fff;border:1px solid var(--line);border-radius:8px;padding:9px;margin-bottom:8px;font-size:14px}
.lead .n{font-weight:700;display:block}.lead .m{color:var(--mut);font-size:12px}
.tag{display:inline-block;font-size:11px;padding:1px 8px;border-radius:99px;background:#e8eef9;color:var(--pri)}.tag.bad{background:#fde8e5;color:var(--bad)}.tag.ok{background:#e0f4ec;color:var(--ok)}
table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:right;padding:8px;border-bottom:1px solid var(--line)}th{color:var(--mut);font-weight:600}
.err{background:#fde8e5;color:var(--bad);padding:10px;border-radius:8px;margin-bottom:12px}.okb{background:#e0f4ec;color:var(--ok);padding:10px;border-radius:8px;margin-bottom:12px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(290px,1fr));gap:14px}.unit h3{margin:0 0 6px}.price{font-size:20px;font-weight:700;color:var(--pri)}
.two{display:grid;grid-template-columns:2fr 1fr;gap:16px}@media(max-width:800px){.two{grid-template-columns:1fr}}
@media(max-width:560px){header{padding:6px 12px;gap:8px 12px}header b{font-size:16px}header a,header span{font-size:14px}main{margin:14px auto}h1{font-size:20px}.card{padding:12px}}
@media(max-width:640px){table{display:block;overflow-x:auto}}
.auth{max-width:420px;margin:60px auto}.pub{background:linear-gradient(120deg,#0f2744,#1d4e89);color:#fff;padding:36px 20px;text-align:center}.pub h1{margin:0;font-size:28px}
`;
const page = (title, body, user, active = '') => `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><link rel="manifest" href="/manifest.webmanifest"><meta name="theme-color" content="#0b5ed7"><link rel="icon" href="/icon-192.png"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="CRM عقاري"><meta name="apple-mobile-web-app-status-bar-style" content="default"><title>${esc(title)}</title><style>${CSS}</style></head><body>${user ? `<header><b>CRM عقاري</b>${[['/leads', 'العملاء'], ['/tasks', 'المتابعات'], ['/units', 'الوحدات'], ['/reports', 'التقارير'], ...(user.role === 'owner' ? [['/team', 'الفريق']] : []), ['/account', 'الحساب']].map(([h, t]) => `<a class="${active === h ? 'on' : ''}" href="${h}">${t}</a>`).join('')}<span class="sp"></span><span>${esc(user.name)} · ${esc(user.company_name)}</span><form method="post" action="/logout" style="margin:0"><button class="sec sm">خروج</button></form></header>` : ''}<main>${body}</main>${user ? `<div id="ih" style="display:none;position:fixed;inset-inline:12px;bottom:64px;z-index:60;max-height:calc(100vh - 110px);overflow:auto;background:#fff;border:1px solid var(--line);border-radius:14px;padding:14px;box-shadow:0 10px 30px rgba(16,32,54,.14);font-size:13px;line-height:1.8"><b style="font-size:14px">ضيف التطبيق على شاشتك</b><div style="color:var(--mut);margin:6px 0 10px">أندرويد: من قائمة المتصفح (⋮) اختار «إضافة إلى الشاشة الرئيسية».<br>آيفون: من زر المشاركة اختار «إضافة إلى الشاشة الرئيسية».</div><button class="sm" onclick="this.closest('#ih').remove();localStorage.setItem('ih','1')">تمام</button> <button class="sm sec" onclick="this.closest('#ih').remove();localStorage.setItem('ih','1')">مش دلوقتي</button></div>` : ''}
<script>if('serviceWorker' in navigator){navigator.serviceWorker.register('/sw.js').catch(function(){});}if(!localStorage.getItem('ih')&&!window.matchMedia('(display-mode: standalone)').matches){var d=document.getElementById('ih');if(d)d.style.display='block';}</script></body></html>`;

const routes = [];
const route = (method, path, fn) => routes.push({ method, re: new RegExp('^' + path.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn });

const handler = async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress;
  const ck = parseCookies(req.headers.cookie);
  const s = ck.sid && await one('SELECT u.*, c.name AS company_name, c.slug, c.sla_minutes, c.whatsapp, c.is_demo, c.showcase_on FROM sessions s JOIN users u ON u.id=s.user_id JOIN companies c ON c.id=u.company_id WHERE s.token=? AND u.active=1', ck.sid);
  const ctype = String(req.headers['content-type'] || '');
  const multipart = ctype.startsWith('multipart/form-data');
  const ctx = { req, res, url, ip, user: s || null, body: req.method === 'POST' && !multipart ? await readBody(req) : {}, multipart, ctype };
  const out = (html, code = 200, headers = {}) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin', ...headers }); res.end(html); };
  ctx.out = out;
  ctx.redirect = (to, headers = {}) => { res.writeHead(303, { location: to, ...headers }); res.end(); };
  if (req.method === 'POST') { const o = req.headers.origin; if (o && new URL(o).host !== req.headers.host) return out('forbidden', 403); }
  for (const r of routes) {
    if (r.method !== req.method) continue;
    const m = url.pathname.match(r.re);
    if (!m) continue;
    try { return await r.fn(ctx, m.groups || {}); } catch (e) { console.error(e); return out(page('خطأ', '<div class="err">حصل خطأ في السيرفر</div>', ctx.user), 500); }
  }
  out(page('غير موجود', '<div class="card">الصفحة غير موجودة</div>', ctx.user), 404);
};
const need = fn => async (c, p) => c.user ? fn(c, p) : c.redirect('/login');
const ownerOnly = fn => need(async (c, p) => c.user.role === 'owner' ? fn(c, p) : c.out(page('ممنوع', '<div class="err">الصفحة دي للمدير بس</div>', c.user), 403));
const setCookie = t => ({ 'set-cookie': `sid=${t}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000` });
const newSession = async uid => { const t = crypto.randomBytes(24).toString('hex'); await run('INSERT INTO sessions VALUES(?,?,?)', t, uid, now()); return t; };
const opts = (arr, sel) => arr.map(x => `<option ${x === sel ? 'selected' : ''}>${esc(x)}</option>`).join('');

// ---------- PWA: icons, manifest, service worker, offline page
const CRC = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = b => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const pngChunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const t = Buffer.from(type); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, crc]); };
const iconCache = new Map();
function makeIcon(size, pad = 0) {
  const key = size + ':' + pad; if (iconCache.has(key)) return iconCache.get(key);
  const S = size * 2; // supersample
  const buf = Buffer.alloc(S * S * 4);
  const bg = [11, 94, 215], white = [255, 255, 255];
  const inTri = (px, py, ax, ay, bx, by, cx, cy) => { const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by); const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy); const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay); const neg = d1 < 0 || d2 < 0 || d3 < 0, pos = d1 > 0 || d2 > 0 || d3 > 0; return !(neg && pos); };
  const k = 1 - pad; // shrink the glyph when padded (maskable safe zone)
  const g = (v) => 0.5 + (v - 0.5) * k;
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const u = (x + 0.5) / S, v = (y + 0.5) / S;
    let col = bg;
    // white house: roof + body + door cut-out
    const roof = inTri(u, v, 0.5, g(0.2), g(0.16), g(0.52), g(0.84), g(0.52));
    const body = u > g(0.28) && u < g(0.72) && v > g(0.5) && v < g(0.8);
    const door = u > g(0.45) && u < g(0.55) && v > g(0.63) && v < g(0.8);
    if ((roof || body) && !door) col = white;
    const i = (y * S + x) * 4;
    buf[i] = col[0]; buf[i + 1] = col[1]; buf[i + 2] = col[2]; buf[i + 3] = 255;
  }
  // downsample 2x
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    for (let c = 0; c < 4; c++) {
      let sum = 0;
      for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) sum += buf[((y * 2 + dy) * S + (x * 2 + dx)) * 4 + c];
      out[(y * size + x) * 4 + c] = Math.round(sum / 4);
    }
  }
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) { raw[y * (size * 4 + 1)] = 0; out.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })), pngChunk('IEND', Buffer.alloc(0))]);
  iconCache.set(key, png); return png;
}
const sendPng = (c, buf) => { c.res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=604800' }); c.res.end(buf); };
route('GET', '/icon-192.png', async c => sendPng(c, makeIcon(192)));
route('GET', '/icon-512.png', async c => sendPng(c, makeIcon(512)));
route('GET', '/icon-512-maskable.png', async c => sendPng(c, makeIcon(512, 0.28)));
route('GET', '/apple-touch-icon.png', async c => sendPng(c, makeIcon(180)));
route('GET', '/manifest.webmanifest', async c => {
  const m = { name: 'CRM عقاري - إدارة عملاء التسويق العقاري', short_name: 'CRM عقاري', lang: 'ar', dir: 'rtl',
    start_url: '/leads', scope: '/', display: 'standalone', display_override: ['standalone', 'fullscreen'],
    orientation: 'portrait', background_color: '#f4f6fa', theme_color: '#0b5ed7', description: 'إدارة العملاء والمتابعات والوحدات لفريق التسويق العقاري',
    icons: [ { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
             { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
             { src: '/icon-512-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' } ] };
  c.res.writeHead(200, { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'public, max-age=3600' });
  c.res.end(JSON.stringify(m));
});
route('GET', '/sw.js', async c => {
  const js = `const CACHE='crm-v1';
const PRE=['/offline','/icon-192.png','/icon-512.png','/manifest.webmanifest'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(CACHE).then(c=>c.addAll(PRE)).catch(()=>{}).then(()=>self.skipWaiting()));});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim()));});
self.addEventListener('fetch',e=>{const r=e.request;if(r.method!=='GET')return;
 if(r.mode==='navigate'){e.respondWith(fetch(r).catch(()=>caches.match('/offline')));return;}
 e.respondWith(caches.match(r).then(h=>h||fetch(r).catch(()=>h)));});`;
  c.res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-cache', 'service-worker-allowed': '/' });
  c.res.end(js);
});
route('GET', '/offline', async c => {
  const html = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>مفيش اتصال</title><style>
  :root{--pri:#0b5ed7;--mut:#66758a}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f4f6fa;font-family:system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif;color:#16202e;padding:24px}
  .box{background:#fff;border:1px solid #e2e7ef;border-radius:18px;padding:28px 22px;max-width:420px;text-align:center;box-shadow:0 10px 30px rgba(16,32,54,.08)}
  .ic{width:64px;height:64px;margin:0 auto 14px;border-radius:16px;background:var(--pri);display:flex;align-items:center;justify-content:center;color:#fff;font-size:30px}
  h1{font-size:20px;margin:0 0 8px}p{color:var(--mut);font-size:14px;line-height:1.8;margin:0 0 18px}
  button{background:var(--pri);color:#fff;border:0;border-radius:10px;padding:12px 22px;font-size:15px;font-weight:600;cursor:pointer}
  </style></head><body><div class="box"><div class="ic">⌂</div><h1>مفيش اتصال بالإنترنت</h1><p>التطبيق شغال لكن محتاج نت عشان يجيب بيانات العملاء. اتأكد من الشبكة وجرب تاني.</p><button onclick="location.reload()">جرب تاني</button></div></body></html>`;
  c.out(html, 200, { 'cache-control': 'public, max-age=86400' });
});

// ---------- auth
route('GET', '/', async c => c.user ? c.redirect('/leads') : c.redirect('/login'));
route('GET', '/login', async c => c.out(page('دخول', `<div class="card auth"><h1>تسجيل الدخول</h1>${c.url.searchParams.get('e') ? '<div class="err">الإيميل أو كلمة السر غلط</div>' : ''}${c.url.searchParams.get('r') ? '<div class="okb">اتغيرت كلمة السر، سجل دخول بالجديدة</div>' : ''}<form method="post" action="/login"><label>الإيميل</label><input name="email" type="email" required><br><br><label>كلمة السر</label><input name="password" type="password" required><br><br><button>دخول</button> <a href="/signup">تسجيل شركة جديدة</a> · <a href="/forgot">نسيت كلمة السر</a></form>
<form method="post" action="/demo" style="margin-top:14px;border-top:1px solid var(--line);padding-top:14px"><button class="sec" style="width:100%">جرب ببيانات تجريبية</button><p class="m" style="color:var(--mut);margin:8px 0 0;font-size:12px">يفتحك على شركة نموذجية فيها وحدات وعملاء وسيلز جاهزين للتجربة</p></form></div>`)));
route('POST', '/login', async c => {
  if (limited(c.ip, 'login', 10)) return c.out('محاولات كتير، استنى دقيقة', 429);
  const u = await one('SELECT * FROM users WHERE email=? AND active=1', (c.body.email || '').trim().toLowerCase());
  if (!u || !verify(c.body.password || '', u.pass)) return c.redirect('/login?e=1');
  c.redirect('/leads', setCookie(await newSession(u.id)));
});
route('GET', '/signup', async c => c.out(page('شركة جديدة', `<div class="card auth"><h1>تسجيل شركة جديدة</h1>${c.url.searchParams.get('e') ? `<div class="err">${esc(c.url.searchParams.get('e'))}</div>` : ''}<form method="post" action="/signup"><label>اسم الشركة</label><input name="company" required><br><br><label>اسمك</label><input name="name" required><br><br><label>الإيميل</label><input name="email" type="email" required><br><br><label>كلمة السر (٨ حروف على الأقل)</label><input name="password" type="password" minlength="8" required><br><br><button>ابدأ التجربة</button> <a href="/login">عندي حساب</a></form></div>`)));
route('POST', '/signup', async c => {
  if (limited(c.ip, 'signup', 5)) return c.out('محاولات كتير', 429);
  const { company = '', name = '', email = '', password = '' } = c.body; const em = email.trim().toLowerCase();
  const back = m => c.redirect('/signup?e=' + encodeURIComponent(m));
  if (!company.trim() || !name.trim() || !/^\S+@\S+\.\S+$/.test(em)) return back('البيانات ناقصة');
  if (password.length < 8) return back('كلمة السر قصيرة');
  if (await one('SELECT 1 FROM users WHERE email=?', em)) return back('الإيميل ده مسجل قبل كده');
  const cid = await ins('INSERT INTO companies(name,slug,created_at) VALUES(?,?,?)', company.trim(), slugify(company), now());
  const uid = await ins('INSERT INTO users(company_id,name,email,pass,role,created_at) VALUES(?,?,?,?,?,?)', cid, name.trim(), em, hash(password), 'owner', now());
  c.redirect('/leads', setCookie(await newSession(uid)));
});
route('POST', '/logout', async c => { if (c.user) await run('DELETE FROM sessions WHERE token=?', parseCookies(c.req.headers.cookie).sid); c.redirect('/login', { 'set-cookie': 'sid=; Max-Age=0; Path=/' }); });

// ---------- leads
const scope = u => u.role === 'owner' ? ['company_id=?', u.company_id] : ['company_id=? AND owner_id=?', u.company_id, u.id];
const leadCard = (l, sla) => { const late = !l.first_contact_at && l.stage === 'جديد' && l.assigned_at < now() - sla * 60; return `<a class="lead" href="/leads/${l.id}" style="display:block;color:inherit"><span class="n">${esc(l.name)}</span><span class="m">${esc(l.phone)} · ${esc(l.source)}${l.campaign ? ' · ' + esc(l.campaign) : ''}</span><br><span class="tag">${esc(l.owner_name || '—')}</span> ${late ? '<span class="tag bad">متأخر في الرد</span>' : ''}</a>`; };
route('GET', '/leads', need(async c => {
  await lazySweep();
  const u = c.user; const [w, ...a] = scope(u);
  const leads = await q(`SELECT l.*, o.name AS owner_name FROM leads l LEFT JOIN users o ON o.id=l.owner_id WHERE ${w.replace(/(company_id|owner_id)/g, 'l.$1')} ORDER BY l.created_at DESC LIMIT 500`, ...a);
  const msg = c.url.searchParams.get('m'), err = c.url.searchParams.get('e');
  const board = STAGES.map(st => { const ls = leads.filter(l => l.stage === st); return `<div class="col"><h3>${st}<span class="tag">${ls.length}</span></h3>${ls.map(l => leadCard(l, u.sla_minutes)).join('') || '<div class="m" style="color:var(--mut);padding:6px">فاضي</div>'}</div>`; }).join('');
  c.out(page('العملاء', `<h1>العملاء المحتملين</h1>${msg ? `<div class="okb">${esc(msg)}</div>` : ''}${err ? `<div class="err">${esc(err)}</div>` : ''}
<div class="card"><h2>إضافة عميل</h2><form method="post" action="/leads" class="row"><div><label>الاسم</label><input name="name" required></div><div><label>الموبايل</label><input name="phone" inputmode="tel" required placeholder="01012345678"></div><div><label>المصدر</label><select name="source">${opts(SOURCES)}</select></div><div><label>الحملة / المشروع</label><input name="campaign"></div><div style="flex:0"><button>إضافة وتوزيع</button></div></form><p class="m" style="color:var(--mut);margin:8px 0 0">العميل بيتوزع تلقائي بالدور على فريق المبيعات. لو الرقم موجود قبل كده مش هيتكرر.</p></div>
<div class="board">${board}</div>`, u, '/leads'));
}));
route('POST', '/leads', need(async c => {
  const b = c.body; const r = await addLead(c.user.company_id, { name: b.name || '', phone: b.phone, source: SOURCES.includes(b.source) ? b.source : 'أخرى', campaign: (b.campaign || '').slice(0, 80) });
  if (r.error) return c.redirect('/leads?e=' + encodeURIComponent(r.error));
  if (r.dup) return c.redirect('/leads?e=' + encodeURIComponent(`الرقم ده موجود قبل كده عند ${r.dup.owner_name || '—'} (${r.dup.name}). اتسجل إنه رجع تاني.`));
  c.redirect(`/leads/${r.id}`);
}));
const canSee = (u, l) => l && l.company_id === u.company_id && (u.role === 'owner' || l.owner_id === u.id);
route('GET', '/leads/:id', need(async (c, p) => {
  const u = c.user; const l = await one('SELECT l.*, o.name AS owner_name, un.title AS unit_title FROM leads l LEFT JOIN users o ON o.id=l.owner_id LEFT JOIN units un ON un.id=l.unit_id WHERE l.id=?', p.id);
  if (!canSee(u, l)) return c.out(page('غير موجود', '<div class="err">العميل غير موجود</div>', u), 404);
  const acts = await q('SELECT a.*, us.name AS uname FROM activities a LEFT JOIN users us ON us.id=a.user_id WHERE lead_id=? ORDER BY a.created_at DESC', l.id);
  const tasks = await q('SELECT * FROM tasks WHERE lead_id=? ORDER BY done, due_at', l.id);
  const team = await q(`SELECT id,name FROM users WHERE company_id=? AND active=1`, u.company_id);
  c.out(page(l.name, `<h1>${esc(l.name)} <span class="tag">${esc(l.stage)}</span></h1>
<div class="two"><div>
<div class="card"><h2>سجّل تواصل</h2><form method="post" action="/leads/${l.id}/activity" class="row"><div style="flex:0 0 150px"><label>النوع</label><select name="kind"><option>اتصال</option><option>واتساب</option><option>معاينة</option><option>ملاحظة</option></select></div><div style="flex:3"><label>التفاصيل</label><input name="body" required></div><div style="flex:0"><button>حفظ</button></div></form>
<p><a class="btn sec" href="${waLink(l.phone)}" target="_blank" rel="noopener">فتح واتساب</a> <a class="btn sec" href="tel:${l.phone}">اتصال</a></p></div>
<div class="card"><h2>المتابعات</h2><form method="post" action="/leads/${l.id}/task" class="row"><div style="flex:3"><label>المطلوب</label><input name="title" required placeholder="اتصل بيه بعد المعاينة"></div><div><label>الموعد</label><input type="datetime-local" name="due" required></div><div style="flex:0"><button>إضافة</button></div></form>
<table><tbody>${tasks.map(t => `<tr><td>${t.done ? '✔ ' : ''}${esc(t.title)}</td><td>${fmtDate(t.due_at)}${!t.done && t.due_at < now() ? ' <span class="tag bad">متأخرة</span>' : ''}</td><td>${t.done ? '' : `<form method="post" action="/tasks/${t.id}/done" style="margin:0"><button class="sm sec">تم</button></form>`}</td></tr>`).join('') || '<tr><td>مفيش متابعات</td></tr>'}</tbody></table></div>
<div class="card"><h2>السجل</h2><table><tbody>${acts.map(a => `<tr><td><span class="tag">${esc(a.kind)}</span></td><td>${esc(a.body)}</td><td>${esc(a.uname || '')}</td><td>${fmtDate(a.created_at)}</td></tr>`).join('') || '<tr><td>لسه مفيش تواصل</td></tr>'}</tbody></table></div></div>
<div><div class="card"><h2>البيانات</h2><p>الموبايل: <b dir="ltr">${esc(l.phone)}</b><br>المصدر: ${esc(l.source)} ${esc(l.campaign)}<br>المسؤول: <b>${esc(l.owner_name || '—')}</b><br>اتسجل: ${fmtDate(l.created_at)}<br>أول تواصل: ${fmtDate(l.first_contact_at)}${l.unit_title ? `<br>سأل عن: ${esc(l.unit_title)}` : ''}${l.note ? `<br>ملاحظة: ${esc(l.note)}` : ''}</p>
<details style="margin-top:10px"><summary style="cursor:pointer;color:var(--pri)">تعديل بيانات العميل</summary>
<form method="post" action="/leads/${l.id}/edit" style="margin-top:8px"><label>الاسم</label><input name="name" value="${esc(l.name)}" required><label>الموبايل</label><input name="phone" value="${esc(l.phone)}" required><label>المصدر</label><select name="source">${opts(SOURCES, l.source)}</select><label>الحملة</label><input name="campaign" value="${esc(l.campaign)}"><label>ملاحظة</label><input name="note" value="${esc(l.note)}"><br><br><button class="sm">حفظ التعديل</button></form></details>
${(u.role === 'owner' || l.owner_id === u.id) ? `<form method="post" action="/leads/${l.id}/delete" style="margin-top:10px" onsubmit="return confirm('متأكد من حذف العميل نهائيا؟')"><button class="sm red">حذف العميل</button></form>` : ''}</div>
<div class="card"><h2>المرحلة</h2><form method="post" action="/leads/${l.id}/stage"><select name="stage">${opts(STAGES, l.stage)}</select><br><br><label>سبب الخسارة (لو خسارة)</label><input name="lost_reason" value="${esc(l.lost_reason)}"><br><br><button>تحديث</button></form></div>
${u.role === 'owner' ? `<div class="card"><h2>نقل العميل لموظف تاني</h2><form method="post" action="/leads/${l.id}/assign"><select name="owner_id">${team.map(t => `<option value="${t.id}" ${t.id === l.owner_id ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select><br><br><button class="sec">نقل</button></form></div>` : ''}
</div></div>`, u, '/leads'));
}));
const withLead = fn => need(async (c, p) => { const l = await one('SELECT * FROM leads WHERE id=?', p.id); if (!canSee(c.user, l)) return c.out('غير موجود', 404); return fn(c, l); });
route('POST', '/leads/:id/activity', withLead(async (c, l) => {
  const kind = ['اتصال', 'واتساب', 'معاينة', 'ملاحظة'].includes(c.body.kind) ? c.body.kind : 'ملاحظة';
  await run('INSERT INTO activities(lead_id,company_id,user_id,kind,body,created_at) VALUES(?,?,?,?,?,?)', l.id, l.company_id, c.user.id, kind, (c.body.body || '').slice(0, 500), now());
  if (!l.first_contact_at && kind !== 'ملاحظة') await run(`UPDATE leads SET first_contact_at=?, stage=CASE WHEN stage='جديد' THEN 'تم التواصل' ELSE stage END WHERE id=?`, now(), l.id);
  c.redirect('/leads/' + l.id);
}));
route('POST', '/leads/:id/stage', withLead(async (c, l) => {
  const st = c.body.stage; if (!STAGES.includes(st)) return c.redirect('/leads/' + l.id);
  const lost = (c.body.lost_reason || '').trim().slice(0, 200);
  if (st === 'خسارة' && !lost) return c.redirect('/leads/' + l.id + '?e=1');
  await run('UPDATE leads SET stage=?, lost_reason=? WHERE id=?', st, st === 'خسارة' ? lost : '', l.id);
  await run('INSERT INTO activities(lead_id,company_id,user_id,kind,body,created_at) VALUES(?,?,?,?,?,?)', l.id, l.company_id, c.user.id, 'مرحلة', `${l.stage} ← ${st}${lost ? ' (' + lost + ')' : ''}`, now());
  c.redirect('/leads/' + l.id);
}));
route('POST', '/leads/:id/assign', withLead(async (c, l) => {
  if (c.user.role !== 'owner') return c.out('ممنوع', 403);
  const t = await one('SELECT * FROM users WHERE id=? AND company_id=? AND active=1', c.body.owner_id, l.company_id);
  if (t) { await run('UPDATE leads SET owner_id=?, assigned_at=? WHERE id=?', t.id, now(), l.id); await run('INSERT INTO activities(lead_id,company_id,user_id,kind,body,created_at) VALUES(?,?,?,?,?,?)', l.id, l.company_id, c.user.id, 'نظام', `اتنقل إلى ${t.name}`, now()); }
  c.redirect('/leads/' + l.id);
}));
route('POST', '/leads/:id/edit', withLead(async (c, l) => {
  const b = c.body;
  const name = (b.name || '').trim().slice(0, 80); const ph = normPhone(b.phone);
  const back = m => c.redirect('/leads/' + l.id + '?e=' + encodeURIComponent(m));
  if (!name) return back('الاسم مطلوب');
  if (!ph) return back('رقم الموبايل غير صحيح');
  if (ph !== l.phone) { const dup = await one('SELECT id FROM leads WHERE company_id=? AND phone=? AND id<>?', l.company_id, ph, l.id); if (dup) return back('الرقم ده مسجل لعميل تاني'); }
  const src = SOURCES.includes(b.source) ? b.source : l.source;
  await run('UPDATE leads SET name=?, phone=?, source=?, campaign=?, note=? WHERE id=?', name, ph, src, (b.campaign || '').slice(0, 80), (b.note || '').slice(0, 500), l.id);
  await run('INSERT INTO activities(lead_id,company_id,user_id,kind,body,created_at) VALUES(?,?,?,?,?,?)', l.id, l.company_id, c.user.id, 'نظام', 'اتعدلت بيانات العميل', now());
  c.redirect('/leads/' + l.id);
}));
route('POST', '/leads/:id/delete', withLead(async (c, l) => {
  if (!(c.user.role === 'owner' || l.owner_id === c.user.id)) return c.out(page('ممنوع', '<div class="err">مش مسموح تحذف العميل ده</div>', c.user), 403);
  await run('DELETE FROM tasks WHERE lead_id=?', l.id);
  await run('DELETE FROM activities WHERE lead_id=?', l.id);
  await run('DELETE FROM leads WHERE id=? AND company_id=?', l.id, l.company_id);
  c.redirect('/leads?m=' + encodeURIComponent('اتحذف العميل ' + l.name));
}));
route('POST', '/leads/:id/task', withLead(async (c, l) => {
  const due = cairoToEpoch(c.body.due);
  if (!c.body.title?.trim() || !due) return c.redirect('/leads/' + l.id);
  await run('INSERT INTO tasks(lead_id,company_id,user_id,title,due_at) VALUES(?,?,?,?,?)', l.id, l.company_id, l.owner_id, c.body.title.trim().slice(0, 200), due);
  c.redirect('/leads/' + l.id);
}));
route('GET', '/tasks', need(async c => {
  const u = c.user; const mine = u.role === 'owner' ? '' : 'AND l.owner_id=' + Number(u.id);
  const ts = await q(`SELECT t.*, l.name AS lname, l.phone, l.id AS lid, o.name AS oname FROM tasks t JOIN leads l ON l.id=t.lead_id LEFT JOIN users o ON o.id=l.owner_id WHERE t.company_id=? AND t.done=0 ${mine} ORDER BY t.due_at`, u.company_id);
  c.out(page('المتابعات', `<h1>المتابعات المطلوبة</h1><div class="card"><table><thead><tr><th>العميل</th><th>المطلوب</th><th>الموعد</th><th>المسؤول</th><th></th></tr></thead><tbody>${ts.map(t => `<tr><td><a href="/leads/${t.lid}">${esc(t.lname)}</a></td><td>${esc(t.title)}</td><td>${fmtDate(t.due_at)} ${t.due_at < now() ? '<span class="tag bad">متأخرة</span>' : ''}</td><td>${esc(t.oname || '')}</td><td><form method="post" action="/tasks/${t.id}/done" style="margin:0"><button class="sm sec">تم</button></form></td></tr>`).join('') || '<tr><td colspan="5">مفيش متابعات مفتوحة</td></tr>'}</tbody></table></div>`, u, '/tasks'));
}));
route('POST', '/tasks/:id/done', need(async (c, p) => { const t = await one('SELECT t.*, l.owner_id FROM tasks t JOIN leads l ON l.id=t.lead_id WHERE t.id=?', p.id); if (t && t.company_id === c.user.company_id && (c.user.role === 'owner' || t.owner_id === c.user.id)) await run('UPDATE tasks SET done=1 WHERE id=?', t.id); c.redirect(c.req.headers.referer ? new URL(c.req.headers.referer).pathname : '/tasks'); }));

// ---------- units + public showcase
route('GET', '/units', need(async c => {
  const u = c.user; const us = await q('SELECT *, (image IS NOT NULL) AS has_img FROM units WHERE company_id=? ORDER BY id DESC', u.company_id); const owner = u.role === 'owner';
  c.out(page('الوحدات', `<h1>مخزون الوحدات</h1>
<div class="card">${u.showcase_on ? `<b>معرض الشركة منشور للعامة:</b> <a href="/s/${u.slug}" target="_blank"><span dir="ltr">/s/${u.slug}</span></a> <span class="m" style="color:var(--mut)">(الوحدات المنشورة والمتاحة بس بتظهر فيه)</span>${owner ? `<form method="post" action="/showcase" style="margin:10px 0 0"><input type="hidden" name="on" value="0"><button class="sm red">إيقاف النشر</button></form>` : ''}` : `<b>معرض الشركة مقفول ومش ظاهر لأي حد.</b> <div class="m" style="color:var(--mut);margin:6px 0 0">لو فتحته، اسم الشركة ورقم واتساب الشركة والوحدات المنشورة والمتاحة هيبقوا ظاهرين لأي حد معاه الرابط، وأي حد يقدر يسيب اسمه وموبايله.</div>${owner ? `<form method="post" action="/showcase" style="margin:10px 0 0"><input type="hidden" name="on" value="1"><button class="sm">أنشر المعرض</button></form>` : ''}`}</div>
${owner ? `<div class="card"><h2>إضافة وحدة</h2><form method="post" action="/units"><div class="row"><div><label>عنوان الوحدة</label><input name="title" required placeholder="شقة ٣ غرف تشطيب كامل"></div><div><label>المشروع / الكمبوند</label><input name="project" required></div><div><label>المنطقة</label><input name="area" required placeholder="التجمع الخامس"></div></div><br><div class="row"><div><label>غرف</label><input type="number" name="bedrooms" min="0"></div><div><label>المساحة م²</label><input type="number" name="sqm" min="1" required></div><div><label>السعر (ج.م)</label><input type="number" name="price" min="1" required></div><div><label>المقدم (ج.م)</label><input type="number" name="down_payment" min="0"></div><div><label>سنين التقسيط</label><input type="number" name="years" min="0"></div><div><label>الاستلام</label><input name="delivery" placeholder="٢٠٢٨"></div><div style="flex:0"><button>إضافة</button></div></div></form></div>` : ''}
<div class="card"><table><thead><tr><th>الوحدة</th><th>المشروع</th><th>المساحة</th><th>السعر</th><th>الحالة</th><th>في المعرض</th>${owner ? '<th></th>' : ''}</tr></thead><tbody>${us.map(x => `<tr><td>${x.has_img ? `<img src="/u/${x.id}.jpg?v=${x.image_at || 0}" alt="" style="width:56px;height:42px;object-fit:cover;border-radius:6px;vertical-align:middle;margin-inline-end:6px">` : ''}${esc(x.title)}${owner ? `<form method="post" action="/units/${x.id}/image" enctype="multipart/form-data" style="margin-top:6px;display:flex;gap:4px;align-items:center"><input type="file" name="photo" accept="image/png,image/jpeg,image/webp" required style="font-size:12px;width:150px;padding:2px"><button class="sm sec">رفع صورة</button></form>` : ''}</td><td>${esc(x.project)} · ${esc(x.area)}</td><td>${x.sqm} م²</td><td>${money(x.price)}</td><td><span class="tag ${x.status === 'متاح' ? 'ok' : 'bad'}">${esc(x.status)}</span></td><td>${x.published ? 'منشورة' : 'مخفية'}</td>${owner ? `<td><form method="post" action="/units/${x.id}" style="margin:0;display:flex;gap:4px"><select name="status">${opts(['متاح', 'محجوز', 'مباع'], x.status)}</select><select name="published"><option value="1" ${x.published ? 'selected' : ''}>نشر</option><option value="0" ${!x.published ? 'selected' : ''}>إخفاء</option></select><button class="sm sec">حفظ</button></form></td>` : ''}</tr>`).join('') || '<tr><td colspan="7">لسه مفيش وحدات</td></tr>'}</tbody></table></div>`, u, '/units'));
}));
const int = v => { const n = parseInt(v, 10); return Number.isFinite(n) && n >= 0 ? n : null; };
route('POST', '/units', ownerOnly(async c => {
  const b = c.body; if (!b.title?.trim() || !int(b.price) || !int(b.sqm)) return c.redirect('/units');
  await run('INSERT INTO units(company_id,title,project,area,bedrooms,sqm,price,down_payment,years,delivery,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)', c.user.company_id, b.title.trim().slice(0, 120), (b.project || '').slice(0, 80), (b.area || '').slice(0, 80), int(b.bedrooms), int(b.sqm), int(b.price), int(b.down_payment), int(b.years), (b.delivery || '').slice(0, 40), now());
  c.redirect('/units');
}));
route('POST', '/showcase', ownerOnly(async c => { await run('UPDATE companies SET showcase_on=? WHERE id=?', c.body.on === '1' ? 1 : 0, c.user.company_id); c.redirect('/units'); }));
route('POST', '/units/:id', ownerOnly(async (c, p) => { if (['متاح', 'محجوز', 'مباع'].includes(c.body.status)) await run('UPDATE units SET status=?, published=? WHERE id=? AND company_id=?', c.body.status, c.body.published === '0' ? 0 : 1, p.id, c.user.company_id); c.redirect('/units'); }));
route('POST', '/units/:id/image', ownerOnly(async (c, p) => {
  const un = await one('SELECT id FROM units WHERE id=? AND company_id=?', p.id, c.user.company_id);
  if (!un) return c.redirect('/units');
  let part = null;
  try { part = await readFilePart(c.req, c.ctype); } catch (e) { return c.redirect('/units?e=' + encodeURIComponent('الصورة كبيرة، أقصى حجم 4 ميجا')); }
  if (!part || !part.data?.length) return c.redirect('/units?e=' + encodeURIComponent('مفيش صورة'));
  const mime = part.mime === 'image/jpg' ? 'image/jpeg' : part.mime;
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime)) return c.redirect('/units?e=' + encodeURIComponent('الصيغة مش مدعومة، استخدم JPG أو PNG'));
  await run('UPDATE units SET image=?, image_mime=?, image_at=? WHERE id=? AND company_id=?', part.data, mime, now(), un.id, c.user.company_id);
  c.redirect('/units');
}));
route('GET', '/u/:id', async c => {
  const raw = c.url.pathname.split('/')[2] || ''; const id = raw.replace(/\.[a-z]+$/i, '');
  const un = await one('SELECT u.image, u.image_mime, u.company_id, co.showcase_on, co.is_demo FROM units u JOIN companies co ON co.id=u.company_id WHERE u.id=?', id);
  if (!un || !un.image) return c.out('مفيش صورة', 404);
  const mine = c.user && Number(c.user.company_id) === Number(un.company_id);
  if (!mine && !un.showcase_on && !un.is_demo) return c.out('مفيش صورة', 404);
  c.res.writeHead(200, { 'content-type': un.image_mime || 'image/jpeg', 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff' });
  c.res.end(un.image);
});
route('GET', '/s/:slug', async c => {
  const slug = c.url.pathname.split('/')[2]; const co = await one('SELECT * FROM companies WHERE slug=?', slug);
  if (!co) return c.out(page('غير موجود', '<div class="card">المعرض غير موجود</div>'), 404);
  const us = await q(`SELECT *, (image IS NOT NULL) AS has_img FROM units WHERE company_id=? AND published=1 AND status='متاح' ORDER BY id DESC`, co.id);
  const isDemo = !!co.is_demo || co.slug === DEMO_SLUG;
  if (!isDemo && !co.showcase_on) return c.out(page('غير متاح', '<div class="card auth"><h1>الصفحة غير متاحة</h1><p>المعرض ده مش منشور.</p><p><a href="/login">دخول</a></p></div>'), 404);
  const sent = c.url.searchParams.get('sent'), err = c.url.searchParams.get('e');
  c.out(page(co.name + ' | وحدات متاحة', `<div class="pub" style="margin:-20px -16px 20px"><h1>${esc(co.name)}</h1><p>${isDemo ? 'نسخة تجريبية لعرض شكل النظام' : 'وحدات متاحة للبيع، سيب بياناتك ومستشارنا يتواصل معاك'}</p></div>${isDemo ? `<div style="background:#fff4d6;border:1px solid #f0d48a;color:#7a5200;padding:12px 14px;border-radius:10px;margin:0 0 16px;font-weight:600;line-height:1.7">دي نسخة تجريبية ببيانات وهمية لعرض شكل النظام فقط، ومش شركة عقارية حقيقية. الأسعار والوحدات والأسماء كلها افتراضية، والبيانات اللي بتتكتب هنا مش بتتسجل ولا حد بيتواصل معاك.</div>` : ''}${sent ? '<div class="okb">وصلنا طلبك، هنتواصل معاك قريب</div>' : ''}${err ? `<div class="err">${esc(err)}</div>` : ''}
<div class="grid">${us.map(x => `<div class="card unit">${x.has_img ? `<img src="/u/${x.id}.jpg?v=${x.image_at || 0}" alt="${esc(x.title)}" style="width:100%;height:170px;object-fit:cover;border-radius:8px;margin-bottom:10px">` : ''}<h3>${esc(x.title)}</h3><div class="m" style="color:var(--mut)">${esc(x.project)} · ${esc(x.area)}</div><div class="price">${money(x.price)}</div><p>${x.bedrooms != null ? x.bedrooms + ' غرف · ' : ''}${x.sqm} م²${x.down_payment ? `<br>مقدم ${money(x.down_payment)}` : ''}${x.years ? ` · تقسيط ${x.years} سنين` : ''}${x.delivery ? `<br>الاستلام ${esc(x.delivery)}` : ''}</p>
${isDemo ? '<p style="color:#7a5200;font-size:13px;margin:8px 0 0">التسجيل متوقف في النسخة التجريبية.</p>' : `<form method="post" action="/s/${co.slug}/inquiry"><input type="hidden" name="unit_id" value="${x.id}"><input name="website" style="display:none" tabindex="-1" autocomplete="off"><input name="name" placeholder="اسمك" required><br><br><input name="phone" inputmode="tel" placeholder="رقم الموبايل" required><br><br><button>أنا مهتم</button>${co.whatsapp ? ` <a class="btn sec" href="${waLink(co.whatsapp, 'مهتم بـ ' + x.title)}" target="_blank" rel="noopener">واتساب</a>` : ''}</form>`}</div>`).join('') || '<div class="card">مفيش وحدات متاحة حاليًا</div>'}</div>`));
});
route('POST', '/s/:slug/inquiry', async c => {
  const slug = c.url.pathname.split('/')[2]; const co = await one('SELECT * FROM companies WHERE slug=?', slug); if (!co) return c.out('غير موجود', 404);
  const back = (k, v) => c.redirect(`/s/${slug}?${k}=${encodeURIComponent(v)}`);
  if (!co.is_demo && !co.showcase_on) return c.out('غير موجود', 404);
  if (co.is_demo) return back('e', 'دي نسخة تجريبية، مفيش بيانات بتتسجل');
  if (c.body.website) return back('sent', 1); // honeypot
  if (limited(c.ip, 'inq', 5)) return back('e', 'طلبات كتير، جرب بعد دقيقة');
  const un = await one('SELECT * FROM units WHERE id=? AND company_id=?', c.body.unit_id, co.id);
  const r = await addLead(co.id, { name: (c.body.name || '').slice(0, 80), phone: c.body.phone, source: 'معرض الوحدات', campaign: un?.project || '', note: un ? 'مهتم بـ ' + un.title : '', unit_id: un?.id });
  if (r.error) return back('e', r.error);
  back('sent', 1);
});

// ---------- demo company
async function wipeCompany(cid) {
  await run('DELETE FROM tasks WHERE company_id=?', cid);
  await run('DELETE FROM activities WHERE company_id=?', cid);
  await run('DELETE FROM leads WHERE company_id=?', cid);
  await run('DELETE FROM units WHERE company_id=?', cid);
  await run('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE company_id=?)', cid);
  await run('DELETE FROM users WHERE company_id=?', cid);
  await run('DELETE FROM companies WHERE id=?', cid);
}
async function seedInto(cid, ownerEmail, ownerPass) {
  const owner = await ins('INSERT INTO users(company_id,name,email,pass,role,created_at) VALUES(?,?,?,?,?,?)', cid, 'مدير المبيعات', ownerEmail, ownerPass, 'owner', now());
  const s1 = await ins('INSERT INTO users(company_id,name,email,pass,role,created_at) VALUES(?,?,?,?,?,?)', cid, 'سارة سيلز', 's' + crypto.randomBytes(4).toString('hex') + '@example.com', hash(crypto.randomBytes(24).toString('hex')), 'sales', now());
  const s2 = await ins('INSERT INTO users(company_id,name,email,pass,role,created_at) VALUES(?,?,?,?,?,?)', cid, 'محمد سيلز', 'm' + crypto.randomBytes(4).toString('hex') + '@example.com', hash(crypto.randomBytes(24).toString('hex')), 'sales', now());
  const units = [
    ['شقة 3 غرف - النخيل', 'كمبوند النخيل', 'التجمع الخامس', 3, 140, 4500000, 450000, 7, '2027'],
    ['شقة 2 غرف - الياسمين', 'كمبوند الياسمين', 'الشيخ زايد', 2, 105, 3200000, 320000, 6, '2026'],
    ['فيلا تاون هاوس', 'كمبوند بالم هيلز', 'أكتوبر', 4, 220, 9800000, 1200000, 8, '2028'],
    ['مكتب إداري 90 م', 'برج النيل بلازا', 'المعادي', 0, 90, 5200000, 800000, 5, '2026']
  ];
  const uids = [];
  for (const x of units) uids.push(await ins('INSERT INTO units(company_id,title,project,area,bedrooms,sqm,price,down_payment,years,delivery,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)', cid, x[0], x[1], x[2], x[3], x[4], x[5], x[6], x[7], x[8], now()));
  const rows = [
    ['أحمد سمير', '01011112222', 'فيسبوك', 'كمبوند النخيل', 'جديد', s1, 0],
    ['منى فؤاد', '01111113333', 'إنستجرام', 'كمبوند الياسمين', 'جديد', s2, 0],
    ['خالد عبد الله', '01211114444', 'واتساب', 'بالم هيلز', 'تم التواصل', s1, 1],
    ['هدى مصطفى', '01511115555', 'اتصال', '', 'تم التواصل', s2, 1],
    ['طارق حسن', '01011116666', 'فيسبوك', 'النخيل', 'معاينة', s1, 2],
    ['نورهان علي', '01111117777', 'معرض الوحدات', 'الياسمين', 'معاينة', s2, 2],
    ['سيد إبراهيم', '01211118888', 'إحالة', 'بالم هيلز', 'حجز', s1, 3],
    ['رانيا يوسف', '01511119999', 'موقع', '', 'تعاقد', s2, 4],
    ['محمود فتحي', '01011110000', 'فيسبوك', 'النخيل', 'خسارة', s1, 5],
    ['إيمان صابر', '01111110001', 'إنستجرام', 'الياسمين', 'خسارة', s2, 5]
  ];
  for (const r of rows) {
    const assigned = now() - (r[6] === 0 ? 60 * 60 * 3 : 60 * 60 * 26);
    const lid = await ins('INSERT INTO leads(company_id,name,phone,source,campaign,stage,lost_reason,owner_id,assigned_at,first_contact_at,unit_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
      cid, r[0], r[1], r[2], r[3], r[4], r[4] === 'خسارة' ? 'السعر أعلى من ميزانيته' : '', r[5], assigned, r[6] > 0 ? assigned + 900 : null, uids[r[6] % uids.length], assigned);
    if (r[6] > 0) await run('INSERT INTO activities(lead_id,company_id,user_id,kind,body,created_at) VALUES(?,?,?,?,?,?)', lid, cid, r[5], 'اتصال', 'اتكلمنا معاه وحددنا معاد', assigned + 900);
    if (r[4] === 'معاينة' || r[4] === 'حجز' || r[4] === 'تعاقد') await run('INSERT INTO tasks(lead_id,company_id,user_id,title,due_at) VALUES(?,?,?,?,?)', lid, cid, r[5], 'متابعة بعد المعاينة', now() + 86400);
  }
  return owner;
}
// the shared public showcase company (slug demo) - read only, kept for the demo link
async function seedDemo() {
  let co = await one('SELECT * FROM companies WHERE slug=?', DEMO_SLUG);
  let keep = null;
  if (co) {
    const n = await one('SELECT (SELECT count(*) FROM users WHERE company_id=?) u, (SELECT count(*) FROM leads WHERE company_id=?) l, (SELECT count(*) FROM units WHERE company_id=?) un', co.id, co.id, co.id);
    if (+n.u > 0 && +n.l > 0 && +n.un > 0) return co;
    keep = await one("SELECT email, pass FROM users WHERE company_id=? AND role='owner' ORDER BY id LIMIT 1", co.id);
    await wipeCompany(co.id);
  }
  const cid = await ins('INSERT INTO companies(name,slug,whatsapp,sla_minutes,is_demo,created_at) VALUES(?,?,?,?,1,?)', 'شركة النخبة للتسويق العقاري', DEMO_SLUG, '01000000000', 15, now());
  await seedInto(cid, keep?.email || 'demo-owner@example.com', keep?.pass || hash(crypto.randomBytes(24).toString('hex')));
  return await one('SELECT * FROM companies WHERE id=?', cid);
}
// a private throwaway company for one visitor; expires on its own
const DEMO_TTL_DAYS = 7;
async function newDemoCompany() {
  const slug = 'demo-' + crypto.randomBytes(4).toString('hex');
  const cid = await ins('INSERT INTO companies(name,slug,whatsapp,sla_minutes,is_demo,demo_expires_at,created_at) VALUES(?,?,?,?,1,?,?)', 'شركة النخبة للتسويق العقاري', slug, '', 15, now() + DEMO_TTL_DAYS * 86400, now());
  await seedInto(cid, 'owner-' + slug + '@example.com', hash(crypto.randomBytes(24).toString('hex')));
  return await one("SELECT * FROM users WHERE company_id=? AND role='owner' ORDER BY id LIMIT 1", cid);
}
route('POST', '/demo', async c => {
  if (limited(c.ip, 'demo', 8)) return c.out('محاولات كتير، استنى دقيقة', 429);
  const u = await newDemoCompany();
  if (!u) return c.redirect('/login');
  c.redirect('/leads', setCookie(await newSession(u.id)));
});

// ---------- team, reports, export
route('GET', '/team', ownerOnly(async c => {
  const u = c.user; const us = await q('SELECT * FROM users WHERE company_id=? ORDER BY id', u.company_id); const e = c.url.searchParams.get('e'); const mm = c.url.searchParams.get('m');
  const rst = c.url.searchParams.get('reset'); const base = (c.req.headers['x-forwarded-proto'] || 'http') + '://' + c.req.headers.host;
  c.out(page('الفريق', `<h1>الفريق</h1>${e ? `<div class="err">${esc(e)}</div>` : ''}${mm ? `<div class="okb">${esc(mm)}</div>` : ''}${rst ? `<div class="card"><h2>رابط استرجاع كلمة السر</h2><p>ابعت اللينك ده للمستخدم بنفسك (واتساب أو إيميل). صالح ٢٤ ساعة ولمرة واحدة.</p><input readonly value="${base}/reset/${rst}" onclick="this.select()" style="width:100%;direction:ltr;font-size:12px"></div>` : ''}<div class="card"><h2>إضافة سيلز</h2><form method="post" action="/team" class="row"><div><label>الاسم</label><input name="name" required></div><div><label>الإيميل</label><input name="email" type="email" required></div><div><label>كلمة السر</label><input name="password" type="password" minlength="8" required></div><div style="flex:0"><button>إضافة</button></div></form></div>
<div class="card"><h2>الإعدادات</h2><form method="post" action="/settings" class="row"><div><label>مهلة الرد على العميل الجديد (دقيقة)، بعدها بيتحول لزميل</label><input type="number" name="sla" min="1" max="1440" value="${u.sla_minutes}"></div><div><label>رقم واتساب الشركة (للمعرض)</label><input name="whatsapp" value="${esc(u.whatsapp)}" placeholder="01012345678"></div><div style="flex:0"><button>حفظ</button></div></form></div>
<div class="card"><table><thead><tr><th>الاسم</th><th>الإيميل</th><th>الدور</th><th>الحالة</th><th></th></tr></thead><tbody>${us.map(x => `<tr><td>${esc(x.name)}</td><td dir="ltr" style="text-align:right">${esc(x.email)}</td><td>${x.role === 'owner' ? 'مدير' : 'سيلز'}</td><td>${x.active ? 'شغال' : 'موقوف'}</td><td>${x.role === 'sales' ? `<form method="post" action="/team/${x.id}/toggle" style="margin:0"><button class="sm ${x.active ? 'red' : 'sec'}">${x.active ? 'إيقاف وتحويل عملائه' : 'تفعيل'}</button></form>` : ''}${u.is_demo ? '' : `<form method="post" action="/team/${x.id}/password" style="margin:6px 0 0"><input type="password" name="password" minlength="8" placeholder="كلمة سر جديدة" required style="font-size:12px;padding:4px;width:150px"><button class="sm sec">تعيين</button></form><form method="post" action="/team/${x.id}/reset-link" style="margin:4px 0 0"><button class="sm sec">رابط استرجاع</button></form>`}</td></tr>`).join('')}</tbody></table></div>`, u, '/team'));
}));
route('POST', '/team', ownerOnly(async c => {
  const { name = '', email = '', password = '' } = c.body; const em = email.trim().toLowerCase();
  const back = m => c.redirect('/team?e=' + encodeURIComponent(m));
  if (!name.trim() || !/^\S+@\S+\.\S+$/.test(em) || password.length < 8) return back('البيانات ناقصة أو كلمة السر قصيرة');
  if (await one('SELECT 1 FROM users WHERE email=?', em)) return back('الإيميل مسجل قبل كده');
  await run('INSERT INTO users(company_id,name,email,pass,role,created_at) VALUES(?,?,?,?,?,?)', c.user.company_id, name.trim(), em, hash(password), 'sales', now());
  c.redirect('/team');
}));
route('POST', '/settings', ownerOnly(async c => { const sla = Math.min(1440, Math.max(1, int(c.body.sla) || 15)); const wa = (c.body.whatsapp || '').trim() ? normPhone(c.body.whatsapp) : ''; await run('UPDATE companies SET sla_minutes=?, whatsapp=? WHERE id=?', sla, wa || '', c.user.company_id); c.redirect('/team'); }));
route('POST', '/team/:id/toggle', ownerOnly(async (c, p) => {
  const t = await one(`SELECT * FROM users WHERE id=? AND company_id=? AND role='sales'`, p.id, c.user.company_id); if (!t) return c.redirect('/team');
  await run('UPDATE users SET active=? WHERE id=?', t.active ? 0 : 1, t.id); await run('DELETE FROM sessions WHERE user_id=?', t.id);
  if (t.active) for (const l of await q(`SELECT id FROM leads WHERE owner_id=? AND stage NOT IN ('تعاقد','خسارة')`, t.id)) { const to = await nextSales(t.company_id); await run('UPDATE leads SET owner_id=?, assigned_at=? WHERE id=?', to, now(), l.id); await run('INSERT INTO activities(lead_id,company_id,user_id,kind,body,created_at) VALUES(?,?,?,?,?,?)', l.id, t.company_id, c.user.id, 'نظام', `اتحوّل بعد إيقاف ${t.name}`, now()); }
  c.redirect('/team');
}));
route('GET', '/reports', need(async c => {
  const u = c.user; const [w, ...a] = scope(u);
  const bySrc = await q(`SELECT source, campaign, COUNT(*) n, SUM((stage='تعاقد')::int) won, SUM((stage='خسارة')::int) lost FROM leads WHERE ${w} GROUP BY source, campaign ORDER BY n DESC`, ...a);
  const byUser = await q(`SELECT o.name, COUNT(l.id) n, SUM((l.stage='تعاقد')::int) won, ROUND((AVG(CASE WHEN l.first_contact_at IS NOT NULL THEN (l.first_contact_at-l.assigned_at)/60.0 END))::numeric,1) avg_min, SUM((l.first_contact_at IS NULL AND l.stage='جديد' AND l.assigned_at < ${now() - u.sla_minutes * 60})::int) late FROM leads l JOIN users o ON o.id=l.owner_id WHERE ${w.replace(/(company_id|owner_id)/g, 'l.$1')} GROUP BY o.id, o.name ORDER BY n DESC`, ...a);
  const lost = await q(`SELECT lost_reason, COUNT(*) n FROM leads WHERE ${w} AND stage='خسارة' GROUP BY lost_reason ORDER BY n DESC`, ...a);
  const tot = await one(`SELECT COUNT(*) n, SUM((stage='تعاقد')::int) won FROM leads WHERE ${w}`, ...a);
  c.out(page('التقارير', `<h1>التقارير</h1><div class="card"><b>إجمالي العملاء:</b> ${tot.n} · <b>تعاقدات:</b> ${tot.won || 0}${u.role === 'owner' ? ' · <a href="/export.csv">تصدير كل العملاء CSV</a>' : ''}</div>
<div class="card"><h2>المصدر والحملة: كام عميل وكام تعاقد</h2><table><thead><tr><th>المصدر</th><th>الحملة</th><th>عملاء</th><th>تعاقدات</th><th>خسارة</th></tr></thead><tbody>${bySrc.map(r => `<tr><td>${esc(r.source)}</td><td>${esc(r.campaign) || '—'}</td><td>${r.n}</td><td>${r.won || 0}</td><td>${r.lost || 0}</td></tr>`).join('') || '<tr><td colspan="5">لسه مفيش بيانات</td></tr>'}</tbody></table></div>
<div class="card"><h2>أداء السيلز ووقت الرد</h2><table><thead><tr><th>السيلز</th><th>عملاء</th><th>تعاقدات</th><th>متوسط وقت أول رد (دقيقة)</th><th>متأخرين دلوقتي</th></tr></thead><tbody>${byUser.map(r => `<tr><td>${esc(r.name)}</td><td>${r.n}</td><td>${r.won || 0}</td><td>${r.avg_min ?? '—'}</td><td>${r.late || 0}</td></tr>`).join('') || '<tr><td colspan="5">لسه مفيش بيانات</td></tr>'}</tbody></table></div>
<div class="card"><h2>أسباب الخسارة</h2><table><tbody>${lost.map(r => `<tr><td>${esc(r.lost_reason)}</td><td>${r.n}</td></tr>`).join('') || '<tr><td>مفيش</td></tr>'}</tbody></table></div>`, u, '/reports'));
}));
const csvCell = v => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
route('POST', '/team/:id/password', ownerOnly(async (c, p) => {
  if (c.user.is_demo) return c.redirect('/team?e=' + encodeURIComponent('دي شركة العرض التجريبي، كلمة سرها ثابتة عن قصد'));
  const t = await one('SELECT * FROM users WHERE id=? AND company_id=?', p.id, c.user.company_id);
  const pw = c.body.password || '';
  if (!t) return c.redirect('/team?e=' + encodeURIComponent('المستخدم مش موجود'));
  if (pw.length < 8) return c.redirect('/team?e=' + encodeURIComponent('كلمة السر قصيرة، ٨ حروف على الأقل'));
  await run('UPDATE users SET pass=? WHERE id=?', hash(pw), t.id);
  const tok = parseCookies(c.req.headers.cookie).sid;
  if (t.id === c.user.id) await run('DELETE FROM sessions WHERE user_id=? AND token<>?', t.id, tok);
  else await run('DELETE FROM sessions WHERE user_id=?', t.id);
  c.redirect('/team?m=' + encodeURIComponent('اتغيرت كلمة السر لـ ' + t.name));
}));
route('POST', '/team/:id/reset-link', ownerOnly(async (c, p) => {
  if (c.user.is_demo) return c.redirect('/team?e=' + encodeURIComponent('دي شركة العرض التجريبي، كلمة سرها ثابتة عن قصد'));
  const t = await one('SELECT * FROM users WHERE id=? AND company_id=?', p.id, c.user.company_id);
  if (!t) return c.redirect('/team?e=' + encodeURIComponent('المستخدم مش موجود'));
  const token = crypto.randomBytes(24).toString('hex');
  await run('INSERT INTO resets(token,user_id,expires_at,used) VALUES(?,?,?,0)', token, t.id, now() + 86400);
  c.redirect('/team?reset=' + token);
}));
route('GET', '/reset/:token', async c => {
  const tk = c.url.pathname.split('/')[2];
  const r = await one('SELECT r.*, u.name FROM resets r JOIN users u ON u.id=r.user_id WHERE r.token=?', tk);
  if (!r || r.used || r.expires_at < now()) return c.out(page('رابط غير صالح', '<div class="card auth"><h1>الرابط مش صالح</h1><p>الرابط ده استخدم قبل كده أو انتهت صلاحيته. اطلب من مدير الحساب رابط جديد.</p><p><a href="/login">تسجيل الدخول</a></p></div>'));
  c.out(page('كلمة سر جديدة', `<div class="card auth"><h1>كلمة سر جديدة</h1><p>للمستخدم: <b>${esc(r.name)}</b></p>${c.url.searchParams.get('e') ? '<div class="err">كلمة السر قصيرة، ٨ حروف على الأقل</div>' : ''}<form method="post" action="/reset/${tk}"><label>كلمة السر الجديدة</label><input type="password" name="password" minlength="8" required><br><br><button>حفظ</button></form></div>`));
});
route('POST', '/reset/:token', async c => {
  const tk = c.url.pathname.split('/')[2];
  const r = await one('SELECT * FROM resets WHERE token=?', tk);
  if (!r || r.used || r.expires_at < now()) return c.redirect('/login?e=1');
  if ((c.body.password || '').length < 8) return c.redirect('/reset/' + tk + '?e=1');
  await run('UPDATE users SET pass=? WHERE id=?', hash(c.body.password), r.user_id);
  await run('UPDATE resets SET used=1 WHERE token=?', tk);
  await run('DELETE FROM sessions WHERE user_id=?', r.user_id);
  c.redirect('/login?r=1');
});
route('GET', '/account', need(async c => {
  const u = c.user; const e = c.url.searchParams.get('m');
  const bks = u.role === 'owner' ? await q('SELECT id, created_at FROM backups WHERE company_id=? ORDER BY id DESC LIMIT 7', u.company_id) : [];
  c.out(page('الحساب', `<h1>الحساب</h1>${e ? `<div class="okb">${esc(e)}</div>` : ''}
<div class="card"><h2>تغيير كلمة السر</h2>${u.is_demo ? '<p>دي شركة العرض التجريبي، كلمة سرها ثابتة عن قصد عشان رابط الدخول يفضل شغال. جرّب على شركة حقيقية لتغيير كلمة السر.</p>' : `<form method="post" action="/account/password"><label>كلمة السر الحالية</label><input type="password" name="old" required><br><br><label>كلمة السر الجديدة (٨ حروف على الأقل)</label><input type="password" name="new" minlength="8" required><br><br><button>حفظ</button></form>`}</div>
${u.role === 'owner' ? `<div class="card"><h2>نسخة احتياطية من بيانات الشركة</h2><p>ملف JSON فيه الوحدات والعملاء والأنشطة والمهام والفريق (بدون كلمات السر).</p><a href="/backup.json"><button class="sec">تنزيل النسخة الاحتياطية</button></a> <a href="/export.csv"><button class="sec">تصدير العملاء CSV</button></a>${bks.length ? `<h3 style="margin:16px 0 6px">نسخ تلقائية (آخر ٧)</h3><ul style="padding-inline-start:18px;margin:0">${bks.map(b => `<li><a href="/backup/${b.id}.json">${fmtDate(b.created_at)}</a></li>`).join('')}</ul>` : '<p style="color:var(--mut);font-size:13px;margin:12px 0 0">أول نسخة تلقائية بتتعمل خلال ساعة من الاستخدام.</p>'}</div>` : ''}`, u, '/account'));
}));
route('POST', '/account/password', need(async c => {
  const u = c.user; const back = m => c.redirect('/account?m=' + encodeURIComponent(m));
  if (u.is_demo) return back('دي شركة العرض التجريبي، كلمة سرها ثابتة عن قصد عشان رابط الدخول يفضل شغال');
  if (!verify(c.body.old || '', u.pass)) return back('كلمة السر الحالية غلط');
  if ((c.body.new || '').length < 8) return back('كلمة السر الجديدة قصيرة');
  await run('UPDATE users SET pass=? WHERE id=?', hash(c.body.new), u.id);
  const tok = parseCookies(c.req.headers.cookie).sid;
  await run('DELETE FROM sessions WHERE user_id=? AND token<>?', u.id, tok);
  back('اتغيرت كلمة السر');
}));
route('GET', '/forgot', async c => c.out(page('نسيت كلمة السر', `<div class="card auth"><h1>نسيت كلمة السر</h1>${c.url.searchParams.get('sent') ? '<div class="okb">كلم مدير حساب الشركة، وهو من صفحة «الفريق» يقدر يعيّنلك كلمة سر جديدة أو يبعتلك رابط استرجاع بيفتح صفحة تغيّر منها كلمة السر بنفسك. الرابط صالح ٢٤ ساعة ولمرة واحدة.</div>' : ''}<form method="post" action="/forgot"><label>الإيميل</label><input name="email" type="email" required><br><br><button>إرسال</button></form><p style="color:var(--mut);font-size:13px">مفيش إيميل تلقائي لسه، فالتغيير بيتم عن طريق مدير الحساب.</p></div>`)));
route('POST', '/forgot', async c => {
  if (limited(c.ip, 'forgot', 10)) return c.out('محاولات كتير، استنى دقيقة', 429);
  c.redirect('/forgot?sent=1');
});
async function snapshotCompany(cid) {
  const co = await one('SELECT id, name, slug, whatsapp, sla_minutes, created_at FROM companies WHERE id=?', cid);
  if (!co) return;
  const data = { exported_at: new Date().toISOString(), app: 'CRM عقاري', company: co,
    users: await q('SELECT id, name, email, role, active, created_at FROM users WHERE company_id=? ORDER BY id', cid),
    units: await q('SELECT id, title, project, area, bedrooms, sqm, price, down_payment, years, delivery, status, published, created_at, (image IS NOT NULL) AS has_image FROM units WHERE company_id=? ORDER BY id', cid),
    leads: await q('SELECT * FROM leads WHERE company_id=? ORDER BY id', cid),
    activities: await q('SELECT * FROM activities WHERE company_id=? ORDER BY id', cid),
    tasks: await q('SELECT * FROM tasks WHERE company_id=? ORDER BY id', cid) };
  await run('INSERT INTO backups(company_id, created_at, data) VALUES(?,?,?)', cid, now(), JSON.stringify(data));
  await run('DELETE FROM backups WHERE company_id=? AND id NOT IN (SELECT id FROM backups WHERE company_id=? ORDER BY id DESC LIMIT 7)', cid, cid);
}
let lastSnap = 0;
async function lazySnapshot() {
  if (Date.now() - lastSnap < 3600000) return;
  lastSnap = Date.now();
  const rows = await q('SELECT c.id FROM companies c WHERE COALESCE(c.is_demo,0)=0 AND NOT EXISTS (SELECT 1 FROM backups b WHERE b.company_id=c.id AND b.created_at > ?)', now() - 86400);
  for (const r of rows) await snapshotCompany(r.id).catch(e => console.error('snap', e.message));
}
route('GET', '/backup/:id.json', ownerOnly(async (c, p) => {
  const b = await one('SELECT * FROM backups WHERE id=? AND company_id=?', p.id, c.user.company_id);
  if (!b) return c.out('مفيش نسخة بالرقم ده', 404);
  c.res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-disposition': `attachment; filename="backup-${b.id}.json"`, 'cache-control': 'no-store' });
  c.res.end(typeof b.data === 'string' ? b.data : JSON.stringify(b.data));
}));
route('GET', '/backup.json', ownerOnly(async c => {
  const co = await one('SELECT id, name, slug, whatsapp, sla_minutes, created_at FROM companies WHERE id=?', c.user.company_id);
  const data = {
    exported_at: new Date().toISOString(), app: 'CRM عقاري', company: co,
    users: await q('SELECT id, name, email, role, active, created_at FROM users WHERE company_id=? ORDER BY id', c.user.company_id),
    units: await q('SELECT id, title, project, area, bedrooms, sqm, price, down_payment, years, delivery, status, published, created_at, (image IS NOT NULL) AS has_image FROM units WHERE company_id=? ORDER BY id', c.user.company_id),
    leads: await q('SELECT * FROM leads WHERE company_id=? ORDER BY id', c.user.company_id),
    activities: await q('SELECT * FROM activities WHERE company_id=? ORDER BY id', c.user.company_id),
    tasks: await q('SELECT * FROM tasks WHERE company_id=? ORDER BY id', c.user.company_id)
  };
  const body = JSON.stringify(data, null, 2);
  const fname = 'backup-' + co.slug + '-' + new Date().toISOString().slice(0, 10) + '.json';
  c.res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-disposition': `attachment; filename="${fname}"`, 'cache-control': 'no-store' });
  c.res.end(body);
}));
route('GET', '/export.csv', ownerOnly(async c => {
  const rows = await q(`SELECT l.*, o.name oname FROM leads l LEFT JOIN users o ON o.id=l.owner_id WHERE l.company_id=? ORDER BY l.id`, c.user.company_id);
  const head = ['الاسم', 'الموبايل', 'المصدر', 'الحملة', 'المرحلة', 'سبب الخسارة', 'المسؤول', 'تاريخ التسجيل', 'ملاحظة'];
  const csv = '\ufeff' + [head, ...rows.map(r => [r.name, r.phone, r.source, r.campaign, r.stage, r.lost_reason, r.oname, new Date(r.created_at * 1000).toISOString(), r.note])].map(r => r.map(csvCell).join(',')).join('\r\n');
  c.res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="leads.csv"' }); c.res.end(csv);
}));

export default handler;
if (!process.env.VERCEL) {
  const server = http.createServer(handler);
  server.listen(PORT, '0.0.0.0', () => console.log('listening ' + PORT));
  process.on('SIGTERM', () => server.close(() => pool.end()));
     }
