const net = require('net');
net.setDefaultAutoSelectFamilyAttemptTimeout(1000);
require('dotenv').config();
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
const { createCanvas, loadImage } = require('@napi-rs/canvas');
const { Sticker, StickerTypes } = require('wa-sticker-formatter');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');
const express = require('express');
const yts = require('yt-search');
const axios = require('axios');
const cheerio = require('cheerio');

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
const FISH_VOICE_ID = '2d80635fca9e4be2ad8a1909a0e07fed'; // Alya
const MASA_VOICE_ID = '180891530fd847a7914f59fb3e9396d1'; // Masachika

// State per-grup buat fitur keamanan
const groupSettings = new Map(); // groupJid -> { welcome: bool, antispam: bool }
function getGroupSettings(jid) {
  if (!groupSettings.has(jid)) {
    groupSettings.set(jid, { welcome: false, antispam: false });
  }
  return groupSettings.get(jid);
}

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

const MENU_TEXT = `╭─「 *BOT KEAMANAN WHATSAPP* 」
│
├─「 *MENU UMUM* 」
│ • /Sticker (replay foto/video jadi stiker 1:1)
│ • /Brat (teks jadi stiker Brat latar putih)
│ • /.bratv (replay video jadi stiker Brat video TikTok)
│ • /saudio (replay video / link YouTube -> stiker audio 1:1 max 35 dtk)
│ • /Ai (tanya AI, dijawab + suara Alya)
│ • /sound A <teks> (stiker suara Alya / Fish Audio)
│ • /sound M <teks> (stiker suara Masachika / Fish Audio)
│ • /music <judul - artis> (kartu Spotify + audio YouTube)
│ • /lyrics <judul - artis> (cari lirik lagu)
│ • /translate <teks> (translate otomatis + suara)
│ • /anime <judul> (cari info + poster anime)
│ • /cuaca <kota> (cek cuaca real-time)
│ • /pinterest <kata kunci> (cari gambar bebas di Pinterest, max 10)
│
├─「 *KHUSUS DEVELOPER* 」
│ • /Restart bot
│ • /Lockchat
│ • /unlockchat
│ • /welcome on/off (sambutan member baru)
│ • /antispam on/off (anti-link & anti-spam)
│ • /expired (cek masa aktif VPS bot)
│ • /infobot
│
╰───────────────`;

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
    const botId = sock.user.id; // 628xxx:11@s.whatsapp.net
    const botPn = botId.split(':')[0].split('@')[0];
    const botLidFull = sock.user.lid || ''; // 2169713479932:11@lid
    const botLidNum = botLidFull.split(':')[0].split('@')[0];

    const p = metadata.participants.find((x) => {
      const xId = x.id || '';
      const xLid = x.lid || '';
      const xNum = xId.split(':')[0].split('@')[0];
      const xLidNum = xLid.split(':')[0].split('@')[0];
      return (
        xId === botId ||
        xNum === botPn ||
        (botLidFull && xId === botLidFull) ||
        (botLidNum && xLidNum === botLidNum) ||
        (botLidNum && xNum === botLidNum)
      );
    });

    console.log('🔍 Bot PN:', botPn, '| LID:', botLidNum, '| Match:', p?.id, '| lid:', p?.lid, '| admin:', p?.admin);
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

