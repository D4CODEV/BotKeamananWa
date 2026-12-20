// ============================================================
// BOT KEAMANAN WHATSAPP - index.js (REVISI FINAL v17)
// - /saudio: WebP animasi FPS 6 + Ogg Opus (full max 35 dtk)
// - /ai    : Groq + suara Fish Audio (native sound sticker)
// - /sound : teks -> stiker suara Fish Audio
// - /brat  : putih hitam auto-scale
// - Pairing code, async ffmpeg anti-408
// ============================================================

const makeWASocket = require('@whiskeysockets/baileys').default;
const {
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
} = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const sharp = require('sharp');
const { createCanvas, GlobalFonts } = require('@napi-rs/canvas');
const { Sticker, StickerTypes } = require('wa-sticker-formatter');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');
const express = require('express');
const yts = require('yt-search');

// ============================================================
// KONFIGURASI
// ============================================================

const BOT_NUMBER = '6285787967749';
const DEVELOPER_NUMBER = '6285119993513';

const GROQ_API_KEY = process.env.GROQ_API_KEY;
const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';

const GROQ_MODELS = [
  'openai/gpt-oss-120b',
  'llama-3.1-8b-instant',
  'llama3-8b-8192',
];

const FISH_API_KEY = process.env.FISH_API_KEY;
const FISH_VOICE_ID = '2d80635fca9e4be2ad8a1909a0e07fed';

const AUTH_DIR = path.join(__dirname, 'auth');
const RENDER_PORT = process.env.PORT || 10000;

// Express server buat Render + halaman pairing
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

let globalSock = null;
let pendingPairCode = null;
let pendingPairNumber = null;

app.get('/', (req, res) => {
  res.send(`
    <html><body style="font-family:sans-serif;padding:20px;background:#111;color:#fff">
      <h2>Bot Alya - Render</h2>
      <p>Status: <b>${globalSock && globalSock.user ? 'Terhubung' : 'Belum login'}</b></p>
      <p>Nomor bot: ${globalSock && globalSock.user ? globalSock.user.id : '-'}</p>
      <hr>
      <h3>Pairing Code (kalau belum login)</h3>
      <form method="POST" action="/pair">
        <input name="number" placeholder="6285787967749" style="padding:8px;width:200px" />
        <button type="submit" style="padding:8px 16px">Minta Pairing Code</button>
      </form>
      ${pendingPairCode ? `<h2 style="color:#0f0">PAIRING CODE: ${pendingPairCode}</h2>` : ''}
      <p style="color:#888;font-size:12px">Buka WhatsApp -> Perangkat Tertaut -> Tautkan dengan nomor telepon -> masukin 8 digit di atas.</p>
    </body></html>
  `);
});

app.post('/pair', async (req, res) => {
  const number = (req.body.number || '').replace(/[^0-9]/g, '');
  if (!globalSock) return res.status(400).send('Socket belum siap, tunggu beberapa detik lalu refresh.');
  try {
    pendingPairNumber = number;
    pendingPairCode = await globalSock.requestPairingCode(number);
    res.redirect('/');
  } catch (e) {
    res.status(500).send('Gagal minta pairing code: ' + e.message);
  }
});

app.listen(RENDER_PORT, () => {
  console.log('🌐 Web server jalan di port', RENDER_PORT);
});

// Daftarin font ke canvas biar emoji & CJK muncul
try {
  const fontDir = path.join(__dirname, 'fonts');
  if (fs.existsSync(fontDir)) {
    for (const f of fs.readdirSync(fontDir)) {
      if (f.endsWith('.ttf') || f.endsWith('.otf')) {
        GlobalFonts.registerFromPath(path.join(fontDir, f));
      }
    }
  }
  // fallback font sistem Android
  const sysFonts = [
    '/system/fonts/Roboto-Regular.ttf',
    '/system/fonts/Roboto-Bold.ttf',
    '/system/fonts/NotoColorEmoji.ttf',
  ];
  for (const f of sysFonts) {
    if (fs.existsSync(f)) GlobalFonts.registerFromPath(f);
  }
} catch (e) {
  console.error('Font register err:', e.message);
}
let sockReady = false;

// ============================================================
// HELPER: ASYNC FFMPEG
// ============================================================

