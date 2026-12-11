/* Екрани — видеа, снимки и промоции на телевизорите в магазина.
   Админ страница (с парола) за качване и подреждане, и страница-плейър за всеки телевизор (/tv/1, /tv/2 ...).
   Файловете и списъците се пазят на диска (Railway Volume, монтиран на /data).
   Видеата се преобразуват с ffmpeg до MP4 (H.264), за да тръгват на всеки телевизор.
   Всичко в един файл нарочно — по-лесно за поддръжка. */

const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const webpush = require('web-push');
const path = require('path');
const fs = require('fs');
const { spawn, execFileSync } = require('child_process');

/* ---------------- НАСТРОЙКИ (Railway Variables) ---------------- */
const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(24).toString('hex');
const SCREENS_DEFAULT = parseInt(process.env.SCREENS || '3', 10);
const MAX_UPLOAD_MB = parseInt(process.env.MAX_UPLOAD_MB || '2048', 10);
const VIDEO_MAX_W = parseInt(process.env.VIDEO_MAX_WIDTH || '1920', 10);

const MEDIA_DIR = path.join(DATA_DIR, 'media');
const TMP_DIR = path.join(DATA_DIR, 'tmp');
const DB_FILE = path.join(DATA_DIR, 'db.json');
for (const d of [DATA_DIR, MEDIA_DIR, TMP_DIR]) fs.mkdirSync(d, { recursive: true });

let HAS_FFMPEG = true;
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { HAS_FFMPEG = false; console.warn('Няма ffmpeg — видеата се пазят както са качени.'); }

/* ---------------- БАЗА (JSON файл) ---------------- */
const newId = () => crypto.randomBytes(6).toString('hex');
const TRANSITIONS = ['fade', 'slide', 'up', 'zoom', 'blur', 'wipe', 'black', 'flip', 'cut', 'random'];
const newScreen = id => ({ id, name: 'Екран ' + id, fit: 'contain', sound: false, transition: 'fade', tdur: 1, kenburns: true, logo: false, clock: true, clockPos: 'bl', xmas: true, night: true, nightFrom: '23:00', nightTo: '07:00' });
function freshDb() {
  const db = { version: 1, screens: [], media: [], playlists: {} };
  for (let i = 1; i <= SCREENS_DEFAULT; i++) {
    db.screens.push(newScreen(String(i)));
    db.playlists[String(i)] = [];
  }
  return db;
}
let db;
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch { db = freshDb(); }
// по-стари записи без новите полета (LED екранът отвън има собствен график — по подразбиране без нощен режим)
for (const s of db.screens) if (s.night === undefined && s.colorlightId) s.night = false;
for (const s of db.screens) for (const [k, v] of Object.entries(newScreen(s.id))) if (s[k] === undefined) s[k] = v;
// Samsung телевизорите на касите: SmartThings id и входът с рекламите на доставчика
for (const [id, stId, hdmi] of [['5', 'a092c8ca-3261-e74e-6d7e-ae3e6e52286c', 'HDMI3'], ['6', '62c2bad0-178d-e7b4-40cb-2e51aa178870', 'HDMI2'], ['7', '03357dd5-70f0-6c53-ee6d-837173b4ae6d', 'HDMI2']]) {
  const s = db.screens.find(x => x.id === id); if (s && !s.stId) { s.stId = stId; s.hdmi = hdmi; }
}
if (!db.hdmiCycle) db.hdmiCycle = { on: true, ours: 0, theirs: 15 };
const live = {}; // screenId -> { lastSeen, current } — само в паметта
const cmds = {}; // screenId -> команда за плейъра (взима я при следващия ping)
if (!db.plays) db.plays = {}; // ден -> екран -> mediaId -> брой излъчвания
if (!db.pushSubs) db.pushSubs = [];
if (!db.vapid) { db.vapid = webpush.generateVAPIDKeys(); setTimeout(() => save(false), 0); } // записваме веднага — иначе при рестарт ключът се сменя и известията спират
webpush.setVapidDetails('https://ekrani.up.railway.app', db.vapid.publicKey, db.vapid.privateKey);

let saveTimer = null;
function save(bump = true) {
  if (bump) db.version++;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
    fs.renameSync(tmp, DB_FILE);
  }, 150);
}

/* ---------------- ОБРАБОТКА НА ФАЙЛОВЕ ---------------- */
function run(cmd, args) {
  return new Promise((res, rej) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', d => out += d);
    p.stderr.on('data', d => { err += d; if (err.length > 20000) err = err.slice(-10000); });
    p.on('close', code => code === 0 ? res(out) : rej(new Error(err.split('\n').filter(Boolean).slice(-3).join(' ') || 'код ' + code)));
    p.on('error', rej);
  });
}
async function probe(file) {
  const out = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height', '-of', 'json', file]);
  const j = JSON.parse(out);
  const v = (j.streams || []).find(s => s.codec_type === 'video');
  return { duration: parseFloat(j.format && j.format.duration) || 0, vcodec: v && v.codec_name, width: v && v.width, height: v && v.height };
}

const queue = [];
let busy = false;
function enqueue(mediaId, srcPath) { queue.push({ mediaId, srcPath }); pump(); }
async function pump() {
  if (busy || !queue.length) return;
  busy = true;
  const { mediaId, srcPath } = queue.shift();
  const m = db.media.find(x => x.id === mediaId);
  try { if (m) await processMedia(m, srcPath); }
  catch (e) { if (m) { m.status = 'error'; m.error = String(e.message || e).slice(0, 300); save(); } console.error('Обработка', mediaId, e.message); }
  finally { fs.rm(srcPath, { force: true }, () => {}); busy = false; pump(); }
}

async function processMedia(m, src) {
  const base = m.id;
  if (m.type === 'image') {
    const out = base + '.jpg';
    if (HAS_FFMPEG) {
      // до 1920 по ширина, завъртане според EXIF го прави самият ffmpeg
      await run('ffmpeg', ['-y', '-i', src, '-vf', "scale='min(1920,iw)':-2", '-q:v', '3', '-frames:v', '1', path.join(MEDIA_DIR, out)]);
      m.file = out;
    } else {
      m.file = base + path.extname(m.original || '.jpg').toLowerCase();
      fs.copyFileSync(src, path.join(MEDIA_DIR, m.file));
    }
    m.thumb = m.file;
  } else {
    if (!HAS_FFMPEG) {
      m.file = base + path.extname(m.original || '.mp4').toLowerCase();
      fs.copyFileSync(src, path.join(MEDIA_DIR, m.file));
    } else {
      const info = await probe(src);
      if (!info.vcodec) throw new Error('Файлът няма видео');
      m.duration = Math.round(info.duration * 10) / 10;
      const out = base + '.mp4';
      await run('ffmpeg', ['-y', '-i', src,
        '-vf', `scale='min(${VIDEO_MAX_W},iw)':-2,format=yuv420p`,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-profile:v', 'high', '-level', '4.1',
        '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
        '-movflags', '+faststart', path.join(MEDIA_DIR, out)]);
      m.file = out;
      const th = base + '_t.jpg';
      await run('ffmpeg', ['-y', '-ss', String(Math.min(1, info.duration / 2)), '-i', path.join(MEDIA_DIR, out),
        '-frames:v', '1', '-vf', 'scale=480:-2', path.join(MEDIA_DIR, th)]).catch(() => {});
      if (fs.existsSync(path.join(MEDIA_DIR, th))) m.thumb = th;
    }
  }
  try { m.size = fs.statSync(path.join(MEDIA_DIR, m.file)).size; } catch {}
  m.status = 'ready';
  delete m.error;
  save();
}