async function fishTTS(text, voiceId = FISH_VOICE_ID) {
  const res = await fetch('https://api.fish.audio/v1/tts', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${FISH_API_KEY}`,
      'Content-Type': 'application/json',
      model: 's3-pro-free',
    },
    body: JSON.stringify({
      text: text,
      reference_id: voiceId,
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
  const stamp = Date.now();
  const tmpOut = path.join(__dirname, 'music_' + stamp + '.ogg');
  const tmpBase = path.join(__dirname, 'music_raw_' + stamp);

  // Download audio pakai yt-dlp + JS runtime node, output ke file .opus/.ogg
  await new Promise((resolve, reject) => {
    const args = [
      '--js-runtimes', 'node',
      '-f', 'bestaudio/bestaudio*', '-x', '--audio-format', 'opus', '--audio-quality', '5',
      '--audio-quality', '5',
      '--postprocessor-args', '-ac 1 -ar 48000',
      '-o', tmpBase + '.%(ext)s',
      '--no-playlist', '--js-runtimes', 'node',
      '--cookies', path.join(__dirname, 'cookies.txt'),
      '--extractor-args', 'youtube:player_client=mweb,tv,web_safari',
      '--quiet', '--no-warnings',
      youtubeUrl
    ];
    const yt = spawn('/usr/local/bin/yt-dlp', args, { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, PATH: '/usr/local/bin:/usr/bin:/bin:' + (process.env.PATH || '') } });
    let err = '';
    yt.stderr.on('data', d => { err += d.toString(); });
    yt.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error('yt-dlp gagal: ' + err.slice(-300)));
    });
    yt.on('error', reject);
  });

  // Cari file hasil download yang ekstensinya .opus/.ogg/.m4a/.webm
  const files = fs.readdirSync(__dirname)
    .filter(f => f.startsWith('music_raw_' + stamp))
    .map(f => path.join(__dirname, f));

  if (files.length === 0) throw new Error('File audio hasil yt-dlp tidak ditemukan');

  // Ambil file pertama yang ada
  const downloaded = files[0];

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

  // Bersihin file sementara
  try { fs.unlinkSync(tmpOut); } catch {}
  for (const f of files) {
    try { fs.unlinkSync(f); } catch {}
  }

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
  return png; // kirim PNG langsung biar WA pasti render
}

async function getLyrics(query) {
  const parts = query.split('-').map(s => s.trim());
  const artist = parts[1] || '';
  const title = parts[0] || query;

  // Coba lyrics.ovh dulu
  try {
    const url = `https://api.lyrics.ovh/v1/${encodeURIComponent(artist)}/${encodeURIComponent(title)}`;
    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json();
      if (data.lyrics) return data.lyrics.trim();
    }
  } catch {}

  // Fallback ke lyrist.vercel.app
  try {
    const url = `https://lyrist.vercel.app/api/${encodeURIComponent(title)}/${encodeURIComponent(artist || 'unknown')}`;
    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json();
      if (data.lyrics) return data.lyrics.trim();
    }
  } catch {}

  // Fallback ke API tekstowo (banyak lagu Indonesia)
  try {
    const url = `https://api.textyl.co/api/lyrics?q=${encodeURIComponent(query)}`;
    const res = await fetch(url);
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data) && data.length) {
        return data.map(line => line.lyrics || '').filter(Boolean).join('\n');
      }
    }
  } catch {}

  throw new Error('Lirik tidak ditemukan (coba format: /lyrics judul - artis)');
}