function runFFmpegAsync(args, timeoutMs = 90000) {
  return new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let done = false;

    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        try { ff.kill('SIGKILL'); } catch {}
        reject(new Error('ffmpeg timeout'));
      }
    }, timeoutMs);

    ff.stderr.on('data', (d) => {
      stderr += d.toString();
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });

    ff.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exit ${code}: ${stderr.slice(-300)}`));
    });

    ff.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

// ============================================================
// HELPER: WAIT & SAFE SEND
// ============================================================

async function waitForReady(timeoutMs = 30000) {
  const start = Date.now();
  while (!sockReady && Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 500));
  }
  return sockReady;
}

async function safeSendMessage(sock, jid, content, options = {}) {
  try {
    const ready = await waitForReady(20000);
    if (!ready || !sock || !sock.user) return null;
    return await sock.sendMessage(jid, content, options);
  } catch (e) {
    console.error('⚠️ safeSendMessage err:', e.message);
    return null;
  }
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// ============================================================
// MENU
// ============================================================

const MENU_TEXT = `Semua menu bot keamanan:
-/Sticker (replay foto atau video nanti akan dibuat menjadi stiker
-/Brat (tulis sesuatu disini nanti akan menjadi stiker teks yang ber latar putih
-/.bratv (replay video, dibuat jadi stiker Brat video gaya TikTok)
-/saudio (replay video nanti akan dibuat menjadi stiker dengan ukuran 1:1 dengan ada sound yang ada di dalam video)
-/Ai (tulis disini pertanyaan dari kamu apa saja dan nanti akan dijawab oleh ai + suara Fish Audio)
-/sound (tulis teks, nanti jadi stiker suara pakai Fish Audio)
-/music (tulis judul lagu - artis, nanti muncul kartu Spotify + audio lagunya dari YouTube)

KHUSUS DEVELOPER 
-/Restart bot
-/Lockchat
-/unlockchat
-/infobot
--------------`;

// ============================================================
// UTILITAS
// ============================================================

const lidToPn = new Map();

async function resolvePn(sock, jid) {
  if (!jid) return null;
  if (jid.endsWith('@s.whatsapp.net')) return jid.split('@')[0].split(':')[0];
  if (jid.endsWith('@lid')) {
    if (lidToPn.has(jid)) return lidToPn.get(jid);
    try {
      const pn =
        (await sock.signalRepository?.lidMapping?.getPNForLID?.(jid)) ||
        (await sock.signalRepository?.lidMapping?.getPNForLID?.(jid.split(':')[0] + '@lid'));
      if (pn) {
        const num = pn.split('@')[0].split(':')[0];
        lidToPn.set(jid, num);
        return num;
      }
    } catch {}
    return null;
  }
  return null;
}

async function isDeveloper(sock, senderJid) {
  const num = await resolvePn(sock, senderJid);
  return num === DEVELOPER_NUMBER;
}

async function isBotAdmin(sock, groupJid) {
  try {
    const metadata = await sock.groupMetadata(groupJid);
    const botId = sock.user.id;
    const botPn = botId.split(':')[0].split('@')[0];
    const p = metadata.participants.find((x) => {
      const xNum = x.id.split(':')[0].split('@')[0];
      return x.id === botId || xNum === botPn;
    });
    if (!p) return false;
    return p.admin === 'admin' || p.admin === 'superadmin';
  } catch (e) {
    console.error('isBotAdmin err:', e.message);
    return false;
  }
}

function getQuoted(msg) {
  const ctx =
    msg.message?.extendedTextMessage?.contextInfo ||
    msg.message?.imageMessage?.contextInfo ||
    msg.message?.videoMessage?.contextInfo;
  if (!ctx || !ctx.quotedMessage) return null;
  return {
    message: ctx.quotedMessage,
    key: {
      remoteJid: msg.key.remoteJid,
      fromMe: false,
      id: ctx.stanzaId,
      participant: ctx.participant,
    },
  };
}

// ============================================================
// STIKER BIASA 1:1
// ============================================================

async function imageToSquareSticker(buffer) {
  const square = await sharp(buffer)
    .resize(512, 512, { fit: 'cover', position: 'centre' })
    .webp({ quality: 80 })
    .toBuffer();

  const sticker = new Sticker(square, {
    pack: 'Bot Keamanan',
    author: 'Developer',
    type: StickerTypes.FULL,
    quality: 80,
  });
  return await sticker.toBuffer();
}

async function videoToSquareSticker(buffer) {
  const tmpIn = path.join(__dirname, 'sticker_in.mp4');
  const tmpOut = path.join(__dirname, 'sticker_out.mp4');
  fs.writeFileSync(tmpIn, buffer);

  try {
    const vf = 'scale=512:512:force_original_aspect_ratio=increase,crop=512:512,fps=8';
    await runFFmpegAsync(['-y', '-i', tmpIn, '-t', '35', '-vf', vf, '-an', tmpOut]);
    const outBuf = fs.readFileSync(tmpOut);

    const sticker = new Sticker(outBuf, {
      pack: 'Bot Keamanan',
      author: 'Developer',
      type: StickerTypes.CROPPED,
      quality: 60,
      fps: 8,
    });
    return await sticker.toBuffer();
  } finally {
    if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn);
    if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
  }
}

// ============================================================
// BRAT PUTIH HITAM AUTO-SCALE
// ============================================================

function wrapText(text, maxCharsPerLine) {
  const words = text.split(/\s+/);
  const lines = [];
  let current = '';
  for (const w of words) {
    if (!current) current = w;
    else if ((current + ' ' + w).length <= maxCharsPerLine) current += ' ' + w;
    else {
      lines.push(current);
      current = w;
    }
  }
  if (current) lines.push(current);
  return lines;
}

function wrapCanvasText(ctx, text, maxWidth) {
  const words = text.split(/\s+/);
  const lines = [];
  let cur = '';
  for (const w of words) {
    const test = cur ? cur + ' ' + w : w;
    if (ctx.measureText(test).width <= maxWidth) {
      cur = test;
    } else {
      if (cur) lines.push(cur);
      cur = w;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

async function makeBratSticker(text) {
  const clean = text.trim().toLowerCase();
  if (!clean) throw new Error('Teks kosong');

  const canvas = createCanvas(512, 512);
  const ctx = canvas.getContext('2d');

  // Latar putih
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 512, 512);

  // Cari font size pas
  let fontSize = 90;
  let lines;
  while (true) {
    ctx.font = `900 ${fontSize}px "Noto Sans CJK SC", "Noto Color Emoji", Roboto, sans-serif`;
    lines = wrapCanvasText(ctx, clean, 432);
    const totalH = lines.length * fontSize * 1.05;
    if (totalH <= 380 || fontSize <= 28) break;
    fontSize -= 6;
  }

  const lineHeight = fontSize * 1.05;
  const totalH = lines.length * lineHeight;
  let y = 256 - totalH / 2 + fontSize * 0.85;

  // Garis atas & bawah ala Brat
  ctx.fillStyle = '#000000';
  ctx.fillRect(40, 28, 432, 4);
  ctx.fillRect(40, 480, 432, 4);

  // Teks
  ctx.fillStyle = '#000000';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  for (const line of lines) {
    ctx.fillText(line, 256, y);
    y += lineHeight;
  }

  const pngBuf = canvas.toBuffer('image/png');
  const webp = await sharp(pngBuf).resize(512, 512, { fit: 'cover' }).webp({ quality: 90 }).toBuffer();

  const sticker = new Sticker(webp, {
    pack: 'Bot Keamanan',
    author: 'Developer',
    type: StickerTypes.FULL,
  });
  return await sticker.toBuffer();
}

// ============================================================
// STIKER AUDIO NATIVE ANIMASI (FPS 6, RINGAN, FULL MAX 35 DTK)
// ============================================================

async function prepareNativeSoundSticker(videoBuffer) {
  const tmpIn = path.join(__dirname, 'saudio_in.mp4');
  const tmpWebp = path.join(__dirname, 'saudio_anim.webp');
  const tmpOgg = path.join(__dirname, 'saudio_sound.ogg');

  fs.writeFileSync(tmpIn, videoBuffer);

  // Paksa 1:1 256x256, fps 3, max 35 dtk -> ringan & cepet
  const vf = 'scale=256:256:force_original_aspect_ratio=increase,crop=256:256,fps=3';

  try {
    console.log('⏳ /saudio: encode WebP animasi (256x256, fps 3)...');
    await runFFmpegAsync([
      '-y', '-i', tmpIn,
      '-t', '35',
      '-vf', vf,
      '-vcodec', 'libwebp_anim',
      '-lossless', '0',
      '-compression_level', '6',
      '-q:v', '15',
      '-loop', '0',
      '-an',
      tmpWebp
    ], 90000);

    console.log('⏳ /saudio: encode audio Ogg Opus 24k mono...');
    await runFFmpegAsync([
      '-y', '-i', tmpIn,
      '-t', '35',
      '-vn',
      '-c:a', 'libopus',
      '-ac', '1', '-ar', '48000', '-b:a', '24k',
      tmpOgg
    ], 60000);

    const wSize = fs.statSync(tmpWebp).size;
    const oSize = fs.statSync(tmpOgg).size;
    console.log('📦 WebP:', (wSize/1024).toFixed(0), 'KB | Ogg:', (oSize/1024).toFixed(0), 'KB');

    if (wSize > 1024*1024 || oSize > 1024*1024) {
      console.log('⚠️ File > 1MB, tetap coba kirim...');
    }

    return {
      webpBuf: fs.readFileSync(tmpWebp),
      oggBuf: fs.readFileSync(tmpOgg),
    };
  } finally {
    for (const f of [tmpIn, tmpWebp, tmpOgg]) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
  }
}

// ============================================================
// FISH AUDIO TTS
// ============================================================

async function fishTTS(text) {
  const res = await fetch('https://api.fish.audio/v1/tts', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${FISH_API_KEY}`,
      'Content-Type': 'application/json',
      model: 's3-pro-free',
    },
    body: JSON.stringify({
      text: text,
      reference_id: FISH_VOICE_ID,
      format: 'opus',
      opus_bitrate: 48000,
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Fish Audio ${res.status}: ${err}`);
  }

  const audioBuf = Buffer.from(await res.arrayBuffer());

  const tmpIn = path.join(__dirname, 'fish_in.opus');
  const tmpOut = path.join(__dirname, 'fish_out.ogg');
  fs.writeFileSync(tmpIn, audioBuf);

  try {
    await runFFmpegAsync([
      '-y', '-i', tmpIn,
      '-t', '30',
      '-c:a', 'libopus',
      '-ac', '1', '-ar', '48000', '-b:a', '48k',
      tmpOut
    ]);
    return fs.readFileSync(tmpOut);
  } finally {
    if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn);
    if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
  }
}

// ============================================================
// TEKS JADI STIKER WEBP (BUAT DITEMENI SUARA)
// ============================================================

async function makeTextSticker(text) {
  const clean = text.trim();
  if (!clean) throw new Error('Teks kosong');

  const canvas = createCanvas(512, 512);
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 512, 512);

  let fontSize = 56;
  let lines;
  while (true) {
    ctx.font = `700 ${fontSize}px "Noto Sans CJK SC", "Noto Color Emoji", Roboto, sans-serif`;
    lines = wrapCanvasText(ctx, clean, 440);
    const totalH = lines.length * fontSize * 1.2;
    if (totalH <= 440 || fontSize <= 20) break;
    fontSize -= 4;
  }

  const lineHeight = fontSize * 1.2;
  const totalH = lines.length * lineHeight;
  let y = 256 - totalH / 2 + fontSize * 0.85;

  ctx.fillStyle = '#000000';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  for (const line of lines) {
    ctx.fillText(line, 256, y);
    y += lineHeight;
  }

  const pngBuf = canvas.toBuffer('image/png');
  const webp = await sharp(pngBuf).resize(512, 512, { fit: 'cover' }).webp({ quality: 90 }).toBuffer();

  const sticker = new Sticker(webp, {
    pack: 'Bot Keamanan',
    author: 'Developer',
    type: StickerTypes.FULL,
  });
  return await sticker.toBuffer();
}

// ============================================================
// AI (GROQ)
// ============================================================

async function downloadLaguYt(youtubeUrl) {
  const tmpOut = path.join(__dirname, 'music_' + Date.now() + '.ogg');
  const tmpRaw = path.join(__dirname, 'music_raw_' + Date.now() + '.m4a');

  // Download audio terbaik, konversi ke Ogg Opus mono 48kHz, max 10 menit
  await new Promise((resolve, reject) => {
    const args = [
      '-x', '--audio-format', 'opus',
      '--audio-quality', '5',
      '--postprocessor-args', '-ac 1 -ar 48000',
      '-o', tmpRaw,
      '--no-playlist',
      '--quiet', '--no-warnings',
      youtubeUrl
    ];
    const yt = spawn('yt-dlp', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    yt.stderr.on('data', d => { err += d.toString(); });
    yt.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error('yt-dlp gagal: ' + err.slice(-300)));
    });
    yt.on('error', reject);
  });

  // yt-dlp -x outputnya nama file .opus/.ogg sesuai --audio-format
  // cari file hasil download
  let downloaded = tmpRaw;
  const base = tmpRaw.replace(/\.m4a$/, '');
  const candidates = [
    base + '.opus', base + '.ogg', base + '.m4a', base + '.webm', tmpRaw
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) { downloaded = c; break; }
  }

  if (!fs.existsSync(downloaded)) throw new Error('File audio hasil yt-dlp tidak ditemukan');

  // Convert final ke ogg opus mono 48kHz, max 600 detik
  await runFFmpegAsync([
    '-y', '-i', downloaded,
    '-t', '600',
    '-vn',
    '-c:a', 'libopus',
    '-ac', '1', '-ar', '48000', '-b:a', '48k',
    tmpOut
  ], 180000);

  const buf = fs.readFileSync(tmpOut);
  try { fs.unlinkSync(tmpOut); } catch {}
  try { if (fs.existsSync(downloaded)) fs.unlinkSync(downloaded); } catch {}
  try { if (fs.existsSync(tmpRaw)) fs.unlinkSync(tmpRaw); } catch {}

  return buf;
}

function formatDuration(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m + ':' + String(s).padStart(2, '0');
}

async function makeMusicCard({ title, author, duration, thumbnailUrl }) {
  const W = 1080, H = 1080;
  const canvas = createCanvas(W, H);
  const ctx = canvas.getContext('2d');

  // Background gelap ala Spotify
  const grad = ctx.createLinearGradient(0, 0, 0, H);
  grad.addColorStop(0, '#1DB954');
  grad.addColorStop(0.35, '#121212');
  grad.addColorStop(1, '#000000');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, H);

  // Gambar cover YouTube bulat di tengah atas
  const coverSize = 620;
  const cx = (W - coverSize) / 2;
  const cy = 90;
  if (thumbnailUrl) {
    try {
      const img = await loadImage(thumbnailUrl);
      ctx.save();
      ctx.beginPath();
      ctx.arc(W / 2, cy + coverSize / 2, coverSize / 2, 0, Math.PI * 2);
      ctx.closePath();
      ctx.clip();
      ctx.drawImage(img, cx, cy, coverSize, coverSize);
      ctx.restore();
    } catch (e) {
      console.log('loadImage err:', e.message);
    }
  }

  // Judul lagu
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'left';
  ctx.font = 'bold 56px "Noto Sans CJK SC", Roboto, sans-serif';
  const maxTitleW = W - 140;
  let t = title || 'Unknown';
  while (ctx.measureText(t).width > maxTitleW && t.length > 3) {
    t = t.slice(0, -1);
  }
  if (t !== title) t = t.slice(0, -1) + '…';
  ctx.fillText(t, 70, cy + coverSize + 90);

  // Artis
  ctx.fillStyle = '#b3b3b3';
  ctx.font = '400 42px "Noto Sans CJK SC", Roboto, sans-serif';
  ctx.fillText((author || 'Unknown Artist').slice(0, 40), 70, cy + coverSize + 150);

  // Progress bar Spotify
  const barY = cy + coverSize + 240;
  ctx.fillStyle = '#404040';
  ctx.fillRect(70, barY, W - 140, 10);
  ctx.fillStyle = '#1DB954';
  ctx.fillRect(70, barY, (W - 140) * 0.35, 10);
  ctx.beginPath();
  ctx.arc(70 + (W - 140) * 0.35, barY + 5, 16, 0, Math.PI * 2);
  ctx.fillStyle = '#ffffff';
  ctx.fill();

  // Durasi kiri kanan
  ctx.fillStyle = '#b3b3b3';
  ctx.font = '400 32px Roboto, sans-serif';
  ctx.fillText('0:00', 70, barY + 60);
  ctx.textAlign = 'right';
  ctx.fillText(formatDuration(duration), W - 70, barY + 60);

  // Label kecil "Spotify-like • WA Music Bot"
  ctx.textAlign = 'left';
  ctx.fillStyle = '#1DB954';
  ctx.font = 'bold 28px Roboto, sans-serif';
  ctx.fillText('♫ Bot Alya Music', 70, 70);

  const png = canvas.toBuffer('image/png');
  const webp = await sharp(png).webp({ quality: 90 }).toBuffer();
  return webp;
}

async function callAI(question) {
  let lastErr = null;
  for (const model of GROQ_MODELS) {
    try {
      const res = await fetch(GROQ_API_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${GROQ_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: model,
          messages: [
            { role: 'system', content: 'Kamu asisten AI. SELALU jawab langsung pertanyaan user secara spesifik, jelas, ringkas. Jangan hanya menyapa.' },
            { role: 'user', content: question },
          ],
          temperature: 0.5,
          max_tokens: 512,
        }),
      });
      if (!res.ok) {
        lastErr = new Error(`Model ${model} gagal (${res.status})`);
        console.log('AI model gagal, coba berikutnya:', model);
        continue;
      }
      const data = await res.json();
      const answer = data.choices?.[0]?.message?.content;
      if (answer) {
        console.log('AI sukses pakai model:', model);
        return answer.trim();
      }
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('Semua model AI gagal dihubungi.');
}

// ============================================================
// PAIRING
// ============================================================

function askNumber() {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    rl.question('Masukkan nomor bot (format 628xxxxxxxxxx): ', (ans) => {
      rl.close();
      resolve(ans.replace(/[^0-9]/g, ''));
    });
  });
}

// ============================================================
// START BOT
// ============================================================

let pairingRequested = false;

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  const sock = makeWASocket({
    auth: state,
    printQRInTerminal: false,
    browser: ['Bot Keamanan', 'Chrome', '1.0.0'],
    keepAliveIntervalMs: 60000,
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
    retryRequestDelayMs: 5000,
    markOnlineOnConnect: true,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => true,
  });
  globalSock = sock;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr && !pairingRequested) {
      pairingRequested = true;
      console.log('📱 QR muncul. Buka halaman web /pair buat minta pairing code.');
    }

        if (connection === 'close') {
      sockReady = false;
      const code =
        lastDisconnect?.error instanceof Boom
          ? lastDisconnect.error.output.statusCode
          : 0;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      console.log('Koneksi close. Reconnect:', shouldReconnect, 'code:', code);
      if (shouldReconnect) {
        pairingRequested = false;
        setTimeout(() => startBot(), 2000);
      }
    } else if (connection === 'open') {
      sockReady = true;
      console.log('✅ Bot terhubung!');
      pairingRequested = false;
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (msg.key.fromMe) continue;

      const chatJid = msg.key.remoteJid;
      const isGroup = chatJid.endsWith('@g.us');
      const senderJid = isGroup ? msg.key.participant : chatJid;

      const text =
        msg.message?.conversation ||
        msg.message?.extendedTextMessage?.text ||
        '';
      const trimmed = text.trim();
      const lower = trimmed.toLowerCase();

      console.log('PESAN MASUK:', trimmed);

      if (lower === '/menu') {
        await safeSendMessage(sock, chatJid, { text: MENU_TEXT }, { quoted: msg });
        continue;
      }

      if (lower === '/sticker') {
        const quoted = getQuoted(msg);
        if (!quoted || (!quoted.message.imageMessage && !quoted.message.videoMessage)) {
          await safeSendMessage(sock, chatJid, { text: 'Balas gambar/video dengan /sticker' }, { quoted: msg });
          continue;
        }
        try {
          const buf = await downloadMediaMessage(quoted, 'buffer', {});
          if (quoted.message.imageMessage) {
            const st = await imageToSquareSticker(buf);
            await safeSendMessage(sock, chatJid, { sticker: st }, { quoted: msg });
          } else {
            const st = await videoToSquareSticker(buf);
            await safeSendMessage(sock, chatJid, { sticker: st }, { quoted: msg });
          }
        } catch (e) {
          await safeSendMessage(sock, chatJid, { text: 'Gagal buat stiker: ' + e.message }, { quoted: msg });
        }
        continue;
      }

      if (lower.startsWith('/brat ') || lower.startsWith('.brat ')) {
        const t = trimmed.replace(/^[./]brat\s+/i, '').trim();
        if (!t) {
          await safeSendMessage(sock, chatJid, { text: 'Tulis: /brat teks kamu' }, { quoted: msg });
          continue;
        }
        try {
          const st = await makeBratSticker(t);
          await safeSendMessage(sock, chatJid, { sticker: st }, { quoted: msg });
        } catch (e) {
          await safeSendMessage(sock, chatJid, { text: 'Gagal buat brat: ' + e.message }, { quoted: msg });
        }
        continue;
      }

      if (lower === '/.bratv' || lower === '/bratv') {
        const quoted = getQuoted(msg);
        if (!quoted || !quoted.message.videoMessage) {
          await safeSendMessage(sock, chatJid, { text: 'Balas video dengan /.bratv' }, { quoted: msg });
          continue;
        }
        try {
          await safeSendMessage(sock, chatJid, { text: '🎬 Proses Brat Video...' }, { quoted: msg });
          const stream = await downloadMediaMessage(quoted, 'stream', {}, {
            reuploadRequest: sock.updateMediaMessage,
            logger: sock.logger,
          });
          const chunks = [];
          for await (const ch of stream) chunks.push(ch);
          const videoBuffer = Buffer.concat(chunks);

          const tmpIn = path.join(__dirname, 'bratv_in.mp4');
          const tmpOut = path.join(__dirname, 'bratv_out.webp');
          fs.writeFileSync(tmpIn, videoBuffer);

          const vf = 'scale=512:512:force_original_aspect_ratio=increase,crop=512:512,fps=6';
          await runFFmpegAsync([
            '-y', '-i', tmpIn, '-t', '35', '-vf', vf,
            '-vcodec', 'libwebp_anim', '-lossless', '0',
            '-compression_level', '6', '-q:v', '20',
            '-loop', '0', '-an', tmpOut
          ], 90000);

          const outBuf = fs.readFileSync(tmpOut);
          if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn);
          if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);

          const sticker = new Sticker(outBuf, {
            pack: 'Bot Keamanan',
            author: 'Developer',
            type: StickerTypes.CROPPED,
            quality: 60,
            fps: 6,
          });
          const stBuf = await sticker.toBuffer();
          await safeSendMessage(sock, chatJid, { sticker: stBuf }, { quoted: msg });
          console.log('✅ /.bratv terkirim');
        } catch (e) {
          console.error('bratv err:', e.message);
          await safeSendMessage(sock, chatJid, { text: 'Gagal bratv: ' + e.message }, { quoted: msg });
        }
        continue;
      }

      if (lower.startsWith('/music ')) {
        const query = trimmed.slice(7).trim();
        if (!query) {
          await safeSendMessage(sock, chatJid, { text: 'Tulis: /music judul lagu - artis' }, { quoted: msg });
          continue;
        }
        try {
          await safeSendMessage(sock, chatJid, { text: '🎵 Mencari lagu...' }, { quoted: msg });

          const r = await yts(query);
          const video = r.videos && r.videos[0];
          if (!video) throw new Error('Lagu tidak ditemukan');

          console.log('🎵 /music cari:', video.title, '|', video.url);

          await safeSendMessage(sock, chatJid, { text: '⏳ Mengunduh & membuat kartu Spotify...' }, { quoted: msg });

          // Download audio
          const audioBuf = await downloadLaguYt(video.url);

          // Bikin kartu Spotify
          const cardWebp = await makeMusicCard({
            title: video.title,
            author: video.author?.name || 'Unknown Artist',
            duration: video.seconds || 0,
            thumbnailUrl: video.thumbnail
          });

          await safeSendMessage(sock, chatJid, { text: '⏳ Mengirim...' }, { quoted: msg });

          // Kirim kartu gambar
          await safeSendMessage(sock, chatJid, { image: cardWebp, mimetype: 'image/webp' }, { quoted: msg });

          // Kirim audio
          await safeSendMessage(sock, chatJid, {
            audio: audioBuf,
            mimetype: 'audio/ogg; codecs=opus',
            ptt: false
          });

          console.log('✅ /music terkirim');
        } catch (e) {
          console.error('music err:', e.message);
          await safeSendMessage(sock, chatJid, { text: 'Gagal /music: ' + e.message }, { quoted: msg });
        }
        continue;
      }

      if (lower === '/saudio') {
        const quoted = getQuoted(msg);
        if (!quoted || !quoted.message.videoMessage) {
          await safeSendMessage(sock, chatJid, { text: 'Balas video dengan /saudio' }, { quoted: msg });
          continue;
        }

        try {
          await safeSendMessage(sock, chatJid, { text: '🎬 Proses stiker audio 1:1 FULL...' }, { quoted: msg });

          console.log('⏳ /saudio: download video (stream mode)...');
          const stream = await downloadMediaMessage(quoted, 'stream', {}, {
            reuploadRequest: sock.updateMediaMessage,
            logger: sock.logger,
          });
          const chunks = [];
          for await (const chunk of stream) chunks.push(chunk);
          const videoBuffer = Buffer.concat(chunks);

          if (!videoBuffer || videoBuffer.length === 0) {
            throw new Error('Video kosong / gagal download');
          }

          console.log('⏳ /saudio: render WebP animasi fps 6 + Ogg Opus...');
          const { webpBuf, oggBuf } = await prepareNativeSoundSticker(videoBuffer);

          await delay(1500);

          console.log('⏳ /saudio: kirim stiker audio native animasi...');
          await safeSendMessage(sock, chatJid, {
            sticker: webpBuf,
            sound: oggBuf,
          }, { quoted: msg });

          console.log('✅ /saudio full animasi terkirim');
        } catch (e) {
          console.error('saudio err:', e.message);
          await safeSendMessage(sock, chatJid, { text: 'Gagal buat stiker audio: ' + e.message }, { quoted: msg });
        }
        continue;
      }

      if (lower.startsWith('/ai ')) {
        const q = trimmed.slice(4).trim();
        if (!q) {
          await safeSendMessage(sock, chatJid, { text: 'Tulis: /ai pertanyaan' }, { quoted: msg });
          continue;
        }
        try {
          const ans = await callAI(q);
          await safeSendMessage(sock, chatJid, { text: ans }, { quoted: msg });
          console.log('⏳ /ai: generate suara Fish Audio...');
          const oggBuf = await fishTTS(ans);
          const webpBuf = await makeTextSticker(ans);
          await safeSendMessage(sock, chatJid, { sticker: webpBuf, sound: oggBuf });
          console.log('✅ /ai suara terkirim');
        } catch (e) {
          console.error('ai err:', e.message);
          await safeSendMessage(sock, chatJid, { text: 'AI gagal: ' + e.message }, { quoted: msg });
        }
        continue;
      }

      if (lower.startsWith('/sound ')) {
        const t = trimmed.slice(7).trim();
        if (!t) {
          await safeSendMessage(sock, chatJid, { text: 'Tulis: /sound teks kamu' }, { quoted: msg });
          continue;
        }
        try {
          console.log('⏳ /sound: generate suara Fish Audio...');
          const oggBuf = await fishTTS(t);
          const webpBuf = await makeTextSticker(t);
          await safeSendMessage(sock, chatJid, { sticker: webpBuf, sound: oggBuf });
          console.log('✅ /sound terkirim');
        } catch (e) {
          console.error('sound err:', e.message);
          await safeSendMessage(sock, chatJid, { text: 'Gagal buat sound: ' + e.message }, { quoted: msg });
        }
        continue;
      }

      const dev = await isDeveloper(sock, senderJid);

      if (!dev) {
        if (['/restart', '/lockchat', '/unlockchat', '/infobot'].includes(lower)) {
          await safeSendMessage(sock, chatJid, { text: 'Perintah ini khusus developer.' }, { quoted: msg });
        }
        continue;
      }

      if (lower === '/restart') {
        await safeSendMessage(sock, chatJid, { text: 'Restart bot...' }, { quoted: msg });
        setTimeout(() => process.exit(0), 800);
        continue;
      }

      if (lower === '/lockchat') {
        if (!isGroup) {
          await safeSendMessage(sock, chatJid, { text: 'Hanya untuk grup.' }, { quoted: msg });
          continue;
        }
        const adm = await isBotAdmin(sock, chatJid);
        if (!adm) {
          await safeSendMessage(sock, chatJid, { text: 'Bot harus admin dulu.' }, { quoted: msg });
          continue;
        }
        try {
          await sock.groupSettingUpdate(chatJid, 'announcement');
          await safeSendMessage(sock, chatJid, { text: '🔒 Grup dikunci. Hanya admin bisa kirim.' }, { quoted: msg });
        } catch (e) {
          await safeSendMessage(sock, chatJid, { text: 'Gagal lock: ' + e.message }, { quoted: msg });
        }
        continue;
      }

      if (lower === '/unlockchat') {
        if (!isGroup) {
          await safeSendMessage(sock, chatJid, { text: 'Hanya untuk grup.' }, { quoted: msg });
          continue;
        }
        const adm = await isBotAdmin(sock, chatJid);
        if (!adm) {
          await safeSendMessage(sock, chatJid, { text: 'Bot harus admin dulu.' }, { quoted: msg });
          continue;
        }
        try {
          await sock.groupSettingUpdate(chatJid, 'not_announcement');
          await safeSendMessage(sock, chatJid, { text: '🔓 Grup dibuka. Semua bisa kirim.' }, { quoted: msg });
        } catch (e) {
          await safeSendMessage(sock, chatJid, { text: 'Gagal unlock: ' + e.message }, { quoted: msg });
        }
        continue;
      }

      if (lower === '/infobot') {
        const info = `Informasi Bot:
- Nomor Bot: ${BOT_NUMBER}
- Nomor Developer: ${DEVELOPER_NUMBER}
- Library: Baileys
- AI: Groq (Multi-fallback)
- TTS: Fish Audio (${FISH_VOICE_ID})
- Status: Aktif`;
        await safeSendMessage(sock, chatJid, { text: info }, { quoted: msg });
        continue;
      }
    }
  });
}

startBot().catch((e) => {
  console.error('Gagal start bot:', e);
  process.exit(1);
});

// ============================================================
// EOF
// ============================================================