// след рестарт: всичко недовършено е изгубено
for (const m of db.media) if (m.status === 'processing') { m.status = 'error'; m.error = 'Прекъсната обработка — качи го пак'; }

/* ---------------- ВХОД ---------------- */
const sessionToken = () => crypto.createHmac('sha256', SESSION_SECRET).update('ekrani:' + APP_PASSWORD).digest('hex');
function cookie(req, name) {
  const c = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(name + '='));
  return c ? decodeURIComponent(c.slice(name.length + 1)) : '';
}
const authed = req => !APP_PASSWORD || cookie(req, 'ekrani') === sessionToken();
const auth = (req, res, next) => authed(req) ? next() : res.status(401).json({ error: 'Влез с паролата' });

/* ---------------- ПРИЛОЖЕНИЕ ---------------- */
// версия на кода — плейърите се презареждат сами, когато се смени (без ново публикуване в Colorlight)
const BUILD = crypto.createHash('md5').update(fs.readFileSync(path.join(__dirname, 'public', 'tv.html'))).digest('hex').slice(0, 10);
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

app.post('/api/login', (req, res) => {
  const p = String((req.body && req.body.password) || '');
  const ok = APP_PASSWORD && p.length === APP_PASSWORD.length && crypto.timingSafeEqual(Buffer.from(p), Buffer.from(APP_PASSWORD));
  if (!ok) return res.status(401).json({ error: 'Грешна парола' });
  res.setHeader('Set-Cookie', `ekrani=${sessionToken()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 60 * 24 * 180}${req.secure || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`);
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => { res.setHeader('Set-Cookie', 'ekrani=; Path=/; Max-Age=0'); res.json({ ok: true }); });

function diskUsage() {
  let used = 0;
  for (const f of fs.readdirSync(MEDIA_DIR)) { try { used += fs.statSync(path.join(MEDIA_DIR, f)).size; } catch {} }
  let free = null;
  try { const s = fs.statfsSync(DATA_DIR); free = s.bavail * s.bsize; } catch {}
  return { used, free };
}

app.get('/api/state', auth, (req, res) => {
  const now = Date.now();
  const { vapid, pushSubs, plays, ...pub } = db; // ключове и голям отчет не излизат тук
  res.json({
    ...pub, pushCount: pushSubs.length,
    screens: db.screens.map(s => ({ ...s, online: !!(live[s.id] && now - live[s.id].lastSeen < 90000), lastSeen: live[s.id] && live[s.id].lastSeen, current: live[s.id] && live[s.id].current, pos: live[s.id] && live[s.id].pos, ready: live[s.id] && live[s.id].ready, bright: live[s.id] && live[s.id].bright, src: live[s.id] && live[s.id].src, drift: live[s.id] && live[s.id].drift, rate: live[s.id] && live[s.id].rate, fs: live[s.id] && live[s.id].fs, vis: live[s.id] && live[s.id].vis, app: live[s.id] && live[s.id].app, ua: live[s.id] && live[s.id].ua })), apkVersion: APK_VERSION,
    st: { connected: !!(db.st && db.st.refresh), err: (db.st && db.st.err) || null }, // ключовете не излизат към браузъра
    cycleNow: (() => { const ci = cycleInfo(); return ci ? { phase: (now - ci.epoch) % ci.period, period: ci.period, ours: ci.ours, auto: ci.auto } : null; })(),
    disk: diskUsage(), ffmpeg: HAS_FFMPEG, queue: queue.length + (busy ? 1 : 0)
  });
});

/* качване */
const upload = multer({ dest: TMP_DIR, limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 30 } });
function uploadScreens(list) {
  return [...new Set((Array.isArray(list) ? list : []).map(id => { const x = db.screens.find(s => s.id === id); return x && x.mirrorOf ? x.mirrorOf : id; }))]
    .filter(id => db.playlists[id]);
}
function mediaType(mime, filename) {
  const mt = mime || '', ext = path.extname(filename || '').toLowerCase();
  return mt.startsWith('video/') || ['.mp4', '.mov', '.m4v', '.webm', '.avi', '.mkv'].includes(ext) ? 'video'
    : mt.startsWith('image/') || ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic'].includes(ext) ? 'image' : null;
}
function addMedia(filename, type, filePath, screens) {
  const m = { id: newId(), name: filename.replace(/\.[^.]+$/, ''), type, original: filename, status: 'processing', createdAt: new Date().toISOString() };
  db.media.push(m);
  for (const sid of screens) db.playlists[sid].push({ id: newId(), mediaId: m.id, seconds: 10, from: '', to: '', on: true, transition: '' });
  enqueue(m.id, filePath);
  return m;
}
app.post('/api/upload', auth, upload.array('files', 30), (req, res) => {
  let screens = [];
  try { screens = JSON.parse(req.body.screens || '[]'); } catch {}
  screens = uploadScreens(screens);
  const added = [];
  for (const f of req.files || []) {
    const type = mediaType(f.mimetype, f.originalname);
    if (!type) { fs.rm(f.path, { force: true }, () => {}); continue; }
    added.push(addMedia(Buffer.from(f.originalname, 'latin1').toString('utf8'), type, f.path, screens).id);
  }
  save();
  res.json({ ok: true, added });
});

/* ---------- КАЧВАНЕ НА ЧАСТИ, КОЕТО ПРОДЪЛЖАВА ----------
   Голям клип от телефона се праща на части. Сървърът помни докъде е стигнал
   (на диска — оцелява и рестарт), така че при прекъсване качването продължава
   от същото място, а не от нулата. Ключът е име + размер + отпечатък на началото
   на файла — избиране на същия файл отново продължава старото качване. */
const UP_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UP_DIR, { recursive: true });
const upMeta = (id) => path.join(UP_DIR, id + '.json');
const upPart = (id) => path.join(UP_DIR, id + '.part');
const readUp = (id) => { try { return JSON.parse(fs.readFileSync(upMeta(id), 'utf8')); } catch { return null; } };
const partSize = (id) => { try { return fs.statSync(upPart(id)).size; } catch { return 0; } };
// стари недовършени качвания (над 3 дни) — чистим при старт и веднъж на час
function cleanUploads() {
  for (const f of fs.readdirSync(UP_DIR)) {
    const p = path.join(UP_DIR, f);
    try { if (Date.now() - fs.statSync(p).mtimeMs > 3 * 864e5) fs.rmSync(p, { force: true }); } catch {}
  }
}
cleanUploads(); setInterval(cleanUploads, 3600e3);

app.post('/api/upload/start', auth, (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').slice(0, 200), size = Number(b.size) || 0, key = String(b.key || '').slice(0, 200);
  const type = mediaType(b.type, name);
  if (!name || !size || !key) return res.status(400).json({ error: 'Липсват данни за файла' });
  if (!type) return res.status(400).json({ error: 'Може само видео или снимка' });
  if (size > MAX_UPLOAD_MB * 1024 * 1024) return res.status(400).json({ error: `Файлът е над ${MAX_UPLOAD_MB} MB` });
  const id = crypto.createHash('sha1').update(key + '|' + size).digest('hex').slice(0, 24);
  let u = readUp(id);
  if (!u) { u = { id, name, size, type, createdAt: new Date().toISOString() }; }
  u.screens = uploadScreens(b.screens); u.touched = new Date().toISOString();
  fs.writeFileSync(upMeta(id), JSON.stringify(u));
  res.json({ id, received: partSize(id), size });
});

