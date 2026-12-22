import { createClient } from '@supabase/supabase-js';
import ffmpegPath from 'ffmpeg-static';
import puppeteer from 'puppeteer-core';
import tts from 'google-tts-api';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const env = process.env;
const SITE = (env.SITE_URL || 'https://orbita-news.netlify.app').replace(/\/$/, '');
const HOST = new URL(SITE).host;
const CONTACT = env.CONTACT_EMAIL || 'cadetadeel01@gmail.com';
const IG_V = env.IG_GRAPH_VERSION || 'v26.0';
const FB_V = env.FB_GRAPH_VERSION || 'v21.0';
const MAX_RUN = Number(env.MAX_ARTICLES_PER_RUN) || 2;
const X_MAX_DAY = Number(env.X_MAX_ARTICLES_PER_DAY) || 3;
const SAMPLE = process.argv.includes('--sample');
const FONT = 'DejaVu Sans, Liberation Sans, Arial, sans-serif';
const W = 1080, H = 1920, FPS = 30, SECONDS = 18;
const FRAMES = Number(env.DEBUG_FRAMES) || FPS * SECONDS; // DEBUG_FRAMES is for test renders only

const IG_KIND = /^IGAA/.test(env.IG_ACCESS_TOKEN ?? '') ? 'ig' : /^EAA/.test(env.IG_ACCESS_TOKEN ?? '') ? 'fb' : null;
const FB = !!(env.FB_PAGE_ID && env.FB_PAGE_ACCESS_TOKEN);
const TG = !!(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID);
const XON = !!(env.X_CLIENT_ID && env.X_CLIENT_SECRET && env.X_OAUTH2_REFRESH_TOKEN);
const IG = !!(env.IG_USER_ID && IG_KIND);

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const clip = (s, n) => (s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const arr = (v) => (Array.isArray(v) ? v : []);
const text = (v, d = '') => (typeof v === 'string' && v.trim() ? v.trim() : d);
const nWords = (s) => String(s).trim().split(/\s+/).filter(Boolean).length;
const plainText = (html) => String(html ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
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
async function history(ids) {
  const h = { done: new Set(), fails: new Map(), tweet1: new Map(), xToday: 0 };
  if (ids.length) {
    const { data, error } = await db.from('system_logs').select('details').eq('event', 'social_bot').in('details->>article_id', ids).limit(2000);
    if (error) throw new Error(error.message);
    for (const { details: d } of data) {
      const key = `${d.article_id}:${d.platform}`;
      if (d.kind === 'posted') h.done.add(key);
      else if (d.kind === 'error') h.fails.set(key, (h.fails.get(key) ?? 0) + 1);
      else if (d.kind === 'x_tweet1') h.tweet1.set(d.article_id, d.tweet_id);
    }
  }
  const { count } = await db.from('system_logs').select('id', { count: 'exact', head: true }).eq('event', 'social_bot')
    .eq('details->>kind', 'posted').eq('details->>platform', 'x').gte('created_at', new Date(Date.now() - 86400e3).toISOString());
  h.xToday = count ?? 0;
  return h;
}

/* ---------------- AI copywriter ---------------- */
const PROVIDERS = [
  { url: 'https://generativelanguage.googleapis.com/v1beta/openai', key: env.GEMINI_API_KEY, model: env.GEMINI_MODEL || 'gemini-3.5-flash-lite' },
  { url: 'https://api.groq.com/openai/v1', key: env.GROQ_API_KEY, model: env.GROQ_MODEL || 'openai/gpt-oss-120b' },
].filter((p) => p.key);

const SYSTEM = `You write social media copy and broadcast graphics text for ORBITA, a news site. Use ONLY the article data given. Never add facts, numbers or quotes.
Hooks create honest curiosity: the article must really answer them. No false urgency, no emoji spam.
JSON keys: x_hook (max 200 chars, no URL), x_takeaways (3 strings, max 70 chars each), x_hashtags (max 3),
ig_hook (max 150 chars), ig_highlights (3 strings), ig_hashtags (max 12), tg_headline (max 100), tg_summary (max 220 chars),
yt_title (max 85 chars, no hashtag), yt_description (max 400 chars), yt_community (max 400 chars, ends with a question for viewers),
tiktok_caption (max 150 chars), tiktok_hashtags (max 8), search_query (3-6 words describing the event), fb_caption (max 350 chars),
hookHeadline (6-8 words, max 60 chars, punchy, no quotation marks),
regionTag (1-3 capitalised words such as GLOBAL, SOUTH ASIA, WORLD POLITICS, MARKETS),
keyFact1, keyFact2 (max 90 chars each: a concrete fact or figure that appears in the article text; never invent a number),
impactLine (max 110 chars, why it matters),
voiceoverScript (35-42 words of spoken news-anchor English in plain sentences, no hashtags, URLs or emoji).`;

function fallbackCopy(a) {
  const t = arr(a.takeaways).map(String).slice(0, 3);
  const tags = arr(a.hashtags).map(tag).filter((x) => x.length > 1);
  const summary = text(a.summary_aeo, text(a.meta_description));
  const spoken = summary.split(/\s+/).slice(0, 40).join(' ').replace(/[,;:]$/, '');
  return { x_hook: a.title, x_takeaways: t, x_hashtags: tags.slice(0, 3), ig_hook: a.title, ig_highlights: t, ig_hashtags: tags.slice(0, 10),
    tg_headline: a.title, tg_summary: clip(summary, 220), yt_title: clip(a.title, 85), yt_description: clip(summary, 400),
    yt_community: `${clip(summary, 300)} What do you think?`, tiktok_caption: clip(a.title, 150), tiktok_hashtags: tags.slice(0, 8), search_query: a.title,
    fb_caption: clip(`${a.title}. ${summary}`, 350),
    hookHeadline: a.title.split(/\s+/).slice(0, 8).join(' '), regionTag: String(a.region || 'GLOBAL').toUpperCase(),
    keyFact1: clip(t[0] || summary, 90), keyFact2: clip(t[1] || text(a.meta_description, summary), 90),
    impactLine: clip(t[2] || summary, 110), voiceoverScript: /[.!?]$/.test(spoken) ? spoken : `${spoken}.` };
}

async function writeCopy(a) {
  const base = fallbackCopy(a);
  const input = JSON.stringify({ title: a.title, summary: a.summary_aeo, takeaways: a.takeaways, category: a.category, region: a.region, article_text: plainText(a.content_html).slice(0, 3500) });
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
      out.hookHeadline = clip(out.hookHeadline.replace(/["“”]/g, ''), 64);
      out.regionTag = clip(out.regionTag.toUpperCase(), 24);
      out.keyFact1 = clip(out.keyFact1, 90);
      out.keyFact2 = clip(out.keyFact2, 90);
      out.impactLine = clip(out.impactLine, 110);
      const spoken = nWords(out.voiceoverScript);
      if (spoken < 30 || spoken > 46) out.voiceoverScript = base.voiceoverScript;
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

/* ---------------- media: HTML5 + CSS3 + animated SVG, rendered frame by frame ---------------- */
const spawnRun = (cmd, args) => new Promise((resolve, reject) => {
  const p = spawn(cmd, args);
  let err = '';
  p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
  p.on('error', reject);
  p.on('close', (code) => (code === 0 ? resolve(err) : reject(new Error(`${path.basename(cmd)} ${code}: ${err.slice(-500)}`))));
});
const run = (args) => spawnRun(ffmpegPath, ['-y', '-hide_banner', ...args]);
const probeSeconds = async (file) => {
  const out = await run(['-i', file]).catch((e) => e.message);
  const m = /Duration: (\d+):(\d+):([\d.]+)/.exec(out);
  return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : 0;
};

const CSS = `
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:1080px;overflow:hidden;background:#0F172A;font-family:${FONT};color:#fff}
body.reel{height:1920px}body.card{height:1350px}
#bg{position:absolute;inset:0;background:radial-gradient(circle at 50% 35%,#1e3a5f 0,#0F172A 62%)}
.grid{position:absolute;inset:-120px;opacity:.16;background-image:linear-gradient(#fff 1px,transparent 1px),linear-gradient(90deg,#fff 1px,transparent 1px);background-size:90px 90px;animation:drift 6s linear infinite}
@keyframes drift{to{transform:translate(90px,90px)}}
.badge{position:absolute;left:48px;top:150px;display:flex;align-items:center;gap:16px;background:#BB1919;padding:14px 26px;font-weight:800;font-size:38px;letter-spacing:4px;z-index:9}
.badge i{width:20px;height:20px;border-radius:50%;background:#fff;animation:pulse 1s ease-in-out infinite}
@keyframes pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.25;transform:scale(.7)}}
.s{position:absolute;inset:0;opacity:0;animation:scene 4.5s both}
@keyframes scene{0%{opacity:0}7%{opacity:1}93%{opacity:1}100%{opacity:0}}
.s4{animation:sceneIn .6s both}
@keyframes sceneIn{from{opacity:0}to{opacity:1}}
.in{opacity:0;animation:rise .7s cubic-bezier(.2,.8,.2,1) both;animation-delay:var(--t)}
@keyframes rise{from{opacity:0;transform:translateY(70px)}to{opacity:1;transform:none}}
.fromR{animation-name:fromR}@keyframes fromR{from{opacity:0;transform:translateX(300px)}to{opacity:1;transform:none}}
.fromL{animation-name:fromL}@keyframes fromL{from{opacity:0;transform:translateX(-300px)}to{opacity:1;transform:none}}
@keyframes spin{to{transform:rotate(360deg)}}
.sweep,.ping,.mer,.ring,.orbit{transform-origin:320px 320px;transform-box:view-box}
.orbit{transform-origin:200px 200px}
.sweep{animation:spin 2.5s linear infinite}
.ping{animation:ping 1.5s ease-out infinite}@keyframes ping{from{transform:scale(.3);opacity:1}to{transform:scale(6.5);opacity:0}}
.radar,.globe{position:absolute;left:220px;top:230px}
.stamp{position:absolute;left:48px;top:900px;background:#fff;color:#BB1919;font-weight:900;font-size:54px;padding:6px 26px;letter-spacing:3px}
.pill{position:absolute;left:48px;top:985px;border:3px solid #fff;font-weight:800;font-size:34px;padding:8px 24px;letter-spacing:4px}
.hl{position:absolute;left:48px;right:48px;top:1070px;display:flex;flex-wrap:wrap;gap:6px 22px;font-size:88px;line-height:1.05;font-weight:900;text-transform:uppercase;overflow-wrap:anywhere}
.w{display:inline-block}
.h2t{position:absolute;left:48px;top:330px;font-size:70px;font-weight:900;letter-spacing:4px}
.line{position:absolute;left:48px;top:420px;width:300px;height:10px;background:#BB1919;transform-origin:left;animation:sweep .8s ease-out both;animation-delay:var(--t)}
@keyframes sweep{from{transform:scaleX(0)}to{transform:scaleX(1)}}
.fact{position:absolute;left:48px;width:984px;height:380px;padding:34px 150px 0 44px;background:rgba(255,255,255,.08);border-left:14px solid #BB1919}
.fact small{font-size:30px;font-weight:800;letter-spacing:5px;color:#ff7b7b}
.fact p{margin-top:14px;font-size:54px;line-height:1.14;font-weight:800}
.ico{position:absolute;right:36px;top:30px}
.draw{stroke-dashoffset:214;transform:rotate(-90deg);transform-origin:42px 42px;transform-box:view-box;animation:draw 1.2s ease-out both;animation-delay:var(--t)}
@keyframes draw{to{stroke-dashoffset:0}}
.bar{position:absolute;left:44px;right:44px;bottom:34px;height:14px;background:rgba(255,255,255,.18)}
.bar b{display:block;height:100%;background:#fff;transform:scaleX(0);transform-origin:left;animation:fill 1.4s ease-out both;animation-delay:var(--t)}
@keyframes fill{to{transform:scaleX(var(--w))}}
.mer{animation:mer 4.8s linear infinite}@keyframes mer{0%,100%{transform:scaleX(1)}50%{transform:scaleX(.03)}}
.ring{animation:ringp 2s ease-out infinite}@keyframes ringp{from{transform:scale(1);opacity:.9}to{transform:scale(1.25);opacity:0}}
.region{position:absolute;left:0;right:0;top:900px;text-align:center;font-size:112px;font-weight:900;color:#ff5a5a;letter-spacing:6px;text-transform:uppercase}
.why{position:absolute;left:84px;top:1100px;font-size:34px;letter-spacing:7px;font-weight:800;opacity:.8}
.acc{position:absolute;left:48px;top:1160px;width:12px;height:280px;background:#BB1919;transform-origin:top;animation:grow .8s ease-out both;animation-delay:var(--t)}
@keyframes grow{from{transform:scaleY(0)}to{transform:scaleY(1)}}
.imp{position:absolute;left:84px;right:48px;top:1160px;font-size:56px;line-height:1.18;font-weight:800;animation:wipe 1.6s ease-out both;animation-delay:var(--t)}
@keyframes wipe{from{clip-path:inset(0 100% 0 0)}to{clip-path:inset(0 0 0 0)}}
.logo{position:absolute;left:340px;top:300px}
.brand{position:absolute;left:0;right:0;top:720px;text-align:center;font-size:150px;font-weight:900;letter-spacing:14px}
.tag{position:absolute;left:0;right:0;top:900px;text-align:center;font-size:40px;opacity:.85}
.row{position:absolute;left:0;right:0;display:flex;justify-content:center}
.dom{background:#fff;color:#BB1919;font-weight:900;font-size:56px;padding:14px 36px}
.cta{font-size:36px;font-weight:800;letter-spacing:4px}
.mail{font-size:40px;font-weight:700}
.ticker{position:absolute;left:0;right:0;top:1480px;height:88px;background:#BB1919;overflow:hidden;display:flex;align-items:center;z-index:8}
.tlabel{background:#000;height:100%;padding:0 30px;font-weight:900;font-size:34px;display:flex;align-items:center;z-index:2;letter-spacing:3px}
.track{display:flex;width:max-content;white-space:nowrap;font-size:36px;font-weight:700;animation:tick 16s linear infinite}
@keyframes tick{to{transform:translateX(-50%)}}
`;

const E = esc;
const reelHtml = (v) => {
  const t = (scene, off) => `--t:${(scene + off).toFixed(2)}s`;
  const pct = (txt) => { const m = /(\d{1,3}(?:\.\d+)?)\s?%/.exec(txt); return m ? Math.min(1, Number(m[1]) / 100) : 1; }; // bar shows a real % only if the fact states one
  const words = v.hookHeadline.toUpperCase().split(/\s+/).map((w, i) => `<span class="w in" style="${t(0, 0.7 + i * 0.22)}">${E(w)}</span>`).join('');
  const fact = (n, txt, top, from, st) => `<div class="fact in ${from}" style="top:${top}px;${t(4.5, st)}">
<svg class="ico" width="84" height="84" viewBox="0 0 84 84"><circle cx="42" cy="42" r="34" fill="none" stroke="#BB1919" stroke-width="8" stroke-dasharray="214" class="draw" style="${t(4.5, st + 0.3)}"/></svg>
<small>KEY FACT 0${n}</small><p>${E(txt)}</p><div class="bar"><b style="--w:${pct(txt)};${t(4.5, st + 0.6)}"></b></div></div>`;
  const tick = `${E(v.hookHeadline)}  •  ${E(v.regionTag)}  •  ${E(v.keyFact1)}  •  ${E(v.keyFact2)}  •  `;
  const meridians = [0, -1.6, -3.2].map((d) => `<ellipse class="mer" cx="320" cy="320" rx="260" ry="260" style="animation-delay:${d}s"/>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><style>${CSS}</style></head><body class="reel">
<div id="bg"></div><div class="grid"></div>
<div class="badge"><i></i>ORBITA • LIVE</div>

<section class="s">
<svg class="radar" width="640" height="640" viewBox="0 0 640 640"><defs><linearGradient id="sw" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#BB1919" stop-opacity="0"/><stop offset="1" stop-color="#BB1919" stop-opacity=".75"/></linearGradient></defs>
<g fill="none" stroke="#BB1919" stroke-opacity=".6" stroke-width="3"><circle cx="320" cy="320" r="300"/><circle cx="320" cy="320" r="220"/><circle cx="320" cy="320" r="140"/><circle cx="320" cy="320" r="60"/><path d="M20 320H620M320 20V620" stroke-opacity=".35"/></g>
<g class="sweep"><path d="M320 320 L320 20 A300 300 0 0 1 532 108 Z" fill="url(#sw)"/></g><circle class="ping" cx="320" cy="320" r="40" fill="none" stroke="#fff" stroke-width="4"/></svg>
<div class="stamp in fromL" style="${t(0, 0.2)}">BREAKING NEWS</div>
<div class="pill in" style="${t(0, 0.45)}">● ${E(v.regionTag)}</div>
<div class="hl">${words}</div>
</section>

<section class="s" style="animation-delay:4.5s">
<div class="h2t in" style="${t(4.5, 0.2)}">THE FACTS</div><div class="line" style="${t(4.5, 0.4)}"></div>
${fact(1, v.keyFact1, 480, 'fromR', 0.5)}${fact(2, v.keyFact2, 900, 'fromL', 1.3)}
</section>

<section class="s" style="animation-delay:9s">
<svg class="globe" width="640" height="640" viewBox="0 0 640 640"><g fill="none" stroke="#fff" stroke-opacity=".55" stroke-width="3"><circle cx="320" cy="320" r="260"/>${meridians}<path d="M89 200H551M89 440H551"/><path d="M60 320H580" stroke-opacity=".3"/></g>
<circle class="ring" cx="320" cy="320" r="260" fill="none" stroke="#BB1919" stroke-width="6"/></svg>
<div class="region in" style="${t(9, 0.3)}">${E(v.regionTag)}</div>
<div class="why in" style="${t(9, 0.6)}">WHY IT MATTERS</div>
<div class="acc" style="${t(9, 0.8)}"></div><div class="imp" style="${t(9, 1.0)}">${E(v.impactLine)}</div>
</section>

<section class="s s4" style="animation-delay:13.5s">
<svg class="logo in" width="400" height="400" viewBox="0 0 400 400" style="${t(13.5, 0.2)}"><circle cx="200" cy="200" r="140" fill="#0F172A" stroke="#fff" stroke-width="4"/><path d="M60 200H340M200 60C120 130 120 270 200 340M200 60C280 130 280 270 200 340" fill="none" stroke="#fff" stroke-width="3"/>
<g class="orbit"><ellipse cx="200" cy="200" rx="190" ry="70" transform="rotate(-24 200 200)" fill="none" stroke="#BB1919" stroke-width="14"/></g></svg>
<div class="brand in" style="${t(13.5, 0.6)}">ORBITA</div>
<div class="tag in" style="${t(13.5, 0.9)}">Global Authority. Unfiltered Breaking News.</div>
<div class="row" style="top:1010px"><span class="dom in" style="${t(13.5, 1.3)}">${E(HOST)}</span></div>
<div class="row cta in" style="top:1130px;${t(13.5, 1.7)}">FULL VERIFIED REPORT ONLINE</div>
<div class="row mail in" style="top:1220px;${t(13.5, 2.0)}">${E(CONTACT)}</div>
</section>

<div class="ticker"><div class="tlabel">ORBITA</div><div class="track"><span>${tick}</span><span>${tick}</span><span>${tick}</span><span>${tick}</span></div></div>
<script>window.__setTime=function(ms){document.getAnimations().forEach(function(a){a.pause();a.currentTime=ms});return new Promise(function(r){requestAnimationFrame(function(){r()})})};</script>
</body></html>`;
};

const cardHtml = (v, a) => `<!doctype html><html><head><meta charset="utf-8"><style>${CSS}
body.card *{animation:none!important}
.ch{position:absolute;left:48px;right:48px;top:260px;font-size:68px;line-height:1.1;font-weight:900}
.cf{position:absolute;left:48px;right:48px;font-size:42px;line-height:1.18;font-weight:700;padding:20px 28px;background:rgba(255,255,255,.08);border-left:12px solid #BB1919}
.ci{position:absolute;left:48px;right:48px;top:1090px;font-size:40px;font-weight:700;color:#ffb3b3}
.cb{position:absolute;left:0;right:0;top:1270px;height:80px;background:#BB1919;display:flex;justify-content:space-between;align-items:center;padding:0 48px;font-size:32px;font-weight:700}
</style></head><body class="card"><div id="bg"></div><div class="grid"></div>
<div class="badge" style="top:48px"><i></i>ORBITA • ${a.is_breaking ? 'BREAKING' : 'NEWS'}</div>
<div class="pill" style="top:160px">${E(v.regionTag)}</div>
<div class="ch">${E(clip(a.title, 110))}</div>
<div class="cf" style="top:640px">${E(v.keyFact1)}</div><div class="cf" style="top:840px">${E(v.keyFact2)}</div>
<div class="ci">${E(v.impactLine)}</div>
<div class="cb"><span>${E(HOST)}</span><span>${E(CONTACT)}</span></div></body></html>`;

const CHROME_PATHS = [env.CHROME_PATH, env.PUPPETEER_EXECUTABLE_PATH, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium',
  '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].filter(Boolean);
async function launch() {
  const args = ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--hide-scrollbars', '--force-color-profile=srgb', '--font-render-hinting=none'];
  let last;
  for (const p of CHROME_PATHS) {
    try { await access(p); return await puppeteer.launch({ executablePath: p, headless: true, args }); } catch (e) { last = e; }
  }
  try { // optional fallback: npm i @sparticuz/chromium
    const { default: chromium } = await import('@sparticuz/chromium');
    return await puppeteer.launch({ executablePath: await chromium.executablePath(), headless: true, args: [...chromium.args, ...args] });
  } catch (e) { last = last ?? e; }
  throw new Error(`No usable Chrome found. Set CHROME_PATH to a Chrome or Chromium binary. Last error: ${last?.message}`);
}

/** Free news-anchor voice: Google TTS, then espeak-ng if installed, otherwise none. */
async function voiceover(script, tmp) {
  if (SAMPLE && env.SAMPLE_VOICE) return { file: env.SAMPLE_VOICE, seconds: await probeSeconds(env.SAMPLE_VOICE) };
  const wav = path.join(tmp, 'voice.wav');
  try {
    const parts = await tts.getAllAudioBase64(script, { lang: 'en', slow: false, host: 'https://translate.google.com', splitPunct: ',.?!', timeout: 30000 });
    const files = [];
    for (const [i, p] of parts.entries()) { const f = path.join(tmp, `tts${i}.mp3`); await writeFile(f, Buffer.from(p.base64, 'base64')); files.push(f); }
    await run([...files.flatMap((f) => ['-i', f]), '-filter_complex', `${files.map((_, i) => `[${i}:a]`).join('')}concat=n=${files.length}:v=0:a=1[a]`, '-map', '[a]', '-ar', '44100', '-ac', '1', wav]);
  } catch (err) {
    await log({ kind: 'warn', message: `google tts failed: ${String(err.message).slice(0, 200)}` });
    try { await spawnRun('espeak-ng', ['-v', 'en-us', '-s', '150', '-w', wav, script]); } catch { return null; }
  }
  const seconds = await probeSeconds(wav);
  return seconds > 3 ? { file: wav, seconds } : null;
}

function reelArgs(voice) {
  const b = voice ? 2 : 1;
  const src = ['sine=f=55:d=18', 'sine=f=110:d=18', 'sine=f=165:d=18', 'sine=f=440:d=18', 'anoisesrc=d=18:c=pink:r=44100:a=0.3'];
  const bgm = `[${b}:a]tremolo=f=2:d=0.8[b0];[${b + 1}:a]tremolo=f=1:d=0.6[b1];[${b + 2}:a]tremolo=f=1:d=0.6[b2];[${b + 3}:a]tremolo=f=4:d=1[b3];[${b + 4}:a]highpass=f=1500,afade=t=in:d=17[b4];` +
    `[b0][b1][b2][b3][b4]amix=inputs=5:weights=0.55 0.25 0.15 0.03 0.12:normalize=0,volume=${voice ? 0.45 : 1}[bgm];`;
  const tempo = voice ? Math.min(1.35, Math.max(1, voice.seconds / 17)).toFixed(3) : 1;
  const mix = voice
    ? `[1:a]atempo=${tempo},adelay=400|400,volume=1.5,apad=whole_dur=18[vo];[vo][bgm]amix=inputs=2:duration=first:normalize=0,afade=t=out:st=17:d=1,alimiter=limit=0.95[a]`
    : '[bgm]afade=t=out:st=17:d=1,alimiter=limit=0.95[a]';
  return [
    '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', 'pipe:0',
    ...(voice ? ['-i', voice.file] : []),
    ...src.flatMap((x) => ['-f', 'lavfi', '-t', '18', '-i', x]),
    '-filter_complex', bgm + mix, '-map', '0:v', '-map', '[a]', '-t', '18', '-r', String(FPS),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart',
  ];
}

/** Pipes screenshots into ffmpeg with back-pressure. */
function encode(args, frames, out) {
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpegPath, ['-y', '-hide_banner', ...args, out], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '', closed = false;
    const ended = new Promise((r) => p.once('close', r));
    p.stderr.on('data', (d) => { err = (err + d).slice(-3000); });
    p.stdin.on('error', () => {});
    p.on('close', (code) => { closed = true; code === 0 ? resolve() : reject(new Error(`ffmpeg ${code}: ${err.slice(-500)}`)); });
    (async () => {
      for await (const buf of frames) {
        if (closed) return;
        if (!p.stdin.write(buf)) await Promise.race([once(p.stdin, 'drain'), ended]);
      }
      p.stdin.end();
    })().catch((e) => { p.kill(); reject(e); });
  });
}

async function buildMedia(a, c, tmp) {
  const browser = await launch();
  try {
    const card = await browser.newPage();
    await card.setViewport({ width: W, height: 1350 });
    await card.setContent(cardHtml(c, a), { waitUntil: 'load' });
    await card.evaluate(() => document.fonts.ready);
    const png = Buffer.from(await card.screenshot({ type: 'png' }));
    const cardJpg = Buffer.from(await card.screenshot({ type: 'jpeg', quality: 92 })); // Instagram accepts JPEG only
    await card.close();

    let reel = null;
    try {
      const voice = await voiceover(c.voiceoverScript, tmp);
      if (!voice) await log({ kind: 'warn', article_id: a.id, message: 'no voiceover available; reel has music only' });
      const page = await browser.newPage();
      await page.setViewport({ width: W, height: H, deviceScaleFactor: 1 });
      await page.setContent(reelHtml(c), { waitUntil: 'load' });
      await page.evaluate(() => document.fonts.ready);
      async function* shots() {
        for (let i = 0; i < FRAMES; i++) { // frame i is exactly i/30 s: deterministic, no dropped frames
          await page.evaluate((ms) => window.__setTime(ms), (i * 1000) / FPS);
          yield Buffer.from(await page.screenshot({ type: 'jpeg', quality: 90 }));
        }
      }
      const out = path.join(tmp, 'reel.mp4');
      await encode(reelArgs(voice), shots(), out);
      await page.close();
      reel = await readFile(out);
    } catch (err) {
      console.error('[reel]', err?.stack || err);
      await log({ kind: 'warn', article_id: a.id, message: `reel failed: ${String(err.message).slice(0, 300)}` });
    }
    return { card: png, cardJpg, reel };
  } finally {
    await browser.close().catch(() => {});
  }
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
  if (m.reel) await tg('sendVideo', { caption: '🎬 18-second reel. Upload package below.', supports_streaming: true, width: 1080, height: 1920, duration: 18 }, { video: [m.reel, 'reel.mp4', 'video/mp4'] });
  let chunk = '';
  for (const part of uploadPackage(a, c)) {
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

/* ---------------- Instagram: EAA tokens use graph.facebook.com, IGAA tokens use graph.instagram.com ---------------- */
const igBase = () => (IG_KIND === 'ig' ? `https://graph.instagram.com/${IG_V}` : `https://graph.facebook.com/${FB_V}`);
async function igToken() {
  if (IG_KIND !== 'ig') return env.IG_ACCESS_TOKEN; // Facebook-login tokens are not refreshed here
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
async function graph(base, pathname, params, method = 'POST') {
  const q = new URLSearchParams(params);
  const res = await fetch(method === 'GET' ? `${base}/${pathname}?${q}` : `${base}/${pathname}`, { method, body: method === 'GET' ? undefined : q, signal: AbortSignal.timeout(60000) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.error) throw new Error(`graph ${pathname}: ${j.error?.message ?? res.status}`);
  return j;
}
let igChecked;
function igVerify(token) { // GET /{IG_USER_ID}?fields=id,username once per run
  igChecked ??= graph(igBase(), env.IG_USER_ID, { fields: 'id,username', access_token: token }, 'GET')
    .then(async (j) => { await log({ kind: 'info', message: `Instagram account verified: @${j.username}` }); return j; });
  return igChecked;
}
async function igReady(id, token) {
  for (let i = 0; i < 36; i++) {
    const { status_code: s } = await graph(igBase(), id, { fields: 'status_code', access_token: token }, 'GET');
    if (s === 'FINISHED') return;
    if (s === 'ERROR' || s === 'EXPIRED') throw new Error(`container ${s}`);
    await sleep(5000);
  }
  throw new Error('container timed out');
}
async function postIG(a, c, m) {
  const token = await igToken();
  await igVerify(token);
  const caption = igCaption(c);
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
        container = (await graph(igBase(), `${env.IG_USER_ID}/media`, { media_type: 'REELS', video_url: await upload(m.reel, 'mp4', 'video/mp4'), caption, share_to_feed: 'true', access_token: token })).id;
        await igReady(container, token);
      } catch (err) {
        await log({ kind: 'warn', article_id: a.id, message: `reel upload failed, using image: ${err.message.slice(0, 200)}` });
        container = null;
      }
    }
    if (!container) {
      container = (await graph(igBase(), `${env.IG_USER_ID}/media`, { image_url: await upload(m.cardJpg, 'jpg', 'image/jpeg'), caption, access_token: token })).id;
      await igReady(container, token);
    }
    await graph(igBase(), `${env.IG_USER_ID}/media_publish`, { creation_id: container, access_token: token });
  } finally {
    if (stored.length) await db.storage.from('news-images').remove(stored).catch(() => {});
  }
}

/* ---------------- Facebook Page (only when FB_PAGE_ID and FB_PAGE_ACCESS_TOKEN are both set) ---------------- */
async function postFacebook(a, c, m) {
  const link = `${SITE}/article/${a.slug}`;
  const text = clip(`${c.fb_caption}\n\n${link}\n\n${c.ig_hashtags.slice(0, 3).join(' ')}`.trim(), 1800);
  const f = new FormData();
  f.append('access_token', env.FB_PAGE_ACCESS_TOKEN);
  let edge = 'videos';
  if (m.reel) {
    f.append('description', text);
    f.append('title', clip(c.tg_headline, 100));
    f.append('source', new Blob([m.reel], { type: 'video/mp4' }), 'reel.mp4');
  } else { // no reel: post the news card as a photo instead
    edge = 'photos';
    f.append('message', text);
    f.append('source', new Blob([m.cardJpg], { type: 'image/jpeg' }), 'card.jpg');
  }
  const res = await fetch(`https://graph.facebook.com/${FB_V}/${env.FB_PAGE_ID}/${edge}`, { method: 'POST', body: f, signal: AbortSignal.timeout(300000) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.error) throw new Error(`facebook ${edge}: ${j.error?.message ?? res.status}`);
}

/* ---------------- main ---------------- */
async function processArticle(a, h) {
  const steps = [
    { id: 'telegram', on: TG, run: (c, m) => tgPhoto(a, c, m) },
    { id: 'telegram_pkg', on: TG, after: 'telegram', run: (c, m) => tgPackage(a, c, m) },
    { id: 'x', on: XON && h.xToday < X_MAX_DAY, run: (c, m) => postX(a, c, m, h) },
    { id: 'instagram', on: IG, run: (c, m) => postIG(a, c, m) },
    { id: 'facebook', on: FB, run: (c, m) => postFacebook(a, c, m) },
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
    summary_aeo: 'An IMF review decides the next loan tranche for Pakistan. The article explains what is confirmed, what is not, and what to watch as officials prepare the next budget.',
    takeaways: ['Review decides the next tranche', 'Officials target a 3% primary surplus', 'Not every figure has been confirmed'],
    hashtags: ['Pakistan', 'IMF', 'Economy'], region: 'South Asia', content_html: '<p>Pakistan is waiting on an IMF review that decides the next loan tranche.</p>' };
  const tmp = await mkdtemp(path.join(tmpdir(), 'orbita-'));
  await mkdir('out', { recursive: true });
  const copy = await writeCopy(a);
  const m = await buildMedia(a, copy, tmp);
  await writeFile('out/card.png', m.card);
  if (m.reel) await writeFile('out/reel.mp4', m.reel);
  await writeFile('out/copy.json', JSON.stringify({ copy, tweets: buildTweets(a, copy), ig: igCaption(copy), package: uploadPackage(a, copy) }, null, 2));
  await rm(tmp, { recursive: true, force: true });
  console.log('Sample written to ./out (card.png, reel.mp4, copy.json)');
}

async function main() {
  if (SAMPLE) return sample();
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required');
  if (env.IG_ACCESS_TOKEN && !IG_KIND) console.error('IG_ACCESS_TOKEN must start with EAA or IGAA. Instagram is skipped.');
  if (!TG && !XON && !IG && !FB) return console.log('No platform credentials set. Nothing to do.');
  const { data, error } = await db.from('articles')
    .select('id,title,slug,summary_aeo,meta_description,takeaways,hashtags,category,region,is_breaking,content_html')
    .eq('status', 'published')
    .order('published_at', { ascending: false, nullsFirst: false }).order('created_at', { ascending: false }).limit(5);
  if (error) throw new Error(error.message);
  const h = await history((data ?? []).map((a) => a.id));
  let n = 0;
  for (const a of data ?? []) {
    if (n >= MAX_RUN) break;
    if (await processArticle(a, h)) n++;
  }
  console.log(`Processed ${n} article(s).`);
}

main().catch((err) => { console.error(err?.stack || err); process.exitCode = 1; });