async function translateText(text) {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=id&dt=t&q=${encodeURIComponent(text)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error('Gagal translate');
  const data = await res.json();
  if (!data || !data[0]) throw new Error('Hasil translate kosong');
  return data[0].map(item => item[0]).join('').trim();
}

async function searchAnime(query) {
  try {
    const url = `https://api.jikan.moe/v4/anime?q=${encodeURIComponent(query)}&limit=1`;
    const res = await fetch(url);
    if (!res.ok) throw new Error('Jikan gagal');
    const data = await res.json();
    const a = data.data?.[0];
    if (a) {
      return {
        title: a.title,
        title_english: a.title_english,
        score: a.score,
        episodes: a.episodes,
        status: a.status,
        synopsis: a.synopsis,
        image: a.images?.jpg?.image_url || null
      };
    }
  } catch (e) {
    console.log('Jikan gagal, pakai Kitsu:', e.message);
  }

  const kUrl = `https://kitsu.io/api/edge/anime?filter[text]=${encodeURIComponent(query)}&page[limit]=1`;
  const kRes = await fetch(kUrl, { headers: { 'Accept': 'application/vnd.api+json' } });
  if (!kRes.ok) throw new Error('Anime tidak ditemukan');
  const kData = await kRes.json();
  const k = kData.data?.[0];
  if (!k) throw new Error('Anime tidak ditemukan');
  const attr = k.attributes;
  return {
    title: attr.canonicalTitle,
    title_english: attr.titles?.en,
    score: attr.averageRating ? Math.round(parseFloat(attr.averageRating) * 10) / 10 : null,
    episodes: attr.episodeCount,
    status: attr.status,
    synopsis: attr.synopsis,
    image: attr.posterImage?.medium || attr.posterImage?.large || null
  };
}

async function getWeather(city) {
  // Geocoding Open-Meteo
  const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=id`;
  const geoRes = await fetch(geoUrl);
  const geoData = await geoRes.json();
  const loc = geoData.results?.[0];
  if (!loc) throw new Error('Kota tidak ditemukan');
  const wUrl = `https://api.open-meteo.com/v1/forecast?latitude=${loc.latitude}&longitude=${loc.longitude}&current_weather=true`;
  const wRes = await fetch(wUrl);
  const wData = await wRes.json();
  return { loc, weather: wData.current_weather };
}

async function downloadVideoFromYt(youtubeUrl, startSec = 0, maxSec = 35) {
  const stamp = Date.now();
  const tmpOut = path.join(__dirname, 'saudio_yt_' + stamp + '.mp4');

  // Download video+audio terbaik yang muat (max 480p biar cepat)
  await new Promise((resolve, reject) => {
    const args = [
      '--js-runtimes', 'node',
      '-f', 'bestvideo[height<=480]+bestaudio/best[height<=480]/bestaudio/best',
      '--merge-output-format', 'mp4',
      '-o', tmpOut,
      '--no-playlist', '--js-runtimes', 'node',
      '--cookies', path.join(__dirname, 'cookies.txt'),
      '--extractor-args', 'youtube:player_client=mweb,tv,web_safari',
      '--quiet', '--no-warnings',
      youtubeUrl
    ];
    const yt = spawn('/usr/local/bin/yt-dlp', args, { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, PATH: '/usr/local/bin:/usr/bin:/bin:' + (process.env.PATH || '') } });
    let err = '';
    yt.stderr.on('data', d => { err += d.toString(); });
    yt.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error('yt-dlp gagal: ' + err.slice(-300)));
    });
    yt.on('error', reject);
  });

  if (!fs.existsSync(tmpOut)) throw new Error('File video hasil yt-dlp tidak ditemukan');
  const buf = fs.readFileSync(tmpOut);
  try { fs.unlinkSync(tmpOut); } catch {}
  return buf;
}

async function prepareYtVideoToSoundSticker(videoBuffer, startSec = 0, maxSec = 35) {
  const tmpIn = path.join(__dirname, 'saudio_yt_in.mp4');
  const tmpWebp = path.join(__dirname, 'saudio_yt_anim.webp');
  const tmpOgg = path.join(__dirname, 'saudio_yt_sound.ogg');

  fs.writeFileSync(tmpIn, videoBuffer);
  const vf = 'scale=384:384:force_original_aspect_ratio=increase,crop=384:384,fps=5';

  try {
    await runFFmpegAsync([
      '-y', '-ss', String(startSec), '-i', tmpIn,
      '-t', String(maxSec),
      '-vf', vf,
      '-vcodec', 'libwebp_anim',
      '-lossless', '0',
      '-compression_level', '6',
      '-q:v', '20',
      '-loop', '0',
      '-an',
      tmpWebp
    ], 90000);

    await runFFmpegAsync([
      '-y', '-ss', String(startSec), '-i', tmpIn,
      '-t', String(maxSec),
      '-vn',
      '-c:a', 'libopus',
      '-ac', '1', '-ar', '48000', '-b:a', '32k',
      tmpOgg
    ], 60000);

    const webpBuf = fs.readFileSync(tmpWebp);
    const oggBuf = fs.readFileSync(tmpOgg);
    return { webpBuf, oggBuf };
  } finally {
    for (const f of [tmpIn, tmpWebp, tmpOgg]) {
      try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch {}
    }
  }
}

async function makeAudioStickerFromThumb(thumbUrl, oggBuf) {
  // Ambil thumbnail, resize 512x512 cover, jadi WebP
  const res = await fetch(thumbUrl);
  if (!res.ok) throw new Error('Gagal ambil thumbnail');
  const thumbBuf = Buffer.from(await res.arrayBuffer());

  const webp = await sharp(thumbBuf)
    .resize(512, 512, { fit: 'cover', position: 'centre' })
    .webp({ quality: 85 })
    .toBuffer();

  const sticker = new Sticker(webp, {
    pack: 'Bot Keamanan',
    author: 'Developer',
    type: StickerTypes.FULL,
  });

  return { webpBuf: await sticker.toBuffer(), oggBuf };
}