// една част: PUT със сурови байтове, ?offset= трябва да е точно докъдето сме стигнали
app.put('/api/upload/:id', auth, (req, res) => {
  const id = String(req.params.id).replace(/[^a-f0-9]/g, '');
  const u = readUp(id);
  if (!u) return res.status(404).json({ error: 'Няма такова качване — започни отначало' });
  const have = partSize(id), offset = Number(req.query.offset);
  if (offset !== have) { req.resume(); return res.status(409).json({ received: have }); }
  const max = 32 * 1024 * 1024;
  let got = 0, tooBig = false;
  const out = fs.createWriteStream(upPart(id), { flags: 'a' });
  req.on('data', (c) => { got += c.length; if (got > max || have + got > u.size) { tooBig = true; req.unpipe(out); out.end(); req.destroy(); } });
  req.pipe(out);
  const done = () => {
    if (tooBig) { try { fs.truncateSync(upPart(id), have); } catch {} return res.status(400).json({ error: 'Твърде голяма част' }); }
    res.json({ received: partSize(id) });
  };
  out.on('finish', done);
  req.on('aborted', () => { out.end(); }); // прекъсната част — пазим каквото е стигнало, клиентът ще попита докъде
  out.on('error', () => res.status(500).json({ error: 'Записът на диска не стана' }));
});

app.get('/api/upload/:id', auth, (req, res) => {
  const id = String(req.params.id).replace(/[^a-f0-9]/g, '');
  const u = readUp(id);
  if (!u) return res.status(404).json({ error: 'Няма такова качване' });
  res.json({ id, received: partSize(id), size: u.size });
});

app.post('/api/upload/:id/finish', auth, (req, res) => {
  const id = String(req.params.id).replace(/[^a-f0-9]/g, '');
  const u = readUp(id);
  if (!u) return res.status(404).json({ error: 'Няма такова качване' });
  const have = partSize(id);
  if (have !== u.size) return res.status(409).json({ received: have, error: 'Файлът още не е качен целият' });
  const dest = path.join(TMP_DIR, id + '-' + Date.now());
  fs.renameSync(upPart(id), dest);
  fs.rmSync(upMeta(id), { force: true });
  const m = addMedia(u.name, u.type, dest, u.screens || []);
  save();
  res.json({ ok: true, added: [m.id] });
});
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? `Файлът е над ${MAX_UPLOAD_MB} MB` : err.message });
  next(err);
});

/* екрани */
app.post('/api/screens', auth, (req, res) => {
  const id = String(Math.max(0, ...db.screens.map(s => +s.id || 0)) + 1);
  db.screens.push(newScreen(id));
  db.playlists[id] = [];
  save(); res.json({ ok: true, id });
});
app.patch('/api/screens/:id', auth, (req, res) => {
  const s = db.screens.find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: 'Няма такъв екран' });
  const b = req.body || {};
  if (typeof b.name === 'string' && b.name.trim()) s.name = b.name.trim().slice(0, 60);
  if (['contain', 'cover'].includes(b.fit)) s.fit = b.fit;
  if (typeof b.sound === 'boolean') s.sound = b.sound;
  if (TRANSITIONS.includes(b.transition)) s.transition = b.transition;
  if (b.tdur !== undefined) s.tdur = Math.min(3, Math.max(0.2, Number(b.tdur) || 1));
  if (typeof b.kenburns === 'boolean') s.kenburns = b.kenburns;
  if (typeof b.logo === 'boolean') s.logo = b.logo;
  if (typeof b.clock === 'boolean') s.clock = b.clock;
  if (typeof b.xmas === 'boolean') s.xmas = b.xmas;
  if (typeof b.diag === 'boolean') s.diag = b.diag;
  if (typeof b.mirrorOf === 'string') {
    const t = b.mirrorOf ? db.screens.find(x => x.id === b.mirrorOf) : null;
    if (b.mirrorOf && (!t || t.id === s.id || t.mirrorOf)) return res.status(400).json({ error: 'Може да се показва само екран, който има собствен списък' });
    if (b.mirrorOf && db.screens.some(x => x.mirrorOf === s.id)) return res.status(400).json({ error: 'Други екрани показват този — първо ги сменете' });
    s.mirrorOf = b.mirrorOf || '';
  }
  if (typeof b.colorlightId === 'string' && /^\d{0,12}$/.test(b.colorlightId.trim())) s.colorlightId = b.colorlightId.trim();
  if (['tl', 'bl', 'br'].includes(b.clockPos)) s.clockPos = b.clockPos;
  if (typeof b.night === 'boolean') s.night = b.night;
  if (typeof b.cycleOff === 'boolean') s.cycleOff = b.cycleOff;
  if (typeof b.noSync === 'boolean') s.noSync = b.noSync;
  if (typeof b.keepOff === 'boolean') s.keepOff = b.keepOff; // нарочно изключен — не го включваме
  if (typeof b.appId === 'string' && /^[\w.]{0,60}$/.test(b.appId)) s.appId = b.appId;
  for (const k of ['nightFrom', 'nightTo']) if (typeof b[k] === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(b[k])) s[k] = b[k];
  save(); res.json({ ok: true });
});
app.delete('/api/screens/:id', auth, (req, res) => {
  for (const x of db.screens) if (x.mirrorOf === req.params.id) x.mirrorOf = '';
  db.screens = db.screens.filter(x => x.id !== req.params.id);
  delete db.playlists[req.params.id];
  save(); res.json({ ok: true });
});

/* списък за екран — пращаме целия списък (подреждане, време, дати, вкл/изкл) */
app.put('/api/playlists/:id', auth, (req, res) => {
  if (!db.playlists[req.params.id]) return res.status(404).json({ error: 'Няма такъв екран' });
  const items = Array.isArray(req.body) ? req.body : [];
  const okDate = v => typeof v === 'string' && /^(\d{4}-\d{2}-\d{2})?$/.test(v) ? v : '';
  const okTime = v => typeof v === 'string' && /^(([01]\d|2[0-3]):[0-5]\d)?$/.test(v) ? v : '';
  db.playlists[req.params.id] = items
    .filter(i => i && db.media.some(m => m.id === i.mediaId))
    .map(i => ({ id: typeof i.id === 'string' && i.id ? i.id.slice(0, 20) : newId(), mediaId: i.mediaId,
      seconds: Math.min(600, Math.max(3, parseInt(i.seconds, 10) || 10)), from: okDate(i.from), to: okDate(i.to), hFrom: okTime(i.hFrom), hTo: okTime(i.hTo), on: i.on !== false,
      transition: TRANSITIONS.includes(i.transition) ? i.transition : '' }));
  save(); res.json({ ok: true });
});

/* библиотека */
app.patch('/api/media/:id', auth, (req, res) => {
  const m = db.media.find(x => x.id === req.params.id);
  if (!m) return res.status(404).json({ error: 'Няма такъв файл' });
  if (typeof req.body.name === 'string' && req.body.name.trim()) m.name = req.body.name.trim().slice(0, 120);
  save(); res.json({ ok: true });
});
app.delete('/api/media/:id', auth, (req, res) => {
  const m = db.media.find(x => x.id === req.params.id);
  if (!m) return res.status(404).json({ error: 'Няма такъв файл' });
  db.media = db.media.filter(x => x.id !== m.id);
  for (const k of Object.keys(db.playlists)) db.playlists[k] = db.playlists[k].filter(i => i.mediaId !== m.id);
  for (const f of [m.file, m.thumb, m.led, m.lite]) if (f) fs.rm(path.join(MEDIA_DIR, f), { force: true }, () => {});
  save(); res.json({ ok: true });
});

