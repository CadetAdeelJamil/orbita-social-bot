import { createClient } from '@supabase/supabase-js';
import ffmpegPath from 'ffmpeg-static';
import sharp from 'sharp';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const env = process.env;
const SITE = (env.SITE_URL || 'https://orbita-news.netlify.app').replace(/\/$/, '');
const HOST = new URL(SITE).host;
const CONTACT = env.CONTACT_EMAIL || 'cadetadeel01@gmail.com';
const IG_V = env.IG_GRAPH_VERSION || 'v26.0';
const LOOKBACK_H = Math.min(Number(env.LOOKBACK_HOURS) || 24, 72);
const MAX_RUN = Number(env.MAX_ARTICLES_PER_RUN) || 2;
const X_MAX_DAY = Number(env.X_MAX_ARTICLES_PER_DAY) || 3;
const SAMPLE = process.argv.includes('--sample');
const FONT = 'DejaVu Sans, Liberation Sans, Arial, sans-serif';

const TG = !!(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID);
const XON = !!(env.X_CLIENT_ID && env.X_CLIENT_SECRET && env.X_OAUTH2_REFRESH_TOKEN);
const IG = !!(env.IG_USER_ID && env.IG_ACCESS_TOKEN);

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const clip = (s, n) => (s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const arr = (v) => (Array.isArray(v) ? v : []);
const text = (v, d = '') => (typeof v === 'string' && v.trim() ? v.trim() : d);
const tag = (h) => `#${String(h).replace(/^#/, '').replace(/[^\p{L}\p{N}_]/gu, '')}`;

const db = SAMPLE ? null : createClient(env.SUPABASE_URL ?? '', env.SUPABASE_SERVICE_ROLE_KEY ?? '', { auth: { persistSession: false } });

// The system_logs table has no "source" column, so the bot tags its rows with event = 'social_bot'.
async function log(details) {
  console.log(JSON.stringify(details));
  if (!db) return;
  const { error } = await db.from('system_logs').insert({ event: 'social_bot', details });
  if (error) console.error('log failed:', error.message);
}
async function brain(key) {
  const { data } = await db.from('system_brain').select('value').eq('key', key).maybeSingle();
  return data?.value ?? null;
}
async function saveBrain(key, value) {
  const { error } = await db.from('system_brain').upsert({ key, value, updated_at: new Date().toISOString() });
  if (error) throw new Error(`could not save ${key}: ${error.message}`);
}

/* ---------------- history: what was already posted ---------------- */
async function history() {
  const day = new Date(Date.now() - 86400e3).toISOString();
  const { data, error } = await db.from('system_logs').select('details,created_at').eq('event', 'social_bot')
    .gte('created_at', new Date(Date.now() - 4 * 86400e3).toISOString()).order('created_at', { ascending: false }).limit(2000);
  if (error) throw new Error(error.message);
  const h = { done: new Set(), fails: new Map(), tweet1: new Map(), xToday: 0 };
  for (const { details: d, created_at: at } of data) {
    const key = `${d.article_id}:${d.platform}`;
    if (d.kind === 'posted') {
      h.done.add(key);
      if (d.platform === 'x' && at >= day) h.xToday++;
    } else if (d.kind === 'error') h.fails.set(key, (h.fails.get(key) ?? 0) + 1);
    else if (d.kind === 'x_tweet1') h.tweet1.set(d.article_id, d.tweet_id);
  }
  return h;
}

/* ---------------- AI copywriter ---------------- */
const PROVIDERS = [
  { url: 'https://generativelanguage.googleapis.com/v1beta/openai', key: env.GEMINI_API_KEY, model: env.GEMINI_MODEL || 'gemini-3.5-flash-lite' },
  { url: 'https://api.groq.com/openai/v1', key: env.GROQ_API_KEY, model: env.GROQ_MODEL || 'openai/gpt-oss-120b' },
].filter((p) => p.key);

const SYSTEM = `You write social media copy for ORBITA, a news site. Use ONLY the article data given. Never add facts, numbers or quotes.
Hooks create honest curiosity: the article must really answer them. No false urgency, no emoji spam.
JSON keys: x_hook (max 200 chars, no URL), x_takeaways (3 strings, max 70 chars each), x_hashtags (max 3),
ig_hook (max 150 chars), ig_highlights (3 strings), ig_hashtags (max 12), tg_headline (max 100), tg_summary (max 220 chars),
yt_title (max 85 chars, no hashtag), yt_description (max 400 chars), yt_community (max 400 chars, ends with a question for viewers),
tiktok_caption (max 150 chars), tiktok_hashtags (max 8), search_query (3-6 words describing the event).`;

function fallbackCopy(a) {
  const t = arr(a.takeaways).map(String).slice(0, 3);
  const tags = arr(a.hashtags).map(tag).filter((x) => x.length > 1);
  const summary = text(a.summary_aeo, text(a.meta_description));
  return { x_hook: a.title, x_takeaways: t, x_hashtags: tags.slice(0, 3), ig_hook: a.title, ig_highlights: t, ig_hashtags: tags.slice(0, 10),
    tg_headline: a.title, tg_summary: clip(summary, 220), yt_title: clip(a.title, 85), yt_description: clip(summary, 400),
    yt_community: `${clip(summary, 300)} What do you think?`, tiktok_caption: clip(a.title, 150), tiktok_hashtags: tags.slice(0, 8), search_query: a.title };
}

async function writeCopy(a) {
  const base = fallbackCopy(a);
  const input = JSON.stringify({ title: a.title, summary: a.summary_aeo, takeaways: a.takeaways, category: a.category, region: a.region });
  for (const p of PROVIDERS) {
    try {
      const res = await fetch(`${p.url}/chat/completions`, {
        method: 'POST', headers: { Authorization: `Bearer ${p.key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: p.model, temperature: 0.7, messages: [{ role: 'system', content: `${SYSTEM}\nReply with one JSON object only.` }, { role: 'user', content: input }] }),
        signal: AbortSignal.timeout(60000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const raw = (await res.json()).choices?.[0]?.message?.content ?? '';
      const j = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1));
      const out = { ...base };
      for (const k of Object.keys(base)) {
        if (Array.isArray(base[k])) { const v = arr(j[k]).map(String).filter(Boolean); if (v.length) out[k] = k.includes('hashtags') ? v.map(tag) : v; }
        else out[k] = text(j[k], base[k]);
      }
      return out;
    } catch (err) {
      await log({ kind: 'warn', message: `copy provider failed: ${err.message}` });
    }
  }
  return base;
}

/* ---------------- text builders ---------------- */
const xLen = (t) => t.replace(/https?:\/\/\S+/g, 'x'.repeat(23)).length;
function buildTweets(a, c) {
  const url = `${SITE}/article/${a.slug}`;
  const t1 = `${clip(c.x_hook, 250)}\n\n${url}`;
  const tags = c.x_hashtags.slice(0, 3).join(' ');
  const build = (n) => `Key takeaways\n${c.x_takeaways.slice(0, 3).map((s) => `▪ ${clip(s, n)}`).join('\n')}\n\n${tags}`.trim();
  let t2 = build(90);
  for (let n = 80; xLen(t2) > 280 && n >= 30; n -= 10) t2 = build(n);
  return [t1, clip(t2, 280)];
}
const igCaption = (c, credit) => clip([c.ig_hook, '', ...c.ig_highlights.slice(0, 3).map((h) => `• ${h}`), '', c.ig_hashtags.slice(0, 15).join(' '), '',
  `Full verified report at ${HOST}`, credit ? `Footage: ${credit}` : ''].join('\n').trim(), 2200);
const tgCaption = (a, c) => clip(`<b>🚨 ${esc(c.tg_headline)}</b>\n\n${esc(c.tg_summary)}\n\n<i>Verified report: ${esc(HOST)}</i>`, 1024);
function uploadPackage(a, c, credit) {
  const url = `${SITE}/article/${a.slug}`;
  const tags = c.tiktok_hashtags.join(' ');
  const yt = c.yt_title.includes('#Shorts') ? c.yt_title : `${c.yt_title} #Shorts`;
  return [
    `<b>▶️ YOUTUBE SHORTS</b>\nTitle:\n<code>${esc(yt)}</code>\nDescription:\n<code>${esc(`${c.yt_description}\n\nFull report: ${url}\n\n${tags} #Shorts${credit ? `\nFootage: ${credit}` : ''}`)}</code>`,
    `<b>📣 YOUTUBE COMMUNITY POST</b>\n<code>${esc(`${c.yt_community}\n\nRead: ${url}`)}</code>`,
    `<b>🎵 TIKTOK CAPTION</b>\n<code>${esc(`${c.tiktok_caption} ${tags}`)}</code>`,
  ];
}

/* ---------------- media ---------------- */
const run = (args) => new Promise((resolve, reject) => {
  const p = spawn(ffmpegPath, ['-y', '-hide_banner', ...args]);
  let err = '';
  p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
  p.on('close', (code) => (code === 0 ? resolve(err) : reject(new Error(`ffmpeg ${code}: ${err.slice(-500)}`))));
});
const probeSeconds = async (file) => {
  const out = await run(['-i', file]).catch((e) => e.message);
  const m = /Duration: (\d+):(\d+):([\d.]+)/.exec(out);
  return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : 0;
};
async function download(url, max = 60e6) {
  const res = await fetch(url, { headers: { 'User-Agent': `ORBITA-social/1.0 (${SITE})` }, signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (Number(res.headers.get('content-length') ?? 0) > max) throw new Error('file too large');
  return Buffer.from(await res.arrayBuffer());
}

const wrap = (t, n, max) => {
  const lines = []; let cur = '';
  for (const w of t.split(/\s+/)) {
    if (cur && `${cur} ${w}`.length > n) { lines.push(cur); cur = w; } else cur = cur ? `${cur} ${w}` : w;
  }
  if (cur) lines.push(cur);
  if (lines.length > max) { lines.length = max; lines[max - 1] = clip(`${lines[max - 1]} …`, n); }
  return lines;
};

/** Original ORBITA broadcast layout: badge top-left, headline lower-third, footer bar. */
function overlay(w, h, headline, { top, bar, label, credit }) {
  const lines = wrap(headline, 27, 4);
  const boxH = lines.length * 68 + 56;
  const boxY = bar - boxH - 44;
  const t = (x, y, size, fill, body, extra = '') =>
    `<text x="${x}" y="${y}" font-family="${FONT}" font-size="${size}" font-weight="700" fill="${fill}" ${extra}>${esc(body)}</text>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">
<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#000" stop-opacity=".55"/><stop offset=".25" stop-color="#000" stop-opacity="0"/><stop offset=".55" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".7"/></linearGradient></defs>
<rect width="${w}" height="${h}" fill="url(#g)"/>
<rect x="48" y="${top}" width="270" height="70" fill="#BB1919"/>${t(70, top + 49, 40, '#fff', 'ORBITA', 'letter-spacing="4"')}
<rect x="318" y="${top}" width="${label === 'BREAKING' ? 235 : 130}" height="70" fill="#fff"/>${t(338, top + 47, 30, '#BB1919', label)}
<rect x="0" y="${boxY}" width="${w}" height="${boxH}" fill="#0F172A" fill-opacity=".94"/><rect x="0" y="${boxY}" width="16" height="${boxH}" fill="#BB1919"/>
${lines.map((l, i) => t(56, boxY + 28 + 56 + i * 68 - 12, 56, '#fff', l)).join('\n')}
${credit ? t(48, bar - 12, 22, '#fff', clip(credit, 90), 'fill-opacity=".85"') : ''}
<rect x="0" y="${bar}" width="${w}" height="80" fill="#BB1919"/>${t(48, bar + 52, 34, '#fff', HOST)}${t(w - 48, bar + 51, 28, '#fff', CONTACT, 'text-anchor="end"')}
</svg>`;
}

async function commonsVideo(a, tmp) {
  const queries = text(a.seo_keywords).split(',').map((s) => s.trim()).filter(Boolean).slice(0, 2);
  for (const q of queries) {
    const params = new URLSearchParams({ action: 'query', format: 'json', generator: 'search', gsrnamespace: '6', gsrlimit: '15',
      gsrsearch: `${q} filetype:video`, prop: 'imageinfo', iiprop: 'url|size|mime|extmetadata' });
    const res = await fetch(`https://commons.wikimedia.org/w/api.php?${params}`, { headers: { 'User-Agent': `ORBITA-social/1.0 (${SITE})` }, signal: AbortSignal.timeout(30000) });
    const pages = Object.values((await res.json()).query?.pages ?? {}).sort((x, y) => x.index - y.index);
    const words = q.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
    for (const p of pages) {
      const i = p.imageinfo?.[0];
      const m = i?.extmetadata ?? {};
      const licence = m.LicenseShortName?.value ?? '';
      const hits = words.filter((w) => p.title.toLowerCase().includes(w.replace(/s$/, ''))).length;
      if (!i || !/^video\/(webm|ogg|mp4)/.test(i.mime) || i.size > 60e6 || hits < Math.min(2, words.length)) continue;
      if (!/^(CC0|Public domain|CC BY(-SA)? )/i.test(licence)) continue;
      try {
        const file = path.join(tmp, 'source-video');
        await writeFile(file, await download(i.url));
        if ((await probeSeconds(file)) < 5) continue;
        const author = (m.Artist?.value ?? 'Unknown').replace(/<[^>]*>/g, '').trim();
        return { file, credit: `${author}, ${licence}, Wikimedia Commons` };
      } catch { /* try the next file */ }
    }
  }
  return null;
}

async function buildMedia(a, c, tmp) {
  const label = a.is_breaking ? 'BREAKING' : 'NEWS';
  const heroBuf = a.image_url ? await download(a.image_url, 20e6).catch(() => null) : null;
  const photo = text(a.image_credit);
  const base = async (w, h) => {
    try { if (heroBuf) return await sharp(heroBuf).resize(w, h, { fit: 'cover' }).jpeg({ quality: 90 }).toBuffer(); } catch { /* fall through */ }
    return sharp({ create: { width: w, height: h, channels: 3, background: '#0F172A' } }).jpeg().toBuffer();
  };
  const headline = c.tg_headline || a.title;

  const cardLayer = Buffer.from(overlay(1080, 1350, headline, { top: 48, bar: 1270, label, credit: photo }));
  const composed = sharp(await base(1080, 1350)).composite([{ input: cardLayer }]);
  const card = await composed.clone().png().toBuffer();
  const cardJpg = await composed.clone().jpeg({ quality: 92 }).toBuffer(); // Instagram accepts JPEG only

  let reel = null, footage = null;
  try {
    const video = await commonsVideo(a, tmp).catch(() => null);
    footage = video?.credit ?? null;
    const layer = path.join(tmp, 'overlay.png');
    await sharp(Buffer.from(overlay(1080, 1920, headline, { top: 170, bar: 1580, label, credit: video ? `Footage: ${video.credit}` : photo }))).png().toFile(layer);
    const out = path.join(tmp, 'reel.mp4');
    const bgm = ['sine=f=98', 'sine=f=147', 'sine=f=392'].flatMap((s) => ['-t', '15', '-f', 'lavfi', '-i', `${s}:d=15`]);
    const audio = '[2:a]volume=0.5,tremolo=f=2:d=0.9[a1];[3:a]volume=0.3,tremolo=f=4:d=1[a2];[4:a]volume=0.08,tremolo=f=2:d=1[a3];' +
      '[a1][a2][a3]amix=inputs=3:duration=first:dropout_transition=0,volume=2.2,afade=t=in:d=0.5,afade=t=out:st=14:d=1[a]';
    let input, vf;
    if (video) {
      input = ['-stream_loop', '-1', '-i', video.file];
      vf = '[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1,fps=30[bg]';
    } else {
      const bg = path.join(tmp, 'bg.jpg');
      await writeFile(bg, await base(1620, 2880));
      input = ['-i', bg];
      vf = "[0:v]zoompan=z='1+0.18*on/450':x='(iw-iw/zoom)*(0.25+0.5*on/450)':y='(ih-ih/zoom)*0.5':d=450:s=1080x1920:fps=30[bg]";
    }
    await run([...input, '-loop', '1', '-framerate', '30', '-t', '15', '-i', layer, ...bgm,
      '-filter_complex', `${vf};[bg][1:v]overlay=0:0,format=yuv420p[v];${audio}`, '-map', '[v]', '-map', '[a]',
      '-t', '15', '-r', '30', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out]);
    reel = await readFile(out);
  } catch (err) {
    await log({ kind: 'warn', article_id: a.id, message: `reel failed: ${err.message.slice(0, 300)}` });
  }
  return { card, cardJpg, reel, footage };
}

/* ---------------- Telegram ---------------- */
async function tg(method, fields, files = {}) {
  const f = new FormData();
  f.append('chat_id', env.TELEGRAM_CHAT_ID);
  for (const [k, v] of Object.entries(fields)) f.append(k, String(v));
  for (const [k, [buf, name, type]] of Object.entries(files)) f.append(k, new Blob([buf], { type }), name);
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, { method: 'POST', body: f, signal: AbortSignal.timeout(120000) });
  const j = await res.json().catch(() => ({}));
  if (!j.ok) throw new Error(`telegram ${method}: ${j.description ?? res.status}`);
}
const tgPhoto = (a, c, m) => tg('sendPhoto', {
  caption: tgCaption(a, c), parse_mode: 'HTML',
  reply_markup: JSON.stringify({ inline_keyboard: [
    [{ text: 'Read Full Report', url: `${SITE}/article/${a.slug}` }],
    [{ text: 'Live clips on X', url: `https://x.com/search?q=${encodeURIComponent(c.search_query)}&f=live` },
      { text: 'YouTube news', url: `https://www.youtube.com/results?search_query=${encodeURIComponent(`${c.search_query} news`)}&sp=CAI%253D` }]] }),
}, { photo: [m.card, 'card.png', 'image/png'] });

async function tgPackage(a, c, m) {
  if (m.reel) await tg('sendVideo', { caption: '🎬 15-second reel. Upload package below.', supports_streaming: true, width: 1080, height: 1920, duration: 15 }, { video: [m.reel, 'reel.mp4', 'video/mp4'] });
  let chunk = '';
  for (const part of uploadPackage(a, c, m.footage)) {
    if (chunk && chunk.length + part.length > 3800) { await tg('sendMessage', { text: chunk, parse_mode: 'HTML' }); chunk = ''; }
    chunk += `${chunk ? '\n\n' : ''}${part}`;
  }
  if (chunk) await tg('sendMessage', { text: chunk, parse_mode: 'HTML' });
}

/* ---------------- X (pay-per-use API; a post with a link costs about $0.20) ---------------- */
let xToken = null;
async function xAccessToken() {
  if (xToken) return xToken;
  const saved = await brain('social_bot_x_tokens');
  const refresh = saved?.refresh_token ?? env.X_OAUTH2_REFRESH_TOKEN;
  const res = await fetch('https://api.x.com/2/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${Buffer.from(`${env.X_CLIENT_ID}:${env.X_CLIENT_SECRET}`).toString('base64')}` },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh, client_id: env.X_CLIENT_ID }),
    signal: AbortSignal.timeout(30000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) throw new Error(`X token refresh failed (${res.status} ${j.error ?? ''}). Authorize the app again and update X_OAUTH2_REFRESH_TOKEN.`);
  // X rotates refresh tokens: the new one must be saved before anything else happens.
  await saveBrain('social_bot_x_tokens', { access_token: j.access_token, refresh_token: j.refresh_token ?? refresh, at: new Date().toISOString() });
  return (xToken = j.access_token);
}
async function xPost(token, body) {
  const res = await fetch('https://api.x.com/2/tweets', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.data?.id) throw new Error(`X post failed ${res.status}: ${JSON.stringify(j).slice(0, 200)}`);
  return j.data.id;
}
async function postX(a, c, m, h) {
  const token = await xAccessToken();
  const [t1, t2] = buildTweets(a, c);
  let id = h.tweet1.get(a.id);
  if (!id) {
    let media;
    try { // image upload is best effort; without it X shows the link card
      const f = new FormData();
      f.append('media', new Blob([m.card], { type: 'image/png' }), 'card.png');
      f.append('media_category', 'tweet_image');
      const up = await fetch('https://api.x.com/2/media/upload', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: f, signal: AbortSignal.timeout(60000) });
      const uj = await up.json().catch(() => ({}));
      if (!up.ok || !uj.data?.id) throw new Error(`${up.status} ${JSON.stringify(uj).slice(0, 150)}`);
      media = { media_ids: [String(uj.data.id)] };
    } catch (err) { await log({ kind: 'warn', article_id: a.id, message: `X image skipped: ${err.message}` }); }
    id = await xPost(token, { text: t1, ...(media && { media }) });
    await log({ kind: 'x_tweet1', article_id: a.id, tweet_id: id }); // so a failed reply never re-posts tweet 1
  }
  await xPost(token, { text: t2, reply: { in_reply_to_tweet_id: id } });
}

/* ---------------- Instagram ---------------- */
async function igToken() {
  const saved = await brain('social_bot_ig_token');
  let token = saved?.token ?? env.IG_ACCESS_TOKEN;
  if (!saved || Date.now() - Date.parse(saved.at) > 30 * 86400e3) { // long-lived tokens last 60 days
    const res = await fetch(`https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(token)}`).catch(() => null);
    const j = res?.ok ? await res.json().catch(() => ({})) : {};
    if (j.access_token) token = j.access_token;
    await saveBrain('social_bot_ig_token', { token, at: new Date().toISOString() }).catch(() => {});
  }
  return token;
}
async function ig(pathname, params, method = 'POST') {
  const url = `https://graph.instagram.com/${IG_V}/${pathname}`;
  const q = new URLSearchParams(params);
  const res = await fetch(method === 'GET' ? `${url}?${q}` : url, { method, body: method === 'GET' ? undefined : q, signal: AbortSignal.timeout(60000) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.error) throw new Error(`instagram ${pathname}: ${j.error?.message ?? res.status}`);
  return j;
}
async function igReady(id, token) {
  for (let i = 0; i < 36; i++) {
    const { status_code: s } = await ig(id, { fields: 'status_code', access_token: token }, 'GET');
    if (s === 'FINISHED') return;
    if (s === 'ERROR' || s === 'EXPIRED') throw new Error(`container ${s}`);
    await sleep(5000);
  }
  throw new Error('container timed out');
}
async function postIG(a, c, m) {
  const token = await igToken();
  const caption = igCaption(c, m.footage);
  const stored = [];
  const upload = async (buf, ext, type) => { // Instagram fetches media from a public URL; files are deleted afterwards
    const p = `social/${a.id}-${Date.now()}.${ext}`;
    const { error } = await db.storage.from('news-images').upload(p, buf, { contentType: type, upsert: true });
    if (error) throw new Error(`storage: ${error.message}`);
    stored.push(p);
    return db.storage.from('news-images').getPublicUrl(p).data.publicUrl;
  };
  try {
    let container;
    if (m.reel) {
      try {
        container = (await ig(`${env.IG_USER_ID}/media`, { media_type: 'REELS', video_url: await upload(m.reel, 'mp4', 'video/mp4'), caption, share_to_feed: 'true', access_token: token })).id;
        await igReady(container, token);
      } catch (err) {
        await log({ kind: 'warn', article_id: a.id, message: `reel upload failed, using image: ${err.message.slice(0, 200)}` });
        container = null;
      }
    }
    if (!container) {
      container = (await ig(`${env.IG_USER_ID}/media`, { image_url: await upload(m.cardJpg, 'jpg', 'image/jpeg'), caption, access_token: token })).id;
      await igReady(container, token);
    }
    await ig(`${env.IG_USER_ID}/media_publish`, { creation_id: container, access_token: token });
  } finally {
    if (stored.length) await db.storage.from('news-images').remove(stored).catch(() => {});
  }
}

/* ---------------- main ---------------- */
async function processArticle(a, h) {
  const steps = [
    { id: 'telegram', on: TG, run: (c, m) => tgPhoto(a, c, m) },
    { id: 'telegram_pkg', on: TG, after: 'telegram', run: (c, m) => tgPackage(a, c, m) },
    { id: 'x', on: XON && h.xToday < X_MAX_DAY, run: (c, m) => postX(a, c, m, h) },
    { id: 'instagram', on: IG, run: (c, m) => postIG(a, c, m) },
  ];
  const todo = steps.filter((s) => s.on && !h.done.has(`${a.id}:${s.id}`) && (h.fails.get(`${a.id}:${s.id}`) ?? 0) < 3);
  if (!todo.length) return false;

  const tmp = await mkdtemp(path.join(tmpdir(), 'orbita-'));
  try {
    const copy = await writeCopy(a);
    const media = await buildMedia(a, copy, tmp);
    for (const s of todo) {
      if (s.after && !h.done.has(`${a.id}:${s.after}`)) continue;
      try {
        await s.run(copy, media);
        h.done.add(`${a.id}:${s.id}`);
        if (s.id === 'x') h.xToday++;
        await log({ kind: 'posted', article_id: a.id, platform: s.id, slug: a.slug });
      } catch (err) {
        h.fails.set(`${a.id}:${s.id}`, (h.fails.get(`${a.id}:${s.id}`) ?? 0) + 1);
        await log({ kind: 'error', article_id: a.id, platform: s.id, message: String(err.message).slice(0, 300) });
      }
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
  return true;
}

async function sample() {
  const a = { id: 'sample', slug: 'sample-story', is_breaking: true, title: 'Pakistan IMF review: what the new tranche means for the budget',
    summary_aeo: 'An IMF review decides the next loan tranche for Pakistan. The article explains what is confirmed, what is not, and what to watch.',
    takeaways: ['Review decides the next tranche', 'Budget targets are under discussion', 'Officials have not confirmed every figure'],
    hashtags: ['Pakistan', 'IMF', 'Economy'], seo_keywords: 'pakistan imf review, imf tranche', image_credit: 'File photo: Example, CC BY-SA 4.0, Wikimedia Commons' };
  const tmp = await mkdtemp(path.join(tmpdir(), 'orbita-'));
  await mkdir('out', { recursive: true });
  const copy = await writeCopy(a);
  const m = await buildMedia(a, copy, tmp);
  await writeFile('out/card.png', m.card);
  if (m.reel) await writeFile('out/reel.mp4', m.reel);
  await writeFile('out/copy.json', JSON.stringify({ copy, tweets: buildTweets(a, copy), ig: igCaption(copy, m.footage), package: uploadPackage(a, copy, m.footage) }, null, 2));
  await rm(tmp, { recursive: true, force: true });
  console.log('Sample written to ./out (card.png, reel.mp4, copy.json)');
}

async function main() {
  if (SAMPLE) return sample();
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required');
  if (!TG && !XON && !IG) return console.log('No platform credentials set. Nothing to do.');
  const h = await history();
  const { data, error } = await db.from('articles')
    .select('id,title,slug,summary_aeo,meta_description,takeaways,hashtags,category,region,image_url,image_credit,seo_keywords,is_breaking')
    .eq('status', 'published').gte('published_at', new Date(Date.now() - LOOKBACK_H * 3600e3).toISOString())
    .order('published_at', { ascending: true }).limit(30);
  if (error) throw new Error(error.message);
  let n = 0;
  for (const a of data ?? []) {
    if (n >= MAX_RUN) break;
    if (await processArticle(a, h)) n++;
  }
  console.log(`Processed ${n} article(s).`);
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