async function searchPinterest(query, limit = 10) {
  return new Promise((resolve, reject) => {
    const py = spawn('python3', [path.join(__dirname, 'pin_search.py'), query, String(limit)], {
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    let err = '';
    py.stdout.on('data', d => { out += d.toString(); });
    py.stderr.on('data', d => { err += d.toString(); });
    py.on('close', code => {
      if (code !== 0) return reject(new Error('pin_search.py gagal: ' + err.slice(-300)));
      try {
        const data = JSON.parse(out.trim());
        if (!data.ok) return reject(new Error(data.error || 'gagal search pinterest'));
        resolve(data.images || []);
      } catch (e) {
        reject(new Error('parse output gagal: ' + e.message));
      }
    });
    py.on('error', reject);
  });
}

async function getExpiredInfo() {
  let expiredStr = process.env.VPS_EXPIRED || null;

  // Kalau env gak ada, coba baca file .expired
  if (!expiredStr) {
    const f = path.join(__dirname, '.expired');
    if (fs.existsSync(f)) {
      expiredStr = fs.readFileSync(f, 'utf8').trim();
    }
  }

  const startStr = process.env.VPS_START || null;
  const now = new Date();

  if (!expiredStr) {
    return { ok: false, message: 'Tanggal expired belum diatur. Set env VPS_EXPIRED (YYYY-MM-DD) atau tulis di file .expired' };
  }

  const exp = new Date(expiredStr + 'T23:59:59');
  if (isNaN(exp.getTime())) {
    return { ok: false, message: 'Format tanggal salah. Gunakan YYYY-MM-DD' };
  }

  const diffMs = exp.getTime() - now.getTime();
  const diffDays = Math.ceil(diffMs / (1000 * 60 * 60 * 24));

  const uptimeSec = Math.floor(process.uptime());
  const upDays = Math.floor(uptimeSec / 86400);
  const upHours = Math.floor((uptimeSec % 86400) / 3600);
  const upMins = Math.floor((uptimeSec % 3600) / 60);

  let warning = '';
  if (diffDays <= 0) warning = '🚨 *VPS SUDAH EXPIRED / HARI INI!*';
  else if (diffDays <= 3) warning = '⚠️ *Segera perpanjang VPS (sisa < 3 hari)!*';
  else if (diffDays <= 7) warning = 'ℹ️ Sisa < 7 hari, siapin dana perpanjangan.';

  return {
    ok: true,
    expiredStr,
    diffDays,
    startStr,
    uptime: `${upDays}h ${upHours}j ${upMins}m`,
    warning
  };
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
      const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
      const nomor = await new Promise((res) => {
        rl.question('Masukkan nomor bot (628xxx): ', (ans) => {
          rl.close();
          res(ans.replace(/[^0-9]/g, ''));
        });
      });
      try {
        const code = await sock.requestPairingCode(nomor);
        console.log('\n========================================');
        console.log(' PAIRING CODE:', code);
        console.log('========================================\n');
      } catch (e) {
        console.error('Gagal minta pairing code:', e.message);
        pairingRequested = false;
      }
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

  sock.ev.on('group-participants.update', async (update) => {
    try {
      const { id, participants, action } = update;
      const gs = getGroupSettings(id);
      if (action === 'add' && gs.welcome) {
        for (const p of participants) {
          const pId = typeof p === 'string' ? p : (p.id || p.phoneNumber || '');
          const num = pId.split('@')[0];
          await safeSendMessage(sock, id, { text: `👋 Selamat datang @${num}! Semoga betah di grup.` });
        }
      }
    } catch (e) { console.error('welcome err:', e.message); }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (msg.key.fromMe) continue;

      const chatJid = msg.key.remoteJid;
      const isGroup = chatJid.endsWith('@g.us');
      const senderJid = isGroup ? msg.key.participant : chatJid;

      if (isGroup) {
        const gs = getGroupSettings(chatJid);
        if (gs.antispam) {
          const msgTxt = msg.message?.conversation || msg.message?.extendedTextMessage?.text || '';
          const hasLink = /(https?:\/\/|wa\.me|chat\.whatsapp\.com)/i.test(msgTxt);
          if (hasLink) {
            const adm = await isBotAdmin(sock, chatJid);
            if (adm) {
              try { await sock.sendMessage(chatJid, { delete: msg.key }); } catch {}
              await safeSendMessage(sock, chatJid, { text: '🚫 Link terdeteksi! Pesan dihapus.' }, { quoted: msg });
              continue;
            }
          }
        }
      }
      const rawText = msg.message?.conversation ||
        msg.message?.extendedTextMessage?.text ||
        msg.message?.imageMessage?.caption ||
        msg.message?.videoMessage?.caption ||
        '';
      const isBugMessage = /[\u0000-\u001F\u200B-\u200F\u202A-\u202E\u2060-\u206F]/.test(rawText) || rawText.length > 20000;
      if (isBugMessage) {
        console.log('🚨 Bug message terdeteksi dari', senderJid);
        if (isGroup) {
          const adm = await isBotAdmin(sock, chatJid);
          if (adm) {
            try { await sock.sendMessage(chatJid, { delete: msg.key }); } catch {}
          }
        }
        continue;
      }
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
          try {
            await safeSendMessage(sock, chatJid, { image: cardWebp, mimetype: 'image/png' }, { quoted: msg });
          } catch (e) {
            console.error('Kirim kartu gagal, coba dokumen:', e.message);
            await safeSendMessage(sock, chatJid, { document: cardWebp, mimetype: 'image/png', fileName: 'spotify_card.png' }, { quoted: msg });
          }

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

      if (lower.startsWith('/saudio')) {
        const afterCmd = trimmed.slice(7).trim();

        // ===== MODE 1: LINK YOUTUBE =====
        if (afterCmd && /(https?:\/\/|youtu\.be|youtube\.com)/i.test(afterCmd)) {
          const urlMatch = afterCmd.match(/(https?:\/\/[^\s]+|youtu\.be\/[^\s]+)/i);
          const ytUrl = urlMatch ? urlMatch[0] : afterCmd;
          const startMatch = afterCmd.match(/\s(\d+:\d+|\d+)\s*$/);
          let startSec = 0;
          if (startMatch) {
            const parts = startMatch[1].split(':').map(Number);
            startSec = parts.length === 2 ? parts[0] * 60 + parts[1] : parts[0];
          }

          try {
            await safeSendMessage(sock, chatJid, { text: '🎧 /saudio YT: mencari info lagu...' }, { quoted: msg });

            const idMatch = ytUrl.match(/(?:v=|shorts\/|youtu\.be\/)([A-Za-z0-9_-]{11})/);
            const videoId = idMatch ? idMatch[1] : ytUrl.split(/[=/&]/).pop();
            const thumbUrl = 'https://i.ytimg.com/vi/' + videoId + '/hqdefault.jpg';

            console.log('⏳ /saudio YT: download video max 35 dtk, mulai detik', startSec);
            const videoBuf = await downloadVideoFromYt(ytUrl, startSec, 35);

            console.log('⏳ /saudio YT: encode WebP animasi + Ogg Opus...');
            const { webpBuf, oggBuf } = await prepareYtVideoToSoundSticker(videoBuf, startSec, 35);

            await delay(1000);

            console.log('⏳ /saudio YT: kirim stiker audio native animasi...');
            await safeSendMessage(sock, chatJid, { sticker: webpBuf, sound: oggBuf }, { quoted: msg });
            console.log('✅ /saudio YT animasi terkirim');
          } catch (e) {
            console.error('saudio yt err:', e.message);
            await safeSendMessage(sock, chatJid, { text: 'Gagal /saudio YT: ' + e.message }, { quoted: msg });
          }
          continue;
        }

        // ===== MODE 2: REPLY VIDEO (FITUR LAMA) =====
        const quoted = getQuoted(msg);
        if (!quoted || !quoted.message.videoMessage) {
          await safeSendMessage(sock, chatJid, { text: 'Balas video dengan /saudio, atau kirim /saudio <link YouTube>' }, { quoted: msg });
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
          await safeSendMessage(sock, chatJid, { sticker: webpBuf, sound: oggBuf }, { quoted: msg });

          console.log('✅ /saudio full animasi terkirim');
        } catch (e) {
          console.error('saudio err:', e.message);
          await safeSendMessage(sock, chatJid, { text: 'Gagal buat stiker audio: ' + e.message }, { quoted: msg });
        }
        continue;
      }

      // ---------- /lyrics ----------
      if (lower.startsWith('/lyrics ')) {
        const q = trimmed.slice(8).trim();
        if (!q) { await safeSendMessage(sock, chatJid, { text: 'Tulis: /lyrics judul - artis' }, { quoted: msg }); continue; }
        try {
          const ly = await getLyrics(q);
          await safeSendMessage(sock, chatJid, { text: '🎤 Lirik:\n\n' + ly }, { quoted: msg });
        } catch (e) {
          await safeSendMessage(sock, chatJid, { text: 'Gagal cari lirik: ' + e.message }, { quoted: msg });
        }
        continue;
      }

      // ---------- /translate ----------
      if (lower.startsWith('/translate ')) {
        let t = trimmed.slice(11).trim();
        let voiceId = FISH_VOICE_ID;
        const first = t.charAt(0).toUpperCase();
        if ((first === 'A' || first === 'M') && t.charAt(1) === ' ') {
          voiceId = first === 'M' ? MASA_VOICE_ID : FISH_VOICE_ID;
          t = t.slice(2).trim();
        }
        if (!t) { await safeSendMessage(sock, chatJid, { text: 'Tulis: /translate teks' }, { quoted: msg }); continue; }
        try {
          const tr = await translateText(t);
          await safeSendMessage(sock, chatJid, { text: '🌐 Terjemahan:\n' + tr }, { quoted: msg });
          const oggBuf = await fishTTS(tr, voiceId);
          const webpBuf = await makeTextSticker(tr);
          await safeSendMessage(sock, chatJid, { sticker: webpBuf, sound: oggBuf });
        } catch (e) {
          await safeSendMessage(sock, chatJid, { text: 'Gagal translate: ' + e.message }, { quoted: msg });
        }
        continue;
      }

      // ---------- /anime ----------
      if (lower.startsWith('/anime ')) {
        const q = trimmed.slice(7).trim();
        if (!q) { await safeSendMessage(sock, chatJid, { text: 'Tulis: /anime judul' }, { quoted: msg }); continue; }
        try {
          const a = await searchAnime(q);
          const cap = `🎬 *${a.title}* (${a.title_english || '-'})\n⭐ Score: ${a.score || '-'}\n📺 Episodes: ${a.episodes || '-'}\n📅 Status: ${a.status}\n\n📝 ${(a.synopsis || '').slice(0, 400)}...`;
          if (a.image) {
            await safeSendMessage(sock, chatJid, { image: { url: a.image }, caption: cap }, { quoted: msg });
          } else {
            await safeSendMessage(sock, chatJid, { text: cap }, { quoted: msg });
          }
        } catch (e) {
          await safeSendMessage(sock, chatJid, { text: 'Gagal cari anime: ' + e.message }, { quoted: msg });
        }
        continue;
      }

      // ---------- /cuaca ----------
      if (lower.startsWith('/cuaca ')) {
        const q = trimmed.slice(7).trim();
        if (!q) { await safeSendMessage(sock, chatJid, { text: 'Tulis: /cuaca nama kota' }, { quoted: msg }); continue; }
        try {
          const { loc, weather } = await getWeather(q);
          const txt = `🌤️ Cuaca di ${loc.name}, ${loc.country}\n🌡️ Suhu: ${weather.temperature}°C\n💨 Angin: ${weather.windspeed} km/j\n🧭 Arah: ${weather.winddirection}°`;
          await safeSendMessage(sock, chatJid, { text: txt }, { quoted: msg });
        } catch (e) {
          await safeSendMessage(sock, chatJid, { text: 'Gagal cek cuaca: ' + e.message }, { quoted: msg });
        }
        continue;
      }

      // ---------- /welcome & /antispam (developer/admin) ----------
      if (lower === '/welcome on' || lower === '/welcome off') {
        if (!isGroup) { await safeSendMessage(sock, chatJid, { text: 'Hanya untuk grup.' }, { quoted: msg }); continue; }
        const dev = await isDeveloper(sock, senderJid);
        if (!dev) { await safeSendMessage(sock, chatJid, { text: 'Khusus developer.' }, { quoted: msg }); continue; }
        const gs = getGroupSettings(chatJid);
        gs.welcome = lower.endsWith('on');
        await safeSendMessage(sock, chatJid, { text: 'Welcome message: ' + (gs.welcome ? 'ON' : 'OFF') }, { quoted: msg });
        continue;
      }
      if (lower === '/antispam on' || lower === '/antispam off') {
        if (!isGroup) { await safeSendMessage(sock, chatJid, { text: 'Hanya untuk grup.' }, { quoted: msg }); continue; }
        const dev = await isDeveloper(sock, senderJid);
        if (!dev) { await safeSendMessage(sock, chatJid, { text: 'Khusus developer.' }, { quoted: msg }); continue; }
        const gs = getGroupSettings(chatJid);
        gs.antispam = lower.endsWith('on');
        await safeSendMessage(sock, chatJid, { text: 'Anti-spam: ' + (gs.antispam ? 'ON' : 'OFF') }, { quoted: msg });
        continue;
      }

      // ---------- /pinterest (search gambar bebas) ----------
      if (lower.startsWith('/pinterest ') || lower.startsWith('/pin ') || lower.startsWith('/ppanime ')) {
        let q;
        if (lower.startsWith('/pinterest ')) q = trimmed.slice(11).trim();
        else if (lower.startsWith('/pin ')) q = trimmed.slice(5).trim();
        else q = trimmed.slice(9).trim();

        if (!q) {
          await safeSendMessage(sock, chatJid, { text: 'Tulis: /pinterest kata kunci (contoh: /pinterest kucing lucu)' }, { quoted: msg });
          continue;
        }
        try {
          await safeSendMessage(sock, chatJid, { text: '🔍 Mencari gambar di Pinterest...' }, { quoted: msg });
          const imgs = await searchPinterest(q, 10);
          if (imgs.length === 0) {
            await safeSendMessage(sock, chatJid, { text: 'Gambar tidak ditemukan, coba kata kunci lain.' }, { quoted: msg });
            continue;
          }
          for (let i = 0; i < imgs.length; i++) {
            await safeSendMessage(sock, chatJid, {
              image: { url: imgs[i] },
              caption: `📌 ${q} (${i + 1}/${imgs.length})`
            });
            await delay(800);
          }
        } catch (e) {
          console.error('pinterest err:', e.message);
          await safeSendMessage(sock, chatJid, { text: 'Gagal cari gambar: ' + e.message }, { quoted: msg });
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
        let t = trimmed.slice(7).trim();
        if (!t) {
          await safeSendMessage(sock, chatJid, { text: 'Tulis: /sound A teks (Alya) atau /sound M teks (Masachika)' }, { quoted: msg });
          continue;
        }
        let voiceId = FISH_VOICE_ID;
        const first = t.charAt(0).toUpperCase();
        if ((first === 'A' || first === 'M') && t.charAt(1) === ' ') {
          voiceId = first === 'M' ? MASA_VOICE_ID : FISH_VOICE_ID;
          t = t.slice(2).trim();
        }
        if (!t) {
          await safeSendMessage(sock, chatJid, { text: 'Teks kosong' }, { quoted: msg });
          continue;
        }
        try {
          console.log('⏳ /sound: generate suara Fish Audio...');
          const oggBuf = await fishTTS(t, voiceId);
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

      if (lower === '/expired' || lower === '/cekexpired') {
        try {
          const info = await getExpiredInfo();
          if (!info.ok) {
            await safeSendMessage(sock, chatJid, { text: '❌ ' + info.message }, { quoted: msg });
            continue;
          }
          let txt = `📅 *INFO VPS BOT ALYA*\n\n`;
          if (info.startStr) txt += `🟢 Mulai aktif: ${info.startStr}\n`;
          txt += `🔴 Expired: ${info.expiredStr}\n`;
          if (info.diffDays > 0) {
            txt += `⏳ Sisa: *${info.diffDays} hari* lagi\n`;
          } else {
            txt += `🚨 Sudah expired (${Math.abs(info.diffDays)} hari lewat)\n`;
          }
          txt += `⚙️ Uptime bot: ${info.uptime}\n`;
          if (info.warning) txt += `\n${info.warning}`;
          await safeSendMessage(sock, chatJid, { text: txt }, { quoted: msg });
        } catch (e) {
          await safeSendMessage(sock, chatJid, { text: 'Gagal cek expired: ' + e.message }, { quoted: msg });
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