/* ---------------- СНИМКА ОТ ВЪНШЕН LED ЕКРАН (Colorlight) ----------------
   Плейърът Colorlight снима това, което реално показва, и го качва в облака им.
   Тук влизаме с акаунта (Railway Variables COLORLIGHT_USER / COLORLIGHT_PASS),
   поръчваме нова снимка и я връщаме на админа. */
const CL_HOST = (process.env.COLORLIGHT_HOST || 'https://beu.colorlightcloud.com').replace(/\/$/, '');
const CL_USER = process.env.COLORLIGHT_USER || '';
const CL_PASS = process.env.COLORLIGHT_PASS || '';
let clCookie = '';
const shots = {}; // id на плейъра → { busy, lastAsk }

async function clLogin() {
  if (!CL_USER || !CL_PASS) throw new Error('Липсват COLORLIGHT_USER / COLORLIGHT_PASS в Railway');
  const r = await fetch(CL_HOST + '/wp-login.php', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ log: CL_USER, pwd: CL_PASS, lwa: '1', 'login-with-ajax': 'login' }),
  });
  const j = await r.json().catch(() => ({}));
  const sc = (r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie') || '']).join(';');
  const m = sc.match(/SESSION=([^;]+)/);
  if (!j.result || !m) throw new Error('Входът в Colorlight не мина');
  clCookie = 'SESSION=' + m[1];
}
async function clFetch(path, opts = {}, retry = true) {
  if (!clCookie) await clLogin();
  const r = await fetch(CL_HOST + path, { ...opts, headers: { Accept: 'application/json', ...(opts.headers || {}), Cookie: clCookie } });
  if ((r.status === 401 || r.status === 403) && retry) { clCookie = ''; return clFetch(path, opts, false); }
  return r;
}
async function clLed(id) {
  const r = await clFetch('/wp-json/wp/v2/leds/' + id);
  if (!r.ok) throw new Error('Colorlight върна ' + r.status);
  return r.json();
}
const shotTime = (led) => Number(led && led.post_meta && led.post_meta._led_latest_screenshot_time) || 0;

// Информация за последната снимка; с ?fresh=1 — поръчва нова и чака до ~25 сек
app.get('/api/screens/:id/shot', auth, async (req, res) => {
  const s = db.screens.find((x) => x.id === req.params.id);
  if (!s || !s.colorlightId) return res.status(404).json({ error: 'Този екран не е свързан с LED плейър' });
  const id = s.colorlightId;
  const st = shots[id] = shots[id] || { busy: false, lastAsk: 0 };
  try {
    let led = await clLed(id);
    let t = shotTime(led);
    if (req.query.fresh && !st.busy && Date.now() - st.lastAsk > 10000) {
      st.busy = true; st.lastAsk = Date.now();
      try {
        const r = await clFetch('/wp-json/wp/v2/comments?post=' + id, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ post: Number(id), metadata: { act_url: 'transmission/ftp/config', act_method: 0 }, content: '{}' }),
        });
        if (!r.ok) throw new Error('Командата за снимка не мина (' + r.status + ')');
        for (let i = 0; i < 10; i++) {
          await new Promise((ok) => setTimeout(ok, 2500));
          led = await clLed(id);
          if (shotTime(led) > t) { t = shotTime(led); break; }
        }
      } finally { st.busy = false; }
    }
    const report = Number(led.post_meta && led.post_meta._led_latest_report_time) || 0;
    res.set('Cache-Control', 'no-store');
    res.json({
      time: t ? new Date(t * 1000).toISOString() : null,
      online: report ? Date.now() / 1000 - report < 600 : false,
      reportedAt: report ? new Date(report * 1000).toISOString() : null,
      img: t ? `/api/screens/${encodeURIComponent(s.id)}/shot.jpg?t=${t}` : null,
    });
  } catch (e) {
    res.status(502).json({ error: String(e.message || e) });
  }
});
app.get('/api/screens/:id/shot.jpg', auth, async (req, res) => {
  const s = db.screens.find((x) => x.id === req.params.id);
  if (!s || !s.colorlightId) return res.status(404).end();
  try {
    const r = await fetch(`${CL_HOST}/wp-content/uploads/screenshot/${s.colorlightId}_led.jpeg?update=${encodeURIComponent(req.query.t || Date.now())}`);
    if (!r.ok) return res.status(502).end();
    res.set('Content-Type', 'image/jpeg');
    res.set('Cache-Control', 'private, max-age=86400');
    res.send(Buffer.from(await r.arrayBuffer()));
  } catch (e) { res.status(502).end(); }
});

/* ---------------- WEBM ЗА LED ПЛЕЙЪРИТЕ ----------------
   Браузърът в Colorlight плейърите не показва хардуерно декодирано H.264 видео
   (върви, но екранът е черен). VP8 (WebM) се декодира софтуерно и се вижда.
   Правим го при нужда, на заден план, по едно наведнъж. */
let ledChain = Promise.resolve();
const ledJobs = new Set();
function ensureLed(m) {
  if (!HAS_FFMPEG || m.type !== 'video' || m.status !== 'ready' || m.led || ledJobs.has(m.id)) return;
  ledJobs.add(m.id);
  ledChain = ledChain.then(async () => {
    const out = m.id + '_led.webm';
    const started = Date.now();
    try {
      await run('ffmpeg', ['-y', '-i', path.join(MEDIA_DIR, m.file),
        '-vf', "scale='min(960,iw)':-2", '-c:v', 'libvpx', '-b:v', '1800k', '-maxrate', '2500k', '-bufsize', '4000k',
        '-deadline', 'realtime', '-cpu-used', '8', '-auto-alt-ref', '0', '-g', '75', '-an', path.join(MEDIA_DIR, out)]);
      if (db.media.includes(m)) { m.led = out; save(); console.log('WebM за LED готов:', m.name, Math.round((Date.now() - started) / 1000) + ' сек'); }
      else fs.rm(path.join(MEDIA_DIR, out), { force: true }, () => {});
    } catch (e) { console.error('WebM за LED не стана:', m.name, e.message); }
    finally { ledJobs.delete(m.id); }
  });
}

/* ---------------- ЛЕКО ВИДЕО ЗА SAMSUNG ----------------
   Браузърът на Samsung не може да държи клиповете в паметта си (има място за ~50 MB) и ги пуска
   направо от сървъра. Големите клипове (Full HD) засичат по Wi-Fi — правим им по-лек вариант 720p. */
const liteJobs = new Set();
function ensureLite(m) {
  if (!HAS_FFMPEG || m.type !== 'video' || m.status !== 'ready' || m.lite || liteJobs.has(m.id)) return;
  liteJobs.add(m.id);
  ledChain = ledChain.then(async () => {
    const out = m.id + '_lite.mp4';
    const started = Date.now();
    try {
      await run('ffmpeg', ['-y', '-i', path.join(MEDIA_DIR, m.file),
        '-vf', "scale='min(1280,iw)':-2,format=yuv420p", '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'main', '-level', '4.0',
        '-b:v', '1400k', '-maxrate', '1800k', '-bufsize', '3000k', '-g', '50',
        '-c:a', 'aac', '-b:a', '96k', '-ac', '2', '-movflags', '+faststart', path.join(MEDIA_DIR, out)]);
      if (db.media.includes(m)) { m.lite = out; save(); console.log('Леко видео готово:', m.name, Math.round((Date.now() - started) / 1000) + ' сек'); }
      else fs.rm(path.join(MEDIA_DIR, out), { force: true }, () => {});
    } catch (e) { console.error('Леко видео не стана:', m.name, e.message); }
    finally { liteJobs.delete(m.id); }
  });
}

// леко видео за Samsung — вкл./изкл. (по подразбиране вкл.)
app.post('/api/settings', auth, (req, res) => {
  const b = req.body || {};
  if (typeof b.samsungLite === 'boolean') db.samsungLite = b.samsungLite;
  if (b.hdmiCycle && typeof b.hdmiCycle === 'object') {
    const c = b.hdmiCycle;
    if (typeof c.on === 'boolean') db.hdmiCycle.on = c.on;
    for (const k of ['ours', 'theirs']) if (c[k] >= 1 && c[k] <= 240) db.hdmiCycle[k] = +c[k];
    if (c.ours === 0) db.hdmiCycle.ours = 0;
  }
  save(); res.json({ ok: true, samsungLite: db.samsungLite !== false, hdmiCycle: db.hdmiCycle });
});

/* ---------------- SMARTTHINGS (Samsung телевизорите) ----------------
   Личните ключове на SmartThings важат само 24 часа. Затова сървърът има собствено
   „приложение“ в SmartThings: собственикът разрешава веднъж, а сървърът сам си подновява
   достъпа (refresh token) — без човешка намеса. */
const ST_API = 'https://api.smartthings.com/v1';
const ST_AUTH = 'https://api.smartthings.com/oauth/authorize';
const ST_TOKEN = 'https://auth-global.api.smartthings.com/oauth/token';
const ST_SCOPE = 'r:devices:* x:devices:*';
const stRedirect = req => 'https://' + req.get('host') + '/st/callback';
async function stTokenCall(params) {
  const st = db.st;
  const r = await fetch(ST_TOKEN, { method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/x-www-form-urlencoded' }, st.clientSecret ? { Authorization: 'Basic ' + Buffer.from(st.clientId + ':' + st.clientSecret).toString('base64') } : {}),
    body: new URLSearchParams(params).toString() });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error('SmartThings: ' + r.status + ' ' + (j.error_description || j.error || ''));
  st.access = j.access_token; if (j.refresh_token) st.refresh = j.refresh_token;
  st.exp = Date.now() + (j.expires_in || 86400) * 1000; st.err = null; st.refreshedAt = Date.now();
  save(false);
}
async function stToken() {
  const st = db.st;
  if (!st || !st.refresh) throw new Error('SmartThings не е свързан');
  if (!st.access || st.exp - Date.now() < 3600e3) await stTokenCall({ grant_type: 'refresh_token', client_id: st.clientId, refresh_token: st.refresh });
  return st.access;
}
async function stCmd(deviceId, commands) {
  const r = await fetch(ST_API + '/devices/' + encodeURIComponent(deviceId) + '/commands', { method: 'POST',
    headers: { Authorization: 'Bearer ' + await stToken(), 'Content-Type': 'application/json' }, body: JSON.stringify({ commands }) });
  if (!r.ok) throw new Error('SmartThings ' + r.status + ' ' + (await r.text()).slice(0, 200));
  return true;
}
// подновяване на всеки 6 часа — така достъпът никога не изтича
setInterval(() => { if (db.st && db.st.refresh) stTokenCall({ grant_type: 'refresh_token', client_id: db.st.clientId, refresh_token: db.st.refresh }).catch(e => { db.st.err = e.message; console.error(e.message); }); }, 6 * 3600e3);

app.post('/api/st/app', auth, (req, res) => { // данните на приложението (само веднъж)
  const b = req.body || {};
  if (!b.clientId || !b.clientSecret) return res.status(400).json({ error: 'липсва clientId/clientSecret' });
  db.st = { clientId: String(b.clientId), clientSecret: String(b.clientSecret) }; save(false);
  res.json({ ok: true });
});
// вход през официалния SmartThings CLI (публичен клиент, без платен план): пренасяме refresh token-а от лаптопа
const ST_CLI_CLIENT = 'd18cf96e-c626-4433-bf51-ddbb10c5d1ed';
app.post('/api/st/cli', auth, async (req, res) => {
  const t = String((req.body && req.body.refreshToken) || '');
  if (!t) return res.status(400).json({ error: 'липсва refreshToken' });
  const old = db.st;
  db.st = { clientId: ST_CLI_CLIENT, refresh: t, mode: 'cli' };
  try {
    await stTokenCall({ grant_type: 'refresh_token', client_id: ST_CLI_CLIENT, refresh_token: t });
    const r = await fetch(ST_API + '/devices', { headers: { Authorization: 'Bearer ' + db.st.access } });
    const j = await r.json().catch(() => ({}));
    res.json({ ok: r.ok, devices: (j.items || []).map(d => d.label || d.name) });
  } catch (e) { db.st = old; save(false); res.status(400).json({ error: e.message }); }
});
app.post('/api/st/create-app', auth, async (req, res) => { // създава приложението с еднократен личен ключ (ключът не се пази)
  try {
    const t = String((req.body && req.body.token) || '');
    if (!t) return res.status(400).json({ error: 'липсва ключ' });
    const r = await fetch(ST_API + '/apps', { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' },
      body: JSON.stringify({ appName: 'ekrani300' + Date.now().toString(36), displayName: 'Ekrani 300', description: 'Screens scheduler', appType: 'API_ONLY',
        classifications: ['CONNECTED_SERVICE'], singleInstance: true, apiOnly: {},
        oauth: { clientName: 'Ekrani 300', scope: ['r:devices:*', 'x:devices:*'], redirectUris: ['https://' + req.get('host') + '/st/callback'] } }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.oauthClientId) {
      const chk = async u => (await fetch(ST_API + u, { headers: { Authorization: 'Bearer ' + t } })).status;
      return res.status(502).json({ error: 'SmartThings ' + r.status + ' ' + JSON.stringify(j).slice(0, 300), devices: await chk('/devices'), apps: await chk('/apps') });
    }
    db.st = { clientId: j.oauthClientId, clientSecret: j.oauthClientSecret }; save(false);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/st/login', auth, (req, res) => {
  if (!db.st || !db.st.clientId) return res.status(400).send('Първо трябва приложение в SmartThings');
  db.st.state = crypto.randomBytes(12).toString('hex'); save(false);
  res.redirect(ST_AUTH + '?' + new URLSearchParams({ client_id: db.st.clientId, response_type: 'code', redirect_uri: stRedirect(req), scope: ST_SCOPE, state: db.st.state }));
});
app.get('/st/callback', async (req, res) => {
  try {
    if (!db.st || !req.query.code || req.query.state !== db.st.state) throw new Error('невалиден отговор');
    await stTokenCall({ grant_type: 'authorization_code', client_id: db.st.clientId, code: String(req.query.code), redirect_uri: stRedirect(req) });
    db.st.state = null; save(false);
    res.send('<meta charset="utf-8"><body style="font:20px sans-serif;padding:40px">✅ SmartThings е свързан. Можеш да затвориш тази страница.</body>');
  } catch (e) { res.status(400).send('<meta charset="utf-8"><body style="font:20px sans-serif;padding:40px">❌ ' + e.message + '</body>'); }
});
app.get('/api/st/status', auth, (req, res) => {
  const st = db.st || {};
  res.json({ app: !!st.clientId, connected: !!st.refresh, exp: st.exp || null, refreshedAt: st.refreshedAt || null, err: st.err || null });
});
app.post('/api/st/command', auth, async (req, res) => {
  try { await stCmd(String(req.body.deviceId || ''), req.body.commands || []); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

/* Касите: редуване — X минути нашите клипове (браузъра), Y минути техните реклами (HDMI).
   Всички каси сменят едновременно; нашият цикъл започва винаги от първия клип. */
const CYCLE_EPOCH = Date.UTC(2026, 0, 1);
function cycleInfo() {
  const c = db.hdmiCycle || {};
  if (!c.on || !(db.st && db.st.refresh)) return null;
  // ours = 0 → точно колкото е кръгът от клипове (+3 с, за да не се види пак началото)
  const ours = c.ours > 0 ? c.ours * 60e3 : Math.max(60e3, loopMs() + 3e3);
  return { epoch: CYCLE_EPOCH, period: ours + c.theirs * 60e3, ours, auto: !(c.ours > 0) };
}
function loopMs() { // дължината на кръга, който въртят касите
  const s = db.screens.find(x => x.hdmi); if (!s) return 0;
  const src = (s.mirrorOf && db.screens.find(x => x.id === s.mirrorOf)) || s, d = today();
  return (db.playlists[src.id] || []).filter(i => i.on && (!i.from || i.from <= d) && (!i.to || i.to >= d))
    .reduce((a, i) => { const m = db.media.find(x => x.id === i.mediaId); return a + (!m ? 0 : m.type === 'video' ? (m.duration || 0) : i.seconds) * 1000; }, 0);
}
function sofiaMins() {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Sofia', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date()).split(':');
  return (+p[0] % 24) * 60 + +p[1];
}
const hmM = t => { const [h, m] = String(t).split(':'); return +h * 60 + +m; };
function isNight(s) {
  if (!s.night) return false;
  const m = sofiaMins(), f = hmM(s.nightFrom || '23:00'), t = hmM(s.nightTo || '07:00');
  return f < t ? (m >= f && m < t) : (m >= f || m < t);
}
const cycleLog = []; const applied = {};
async function cycleTick() {
  const ci = cycleInfo(); if (!ci) return;
  const ph = (Date.now() - ci.epoch) % ci.period;
  const wantNow = (ph < ci.ours - 5e3 || ph > ci.period - 12e3) ? 'ours' : 'theirs'; // браузърът тръгва 12 с по-рано, за да хване началото
  for (const s of db.screens) {
    if (!s.stId || !s.hdmi || s.keepOff) continue;
    const want = isNight(s) || s.cycleOff ? 'ours' : wantNow; // cycleOff — тази каса не превключва (напр. още няма техни реклами) // нощем — нашият черен нощен екран, не рекламите
    const a = applied[s.id];
    const silent = !(live[s.id] && Date.now() - live[s.id].lastSeen < 120e3); // страницата не се обажда (напр. след спиране на тока)
    if (a && a.want === want && (a.ok || Date.now() - a.at < 60e3) && !(want === 'ours' && silent && Date.now() - a.at > 180e3)) continue;
    const row = { at: new Date().toISOString(), screen: s.id, want, ok: false };
    try {
      if (want === 'ours') await stOurs(s); // браузър/приложение + „Не“ на „Продължаване от това устройство?“ и цял екран
      else await stCmd(s.stId, [{ component: 'main', capability: 'samsungvd.mediaInputSource', command: 'setInputSource', arguments: [s.hdmi] }]);
      row.ok = true;
    } catch (e) { row.err = e.message.slice(0, 200); }
    applied[s.id] = { want, at: Date.now(), ok: row.ok };
    cycleLog.push(row); if (cycleLog.length > 100) cycleLog.shift();
    console.log('[каси]', s.id, want, row.ok ? 'ok' : row.err);
  }
}
setInterval(() => cycleTick().catch(e => console.error('cycle', e.message)), 5000);
// Samsung-и, изключени с дистанционното: извън нощния режим ги включваме отново (SmartThings „switch on“)
const powerTry = {};
async function powerTick() {
  if (!(db.st && db.st.refresh)) return;
  for (const s of db.screens) {
    if (!s.stId || s.keepOff || isNight(s)) continue;
    try {
      const r = await fetch(ST_API + '/devices/' + s.stId + '/components/main/capabilities/switch/status', { headers: { Authorization: 'Bearer ' + await stToken() } });
      const j = await r.json().catch(() => ({}));
      if (j.switch && j.switch.value === 'off' && Date.now() - (powerTry[s.id] || 0) > 110e3) {
        powerTry[s.id] = Date.now();
        const row = { at: new Date().toISOString(), screen: s.id, want: 'power-on', ok: false };
        try { await stCmd(s.stId, [{ component: 'main', capability: 'switch', command: 'on', arguments: [] }]); row.ok = true; } catch (e) { row.err = e.message.slice(0, 200); }
        delete applied[s.id]; // след включване — отново браузъра/входа по графика
        cycleLog.push(row); if (cycleLog.length > 100) cycleLog.shift();
        console.log('[каси] включване', s.id, row.ok ? 'ok' : row.err);
      }
    } catch (e) { /* SmartThings не отговаря — следващия път */ }
  }
}
setInterval(() => powerTick().catch(() => {}), 60e3);
app.get('/api/cycle', auth, (req, res) => {
  const ci = cycleInfo();
  res.json({ cfg: db.hdmiCycle, active: !!ci, phase: ci ? Math.round(((Date.now() - ci.epoch) % ci.period) / 1000) : null, applied, log: cycleLog.slice(-20) });
});

/* ---------------- ПУЛТ, ИЗВЕСТИЯ, ОТЧЕТ ---------------- */
function inHours(i) { // клип само в часовете „от–до“ (по българско време)
  if (!i.hFrom && !i.hTo) return true;
  const m = sofiaMins(), f = i.hFrom ? hmM(i.hFrom) : 0, t = i.hTo ? hmM(i.hTo) : 1440;
  return f <= t ? (m >= f && m < t) : (m >= f || m < t);
}
const stKey = (s, k) => stCmd(s.stId, [{ component: 'main', capability: 'samsungvd.remoteControl', command: 'send', arguments: [k, 'PRESS_AND_RELEASED'] }]).catch(() => {});
async function stOurs(s) { // пуска нашата страница: браузър (или нашето приложение), после „Не“ на прозореца и цял екран
  await stCmd(s.stId, [{ component: 'main', capability: 'custom.launchapp', command: 'launchApp', arguments: s.appId ? [s.appId, 'Ekrani 300'] : ['org.tizen.browser', 'Internet'] }]);
  setTimeout(() => stKey(s, 'RIGHT'), 12e3); setTimeout(() => stKey(s, 'OK'), 15e3);
}
app.post('/api/screens/:id/action', auth, async (req, res) => {
  const s = db.screens.find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: 'Няма такъв екран' });
  const a = String((req.body && req.body.action) || '');
  try {
    if (a === 'restartApp') { cmds[s.id] = 'restartApp'; return res.json({ ok: true, msg: 'Приложението ще се рестартира до 30 секунди' }); }
    if (a === 'update') { cmds[s.id] = 'update'; return res.json({ ok: true, msg: 'До 30 сек на телевизора ще излезе „Инсталиране“ — някой трябва да натисне OK' }); }
    if (a === 'setScreen') {
      const to = String(req.body.to || '');
      if (!db.screens.some(x => x.id === to)) return res.status(400).json({ error: 'Няма екран с номер ' + to });
      cmds[s.id] = 'screen:' + to; return res.json({ ok: true, msg: 'Този телевизор минава на екран ' + to + ' до 30 секунди' });
    }
    if (a === 'reload') { cmds[s.id] = 'reload'; return res.json({ ok: true, msg: 'Екранът ще се презареди до 30 секунди' }); }
    if (!s.stId) return res.status(400).json({ error: 'Този екран не се управлява през SmartThings' });
    if (a === 'ours') { await stOurs(s); applied[s.id] = { want: 'ours', at: Date.now(), ok: true }; return res.json({ ok: true, msg: 'Пускам нашите клипове' }); }
    if (a === 'theirs') { await stCmd(s.stId, [{ component: 'main', capability: 'samsungvd.mediaInputSource', command: 'setInputSource', arguments: [s.hdmi || 'HDMI1'] }]); applied[s.id] = { want: 'theirs', at: Date.now(), ok: true }; return res.json({ ok: true, msg: 'Превключих на ' + (s.hdmi || 'HDMI1') }); }
    if (a === 'fs') { await stKey(s, 'OK'); return res.json({ ok: true, msg: 'Натиснах OK — до 10 сек трябва да мине на цял екран' }); }
    if (a === 'on') { s.keepOff = false; save(false); await stCmd(s.stId, [{ component: 'main', capability: 'switch', command: 'on', arguments: [] }]); delete applied[s.id]; return res.json({ ok: true, msg: 'Включвам телевизора' }); }
    if (a === 'off') { s.keepOff = true; save(false); await stCmd(s.stId, [{ component: 'main', capability: 'switch', command: 'off', arguments: [] }]); return res.json({ ok: true, msg: 'Изключен — няма да се включва сам, докато не натиснеш „Включи“' }); }
    res.status(400).json({ error: 'Непозната команда' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// известия на телефона (Web Push) — без външни услуги
const alertLog = [];
async function notify(title, body, tag) {
  alertLog.push({ at: new Date().toISOString(), title, body }); if (alertLog.length > 50) alertLog.shift();
  console.log('[известие]', title, body);
  const dead = [];
  await Promise.all(db.pushSubs.map(sub => webpush.sendNotification(sub, JSON.stringify({ title, body, tag })).catch(e => { if (e.statusCode === 404 || e.statusCode === 410) dead.push(sub.endpoint); })));
  if (dead.length) { db.pushSubs = db.pushSubs.filter(x => !dead.includes(x.endpoint)); save(false); }
}
app.get('/api/push/key', auth, (req, res) => res.json({ key: db.vapid.publicKey, count: db.pushSubs.length, log: alertLog.slice(-20) }));
app.post('/api/push/subscribe', auth, (req, res) => {
  const sub = req.body && req.body.sub;
  if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint)) return res.status(400).json({ error: 'невалиден абонамент' });
  db.pushSubs = db.pushSubs.filter(x => x.endpoint !== sub.endpoint).concat([{ endpoint: sub.endpoint, keys: sub.keys }]); save(false);
  res.json({ ok: true });
});
app.post('/api/push/test', auth, async (req, res) => { await notify('Екрани · проба', 'Известията работят ✅', 'test'); res.json({ ok: true, count: db.pushSubs.length }); });

// следене: екран без връзка повече от 5 минути (извън нощния режим) → известие; сутрешна проверка в 07:15
const down = {};
let summaryDay = null;
const fsTry = {};
const APK_VERSION = 4; // версията на public/ekrani.apk (android/AndroidManifest.xml versionCode)
function screenOk(s) {
  if (live[s.id] && Date.now() - live[s.id].lastSeen < 90e3) return true;
  const ci = cycleInfo(); // каса на техните реклами — браузърът е във фона, не е проблем
  if (s.hdmi && !s.cycleOff && ci && (Date.now() - ci.epoch) % ci.period >= ci.ours && applied[s.id] && applied[s.id].want === 'theirs') return true;
  return false;
}
setInterval(() => {
  if (process.uptime() < 120) return; // след рестарт на сървъра изчакваме екраните да се обадят
  const hm = (t) => new Date(t).toLocaleTimeString('bg-BG', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Sofia' });
  for (const s of db.screens) {
    if (isNight(s) || s.keepOff) { delete down[s.id]; continue; }
    const ok = screenOk(s);
    if (!ok) {
      const d = down[s.id] = down[s.id] || { since: live[s.id] ? live[s.id].lastSeen : Date.now(), sent: false };
      if (!d.sent && Date.now() - d.since > 5 * 60e3) { d.sent = true; notify('⚠️ ' + s.name + ' не работи', 'Няма връзка от ' + hm(d.since) + '. Провери дали е включен.', 'down-' + s.id); }
    } else if (down[s.id]) {
      if (down[s.id].sent) notify('✅ ' + s.name + ' работи отново', 'Възстанови се в ' + hm(Date.now()), 'down-' + s.id);
      delete down[s.id];
    }
  }
  // Самсунг на нашите клипове, но не на цял екран (лента на браузъра отгоре) — натискаме OK, страницата сама влиза на цял екран
  for (const s of db.screens) {
    const L = live[s.id];
    if (!s.stId || s.keepOff || isNight(s) || !L || Date.now() - L.lastSeen > 60e3 || L.fs !== false || L.vis !== 'visible') continue;
    if (applied[s.id] && applied[s.id].want === 'theirs') continue;
    if (Date.now() - (fsTry[s.id] || 0) < 120e3) continue;
    fsTry[s.id] = Date.now(); stKey(s, 'OK');
    cycleLog.push({ at: new Date().toISOString(), id: s.id, want: 'fullscreen-ok' }); if (cycleLog.length > 200) cycleLog.shift();
  }
  const m = sofiaMins();
  if (m >= 7 * 60 + 15 && m < 7 * 60 + 30 && summaryDay !== today()) {
    summaryDay = today();
    const bad = db.screens.filter(s => !s.keepOff && !isNight(s) && !screenOk(s));
    notify(bad.length ? '☀️ Сутрешна проверка: ' + bad.length + ' не работят' : '☀️ Добро утро — всички ' + db.screens.length + ' екрана работят',
      bad.length ? bad.map(s => s.name).join(', ') : 'Клиповете вървят навсякъде.', 'morning');
  }
}, 60e3);

// отчет за излъчване: колко пъти е пуснат всеки клип по дни и екрани
let playsDirty = false;
setInterval(() => {
  if (!playsDirty) return; playsDirty = false;
  const keep = Object.keys(db.plays).sort().slice(-120); for (const k of Object.keys(db.plays)) if (!keep.includes(k)) delete db.plays[k];
  save(false);
}, 5 * 60e3);
app.get('/api/plays', auth, (req, res) => {
  const days = Math.min(120, Math.max(1, parseInt(req.query.days, 10) || 7));
  const from = new Date(Date.now() - (days - 1) * 864e5).toISOString().slice(0, 10);
  const out = {};
  for (const [d, scr] of Object.entries(db.plays)) if (d >= from) out[d] = scr;
  res.json({ days, from, plays: out });
});
app.get('/sw.js', (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, 'public', 'sw.js')); });
app.get('/manifest.webmanifest', (req, res) => res.json({ name: 'Екрани · 300', short_name: 'Екрани', start_url: '/', display: 'standalone', background_color: '#1E1A17', theme_color: '#1E1A17', icons: [{ src: '/static/icon.png', sizes: '512x512', type: 'image/png' }] }));

/* ---------------- ЗА ТЕЛЕВИЗОРА (без парола — само чете) ---------------- */
function today() { // дата по българско време
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Sofia', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
app.get('/api/play/:id', (req, res) => {
  const s = db.screens.find(x => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: 'Няма такъв екран' });
  const d = today();
  const src = (s.mirrorOf && db.screens.find(x => x.id === s.mirrorOf)) || s; // „показва същото като“
  const items = (db.playlists[src.id] || [])
    .filter(i => i.on && (!i.from || i.from <= d) && (!i.to || i.to >= d) && inHours(i))
    .map(i => ({ i, m: db.media.find(m => m.id === i.mediaId) }))
    .filter(x => x.m && x.m.status === 'ready' && x.m.file)
    .map(({ i, m }) => {
      let url = '/media/' + m.file;
      if (s.colorlightId && m.type === 'video') { ensureLed(m); if (m.led) url = '/media/' + m.led; }
      else if (req.query.lite === '1' && db.samsungLite !== false && m.type === 'video' && (m.size || 0) > 40e6) { ensureLite(m); if (m.lite) url = '/media/' + m.lite; }
      return { id: i.id, mediaId: m.id, type: m.type, url, seconds: i.seconds, name: m.name, transition: i.transition || '', dur: m.type === 'video' ? (m.duration || 0) : i.seconds };
    });
  res.set('Cache-Control', 'no-store');
  res.json({ now: Date.now(), build: BUILD, key: crypto.createHash('md5').update(JSON.stringify([s, src, items])).digest('hex'), name: s.name, fit: src.fit, sound: src.sound,
    transition: src.transition, tdur: src.tdur, kenburns: src.kenburns, logo: src.logo, clock: src.clock, clockPos: src.clockPos, xmas: !!src.xmas,
    // LED плейърите (Colorlight) не показват видео слоя на уеб страницата — рисуваме кадрите в canvas
    canvas: req.query.canvas === '1', led: !!s.colorlightId, diag: !!s.diag,
    night: s.night ? { from: s.nightFrom || '23:00', to: s.nightTo || '07:00' } : null,
    // екрани, които показват едно и също, вървят синхронно по часа на сървъра
    sync: !s.noSync && !!(s.mirrorOf || db.screens.some(x => x.mirrorOf === s.id)), cycle: s.hdmi && !s.cycleOff ? cycleInfo() : null, items });
});
// Дневник от плейърите — грешки и версия на браузъра (за диагностика)
const playLogs = {};
app.post('/api/play/:id/log', (req, res) => {
  const b = req.body || {};
  const row = { at: new Date().toISOString(), kind: String(b.kind || '').slice(0, 20), msg: String(b.msg || '').slice(0, 500), ua: String(b.ua || '').slice(0, 300), size: (b.w | 0) + 'x' + (b.h | 0) };
  const l = playLogs[req.params.id] = playLogs[req.params.id] || [];
  l.push(row); if (l.length > 50) l.shift();
  console.log('[екран ' + req.params.id + ']', row.kind, row.msg, row.size, row.ua);
  res.json({ ok: true });
});
app.get('/api/screens/:id/log', auth, (req, res) => res.json(playLogs[req.params.id] || []));

app.post('/api/play/:id/ping', (req, res) => {
  if (req.query.preview) return res.json({ ok: true }); // прегледът в админа не се брои за телевизор
  const b = req.body || {};
  if (b.plays && typeof b.plays === 'object') { // колко пъти е пуснат всеки клип от последния ping
    const D = db.plays[today()] = db.plays[today()] || {}, S = D[req.params.id] = D[req.params.id] || {};
    for (const [k, n] of Object.entries(b.plays)) if (/^[\w-]{1,40}$/.test(k) && n > 0 && n < 1000) S[k] = (S[k] || 0) + (n | 0);
    playsDirty = true;
  }
  live[req.params.id] = { lastSeen: Date.now(), current: String(b.current || '').slice(0, 120), pos: typeof b.pos === 'number' ? Math.round(b.pos * 10) / 10 : null, bright: typeof b.bright === 'number' ? b.bright : null, src: String(b.src || '').slice(0, 80), ready: b.ready ?? null, drift: typeof b.drift === 'number' ? b.drift : null, rate: typeof b.rate === 'number' ? b.rate : null, fs: typeof b.fs === 'boolean' ? b.fs : null, vis: String(b.vis || '').slice(0, 12), ua: String(req.headers['user-agent'] || '').slice(0, 200), ip: String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].slice(0, 45), app: b.app && typeof b.app === 'object' ? { v: +b.app.v || 0, overlay: !!b.app.overlay, install: !!b.app.install, android: +b.app.android || 0 } : null, w: b.vw || null, h: b.vh || null };
  const cmd = cmds[req.params.id] || null; delete cmds[req.params.id];
  res.json({ ok: true, cmd });
});

/* ---------------- КОЙ ТЕЛЕВИЗОР Е ТОВА (браузърът на Samsung) ----------------
   На Samsung не може да се пише адрес без дистанционно. Затова всички отварят един адрес,
   а сървърът казва на всеки „ти си екран N“: в админа се натиска „чакам нов телевизор за екран N“,
   отваря се браузърът на телевизора и първият нов телевизор, който се обади, става този екран. */
let claim = null; // { id, until }
app.post('/api/screens/:id/claim', auth, (req, res) => {
  if (!db.screens.some(s => s.id === req.params.id)) return res.status(404).json({ error: 'Няма такъв екран' });
  claim = { id: req.params.id, until: Date.now() + 5 * 60000 };
  res.json({ ok: true });
});
app.get('/api/whoami', (req, res) => {
  const dev = String(req.query.dev || '').slice(0, 40), asked = String(req.query.id || '');
  if (!dev) return res.json({ id: asked });
  db.devices = db.devices || {};
  if (db.devices[dev] && db.screens.some(s => s.id === db.devices[dev])) return res.json({ id: db.devices[dev] });
  let id = asked;
  if (claim && claim.until > Date.now()) { id = claim.id; claim = null; }
  if (db.screens.some(s => s.id === id)) { db.devices[dev] = id; save(false); }
  res.json({ id });
});

app.use('/media', express.static(MEDIA_DIR, { immutable: true, maxAge: '365d' }));
app.get('/apk', (req, res) => { res.set('Content-Type', 'application/vnd.android.package-archive'); res.set('Content-Disposition', 'attachment; filename="ekrani.apk"'); res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, 'public', 'ekrani.apk')); });
app.use('/static', express.static(path.join(__dirname, 'public'), { maxAge: '7d', index: false }));
app.get('/tv/:id', (req, res) => res.sendFile(path.join(__dirname, 'public', 'tv.html')));
app.get('/tv', (req, res) => res.redirect('/tv/1'));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
// приложението за телевизора (Android TV) — сглобява се в GitHub Actions
const APK_URL = process.env.APK_URL || 'https://github.com/dimoandonov-dotcom/Bonove/releases/latest/download/ekrani-tv.apk';
app.get(['/app.apk', '/apk', '/app', '/a'], (req, res) => res.redirect(302, APK_URL));
// последна версия на приложението за телевизора (за самообновяването му)
let appVer = { at: 0, version: 0 };
app.get('/api/app', async (req, res) => {
  if (Date.now() - appVer.at > 10 * 60e3) {
    try {
      const r = await fetch('https://api.github.com/repos/dimoandonov-dotcom/Bonove/releases/latest', { headers: { 'User-Agent': 'ekrani', Accept: 'application/vnd.github+json' } });
      const j = await r.json();
      const n = parseInt(String(j.tag_name || '').replace(/\D+/g, ''), 10);
      if (n) appVer = { at: Date.now(), version: n };
    } catch (e) {}
  }
  res.set('Cache-Control', 'no-store');
  res.json({ version: appVer.version, url: '/apk' });
});
app.get('/health', (req, res) => res.json({ ok: true }));

app.listen(PORT, () => console.log(`Екрани слуша на ${PORT}. Данни: ${DATA_DIR}${APP_PASSWORD ? '' : ' — ВНИМАНИЕ: няма APP_PASSWORD, админът е отворен'}`));
