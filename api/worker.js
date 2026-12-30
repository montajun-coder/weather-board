// 天気ボードの裏方（weather-board-api）
// - 通知：警報・注意報の発表／解除、地震（震度）、朝の天気を、登録した端末へ Web Push で知らせる
// - 観測の記録：登録されたアメダス地点の毎時の値（気温・1時間降水量・積雪深・風速）を保存し、日ごとの推移を返す
// - 予報の当たり具合：前日17時台の予報（気象庁・Open-Meteo）の最高・最低気温を保存し、観測と比べる
// - 雪かき予報の通知、天気概況の3行要約（AI）
// ボード本体（GitHub Pages）からは CORS で呼ぶ。データは Durable Object（SQLite）1つにまとめて保存する。
import { DurableObject } from "cloudflare:workers";

const JMA = "https://www.jma.go.jp/bosai";
const JST = 9 * 3600e3;
const MAX_SUBS = 50;
const MAX_STATIONS = 60;

// 気象庁 警報・注意報（r8 形式）の種類とレベル（ボード本体と同じ表）
const WARN_CODES = {
  "32": ["暴風雪特別警報", 5], "33": ["レベル5大雨特別警報", 5], "34": ["レベル5氾濫特別警報", 5], "35": ["暴風特別警報", 5],
  "36": ["大雪特別警報", 5], "37": ["波浪特別警報", 5], "38": ["レベル5高潮特別警報", 5], "39": ["レベル5土砂災害特別警報", 5],
  "43": ["レベル4大雨危険警報", 4], "44": ["レベル4氾濫危険警報", 4], "48": ["レベル4高潮危険警報", 4], "49": ["レベル4土砂災害危険警報", 4],
  "02": ["暴風雪警報", 3], "03": ["レベル3大雨警報", 3], "04": ["レベル3氾濫警報", 3], "05": ["暴風警報", 3], "06": ["大雪警報", 3],
  "07": ["波浪警報", 3], "08": ["レベル3高潮警報", 3], "09": ["レベル3土砂災害警報", 3],
  "10": ["レベル2大雨注意報", 2], "12": ["大雪注意報", 2], "13": ["風雪注意報", 2], "14": ["雷注意報", 2], "15": ["強風注意報", 2],
  "16": ["波浪注意報", 2], "17": ["融雪注意報", 2], "18": ["洪水注意報", 2], "19": ["レベル2高潮注意報", 2], "20": ["濃霧注意報", 2],
  "21": ["乾燥注意報", 2], "22": ["なだれ注意報", 2], "23": ["低温注意報", 2], "24": ["霜注意報", 2], "25": ["着氷注意報", 2],
  "26": ["着雪注意報", 2], "27": ["その他注意報", 2], "29": ["レベル2土砂災害注意報", 2],
};
const SHINDO = ["1", "2", "3", "4", "5-", "5+", "6-", "6+", "7"];
const shindoRank = (s) => SHINDO.indexOf(String(s || ""));
const shindoLabel = (s) => String(s || "").replace("-", "弱").replace("+", "強");

// ---------------- storage (one Durable Object) ----------------
export class Store extends DurableObject {
  async get(key) { return (await this.ctx.storage.get(key)) ?? null; }
  async put(key, value) { await this.ctx.storage.put(key, value); return true; }
  async del(key) { await this.ctx.storage.delete(key); return true; }
  async list(prefix, limit = 500) { return Object.fromEntries(await this.ctx.storage.list({ prefix, limit })); }
  async getMany(keys) { return Object.fromEntries(await this.ctx.storage.get(keys)); }
  async patchSub(key, expectedUpdated, patch) {
    const cur = await this.ctx.storage.get(key);
    if (!cur || (expectedUpdated != null && cur.updated !== expectedUpdated)) return false;
    await this.ctx.storage.put(key, { ...cur, ...patch });
    return true;
  }
}
const store = (env) => env.STORE.get(env.STORE.idFromName("main"));

// ---------------- helpers ----------------
const DEFAULT_ORIGIN = "https://montajun-coder.github.io";
const ALLOWED_ORIGINS = new Set([DEFAULT_ORIGIN]);
const LOCAL_ORIGIN_RE = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/;
function allowedOrigin(origin) {
  if (!origin) return "";
  return ALLOWED_ORIGINS.has(origin) || LOCAL_ORIGIN_RE.test(origin) ? origin : "";
}
function corsHeaders(request) {
  const origin = request?.headers?.get("Origin") || "";
  const allow = allowedOrigin(origin) || DEFAULT_ORIGIN;
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Board-Key",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}
const jsonFor = (request) => (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...corsHeaders(request), ...extra } });
function pushUrl(rec, tab) {
  const base = rec?.page || "https://montajun-coder.github.io/weather-board/";
  if (!tab) return base;
  try {
    const u = new URL(base);
    u.searchParams.set("tab", tab);
    return u.toString();
  } catch (e) {
    return base;
  }
}
function jstParts(t) {
  const d = new Date((t || Date.now()) + JST);
  const iso = d.toISOString();
  return { ymd: iso.slice(0, 10).replace(/-/g, ""), day: iso.slice(0, 10), hh: iso.slice(11, 13), mins: d.getUTCHours() * 60 + d.getUTCMinutes() };
}
async function getJson(url) {
  const r = await fetch(url, { cf: { cacheTtl: 60 } });
  if (!r.ok) throw new Error(`${url} HTTP ${r.status}`);
  return r.json();
}
// 予報を出す気象台が変わった区域。2026-12-22から十勝地方の予報は釧路地方気象台の「釧路・根室・十勝地方」に入る。
// 区域表と警報は十勝地方（014030）のままなので、予報と天気概況だけ、元の番号で見つからないときにこちらを読む。
const FC_OFFICE_ALIAS = { "014030": "014100" };
async function jmaFcJson(kind, office, ttl = 300) {
  try { return await cachedJson(`${JMA}/forecast/data/${kind}/${office}.json`, ttl); }
  catch (e) {
    const alt = FC_OFFICE_ALIAS[office];
    if (!alt || !/HTTP 404/.test(String(e && e.message))) throw e;
    return cachedJson(`${JMA}/forecast/data/${kind}/${alt}.json`, ttl);
  }
}
function b64u(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function subId(endpoint) {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(endpoint || "")));
  return [...new Uint8Array(h)].slice(0, 12).map((x) => x.toString(16).padStart(2, "0")).join("");
}

// ---------------- Web Push (no payload: the service worker asks /api/push/pending) ----------------
async function vapidKeys(st) {
  let k = await st.get("vapid");
  if (!k) {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    k = { jwk: await crypto.subtle.exportKey("jwk", pair.privateKey), pub: b64u(await crypto.subtle.exportKey("raw", pair.publicKey)) };
    await st.put("vapid", k);
  }
  return k;
}
async function vapidHeader(endpoint, keys) {
  const enc = (o) => b64u(new TextEncoder().encode(JSON.stringify(o)));
  const unsigned = enc({ typ: "JWT", alg: "ES256" }) + "." + enc({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "https://montajun-coder.github.io/weather-board/" });
  const jwk = { ...keys.jwk }; delete jwk.key_ops; delete jwk.ext;
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(unsigned));
  return `vapid t=${unsigned}.${b64u(sig)}, k=${keys.pub}`;
}
// Keep the last few messages (a burst of warnings and a quake can come together), then wake the device
// ---------------- メール・Slack・Google Chat への転送 ----------------
// 送り先は Cloudflare のシークレットに置く（公開リポジトリには書かない）：
//   SLACK_WEBHOOK（Slack の Incoming Webhook の URL）、GCHAT_WEBHOOK（Google Chat の受信 Webhook の URL）、
//   RESEND_KEY と MAIL_TO（Resend の API キーと宛先。MAIL_FROM を省くと Resend の試験用の差出人で自分宛てにだけ送れる）
// 端末が何台あっても同じ内容が重ならないよう、「転送もする」をオンにした端末の通知だけを転送する。
// Slack・Google Chat の URL は、ボードの通知設定から端末ごとに登録することもできる（裏方の保管庫に保存。リポジトリには残らない）
const SLACK_RE = /^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_\/-]{10,200}$/;
const GCHAT_RE = /^https:\/\/chat\.googleapis\.com\/v1\/spaces\/[A-Za-z0-9_-]+\/messages\?[A-Za-z0-9_=&%.-]{10,400}$/;
function cleanRelayUrls(u) {
  u = u || {};
  return { slack: SLACK_RE.test(String(u.slack || "")) ? String(u.slack) : "", gchat: GCHAT_RE.test(String(u.gchat || "")) ? String(u.gchat) : "" };
}
const relayTargets = (env = {}) => ({ slack: !!env.SLACK_WEBHOOK, gchat: !!env.GCHAT_WEBHOOK, mail: !!(env.RESEND_KEY && env.MAIL_TO) });
async function relay(msg, url, env = {}, own = {}) {
  env = { ...env, SLACK_WEBHOOK: own.slack || env.SLACK_WEBHOOK, GCHAT_WEBHOOK: own.gchat || env.GCHAT_WEBHOOK };
  const text = `${msg.title}\n${msg.body || ""}${url ? `\n${url}` : ""}`;
  const post = (u, body, headers = {}) => fetch(u, { method: "POST", headers: { "Content-Type": "application/json; charset=UTF-8", ...headers }, body: JSON.stringify(body) })
    .then((r) => r.status).catch(() => 0);
  const jobs = [];
  if (env.SLACK_WEBHOOK) jobs.push(post(env.SLACK_WEBHOOK, { text }).then((x) => ["slack", x]));
  if (env.GCHAT_WEBHOOK) jobs.push(post(env.GCHAT_WEBHOOK, { text }).then((x) => ["gchat", x]));
  if (env.RESEND_KEY && env.MAIL_TO) {
    jobs.push(post("https://api.resend.com/emails", {
      from: env.MAIL_FROM || "天気・防災・現場ボード <onboarding@resend.dev>",
      to: String(env.MAIL_TO).split(",").map((x) => x.trim()).filter(Boolean).slice(0, 3),
      subject: msg.title, text,
    }, { Authorization: `Bearer ${env.RESEND_KEY}` }).then((x) => ["mail", x]));
  }
  return Object.fromEntries(await Promise.all(jobs));
}
async function sendPush(st, id, rec, msg, env = {}) {
  if (rec.dead) return { status: 410, relay: null, dead: true };
  if (!isValidPushEndpoint(rec.sub?.endpoint)) { rec.dead = true; await st.del("sub:" + id); await st.del("msg:" + id); return { status: 400, relay: null, dead: true }; }
  const box = (await st.get("msg:" + id)) || [];
  box.unshift({ ...msg, url: msg.url || rec.page || "https://montajun-coder.github.io/weather-board/", ts: Date.now() });
  await st.put("msg:" + id, box.slice(0, 5));
  const keys = await vapidKeys(st);
  let status = 0, dead = false;
  try {
    const res = await fetch(rec.sub.endpoint, {
      method: "POST",
      headers: { Authorization: await vapidHeader(rec.sub.endpoint, keys), TTL: "21600", Urgency: msg.urgent ? "high" : "normal", "Content-Length": "0" },
      signal: AbortSignal.timeout(10000),
    });
    status = res.status;
    dead = status === 404 || status === 410;
    if (dead) { rec.dead = true; await st.del("sub:" + id); await st.del("msg:" + id); }
  } catch (e) {
    status = 0;
  }
  const rel = rec.prefs?.relay ? await relay(msg, msg.url || rec.page, env, rec.relayUrls || {}).catch(() => null) : null;
  return { status, relay: rel, dead };
}

function cleanPlace(p) {
  p = p || {};
  const code = (v, n) => (new RegExp(`^\\d{${n}}$`).test(String(v || "")) ? String(v) : "");
  return {
    name: String(p.name || "").slice(0, 40),
    officeCode: code(p.officeCode, 6),
    areaCode: /^\d{6,7}$/.test(String(p.areaCode || "")) ? String(p.areaCode) : "",
    itemKey: p.itemKey === "class10Items" ? "class10Items" : "class20Items",
    areaLabel: String(p.areaLabel || "").slice(0, 60),
    c10Code: code(p.c10Code, 6),
    amedas: code(p.amedas, 5),
    lat: num(p.lat, 20, 46.5), lon: num(p.lon, 122, 154),
  };
}
function num(v, lo, hi) {
  const n = Number(v);
  return Number.isFinite(n) && n >= lo && n <= hi ? Math.round(n * 1000) / 1000 : null;
}
const SNOW_MINS = [1, 3, 5, 10, 15, 20];
function cleanPrefs(p) {
  p = p || {};
  return {
    warn: p.warn !== false,
    advisory: p.advisory === true, // 注意報も知らせる
    quake: p.quake !== false,
    quakeMin: SHINDO.includes(p.quakeMin) ? p.quakeMin : "3",
    morning: /^\d{2}:\d{2}$/.test(p.morning || "") ? p.morning : p.morning === "" ? "" : "06:30",
    // 雪かき予報：この時刻に、今夜21時〜明朝7時の予想降雪量が目安以上なら知らせる（"" は送らない）
    snow: /^\d{2}:\d{2}$/.test(p.snow || "") ? p.snow : p.snow === "" ? "" : "20:00",
    snowMin: SNOW_MINS.includes(Number(p.snowMin)) ? Number(p.snowMin) : 5,
    // 明日の現場：この時刻に、ボードの現場タブと同じ基準で明日の作業目安を知らせる（"" は送らない）
    site: /^\d{2}:00$/.test(p.site || "") ? p.site : "",
    // この端末の通知をメール・Slack・Google Chat にも転送する（送り先は Cloudflare のシークレット）
    relay: !!p.relay,
    // よく通る高速道路の通行止め（鍵を確かめた端末だけ。路線が空なら全路線）
    hw: !!p.hw,
    hwRoads: (Array.isArray(p.hwRoads) ? p.hwRoads : []).map(String).filter((x) => HW_ROADS.includes(x)).slice(0, HW_ROADS.length),
    th: cleanThresholds(p.th), rules: cleanRules(p.rules),
  };
}
// 現場タブの基準（ボードの WORK_THRESHOLD_DEFS と同じ既定値・範囲）
const TH_DEFS = { windCaution: [8, 0, 60], windStop: [10, 0, 60], gustCaution: [15, 0, 80], rainHourCaution: [2, 0, 200], rainHourStop: [10, 0, 200],
  rainDayStop: [50, 0, 1000], snowCaution: [5, 0, 300], snowStop: [25, 0, 300], coldCaution: [-10, -60, 30], heatCaution: [31, 20, 45], wbgtCaution: [28, 15, 40], wbgtStop: [31, 15, 40], workStart: [8, 0, 23], workEnd: [17, 1, 24] };
// 現場ごとに足した基準（ボードの WX_RULE_ITEMS と同じ項目）
const RULE_ITEMS = { wind: ["平均風速", "m/s", "hour"], gust: ["瞬間風速", "m/s", "hour"], rain1h: ["1時間雨量", "mm", "hour"], rain3h: ["3時間雨量", "mm", "hour"],
  temp: ["気温", "℃", "hour"], wbgt: ["暑さ指数", "", "hour"], precipDay: ["日降水量", "mm", "day"], prevRain: ["先行降雨", "mm", "day"], snowDay: ["日降雪量", "cm", "day"] };
function cleanRules(list) {
  return (Array.isArray(list) ? list : []).slice(0, 12).map((r) => {
    const v = num(r?.value, -60, 2000);
    return r && RULE_ITEMS[r.item] && v !== null ? { item: r.item, op: r.op === "le" ? "le" : "ge", value: v, level: r.level === "stop" ? "stop" : "caution" } : null;
  }).filter(Boolean);
}
const ruleHit = (r, v) => Number.isFinite(v) && (r.op === "le" ? v <= r.value : v >= r.value);
function cleanThresholds(t) {
  const out = {};
  for (const [k, [def, lo, hi]] of Object.entries(TH_DEFS)) { const v = num(t?.[k], lo, hi); out[k] = v === null ? def : v; }
  out.workStart = Math.round(out.workStart); out.workEnd = Math.round(out.workEnd);
  if (out.workEnd <= out.workStart) { out.workStart = 8; out.workEnd = 17; }
  return out;
}

// ---------------- warnings ----------------
function activeWarnings(reports, place) {
  const byCode = {};
  [...(Array.isArray(reports) ? reports : [reports])]
    .filter((r) => r && typeof r === "object")
    .sort((a, b) => String(a.reportDatetime || a.head?.reportDateTime || "").localeCompare(String(b.reportDatetime || b.head?.reportDateTime || "")))
    .forEach((rep) => {
      const list = rep.warning?.[place.itemKey] || rep[place.itemKey] || [];
      if (!Array.isArray(list)) return;
      const found = list.find((it) => it && String(it.areaCode) === String(place.areaCode));
      if (!found || !Array.isArray(found.kinds)) return;
      found.kinds.forEach((k) => {
        if (!k) return;
        const st = String(k.status || "");
        if (st === "発表警報・注意報はなし") { if (k.code) delete byCode[String(k.code).padStart(2, "0")]; else Object.keys(byCode).forEach((c) => delete byCode[c]); return; }
        if (!k.code) return;
        const code = String(k.code).padStart(2, "0");
        if (st === "解除" || st === "なし") { delete byCode[code]; return; }
        if (st && st !== "発表" && st !== "継続") return;
        const [name, level] = WARN_CODES[code] || [`警報・注意報(${code})`, 2];
        byCode[code] = { code, name, level };
      });
    });
  return Object.values(byCode).sort((a, b) => b.level - a.level || a.code.localeCompare(b.code));
}
// 気象台の見出し（いつまで・何に注意かが書かれる）。この地域に発表中・継続中の種類がある発表だけ
function warnHeadlines(reports, place, active) {
  if (!active.length) return [];
  const codes = new Set(active.map((x) => x.code));
  const out = [];
  [...(Array.isArray(reports) ? reports : [reports])].filter((r) => r && typeof r === "object")
    .sort((a, b) => String(b.reportDatetime || "").localeCompare(String(a.reportDatetime || "")))
    .forEach((rep) => {
      const list = rep.warning?.[place.itemKey] || rep[place.itemKey] || [];
      const found = Array.isArray(list) && list.find((it) => it && String(it.areaCode) === String(place.areaCode));
      if (!found || !Array.isArray(found.kinds) || !found.kinds.some((k) => k && /^(発表|継続)$/.test(String(k.status || "")) && codes.has(String(k.code || "").padStart(2, "0")))) return;
      const h = String(rep.headlineText || "").replace(/\s+/g, " ").trim();
      if (h && !/解除します/.test(h) && !out.includes(h)) out.push(h);
    });
  return out.slice(0, 3);
}
async function checkWarnings(st, subs, env = {}) {
  const byOffice = {};
  for (const [key, rec] of subs) {
    if (rec.dead || !rec.prefs.warn || !rec.place.officeCode || !rec.place.areaCode) continue;
    let reports = byOffice[rec.place.officeCode];
    if (reports === undefined) {
      try { reports = byOffice[rec.place.officeCode] = await getJson(`${JMA}/warning/data/r8/${rec.place.officeCode}.json`); }
      catch (e) { byOffice[rec.place.officeCode] = null; continue; }
    }
    if (!reports) continue;
    const minLevel = rec.prefs.advisory ? 2 : 3;
    const now = activeWarnings(reports, rec.place).filter((w) => w.level >= minLevel);
    const before = rec.warnState || null;
    const nowCodes = now.map((w) => w.code);
    const nextWarn = { codes: nowCodes, at: Date.now() };
    rec.warnState = nextWarn;
    if (!before) { await st.patchSub(key, rec.updated, { warnState: nextWarn }); continue; } // first check after registering: remember, don't announce
    const added = now.filter((w) => !before.codes.includes(w.code));
    const hadWarning = before.codes.some((c) => (WARN_CODES[c] || [0, 2])[1] >= 3);
    const hasWarning = now.some((w) => w.level >= 3);
    const where = rec.place.areaLabel || rec.place.name;
    try {
      if (added.length) {
        const top = added[0];
        await sendPush(st, key.slice(4), rec, {
          title: `${top.level >= 4 ? "🟣" : top.level >= 3 ? "🔴" : "🟡"} ${where}：${added.map((w) => w.name).join("・")}`,
          body: `発表中：${now.map((w) => w.name).join("・")}`,
          tag: "warn", urgent: top.level >= 3,
          url: pushUrl(rec, "forecast"),
        }, env);
      } else if (hadWarning && !hasWarning) {
        await sendPush(st, key.slice(4), rec, { title: `✅ ${where}：警報は解除されました`, body: now.length ? `発表中：${now.map((w) => w.name).join("・")}` : "発表中の警報・注意報はありません", tag: "warn", url: pushUrl(rec, "forecast") }, env);
      }
    } catch (e) {}
    if (!rec.dead) await st.patchSub(key, rec.updated, { warnState: nextWarn });
  }
}

// ---------------- earthquakes ----------------
async function checkQuakes(st, subs, env = {}) {
  let list;
  try { list = await getJson(`${JMA}/quake/data/list.json`); } catch (e) { return; }
  const events = (Array.isArray(list) ? list : []).filter((q) => q && q.eid && Array.isArray(q.int) && /震源・震度/.test(q.ttl || ""));
  if (!events.length) return;
  const seen = (await st.get("quakeSeen")) || [];
  const fresh = events.filter((q) => !seen.includes(q.eid) && Date.now() - Date.parse(q.at || q.rdt || 0) < 3 * 3600e3);
  await st.put("quakeSeen", [...new Set([...events.slice(0, 40).map((q) => q.eid), ...seen])].slice(0, 80));
  if (!seen.length) return; // first run: only remember what is already there
  for (const q of fresh.slice(0, 3)) {
    for (const [key, rec] of subs) {
      if (rec.dead || !rec.prefs.quake || !rec.place.areaCode) continue;
      const pref = String(rec.place.areaCode).slice(0, 2);
      const p = q.int.find((x) => String(x.code) === pref);
      if (!p) continue;
      const here = quakeHere(q, rec.place.areaCode);
      const hit = (here && shindoRank(here) >= shindoRank(rec.prefs.quakeMin)) || shindoRank(p.maxi) >= shindoRank("5-");
      if (!hit) continue;
      try {
        await sendPush(st, key.slice(4), rec, {
          title: `🌏 地震 最大震度${shindoLabel(q.maxi)}（${q.anm || "震源不明"}）`,
          body: [here ? `${rec.place.areaLabel || rec.place.name}：震度${shindoLabel(here)}` : `${rec.place.areaLabel || rec.place.name} の震度は未発表`, q.mag ? `M${q.mag}` : ""].filter(Boolean).join("・"),
          tag: "quake-" + q.eid, urgent: shindoRank(here || p.maxi) >= shindoRank("4"),
          url: pushUrl(rec, "quake"),
        }, env);
      } catch (e) {}
    }
  }
}

// 地震の一覧の市町村コードと、予報区のコードを突き合わせる。同じでない所が2とおりある（v22.94 まで一致せず、通知が届かなかった）
// ・北見市など：予報区は 0120801（北見）・0120802（常呂）に分かれるが、地震は 0120800
// ・札幌市などの政令市：予報区は 0110000（市全体）だが、地震は区ごとの 0110100〜0111000
const SEIREI = ["01100", "04100", "11100", "12100", "14100", "14130", "14150", "15100", "22100", "22130", "23100", "26100", "27100", "27140", "28100", "33100", "34100", "40100", "40130", "43100"];
function quakeHere(q, areaCode) {
  const m5 = String(areaCode || "").slice(0, 5);
  if (!/^\d{5}$/.test(m5)) return "";
  const n = Number(m5), next = Math.min(n + 30, ...SEIREI.map(Number).filter((x) => x > n));
  const same = (c) => { const x = String(c).slice(0, 5); return x === m5 || (SEIREI.includes(m5) && Number(x) > n && Number(x) < next); };
  let max = "";
  for (const p of q?.int || []) for (const c of p.city || []) if (same(c.code) && shindoRank(c.maxi) > shindoRank(max || "x")) max = String(c.maxi);
  return max;
}

// ---------------- morning forecast ----------------
async function morningMessage(rec, warnReports) {
  const p = rec.place, lines = [];
  const fc = await jmaFcJson("forecast", p.officeCode, 60);
  const ts = fc?.[0]?.timeSeries || [];
  const today = jstParts().day;
  const c10 = p.c10Code || (p.itemKey === "class10Items" ? p.areaCode : "");
  const wArea = (ts[0]?.areas || []).find((a) => a.area?.code === c10) || (ts[0]?.areas || [])[0];
  if (wArea) lines.push(String(wArea.weathers?.[0] || "").replace(/\s+/g, " "));
  const pArea = (ts[1]?.areas || []).find((a) => a.area?.code === c10) || (ts[1]?.areas || [])[0];
  const pops = pArea ? (ts[1].timeDefines || []).map((t, i) => (String(t).slice(0, 10) === today ? pArea.pops?.[i] : null)).filter((v) => v !== null && v !== "") : [];
  const tArea = await fcPoint(ts[2]?.areas, p.amedas);
  const temps = fcTemps(fc?.[0], tArea).filter((x) => x.day === today);
  const parts = [];
  if (temps.length) parts.push(temps.sort((a, b) => (a.kind < b.kind ? -1 : 1)).map((x) => `${x.kind === "min" ? "最低" : "最高"} ${x.v}℃`).join("・"));
  if (pops.length) { const mx = Math.max(...pops.map(Number)), mn = Math.min(...pops.map(Number)); parts.push(`降水確率 ${mn === mx ? mx : mn + "〜" + mx}%`); }
  if (parts.length) lines.push(parts.join("・"));
  if (warnReports) {
    const w = activeWarnings(warnReports, p);
    if (w.length) lines.push("⚠ " + w.map((x) => x.name).join("・"));
  }
  return { title: `☀ ${p.areaLabel || p.name} 今日の天気${tArea?.area?.name ? `（気温は${tArea.area.name}）` : ""}`, body: lines.filter(Boolean).join("\n") || "予報を取得できませんでした", tag: "morning", url: pushUrl(rec, "forecast") };
}
async function checkMorning(st, subs, t, env = {}) {
  const now = jstParts(t);
  const warnCache = {};
  for (const [key, rec] of subs) {
    const m = rec.prefs.morning;
    if (rec.dead || !m || !rec.place.officeCode || rec.lastMorning === now.day) continue;
    const [h, mi] = m.split(":").map(Number), at = h * 60 + mi;
    if (now.mins < at || now.mins >= at + 30) continue; // within 30 minutes after the chosen time (cron runs every 10)
    try {
      if (warnCache[rec.place.officeCode] === undefined) warnCache[rec.place.officeCode] = await getJson(`${JMA}/warning/data/r8/${rec.place.officeCode}.json`).catch(() => null);
      const msg = await morningMessage(rec, warnCache[rec.place.officeCode]);
      rec.lastMorning = now.day;
      await st.patchSub(key, rec.updated, { lastMorning: now.day });
      await sendPush(st, key.slice(4), rec, msg, env);
    } catch (e) {}
  }
}

// ---------------- 明日の現場（作業の目安） ----------------
// ボードの現場タブと同じ判定：予報の毎時の値（気温と雷は気象庁、風・雨・雪は Open-Meteo）を、作業時間の1時間ごとに基準と比べる。
// 法令・通達の目安：強風＝10分間平均10m/s以上（既定の中止検討）、暴風＝瞬間30m/s超、大雨＝1回50mm、大雪＝1回25cm。
// 雷は数値の定めがないので「雷の予想」で中止検討、気温31℃以上は熱中症対策の対象として注意。
const WX_THUNDER = new Set([95, 96, 99]);

// ---------------- 暑さ指数（WBGT） ----------------
// 環境省熱中症予防情報サイトの電子情報提供サービス（全841地点の予測値。3時間ごと、値は10倍、24時は前日の24）。
// 夏期（4月下旬〜10月下旬）だけ更新される。取れない地点・期間は、環境省の実況推定と同じ式（小野・登内 2014）で計算する。
const WBGT_URL = "https://www.wbgt.env.go.jp/prev15WG/dl/yohou_all.csv";
async function wbgtAll() {
  const r = await fetch(WBGT_URL, { cf: { cacheTtl: 1800, cacheEverything: true }, headers: { "User-Agent": "Mozilla/5.0 (weather-board; personal use)" } });
  if (!r.ok) throw new Error(`WBGT HTTP ${r.status}`);
  const lines = (await r.text()).replace(/^\uFEFF/, "").split(/\r?\n/).filter((x) => x.trim());
  const times = (lines[0] || "").split(",").slice(2).map((t) => {
    t = t.trim();
    if (!/^\d{10}$/.test(t)) return null;
    let d = new Date(Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 1, +t.slice(6, 8), +t.slice(8, 10)));
    return d.toISOString().slice(0, 13);
  });
  const rows = new Map();
  for (const ln of lines.slice(1)) { const f = ln.split(","); const id = (f[0] || "").trim(); if (/^\d{5}$/.test(id)) rows.set(id, { updated: (f[1] || "").trim(), v: f.slice(2) }); }
  return { times, rows };
}
function wbgtPick(all, ids) {
  for (const id of ids) {
    const r = all?.rows.get(id);
    if (!r) continue;
    const points = {};
    all.times.forEach((t, i) => { const s = (r.v[i] || "").trim(), n = Number(s); if (t && s && Number.isFinite(n)) points[t] = n / 10; });
    if (Object.keys(points).length) return { id, updated: r.updated, points };
  }
  return null;
}
// 過去の暑さ指数（v22.83）：環境省の1時間値のCSV（Date,Time,値）。1〜24時で、24時はその日の最後の値。
// 過去の年は確定版、今年は速報（札幌は実測、ほかは実況推定）。確定版は翌年の春に出るので、ないときは速報を使う。
const WBGT_SITE = "https://www.wbgt.env.go.jp";
function wbgtCsv(text) {
  const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/);
  if (!/^Date,Time,/i.test(lines[0] || "")) return null;
  const days = {};
  for (const ln of lines.slice(1)) {
    const f = ln.split(","), d = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec((f[0] || "").trim()), h = /^(\d{1,2}):00$/.exec((f[1] || "").trim());
    if (!d || !h || +h[1] < 1 || +h[1] > 24) continue;
    const key = `${d[1]}-${d[2].padStart(2, "0")}-${d[3].padStart(2, "0")}`, t = (f[2] || "").trim(), n = Number(t);
    if (!days[key]) days[key] = Array(24).fill(null);
    if (t && Number.isFinite(n) && n > -40 && n < 50) days[key][+h[1] - 1] = n;
  }
  return days;
}
async function wbgtHistory(id, ym) {
  const y = ym.slice(0, 4), key = y + ym.slice(5), now = jstParts().day;
  const fin = [`${WBGT_SITE}/mntr/final/${y}/wbgt_${y}/final_wbgt_${id}_${key}.csv`, "確定値"];
  const list = [...(y < now.slice(0, 4) ? [fin] : []), ...(id === "14163" ? [[`${WBGT_SITE}/mntr/dl/Sapporo_${key}.csv`, "実測値・速報"]] : []), [`${WBGT_SITE}/est15WG/dl/wbgt_${id}_${key}.csv`, "実況推定値・速報"]];
  let bad = 0;
  for (const [url, kind] of list) {
    const r = await fetch(url, { cf: { cacheTtl: ym === now.slice(0, 7) ? 1800 : 86400, cacheEverything: true }, headers: { "User-Agent": "Mozilla/5.0 (weather-board; personal use)" } }).catch(() => null);
    if (!r || r.status >= 500) { bad++; continue; }
    if (!r.ok) continue;
    const days = wbgtCsv(await r.text());
    if (days && Object.values(days).some((v) => v.some((x) => x !== null))) return { ok: true, id, ym, kind, url, days, source: "環境省熱中症予防情報サイト" };
  }
  return { ok: false, none: !bad, error: bad ? "環境省のサイトから読めませんでした" : "この地点・月の暑さ指数は公開されていません" };
}
// 1時間（hh〜hh+1時）の値：前後の3時間ごとの予測値の高い方（安全側）
function wbgtSlot(points, day, hh) {
  if (!points) return null;
  const key = (h) => new Date(Date.parse(`${day}T00:00:00Z`) + h * 3600e3).toISOString().slice(0, 13);
  const t0 = Math.floor(hh / 3) * 3;
  const v = [points[key(t0)], points[key(t0 + 3)]].filter(Number.isFinite);
  return v.length ? Math.max(...v) : null;
}
function wbgtEstimate(ta, rh, srW, ws) {
  if (![ta, rh, srW, ws].every(Number.isFinite)) return null;
  const sr = srW / 1000;
  return Math.round((0.735 * ta + 0.0374 * rh + 0.00292 * ta * rh + 7.619 * sr - 4.557 * sr * sr - 0.0572 * ws - 4.064) * 10) / 10;
}
// 夏の期間：5〜9月。4月と10月は、作業時間の気温が25℃に届く日だけ
const wbgtSeason = (day, tMax) => { const m = Number(day.slice(5, 7)); return (m >= 5 && m <= 9) || ((m === 4 || m === 10) && Number.isFinite(tMax) && tMax >= 25); };

// ボードと同じく、気温と雷は気象庁の予報を優先する（Open-Meteo は冬の気温が低めに出やすく、雷もほとんど出ないため）。
// 気温は30km以内の予想地点の「地域時系列予報」（3時間ごと）を直線でつなぐ。標高差が50m以上なら100mにつき0.6℃で直す。
const WX_JMA_HOURS = { 未明: [0, 3], 明け方: [3, 6], 朝晩: [0, 24], 朝: [6, 9], 昼前: [9, 12], 午前中: [0, 12], 昼過ぎ: [12, 15], 夕方: [15, 18], 夜のはじめ頃: [18, 21], 夜遅く: [21, 24], 日中: [9, 18], 夜: [18, 24] };
function wxThunderText(text) {
  const t = String(text || '').replace(/\s+/g, '');
  const at = t.indexOf('雷');
  if (at < 0) return null;
  const before = t.slice(0, at), sp = before.lastIndexOf('所により');
  const all = { level: sp >= 0 ? 'caution' : 'stop', from: 0, to: 24, when: '' };
  const word = '(未明|明け方|朝晩|朝|昼前|午前中|昼過ぎ|夕方|夜のはじめ頃|夜遅く|日中|夜)';
  const count = (x) => (x.match(new RegExp(word, 'g')) || []).length;
  const wet = '(?:時々|一時)?(?:雪か雨|雨か雪|雪|雨|みぞれ|ふぶき)';
  // a から b まで（b がなければ終わりまで、a がなければ始めから）。前後1時間は余裕をみる
  const span = (a, b, when) => ({ ...all, from: a ? Math.max(0, WX_JMA_HOURS[a][0] - 1) : 0, to: b ? Math.min(24, WX_JMA_HOURS[b][1] + 1) : 24, when });
  // 雷のすぐ前にある時間の言葉（「所により 昼前まで 雷」「昼過ぎまで 雷を伴い」）が、いちばん確か
  const near = (x, full) => {
    const m = x.match(new RegExp((full ? '^' : '') + word + '(?:(から)(?:' + word + '(?:にかけて|まで)?)?|(まで))?は?(?:' + wet + '(?:で|や|が)?)?$'));
    if (!m) return null;
    const [, a, kara, b, made] = m;
    if (count(x) !== (b ? 2 : 1)) return null;
    return b ? span(a, b, a + 'から' + b) : kara ? span(a, '', a + 'から') : made ? span('', a, a + 'まで') : span(a, a, a);
  };
  if (sp >= 0) {
    const tail = before.slice(sp + 4);
    if (count(tail)) return near(tail, true) || all;
  }
  const head = sp >= 0 ? t.slice(0, t.indexOf('所により')) : before.replace(/で$/, '');
  if (sp < 0 && new RegExp(word + '(?:から|まで|にかけて)?$').test(before)) return near(before, false) || all;
  const hits = count(head);
  let m;
  if (hits === 1 && (m = head.match(new RegExp(word + 'まで(?:は)?' + wet)))) return span('', m[1], m[1] + 'まで');
  if (hits === 1 && (m = head.match(new RegExp(word + 'から' + wet)))) return span(m[1], '', m[1] + 'から');
  if (hits === 2 && (m = head.match(new RegExp(word + 'から' + word + '(?:にかけて|まで)?' + wet)))) return span(m[1], m[2], m[1] + 'から' + m[2]);
  if (hits === 1 && !/から|まで/.test(head) && (m = head.match(new RegExp('^(?:くもり|晴れ)' + word + wet)))) return span(m[1], m[1], m[1]);
  return all;
}
const wxThunderWord = (j) => `${j.level === "caution" ? "所により雷" : "雷"}${j.when ? `・${j.when}` : ""}`;
// 気象庁の「区域」の予報（ボードの wxJmaArea と同じ決まり・v22.80）：風の段階（3時間ごと）と、警報級の可能性（高・中）。
// 現場の地点ではなく区域全体の値なので、基準内を「注意」に上げるだけに使う。早期注意情報は 2026年5月末から /r8/ にある。
const earlyKind = (t) => (/^風/.test(t) ? "暴風・暴風雪" : /^大?雨/.test(t) ? "大雨" : /^土砂/.test(t) ? "土砂災害" : /^雪/.test(t) ? "大雪" : "");
function areaWinds(vp, day) {
  const ats = [].concat(vp?.areaTimeSeries || [])[0], t0 = Date.parse(`${day}T00:00:00+09:00`), out = [];
  (ats?.timeDefines || []).forEach((t, i) => {
    const a = Date.parse(typeof t === "string" ? t : t?.dateTime), n = String(ats.wind?.[i]?.range ?? "").match(/\d+/g);
    if (Number.isFinite(a) && n) out.push({ from: (a - t0) / 3600e3, to: (a - t0) / 3600e3 + 3, lo: +n[0], text: n[1] === undefined ? `${+n[0]}m/s以上` : `${+n[0]}〜${+n[1]}m/s` });
  });
  return out;
}
function areaEarly(early, c10, day, workEnd) {
  const t0 = Date.parse(`${day}T00:00:00+09:00`), end = t0 + workEnd * 3600e3, begin = Math.max(t0, Date.now() - 3600e3), rank = { 高: 2, 中: 1 };
  for (const ts of (Array.isArray(early) ? early : []).flatMap((x) => (Array.isArray(x?.timeSeries) ? x.timeSeries : []))) {
    const areas = ts.areas || [], z = areas.find((x) => x.code === c10) || areas.find((x) => x.code === `${c10.slice(0, 3)}000`) || (areas.length === 1 ? areas[0] : null);
    if (!z) continue;
    const cells = (ts.timeDefines || []).map((t, i) => {
      const a = Date.parse(t), d = /^P(?:(\d+)D)?(?:T(\d+)H)?$/.exec(ts.timeDefineArray?.[i]?.duration || ""), next = Date.parse(ts.timeDefines[i + 1]);
      return [i, a, a + (d ? (+(d[1] || 0) * 24 + +(d[2] || 0)) * 3600e3 : Number.isFinite(next) ? next - a : 6 * 3600e3)];
    }).filter(([, a, b]) => Number.isFinite(a) && a < end && b > begin);
    if (!cells.length) continue;
    const got = {};
    (z.properties || []).forEach((pr) => {
      const kind = earlyKind(String(pr.type || ""));
      if (kind) cells.forEach(([i]) => { const v = String(pr.probabilities?.[i] || ""); if (rank[v] && !(rank[got[kind]] >= rank[v])) got[kind] = v; });
    });
    return Object.entries(got).map(([kind, lv]) => ({ kind, lv })).sort((a, b) => rank[b.lv] - rank[a.lv]);
  }
  return [];
}
async function siteJma(place, day, elev, workEnd = 17) {
  const out = { thunder: null, at: () => null, winds: [], early: [] };
  if (!place.officeCode) return out;
  const ts = (await jmaFcJson("forecast", place.officeCode))?.[0]?.timeSeries || [];
  const c10 = place.c10Code || (place.itemKey === "class10Items" ? place.areaCode : "");
  const area = (ts[0]?.areas || []).find((a) => a.area?.code === c10);
  const di = (ts[0]?.timeDefines || []).findIndex((t) => String(t).slice(0, 10) === day);
  if (area && di >= 0) out.thunder = wxThunderText(area.weathers?.[di]);
  if (!c10) return out;
  const vpJob = cachedJson(`${JMA}/jmatile/data/wdist/VPFD/${c10}.json`, 600).catch(() => null);
  const office = FC_OFFICE_ALIAS[place.officeCode] || place.officeCode;
  const early = await cachedJson(`${JMA}/probability/data/probability/r8/${office}.json`, 600).catch(() => null), v = await vpJob;
  try { out.winds = areaWinds(v, day); out.early = areaEarly(early, c10, day, workEnd); } catch (e) {}
  try {
    amedasTable = amedasTable || await cachedJson(`${JMA}/amedas/const/amedastable.json`, 86400);
    let near = null;
    for (const a of ts[2]?.areas || []) {
      const s = amedasTable[a.area?.code];
      if (!s?.lat || !s?.lon) continue;
      const la = s.lat[0] + s.lat[1] / 60, lo = s.lon[0] + s.lon[1] / 60;
      const km = 111 * Math.hypot(la - place.lat, (lo - place.lon) * Math.cos((la + place.lat) / 2 * Math.PI / 180));
      if (!near || km < near.km) near = { km, name: a.area.name, alt: s.alt };
    }
    if (!near || near.km > 30) return out;
    const pt = [].concat(v?.pointTimeSeries || []).find((x) => x.pointNameJP === near.name);
    const diff = Number(elev) - Number(near.alt), adj = Number.isFinite(diff) && Math.abs(diff) >= 50 ? Math.round(-diff * 0.06) / 10 : 0;
    const an = [];
    (pt?.timeDefines || []).forEach((t, i) => {
      const iso = String(typeof t === "string" ? t : t?.dateTime), x = pt.temperature?.[i];
      if (x !== "" && x != null && Number.isFinite(Number(x))) an.push([Date.parse(iso.slice(0, 13) + ":00:00+09:00"), Number(x) + adj]);
    });
    an.sort((a, b) => a[0] - b[0]);
    out.at = (hh) => {
      const t = Date.parse(`${day}T00:00:00+09:00`) + hh * 3600e3;
      for (let i = 0; i < an.length; i++) {
        if (an[i][0] === t) return Math.round(an[i][1] * 10) / 10;
        if (i && an[i - 1][0] < t && t < an[i][0] && an[i][0] - an[i - 1][0] <= 4 * 3600e3) return Math.round((an[i - 1][1] + (an[i][1] - an[i - 1][1]) * (t - an[i - 1][0]) / (an[i][0] - an[i - 1][0])) * 10) / 10;
      }
      return null;
    };
  } catch (e) {}
  return out;
}
async function sitePlan(lat, lon, th, wbgt = null, rules = [], place = null) {
  const q = new URLSearchParams({ latitude: lat, longitude: lon, hourly: "temperature_2m,relative_humidity_2m,shortwave_radiation,wind_speed_10m,wind_gusts_10m,rain,snowfall,weather_code", daily: "precipitation_sum,snowfall_sum",
    wind_speed_unit: "ms", timezone: "Asia/Tokyo", forecast_days: "3", past_days: "1" });
  const r = await fetch(`https://api.open-meteo.com/v1/forecast?${q}`, { cf: { cacheTtl: 600, cacheEverything: true } });
  if (!r.ok) throw new Error(`Open-Meteo HTTP ${r.status}`);
  const j = await r.json(), h = j.hourly || {}, d = j.daily || {};
  const idx = new Map((h.time || []).map((t, i) => [t, i]));
  const day = jstParts(Date.now() + 86400e3).day;
  const at = (hh) => idx.get(`${day}T${String(hh).padStart(2, "0")}:00`);
  const val = (arr, i) => { const v = Number(arr?.[i]); return i === undefined || !Number.isFinite(v) ? null : v; };
  const jma = place ? await siteJma(place, day, j.elevation, th.workEnd).catch(() => null) : null;
  const dayAfter = jstParts(Date.now() + 2 * 86400e3).day;
  const slots = [];
  for (let hh = th.workStart; hh < th.workEnd; hh++) {
    const i = at(hh), e = hh === 23 ? (at(24) ?? idx.get(`${dayAfter}T00:00`)) : at(hh + 1);
    const s = { hh, temp: val(h.temperature_2m, i), wind: val(h.wind_speed_10m, i), gust: val(h.wind_gusts_10m, e), rain: val(h.rain, e), code: val(h.weather_code, e),
      rh: val(h.relative_humidity_2m, i), sr: val(h.shortwave_radiation, e) };
    const tModel = s.temp, tj = jma?.at(hh) ?? null; // 暑さ指数の推定は、湿度と組になるモデルの気温で計算する
    if (tj !== null) s.temp = tj;
    s.tModel = tModel;
    const r3 = e === undefined ? [] : [val(h.rain, e), val(h.rain, e - 1), val(h.rain, e - 2)];
    s.rain3 = r3.length && r3.every((v) => v !== null) ? Math.round(r3.reduce((a, b) => a + b, 0) * 10) / 10 : null;
    const why = [];
    let level = 0; // 0 基準内, 1 注意, 2 中止検討
    const up = (lv, text) => { level = Math.max(level, lv); why.push({ lv, text }); };
    if (s.wind !== null) { if (s.wind >= th.windStop) up(2, `強風（風速${Math.round(s.wind)}m/s）`); else if (s.wind >= th.windCaution) up(1, `風やや強い（${Math.round(s.wind)}m/s）`); }
    if (s.gust !== null) { if (s.gust > 30) up(2, `暴風（瞬間${Math.round(s.gust)}m/s）`); else if (s.gust >= th.gustCaution) up(1, `突風（瞬間${Math.round(s.gust)}m/s）`); }
    if (s.rain !== null) { if (s.rain >= th.rainHourStop) up(2, `強い雨（${s.rain}mm/h）`); else if (s.rain >= th.rainHourCaution) up(1, `雨（${s.rain}mm/h）`); }
    if (s.code !== null && WX_THUNDER.has(s.code)) up(2, "雷の予想");
    else if (jma?.thunder && hh < jma.thunder.to && hh + 1 > jma.thunder.from) up(jma.thunder.level === "stop" ? 2 : 1, `雷の予想（気象庁：${wxThunderWord(jma.thunder)}）`);
    if (s.temp !== null) { if (s.temp <= th.coldCaution) up(1, `低温（${Math.round(s.temp)}℃）`); if (s.temp >= th.heatCaution) up(1, `暑さ（${Math.round(s.temp)}℃）`); }
    slots.push({ ...s, level, why });
  }
  // 気象庁の区域の風：モデルの風がどの時間も注意の基準に届かない日だけ使う（ボードと同じ。注意まで）
  const wMax = Math.max(...slots.map((x) => x.wind).filter(Number.isFinite));
  if (!(wMax >= Math.min(th.windCaution, th.windStop))) {
    for (const x of slots) {
      const w = (jma?.winds || []).find((y) => x.hh < y.to && x.hh + 1 > y.from);
      if (w && w.lo >= th.windCaution) { x.level = Math.max(x.level, 1); x.why.push({ lv: 1, text: `区域の風が強い（気象庁：${w.text}）` }); }
    }
  }
  // 暑さ指数（夏の期間だけ）：環境省の予測値を優先し、なければ推定
  const tMaxDay = Math.max(...slots.map((x) => x.temp).filter(Number.isFinite));
  if (wbgtSeason(day, tMaxDay)) {
    for (const x of slots) {
      const official = wbgtSlot(wbgt?.points, day, x.hh);
      x.wbgt = official ?? wbgtEstimate(x.tModel, x.rh, x.sr, x.wind);
      if (x.wbgt === null) continue;
      const lv = x.wbgt >= th.wbgtStop ? 2 : x.wbgt >= th.wbgtCaution ? 1 : 0;
      if (lv) { x.level = Math.max(x.level, lv); x.why.push({ lv, text: `暑さ指数（${x.wbgt.toFixed(1)}${lv === 2 ? "・危険" : ""}）` }); }
    }
  }
  // 現場ごとに足した基準（時間ごと）
  for (const r of rules.filter((r) => RULE_ITEMS[r.item][2] === "hour")) {
    for (const x of slots) {
      const v = { wind: x.wind, gust: x.gust, rain1h: x.rain, rain3h: x.rain3, temp: x.temp, wbgt: x.wbgt }[r.item];
      if (!ruleHit(r, v)) continue;
      const lv = r.level === "stop" ? 2 : 1;
      x.level = Math.max(x.level, lv);
      x.why.push({ lv, text: `${RULE_ITEMS[r.item][0]}（${v}${RULE_ITEMS[r.item][1]}・現場の基準）` });
    }
  }
  if (!slots.length || slots.every((x) => x.wind === null && x.rain === null)) return null;
  const di = (d.time || []).indexOf(day);
  const dayRain = val(d.precipitation_sum, di), daySnow = val(d.snowfall_sum, di);
  const dayWhy = [];
  if (dayRain !== null && dayRain >= th.rainDayStop) dayWhy.push({ lv: 2, text: `大雨（日${Math.round(dayRain)}mm）` });
  const prevDay = di > 0 ? val(d.precipitation_sum, di - 1) : null;
  const prevRain = dayRain !== null && prevDay !== null ? Math.round((dayRain + prevDay) * 10) / 10 : null;
  for (const r of rules.filter((r) => RULE_ITEMS[r.item][2] === "day")) {
    const v = { precipDay: dayRain, prevRain, snowDay: daySnow }[r.item];
    if (ruleHit(r, v)) dayWhy.push({ lv: r.level === "stop" ? 2 : 1, text: `${RULE_ITEMS[r.item][0]}（${Math.round(v)}${RULE_ITEMS[r.item][1]}・現場の基準）` });
  }
  if (daySnow !== null) { if (daySnow >= th.snowStop) dayWhy.push({ lv: 2, text: `大雪（日${Math.round(daySnow)}cm）` }); else if (daySnow >= th.snowCaution) dayWhy.push({ lv: 1, text: `雪（日${Math.round(daySnow)}cm）` }); }
  if (jma?.early?.length) dayWhy.push({ lv: 1, text: `警報級の可能性（気象庁：${jma.early.map((e) => `${e.kind}〔${e.lv}〕`).join("・")}）` });
  return { day, slots, dayWhy, dayRain, daySnow };
}
// 直近24時間に、その市町村で震度4以上を観測したか。ボードの「明日」の判定と同じく△（作業前に点検）とする
// 戻り値：震度の文字（なければ ""）。市町村コードがない・一覧を読めないときは null（未確認）
function siteQuakeAfter(list, place, now = Date.now()) {
  if (!Array.isArray(list) || !place?.areaCode) return null;
  let max = "";
  for (const q of list) {
    const at = Date.parse(q?.at || q?.rdt || "");
    if (!(at >= now - 24 * 3600e3 && at <= now + 3600e3)) continue;
    const here = quakeHere(q, place.areaCode);
    if (shindoRank(here) > shindoRank(max || "x")) max = here;
  }
  return shindoRank(max) >= shindoRank("4") ? shindoLabel(max) : "";
}
function siteMessage(rec, p, warns, quake = "") {
  const mark = ["○", "△", "×"];
  const dayLv = Math.max(0, quake ? 1 : 0, ...p.dayWhy.map((x) => x.lv));
  const lv = Math.max(dayLv, ...p.slots.map((x) => x.level));
  const am = p.slots.filter((x) => x.hh < 12), pm = p.slots.filter((x) => x.hh >= 12);
  const part = (arr, name) => arr.length ? `${name}${mark[Math.max(dayLv, ...arr.map((x) => x.level))]}` : "";
  // 理由：重い順に、最初に出てくる時刻を添えて最大3つ
  const seen = new Map();
  p.slots.forEach((x) => x.why.forEach((w) => { const k = w.text.replace(/（.*$/, ""); if (!seen.has(k) || seen.get(k).lv < w.lv) seen.set(k, { ...w, hh: seen.get(k)?.hh ?? x.hh }); }));
  const reasons = [...p.dayWhy.map((w) => ({ ...w, hh: null })), ...[...seen.values()]].sort((a, b) => b.lv - a.lv).slice(0, 3)
    .map((w) => w.hh === null ? w.text : `${w.text}${w.hh}時〜`);
  // いちばん長く基準内が続く時間帯
  let best = null, run = null;
  if (dayLv < 2) p.slots.forEach((x) => { if (x.level) { run = null; return; } run = run ? { ...run, to: x.hh + 1 } : { from: x.hh, to: x.hh + 1 }; if (!best || run.to - run.from > best.to - best.from) best = run; });
  const [, mo, dd] = p.day.split("-").map(Number);
  const head = ["基準内", "注意", "中止検討"][lv];
  const body = [
    [part(am, "午前"), part(pm, "午後")].filter(Boolean).join(" ") + (reasons.length ? "｜" + reasons.join("・") : ""),
    quake ? `震度${quake}の地震後：作業前に足場・地山を点検` : quake === null ? "地震情報は未確認です" : "",
    best && lv ? `作業しやすい：${best.from}〜${best.to}時` : "",
    warns.length ? `発表中：${warns.map((w) => w.name).join("・")}` : "",
    "参考の目安です。最終判断は気象庁の発表と現地で。",
  ].filter(Boolean).join("\n");
  return { title: `🏗 明日${mo}/${dd}の現場：${head}（${rec.place.areaLabel || rec.place.name}）`, body, tag: "site", url: pushUrl(rec, "site") };
}
async function checkSite(st, subs, t, env = {}) {
  const now = jstParts(t);
  const warnCache = {};
  let wbgtCache, quakeList;
  for (const [key, rec] of subs) {
    const s = rec.prefs.site;
    if (rec.dead || !s || rec.place.lat === null || rec.lastSite === now.day) continue;
    const at = Number(s.slice(0, 2)) * 60;
    if (now.mins < at || now.mins >= at + 30) continue;
    try {
      const m = Number(now.day.slice(5, 7));
      if (wbgtCache === undefined && m >= 4 && m <= 10) wbgtCache = await wbgtAll().catch(() => null);
      const p = await sitePlan(rec.place.lat, rec.place.lon, rec.prefs.th, rec.place.amedas ? wbgtPick(wbgtCache, [rec.place.amedas]) : null, rec.prefs.rules || [], rec.place);
      if (!p) continue;
      rec.lastSite = now.day;
      await st.patchSub(key, rec.updated, { lastSite: now.day });
      const oc = rec.place.officeCode;
      if (oc && warnCache[oc] === undefined) warnCache[oc] = await getJson(`${JMA}/warning/data/r8/${oc}.json`).catch(() => null);
      const warns = oc && warnCache[oc] ? activeWarnings(warnCache[oc], rec.place).filter((w) => w.level >= 3 || w.name === "雷注意報") : [];
      if (quakeList === undefined) quakeList = await getJson(`${JMA}/quake/data/list.json`).catch(() => null);
      await sendPush(st, key.slice(4), rec, siteMessage(rec, p, warns, siteQuakeAfter(quakeList, rec.place, t)), env);
    } catch (e) {}
  }
}

// ---------------- 雪かき予報 ----------------
// ボードの「明朝の雪かき目安」と同じ計算：Open-Meteo の毎時降雪量で、21時〜翌7時（10時間）を合計する
async function snowPlan(lat, lon) {
  const q = new URLSearchParams({ latitude: lat, longitude: lon, hourly: "snowfall,temperature_2m", timezone: "Asia/Tokyo", forecast_days: "2" });
  const r = await fetch(`https://api.open-meteo.com/v1/forecast?${q}`, { cf: { cacheTtl: 600, cacheEverything: true } });
  if (!r.ok) throw new Error(`Open-Meteo HTTP ${r.status}`);
  const h = (await r.json()).hourly || {};
  const idx = new Map((h.time || []).map((t, i) => [t, i]));
  const today = jstParts().day, tomorrow = jstParts(Date.now() + 86400e3).day;
  const at = (hh) => idx.get(hh < 24 ? `${today}T${String(hh).padStart(2, "0")}:00` : `${tomorrow}T${String(hh - 24).padStart(2, "0")}:00`);
  const rows = [];
  for (let hh = 21; hh < 31; hh++) {
    const i = at(hh + 1); // 区間の終わりの時刻の値が、その1時間の降雪量
    const v = Number(h.snowfall?.[i]), t = Number(h.temperature_2m?.[at(hh)]);
    if (!Number.isFinite(v)) return null;
    rows.push({ hh: hh % 24, snow: v, temp: Number.isFinite(t) ? t : null });
  }
  const total = rows.reduce((a, b) => a + b.snow, 0);
  const peak = Math.max(...rows.map((r) => r.snow));
  const pi = rows.findIndex((r) => r.snow === peak);
  const wet = rows.filter((r) => r.snow > 0 && r.temp !== null);
  const meanT = wet.length ? wet.reduce((a, b) => a + b.temp, 0) / wet.length : null;
  const seven = Number(h.temperature_2m?.[at(31)]);
  return { total: Math.round(total * 10) / 10, peak: Math.round(peak * 10) / 10, peakAt: rows[pi].hh, meanT, seven: Number.isFinite(seven) ? seven : null };
}
function snowQuality(meanT) {
  if (meanT === null) return "";
  if (meanT >= -1) return "湿った重い雪";
  if (meanT <= -6) return "軽い雪";
  return "";
}
async function checkSnow(st, subs, t, env = {}) {
  const now = jstParts(t);
  for (const [key, rec] of subs) {
    const s = rec.prefs.snow;
    if (rec.dead || !s || rec.place.lat === null || rec.lastSnow === now.day) continue;
    const [h, mi] = s.split(":").map(Number), at = h * 60 + mi;
    if (now.mins < at || now.mins >= at + 30) continue;
    try {
      const p = await snowPlan(rec.place.lat, rec.place.lon);
      if (!p) continue;
      rec.lastSnow = now.day;
      await st.patchSub(key, rec.updated, { lastSnow: now.day });
      if (p.total < rec.prefs.snowMin) continue;
      const level = p.total >= rec.prefs.snowMin * 2 ? "多め" : "必要";
      const q = snowQuality(p.meanT);
      await sendPush(st, key.slice(4), rec, {
        title: `❄ 明朝の雪かき ${level}：約${p.total}cm（${rec.place.areaLabel || rec.place.name}）`,
        body: [`今夜21時〜明朝7時の予想降雪量 ${p.total}cm（目安 ${rec.prefs.snowMin}cm）`,
          p.peak > 0 ? `降雪のピーク ${p.peakAt}時台（毎時${p.peak}cm）` : "",
          [p.seven !== null ? `明朝7時 ${Math.round(p.seven * 10) / 10}℃` : "", q].filter(Boolean).join("・")].filter(Boolean).join("\n"),
        tag: "snow",
        url: pushUrl(rec, "forecast"),
      }, env);
    } catch (e) {}
  }
}

// ---------------- AMeDAS record ----------------
async function recordAmedas(st, t) {
  const stations = (await st.get("stations")) || {};
  const ids = Object.keys(stations);
  if (!ids.length) return;
  // drop stations nobody asked for in 45 days（現場の記録で、しばらくボードを開かなくても止まらないように）
  const cut = Date.now() - 45 * 86400e3;
  let changed = false;
  ids.forEach((id) => { if (stations[id] < cut) { delete stations[id]; changed = true; } });
  if (changed) await st.put("stations", stations);
  const latest = new Date((await (await fetch(`${JMA}/amedas/data/latest_time.txt`)).text()).trim());
  if (isNaN(latest)) return;
  // record the value on the hour's :00 (precipitation1h then covers the whole previous hour)
  const hourMark = new Date(Math.floor((latest.getTime() + JST) / 3600e3) * 3600e3 - JST);
  const jp = jstParts(hourMark.getTime());
  const stamp = jp.ymd + jp.hh + "0000";
  const map = await getJson(`${JMA}/amedas/data/map/${stamp}.json`);
  // 0時の値は前日の24時として記録する（1時間降水量の日合計が気象庁と同じ区切りになる）
  const slot = jp.hh === "00" ? { ymd: jstParts(hourMark.getTime() - 3600e3).ymd, hh: "24" } : jp;
  const key = "am:" + slot.ymd;
  const day = (await st.get(key)) || {};
  const v = (o, k) => (Array.isArray(o?.[k]) && o[k][0] !== null && (o[k][1] === 0 || o[k][1] === 1) ? o[k][0] : null); // [value, quality flag]; 0 正常・1 準正常
  for (const id of Object.keys(stations)) {
    const o = map[id];
    if (!o) continue;
    (day[id] = day[id] || {})[slot.hh] = [v(o, "temp"), v(o, "precipitation1h"), v(o, "snow"), v(o, "wind")];
  }
  await st.put(key, day);
  // 古い「今日のひとこと」の控えを片付ける（2日より前）
  if (jp.hh === "03") {
    for (const pre of ["hk", "ov:"]) {
      const old = await st.list(pre, 500);
      for (const [k, v] of Object.entries(old)) if (!v || Date.now() - (v.at || 0) > 2 * 86400e3) await st.del(k);
    }
    const cut70 = jstParts(Date.now() - 70 * 86400e3).ymd;
    for (const pre of ["fc:", "am:"]) {
      const keys = Object.keys(await st.list(pre, 400)).filter((k) => k.slice(3) < cut70);
      for (const k of keys) await st.del(k);
    }
  }
  // 1時台：前日の日まとめを地点ごとに長く残す（毎時の記録は70日で消えるため。現場の調査期間の記録に使う）
  if (jp.hh === "01") await recordDaily(st, Object.keys(stations), jstParts(hourMark.getTime() - 86400e3).ymd).catch(() => {});
  // 17時台：明日の予報（最高・最低気温）を当たり具合の記録用に保存する
  if (jp.hh === "17") await recordForecast(st, stations).catch(() => {});
}
// 毎時の記録（{ "01": [気温, 1時間降水量, 積雪深, 風速], …, "24": … }）を1日にまとめる
function daySummary(h) {
  if (!h) return null;
  const rows = Object.entries(h).sort(([a], [b]) => a.localeCompare(b));
  const col = (i) => rows.map(([, r]) => r[i]).filter((x) => x !== null && x !== undefined);
  const temp = col(0), rain = col(1), snow = col(2), wind = col(3);
  const r1 = (x) => Math.round(x * 10) / 10;
  return { hours: rows.length, tmax: temp.length ? Math.max(...temp) : null, tmin: temp.length ? Math.min(...temp) : null,
    rain: rain.length ? r1(rain.reduce((a, b) => a + b, 0)) : null, rainMax: rain.length ? Math.max(...rain) : null,
    snowMax: snow.length ? Math.max(...snow) : null, windMax: wind.length ? Math.max(...wind) : null };
}
const AD_KEYS = ["hours", "tmax", "tmin", "rain", "rainMax", "snowMax", "windMax"];
async function recordDaily(st, ids, ymd) {
  const day = await st.get("am:" + ymd);
  if (!day) return;
  for (const id of ids) {
    const sum = daySummary(day[id]);
    if (!sum) continue;
    const key = "ad:" + id, log = (await st.get(key)) || {};
    log[ymd] = AD_KEYS.map((k) => sum[k]);
    const dates = Object.keys(log).sort();
    while (dates.length > 800) delete log[dates.shift()];
    await st.put(key, log);
  }
}
// 作業時間（ws〜we時）だけの観測値：予報の判定と比べるために使う（v22.80）。風と気温は各時の始まり、雨は終わりの時刻の値。
// 気温が1℃以下の時間の降水は雪とみなし、雨量には入れない
function workSummary(h, ws, we, prevH = null) {
  const w = [], t = [], r = [];
  for (let x = ws; x < we; x++) {
    const a = x === 0 ? (h?.["00"] || prevH?.["24"]) : h?.[String(x).padStart(2, "0")];
    const b = h?.[String(x + 1).padStart(2, "0")];
    if (Number.isFinite(a?.[3])) w.push(a[3]);
    if (Number.isFinite(a?.[0])) t.push(a[0]);
    if (Number.isFinite(b?.[1]) && !(b[0] !== null && b[0] <= 1)) r.push(b[1]);
  }
  return { n: w.length, wind: w.length ? Math.max(...w) : null, rainH: r.length ? Math.max(...r) : 0, tmin: t.length ? Math.min(...t) : null, tmax: t.length ? Math.max(...t) : null };
}
// 期間の日ごとの観測値：日まとめがあればそれを、なければ（直近70日の）毎時の記録から計算する
async function siteWeather(st, id, from, to, hours = null) {
  const ymds = [];
  for (let t = Date.parse(`${from.slice(0, 4)}-${from.slice(4, 6)}-${from.slice(6, 8)}T00:00:00Z`), end = Date.parse(`${to.slice(0, 4)}-${to.slice(4, 6)}-${to.slice(6, 8)}T00:00:00Z`); t <= end && ymds.length < 400; t += 86400e3) {
    ymds.push(new Date(t).toISOString().slice(0, 10).replace(/-/g, ""));
  }
  const prevYmd = (ymd) => new Date(Date.parse(`${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}T00:00:00Z`) - 86400e3).toISOString().slice(0, 10).replace(/-/g, "");
  const log = (await st.get("ad:" + id)) || {};
  const cut70 = jstParts(Date.now() - 69 * 86400e3).ymd;
  const cut35 = jstParts(Date.now() - 35 * 86400e3).ymd; // 作業時間だけの値は、直近35日まで
  const needSet = new Set();
  ymds.forEach((y) => {
    if ((!log[y] && y >= cut70) || (hours && y >= cut35)) needSet.add(y);
    if (hours && hours[0] === 0 && y >= cut35) {
      const py = prevYmd(y);
      if (py >= cut70) needSet.add(py);
    }
  });
  const got = needSet.size ? await st.getMany([...needSet].map((y) => "am:" + y)) : {};
  return ymds.map((ymd) => {
    const hr = got["am:" + ymd]?.[id], prevHr = hours?.[0] === 0 ? got["am:" + prevYmd(ymd)]?.[id] : null;
    const w = hours && (hr || prevHr) && ymd >= cut35 ? { w: workSummary(hr, hours[0], hours[1], prevHr) } : {};
    if (log[ymd]) return { date: ymd, ...Object.fromEntries(AD_KEYS.map((k, i) => [k, log[ymd][i]])), ...w };
    const sum = daySummary(hr);
    return sum ? { date: ymd, ...sum, ...w } : { date: ymd, hours: 0 };
  });
}
async function amedasHistory(st, id, days) {
  const keys = [];
  for (let i = days - 1; i >= 0; i--) keys.push("am:" + jstParts(Date.now() - i * 86400e3).ymd);
  const got = await st.getMany(keys);
  return keys.map((k) => {
    const h = got[k]?.[id] || null;
    const ymd = k.slice(3);
    if (!h) return { date: ymd, hours: 0 };
    const rows = Object.entries(h).sort(([a], [b]) => a.localeCompare(b));
    const col = (i) => rows.map(([, r]) => r[i]).filter((x) => x !== null && x !== undefined);
    const temp = col(0), rain = col(1), snow = col(2), wind = col(3);
    const r1 = (x) => Math.round(x * 10) / 10;
    return {
      date: ymd, hours: rows.length,
      tmax: temp.length ? Math.max(...temp) : null, tmin: temp.length ? Math.min(...temp) : null,
      rain: rain.length ? r1(rain.reduce((a, b) => a + b, 0)) : null,
      snow: snow.length ? snow[snow.length - 1] : null, snowMax: snow.length ? Math.max(...snow) : null,
      windMax: wind.length ? Math.max(...wind) : null,
    };
  });
}

// ---------------- 予報の当たり具合 ----------------
// 前日17時台の予報を「fc:対象日」に保存：{ 地点: { j:[最低,最高]（気象庁の地点予報）, o:[最低,最高]（Open-Meteo） } }
let amedasTable = null;
async function recordForecast(st, stations) {
  const ids = Object.keys(stations || {});
  if (!ids.length) return;
  const target = jstParts(Date.now() + 86400e3);
  const out = {};
  // 気象庁：登録された府県予報区の予報（気温は地点ごと。対象の観測所が予報地点のときだけ入る）
  const offices = Object.keys((await st.get("offices")) || {});
  for (const off of offices) {
    try {
      const fc = await jmaFcJson("forecast", off);
      const ts = fc?.[0]?.timeSeries?.[2];
      if (!ts) continue;
      const iMin = (ts.timeDefines || []).findIndex((t) => String(t).startsWith(target.day + "T00"));
      const iMax = (ts.timeDefines || []).findIndex((t) => String(t).startsWith(target.day + "T09"));
      for (const a of ts.areas || []) {
        const id = a.area?.code;
        if (!ids.includes(id)) continue;
        const lo = Number(a.temps?.[iMin]), hi = Number(a.temps?.[iMax]);
        (out[id] = out[id] || {}).j = [iMin >= 0 && a.temps?.[iMin] !== "" && Number.isFinite(lo) ? lo : null, iMax >= 0 && a.temps?.[iMax] !== "" && Number.isFinite(hi) ? hi : null];
      }
    } catch (e) {}
  }
  // Open-Meteo：観測所の位置の予報（ボードの予報の元データ）
  try {
    amedasTable = amedasTable || await cachedJson(`${JMA}/amedas/const/amedastable.json`, 86400);
    const pts = ids.map((id) => [id, amedasTable[id]]).filter(([, a]) => a && a.lat && a.lon);
    for (let k = 0; k < pts.length; k += 30) {
      const part = pts.slice(k, k + 30);
      const deg = (v) => Math.round((v[0] + v[1] / 60) * 10000) / 10000;
      const q = new URLSearchParams({ latitude: part.map(([, a]) => deg(a.lat)).join(","), longitude: part.map(([, a]) => deg(a.lon)).join(","), daily: "temperature_2m_max,temperature_2m_min", timezone: "Asia/Tokyo", forecast_days: "3" });
      const r = await fetch(`https://api.open-meteo.com/v1/forecast?${q}`);
      if (!r.ok) continue;
      let j = await r.json();
      if (!Array.isArray(j)) j = [j];
      part.forEach(([id], n) => {
        const d = j[n]?.daily;
        const i = (d?.time || []).indexOf(target.day);
        if (i < 0) return;
        const lo = d.temperature_2m_min?.[i], hi = d.temperature_2m_max?.[i];
        (out[id] = out[id] || {}).o = [Number.isFinite(lo) ? lo : null, Number.isFinite(hi) ? hi : null];
      });
    }
  } catch (e) {}
  if (Object.keys(out).length) await st.put("fc:" + target.ymd, { at: Date.now(), d: out });
}
async function accuracy(st, id, days) {
  const obs = await amedasHistory(st, id, days);
  const got = await st.getMany(obs.map((o) => "fc:" + o.date));
  const rows = obs.map((o) => {
    const f = got["fc:" + o.date]?.d?.[id] || {};
    return { date: o.date, hours: o.hours, tmax: o.tmax, tmin: o.tmin, j: f.j || null, o: f.o || null };
  });
  const stat = (src, k) => {
    const diffs = rows.filter((r) => r.hours >= 20 && r[src] && r[src][k] !== null && r[k === 0 ? "tmin" : "tmax"] !== null)
      .map((r) => r[k === 0 ? "tmin" : "tmax"] - r[src][k]);
    if (!diffs.length) return { n: 0 };
    const r1 = (x) => Math.round(x * 10) / 10;
    return { n: diffs.length, bias: r1(diffs.reduce((a, b) => a + b, 0) / diffs.length), mae: r1(diffs.reduce((a, b) => a + Math.abs(b), 0) / diffs.length) };
  };
  return { rows, summary: { j: { min: stat("j", 0), max: stat("j", 1) }, o: { min: stat("o", 0), max: stat("o", 1) } } };
}

// ---------------- まとめ取得（ボードの表示を速くする） ----------------
// 地域表・府県予報・警報を1回の問い合わせで返す。Cloudflare の中で少しの間とっておき、気象庁への問い合わせを減らす。
async function cachedJson(url, ttl) {
  const r = await fetch(url, { cf: { cacheTtl: ttl, cacheEverything: true }, headers: { "User-Agent": "Mozilla/5.0 (weather-board; personal use)" } });
  if (!r.ok) throw new Error(`${url} HTTP ${r.status}`);
  // JR北海道の JSON は先頭に BOM が付くので取り除いてから読む
  return JSON.parse((await r.text()).replace(/^\uFEFF/, ""));
}
async function bundle(office) {
  const out = { ok: true, at: Date.now() };
  const jobs = [
    cachedJson(`${JMA}/common/const/area.json`, 86400).then((v) => { out.area = v; }),
  ];
  if (/^\d{6}$/.test(office)) {
    jobs.push(jmaFcJson("forecast", office).then((v) => { out.forecast = v; }).catch(() => {}));
    jobs.push(cachedJson(`${JMA}/warning/data/r8/${office}.json`, 60).then((v) => { out.warning = Array.isArray(v) ? v : [v]; }).catch(() => {}));
  }
  await Promise.all(jobs.map((j) => j.catch(() => {})));
  return out;
}

// ---------------- 交通（事実の状態だけを扱い、詳しくは公式ページへ） ----------------
// JR北海道：公式の運行情報ページが読む状態（地域ごとの 0/1…）だけを使う。文章は転載しない。
const JR_AREAS = [["spo", "札幌近郊"], ["doo", "道央"], ["donan", "道南"], ["dohoku", "道北"], ["doto", "道東"], ["shin", "北海道新幹線"]];
async function traffic() {
  const out = { ok: true, at: Date.now(), jr: null };
  try {
    const top = await cachedJson("https://www3.jrhokkaido.co.jp/webunkou/json/top/top.json", 120);
    const pick = (d) => d && d.status ? JR_AREAS.map(([k, name]) => ({ key: k, name, status: Number(d.status[k]) || 0 })) : [];
    out.jr = { time: String(top.time || ""), today: pick(top.today), tomorrow: pick(top.tomorrow), tomorrowDate: String(top.tomorrow?.dateText || "") };
  } catch (e) { out.jr = { error: "JR北海道の運行状況を取得できませんでした" }; }
  return out;
}

// ---------------- 高速道路（iHighway の公開 JSON・自分の端末だけ） ----------------
// iHighway（NEXCO西日本の全国の高速道路交通情報。北海道は area01）を裏方で受け取り、北海道の分だけ要約して返す。
// 各サイトの規約に配慮し、だれでも使える中継にはしない：Cloudflare の設定に置いた鍵（HIGHWAY_KEY）と同じ鍵を
// 送ってきた端末にだけ返す（ボードでは鍵を入れた自分の端末だけに表示）。5分ごとに更新される情報なので5分使い回す。
const HW_CATS = { closed: ["通行止め", 3], ramp: ["IC閉鎖", 3], chain: ["チェーン規制", 3], snowTires: ["冬用タイヤ規制", 2], speed: ["速度規制", 2],
  accident: ["事故", 2], jam: ["渋滞", 1], laneRestriction: ["車線規制", 1], snowPlow: ["除雪作業", 1], antifreeze: ["凍結防止剤散布", 1], broken: ["故障車", 1], underRegulation: ["規制中", 1] };
const HW_ROADS = ["道央道", "札樽道", "道東道", "後志道", "深川留萌道", "函館新道", "函館江差道", "日高道", "旭川紋別道", "十勝オホーツク道", "帯広広尾道", "黒松内新道", "名寄美深道路", "音中道路", "豊富バイパス", "幌富バイパス"];
const IHW_URL = "https://www.ihighway.jp/datas/json/traffic.json";
// JARTIC（道路交通情報Now!!）：iHighway に載らない道路（函館新道・旭川紋別道など）の通行止めだけを補う（v22.67）。
// 規約により第三者へは見せない。鍵を確かめた本人の端末への表示と通知だけに使い、取得は5分に1回まで。
const JARTIC = "https://www.jartic.or.jp/d/traffic_info/r1";
const IHW_ROADS = new Set(["道央道", "札樽道", "道東道", "後志道", "深川留萌道"]); // iHighway で確認できている路線
function jarticParse(j) {
  const n = (x) => String(x || "").normalize("NFKC").replace(/[~〜～]/g, "↔").trim();
  const all = [];
  for (const f of (Array.isArray(j?.features) ? j.features : [])) {
    const p = f?.properties || {};
    if (!/通行止/.test(p.rd || "")) continue;
    const r = n(p.r), road = r.split(/[ →↔]/)[0].replace(/[・･]/g, "").replace(/自動車道$/, "道");
    const toward = (r.match(/(\S+方面)$/) || [])[1] || "";
    const sec = n(p.i), span = /[→↔]/.test(sec);
    if (road) all.push({ road, title: span || !toward ? sec : `${sec} ${toward}`, ends: sec.split(/[→↔]/).map((x) => x.trim()), span, dir: n(p.d).replace(/^上下$/, "上下線"), reason: n(p.c) });
  }
  const out = new Map();
  for (const e of all) {
    // 区間の通行止めがあれば、その端の IC だけの行は省く
    if (!e.span && all.some((x) => x.span && x.road === e.road && x.dir === e.dir && x.ends.includes(e.ends[0]))) continue;
    out.set([e.road, e.title, e.dir].join("#"), { road: e.road, title: e.title, dir: e.dir, reason: e.reason });
  }
  return [...out.values()];
}
async function jarticClosures() {
  try {
    const { target } = await cachedJson(`${JARTIC}/target.json`, 300);
    const m = String(target || "").match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/);
    if (!m) throw new Error("時刻の形が違います");
    const at = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 9, +m[5]);
    if (Date.now() - at > 40 * 60e3) throw new Error("情報が古い");
    const j = await cachedJson(`${JARTIC}/${target}/d/301/A01.json`, 300);
    if (!Array.isArray(j?.features)) throw new Error("形が変わっています");
    return { ok: true, at, items: jarticParse(j) };
  } catch (e) { return { ok: false, error: String(e?.message || e).replace(/https?:\S+/g, "").trim().slice(0, 60), items: [] }; }
}
async function sha256hex(t) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(t || "")));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
// 知らせるのは通行止め・IC閉鎖・チェーン規制だけ。同じ区間の上り下りは1件にまとめる
const HW_NOTIFY = new Set(["closed", "ramp", "chain"]);
async function hwEvents() {
  const j = await cachedJson(IHW_URL, 300);
  const a = j?.area01 || {};
  const out = new Map();
  for (const grp of [a.trafficInfo || {}, a.otherTrafficInfo || {}]) {
    for (const [cat, roads] of Object.entries(grp)) {
      if (!HW_NOTIFY.has(cat) || !Array.isArray(roads)) continue;
      for (const road of roads) for (const it of (road?.info || [])) {
        const name = String(road.roadName || ""), title = String(it.title || "");
        const ends = title.split("→").map((x) => x.trim());
        const k = [cat, name, ends.length === 2 ? [...ends].sort().join("|") : title].join("#");
        const prev = out.get(k);
        if (prev) { if (ends.length === 2 && prev.title !== title) { prev.title = `${ends[1]}↔${ends[0]}`; prev.dir = "上下線"; } continue; }
        out.set(k, { label: HW_CATS[cat][0], road: name, title, dir: String(it.direction || ""), reason: String(it.reason || "") });
      }
    }
  }
  // iHighway に載らない道路は JARTIC から（同じ道路を両方から出すと二重に知らせるので、載る路線は使わない）
  const jt = await jarticClosures();
  for (const it of jt.items) {
    if (IHW_ROADS.has(it.road)) continue;
    const ends = it.title.split("→").map((x) => x.trim());
    const k = ["closed", it.road, ends.length === 2 ? [...ends].sort().join("|") : it.title, "J"].join("#");
    const prev = out.get(k);
    if (prev) { if (prev.title !== it.title || prev.dir !== it.dir) { if (ends.length === 2) prev.title = `${ends[1]}↔${ends[0]}`; prev.dir = "上下線"; } continue; }
    out.set(k, { label: "通行止め", road: it.road, title: it.title, dir: it.dir, reason: it.reason });
  }
  out.jarticOk = jt.ok;
  out.jartic = jt;
  return out;
}
const hwLine = (e) => `${e.road} ${e.title}${e.dir ? `（${e.dir}）` : ""}${e.reason ? ` ${e.reason}` : ""}`.slice(0, 80);
async function checkHighway(st, subs, env = {}) {
  const targets = subs.filter(([, r]) => !r.dead && r.prefs.hw && r.hwKeyHash);
  if (!targets.length || !env.HIGHWAY_KEY) return;
  const want = await sha256hex(env.HIGHWAY_KEY);
  let ev;
  try { ev = await hwEvents(); } catch (e) { return; }
  // 読めているかだけを残す（内容は残さない）
  await st.put("jarticStat", { t: Date.now(), ok: ev.jartic.ok, at: ev.jartic.at || 0, n: ev.jartic.items.length, error: ev.jartic.error || "" });
  for (const [key, rec] of targets) {
    if (rec.dead || rec.hwKeyHash !== want) continue; // 鍵を変えたら、登録し直した端末だけに送る
    const roads = rec.prefs.hwRoads || [];
    const mine = [...ev.entries()].filter(([, e]) => !roads.length || roads.includes(e.road));
    const cur = new Map(mine);
    const info = rec.hwInfo || {};
    if (!rec.hwSeen) { // はじめての確認は、今ある分を覚えるだけ（一覧はボードで見られる）
      rec.hwSeen = [...cur.keys()]; rec.hwMiss = {}; rec.hwInfo = Object.fromEntries(mine.map(([k, e]) => [k, hwLine(e)]));
      await st.patchSub(key, rec.updated, { hwSeen: rec.hwSeen, hwMiss: rec.hwMiss, hwInfo: rec.hwInfo });
      continue;
    }
    const seen = new Set(rec.hwSeen), miss = rec.hwMiss || {};
    const added = mine.filter(([k]) => !seen.has(k));
    const cleared = [];
    for (const k of seen) {
      if (cur.has(k)) { delete miss[k]; continue; }
      if (k.endsWith("#J") && !ev.jarticOk) continue; // JARTIC が読めないときは「解除」とみなさない
      miss[k] = (miss[k] || 0) + 1;
      if (miss[k] >= 2) { cleared.push(k); delete miss[k]; } // 一瞬消えただけで「解除」と言わないよう、2回続けて無いときだけ
    }
    for (const [k, e] of mine) info[k] = hwLine(e);
    try {
      if (added.length) {
        const labels = [...new Set(added.map(([, e]) => e.label))].join("・");
        await sendPush(st, key.slice(4), rec, { title: `🚧 高速道路：${labels}`, body: added.slice(0, 4).map(([, e]) => hwLine(e)).join("\n") + (added.length > 4 ? `\nほか${added.length - 4}件` : ""), tag: "hw", urgent: true, url: pushUrl(rec, "road") }, env);
      }
      if (!rec.dead && cleared.length) {
        await sendPush(st, key.slice(4), rec, { title: "✅ 高速道路：解除", body: cleared.slice(0, 4).map((k) => info[k] || k.split("#")[1]).join("\n") + (cleared.length > 4 ? `\nほか${cleared.length - 4}件` : ""), tag: "hw-clear", url: pushUrl(rec, "road") }, env);
      }
    } catch (e) {}
    if (rec.dead) continue;
    for (const k of cleared) delete info[k];
    rec.hwSeen = [...new Set([...cur.keys(), ...[...seen].filter((k) => !cur.has(k) && !cleared.includes(k))])];
    rec.hwMiss = miss;
    rec.hwInfo = Object.fromEntries(Object.entries(info).filter(([k]) => rec.hwSeen.includes(k)));
    await st.patchSub(key, rec.updated, { hwSeen: rec.hwSeen, hwMiss: rec.hwMiss, hwInfo: rec.hwInfo });
  }
}
function sameKey(a, b) {
  a = String(a || ""); b = String(b || "");
  if (!a || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function highway(env, request) {
  if (!env.HIGHWAY_KEY) return { ok: false, setup: true, error: "裏方に高速道路の鍵が設定されていません" };
  if (!sameKey(request.headers.get("X-Board-Key"), env.HIGHWAY_KEY)) return { ok: false, denied: true, error: "この端末の鍵が正しくありません" };
  try {
    const j = await cachedJson(IHW_URL, 300);
    const a = j?.area01 || {};
    const items = [];
    for (const grp of [a.trafficInfo || {}, a.otherTrafficInfo || {}]) {
      for (const [cat, roads] of Object.entries(grp)) {
        if (!Array.isArray(roads)) continue;
        const [label, lv] = HW_CATS[cat] || [cat, 1];
        for (const road of roads) for (const it of (road?.info || [])) {
          items.push({ cat, label, lv, road: String(road.roadName || ""), title: String(it.title || ""), dir: String(it.direction || ""), reason: String(it.reason || ""), detail: String(it.detail || "").replace(/\s+/g, " ").slice(0, 120) });
        }
      }
    }
    const jt = await jarticClosures();
    const shut = new Set(items.filter((x) => x.cat === "closed").map((x) => x.road));
    for (const it of jt.items) {
      if (shut.has(it.road)) continue; // iHighway に同じ道路の通行止めがあれば、そちらに任せる
      items.push({ cat: "closed", label: HW_CATS.closed[0], lv: 3, road: it.road, title: it.title, dir: it.dir, reason: it.reason, detail: "", src: "JARTIC" });
    }
    items.sort((x, y) => y.lv - x.lv);
    return { ok: true, at: Date.now(), area: "北海道", source: "iHighway（NEXCO西日本）・JARTIC", jartic: { ok: jt.ok, at: jt.at || 0 }, count: items.length, items: items.slice(0, 60) };
  } catch (e) {
    return { ok: false, error: "高速道路の情報を取得できませんでした" };
  }
}

// ---------------- 今日のひとこと（AI） ----------------
// 同じ地域・同じ警報のあいだは30分使い回す（全員で共有）。キーは Cloudflare の設定（GEMINI_API_KEY）に置く。
const HITOKOTO_MODELS = ["gemini-4-helium", "gemini-3.5-flash-lite"];
async function gemini(key, prompt, cfg = {}) {
  for (const m of HITOKOTO_MODELS) {
    try {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { temperature: 0.3, thinkingConfig: { thinkingLevel: "MINIMAL" }, ...cfg } }),
      });
      if (!r.ok) continue;
      const j = await r.json();
      const text = (j.candidates?.[0]?.content?.parts || []).map((x) => x.text || "").join("").trim();
      if (text) return { text, model: m };
    } catch (e) {}
  }
  return { text: "", model: "" };
}

// ---------------- AI の文章の点検 ----------------
// AI には予報を作らせず、気象庁の発表を言い換えさせるだけ。保存する前に機械的に確かめる。
//  1) 数字の照合：AI の文章の数字が、材料（気象庁の発表）にすべてあるか（全角・半角、先頭の0、符号は区別しない）
//  2) 言い過ぎ：気象庁が使わない言い切り（安全・大丈夫・心配ない・必ず など）がないか
//  3) 警報：警報・注意報が出ているのに触れていない文章は出さない（ひとことのみ）
const toHalf = (s) => String(s || "").replace(/[０-９．－]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
const numsIn = (s) => (toHalf(s).match(/\d+(?:\.\d+)?/g) || []).map((x) => String(Number(x)));
const AI_NG = /(安全です|安全でしょう|安全なので|大丈夫|心配(は|も)?(あり|いり)ません|心配(は|も)?(ない|なし|無用|不要)|問題(は)?(ありません|ない|なし)|絶対|必ず|確実に)/;
function aiCheck(text, source, opt = {}) {
  const reasons = [];
  const allowed = new Set([...numsIn(source), ...(opt.extraNums || []).map((x) => String(Number(x)))]);
  const bad = [...new Set(numsIn(text).filter((n) => !allowed.has(n)))];
  if (bad.length) reasons.push(`発表にない数字：${bad.join("・")}`);
  const ng = String(text || "").match(AI_NG);
  if (ng) reasons.push(`言い過ぎの表現：${ng[0]}`);
  if (opt.warns && opt.warns.length) {
    const heads = opt.warns.map((w) => String(w).replace(/(特別警報|危険警報|警報|注意報)$/, "")).filter(Boolean);
    if (!heads.some((h) => String(text).includes(h))) reasons.push("警報・注意報に触れていない");
  }
  return { ok: !reasons.length, reasons };
}
// 弾いた文章は最後の30件だけ残す（/api/ai-log で見られる。中身は公開の気象情報だけ）
async function aiReject(st, kind, reasons, text) {
  const log = (await st.get("ai:rejects")) || [];
  log.unshift({ at: Date.now(), kind, reasons, text: String(text || "").slice(0, 300) });
  await st.put("ai:rejects", log.slice(0, 30));
}
// 点検の件数：日ごと・種類ごとに [1回で合格, 書き直して合格, 不合格, 作れず] を60日分
async function aiCount(st, kind, i) {
  const s = (await st.get("ai:stats")) || {}, day = jstParts().day;
  const d = s[day] || (s[day] = {});
  (d[kind] || (d[kind] = [0, 0, 0, 0]))[i]++;
  for (const k of Object.keys(s).sort().slice(0, -60)) delete s[k];
  await st.put("ai:stats", s);
}
// 作る → 点検 → だめなら理由を伝えて1回だけ作り直す → それでもだめなら出さない
async function aiWrite(st, key, kind, prompt, cfg, parse, source, opt = {}) {
  let last = { reasons: [] }, text = "";
  for (let i = 0; i < 2; i++) {
    const g = await gemini(key, i ? prompt + `\n\n【前回の出力は使えませんでした】理由：${last.reasons.join("、")}。材料にある数字と言葉だけで書き直してください。` : prompt, cfg);
    if (!g.text) { await aiCount(st, kind, 3).catch(() => {}); return { ok: false, error: "AI の文章を作れませんでした" }; }
    const out = parse(g.text);
    if (!out) { last = { reasons: ["形式が正しくない"] }; text = g.text; continue; }
    text = out.plain;
    last = aiCheck(out.plain, source, opt);
    if (opt.check) { last.reasons.push(...opt.check(out.plain)); last.ok = !last.reasons.length; }
    if (last.ok) { await aiCount(st, kind, i).catch(() => {}); return { ok: true, value: out.value, model: g.model, retried: i > 0 }; }
  }
  await aiCount(st, kind, 2).catch(() => {});
  // 現場の記録をもとにした文は、公開の点検記録に本文を残さない（理由だけ残す）
  await aiReject(st, kind, opt.secret ? last.reasons.map((r) => r.replace(/：.*$/, "")) : last.reasons, opt.secret ? "" : text).catch(() => {});
  return { ok: false, error: opt.failText || "AI の文章が気象庁の発表と合わなかったため表示しません", rejected: true, reasons: last.reasons };
}

// ---------------- 天気概況の3行要約（AI） ----------------
// 気象台の発表（1日3回ほど）ごとに1回だけ作り、発表が変わるまで全員で使い回す
const OV_WHEN = ["今日", "今夜", "明日", "あさって"];
// ---------------- 気象庁の平年値（日ごとの値） ----------------
// 「過去の気象データ検索」の平年値（日ごとの値・主な要素）を地点ごとに12か月分読み、JSON にまとめて保存する。
// 平年値は10年ごとの改訂（と時々の修正）しか変わらないので、保存は180日ごとに読み直すだけにする。
// 気象官署（5桁）は nml_sfc_d.php、アメダス（4桁）は nml_amd_d.php。列は見出しの文字で探す（官署は「最高気温」、アメダスは「日最高気温」）。
const NML_KEEP_MS = 180 * 86400e3;
const NML_COLS = [["prec", /^降水量/], ["mean", /^平均気温/], ["max", /^日?最高気温/], ["min", /^日?最低気温/], ["snow", /^降雪の深さ/]];
const nmlText = (h) => String(h || "").replace(/<br\s*\/?>/gi, " ").replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
function nmlParse(html) {
  // ページは表の入れ子なので、「要素」の見出しがある表だけを切り出してから行を読む
  const src = String(html);
  const at = src.search(/>\s*要素\s*</);
  if (at < 0) return null;
  const start = src.lastIndexOf("<table", at), end = src.indexOf("</table>", at);
  if (start < 0 || end < 0) return null;
  const rows = [...src.slice(start, end).matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((m) => [...m[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((c) => nmlText(c[1])));
  const head = rows.find((r) => r[0] === "要素");
  if (!head) return null;
  const idx = {};
  for (const [k, re] of NML_COLS) { const i = head.findIndex((h, j) => j > 0 && re.test(h)); if (i > 0) idx[k] = i; }
  const period = {};
  const pr = rows.find((r) => r[0] === "統計期間");
  if (pr) for (const [k, i] of Object.entries(idx)) { const m = String(pr[i] || "").match(/(\d{4})\D+(\d{4})/); if (m) period[k] = m[1] + "-" + m[2]; }
  const days = {};
  for (const r of rows) {
    const m = String(r[0] || "").match(/^(\d{1,2})日$/);
    if (!m) continue;
    const d = {};
    for (const [k, i] of Object.entries(idx)) {
      const v = String(r[i] || "").trim();
      // 「@」は参考値（平年差・平年比に使えない）、「///」などは値なし、降水量・降雪の「---」（平年値で0）と「--」は0
      d[k] = /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : (/^-{2,3}$/.test(v) && (k === "prec" || k === "snow") ? 0 : null);
    }
    days[Number(m[1])] = d;
  }
  return Object.keys(days).length ? { days, period, cols: Object.keys(idx) } : null;
}
async function jmaNormals(st, prec, block) {
  const key = `nml2:${prec}_${block}`; // v22.56：「---」を0として読み直すため保存の名前を変えた
  const kept = await st.get(key);
  if (kept && Date.now() - kept.at < NML_KEEP_MS) return kept;
  const kind = block.length === 5 ? "sfc" : "amd";
  const out = { prec, block, at: Date.now(), source: "気象庁 過去の気象データ検索 平年値（日ごとの値）", period: {}, days: {} };
  for (let m = 1; m <= 12; m++) {
    const url = `https://www.data.jma.go.jp/stats/etrn/view/nml_${kind}_d.php?prec_no=${prec}&block_no=${block}&year=&month=${m}&day=&view=p1`;
    const r = await fetch(url, { cf: { cacheTtl: 86400 } });
    if (!r.ok) throw new Error(`平年値の取得に失敗しました（${m}月 HTTP ${r.status}）`);
    const p = nmlParse(await r.text());
    if (!p) throw new Error(`平年値の表が見つかりません（${m}月）`);
    for (const [d, v] of Object.entries(p.days)) out.days[String(m).padStart(2, "0") + "-" + String(d).padStart(2, "0")] = v;
    if (m === 1) out.period = p.period;
  }
  await st.put(key, out);
  return out;
}

async function overview(st, env, office) {
  if (!/^\d{6}$/.test(office || "")) return { ok: false, error: "地域が分かりません" };
  const key = env.GEMINI_API_KEY;
  if (!key) return { ok: false, error: "AI のキーが未設定です", setup: true };
  const src = await jmaFcJson("overview_forecast", office);
  const text = String(src.text || "").replace(/\s+/g, " ").trim();
  if (!text) return { ok: false, error: "概況の本文がありません" };
  const ck = `ov:v3:${office}:${src.reportDatetime}`;
  const hit = await st.get(ck);
  if (hit) return { ok: true, ...hit, cached: true };
  if (!(await aiBudget(st, "ai:budget:public", AI_PUBLIC_DAY_MAX))) return { ok: false, error: AI_LIMIT_TEXT, limit: true };
  const rd = new Date(src.reportDatetime), hour = isNaN(rd) ? 12 : jstParts(rd.getTime()).mins / 60;
  const prompt = [
    `気象台が発表した「天気概況」を、北海道の現場で働く人向けに3行にまとめてください。発表は日本時間 ${String(src.reportDatetime).slice(0, 16).replace("T", " ")}。`,
    hour >= 15 ? "夕方の発表なので「今夜」「明日」を中心に。" : "「今日」「今夜」「明日」を中心に。",
    "【出力】JSON の配列だけを返す。各要素は {\"when\": \"今日\"|\"今夜\"|\"明日\"|\"あさって\", \"text\": \"…\"}。時間の順に最大3つ。text は各40字以内で、天気・雨や雪・風・気温の変化のうち大事なことを書く。",
    "【ルール】本文にないことは書かない。数字や地名は本文どおり。気圧配置の説明は短く。波の高さ・海上のことは書かない（陸上の現場向け）。です・ます調にしない（「〜の見込み」「〜に注意」で終える）。",
    "",
    "■ 本文（" + (src.publishingOffice || "") + "）",
    text.slice(0, 2500),
  ].join("\n");
  const parse = (raw) => {
    try {
      const arr = JSON.parse(raw.replace(/^```(?:json)?|```$/g, "").trim());
      const lines = (Array.isArray(arr) ? arr : []).filter((x) => x && OV_WHEN.includes(x.when) && x.text).slice(0, 3).map((x) => ({ when: x.when, text: String(x.text).replace(/\s+/g, " ").slice(0, 60) }));
      return lines.length ? { value: lines, plain: lines.map((x) => x.text).join(" ") } : null;
    } catch (e) { return null; }
  };
  const w = await aiWrite(st, key, "overview", prompt, { maxOutputTokens: 400, responseMimeType: "application/json" }, parse, text + " " + String(src.reportDatetime || ""));
  if (!w.ok) return w;
  const rec = { lines: w.value, model: w.model, at: Date.now(), report: src.reportDatetime, office: src.publishingOffice || "", checked: true };
  await st.put(ck, rec);
  return { ok: true, ...rec };
}
// 気温の予想地点：観測所そのものがなければ、いちばん近い地点（一覧の先頭ではなく）
async function fcPoint(areas, amedas) {
  const list = areas || [];
  const same = list.find((a) => a.area?.code === amedas);
  if (same || !amedas || list.length < 2) return same || list[0];
  try {
    amedasTable = amedasTable || await cachedJson(`${JMA}/amedas/const/amedastable.json`, 86400);
    const pos = (s) => (s?.lat && s?.lon ? [s.lat[0] + s.lat[1] / 60, s.lon[0] + s.lon[1] / 60] : null);
    const me = pos(amedasTable[amedas]);
    if (!me) return list[0];
    const dist = (a) => { const p = pos(amedasTable[a.area?.code]); return p ? Math.hypot(p[0] - me[0], (p[1] - me[1]) * Math.cos(me[0] * Math.PI / 180)) : Infinity; };
    return list.map((a) => [dist(a), a]).sort((x, y) => x[0] - y[0])[0][1];
  } catch (e) { return list[0]; }
}
// 府県天気予報の気温：0時の欄は「朝の最低」、9時の欄は「日中の最高」の意味で、その時刻の気温ではない。
// 発表当日の0時の欄には最高気温と同じ値が入るので使わない。
function fcTemps(fc0, area) {
  const rd = String(fc0?.reportDatetime || "").slice(0, 10);
  return (fc0?.timeSeries?.[2]?.timeDefines || []).map((t, i) => {
    const day = String(t).slice(0, 10), hh = String(t).slice(11, 13), raw = area?.temps?.[i];
    const v = raw === "" || raw === null || raw === undefined ? NaN : Number(raw);
    return { day, kind: hh === "00" ? "min" : "max", v, skip: hh === "00" && day === rd };
  }).filter((x) => !x.skip && Number.isFinite(x.v));
}
async function hitokoto(st, env, q) {
  const key = env.GEMINI_API_KEY;
  if (!key) return { ok: false, error: "AI のキーが未設定です（Cloudflare の設定に GEMINI_API_KEY を入れてください）", setup: true };
  const office = /^\d{6}$/.test(q.office || "") ? q.office : "";
  if (!office) return { ok: false, error: "地域が分かりません" };
  // 番号は形を確かめ、合わないものは使わない（区域は6〜7桁、観測所は5桁）
  const code = (v, re) => (re.test(String(v || "")) ? String(v) : "");
  const place = { officeCode: office, areaCode: code(q.area, /^\d{6,7}$/), itemKey: q.item === "class10Items" ? "class10Items" : "class20Items", c10Code: code(q.c10, /^\d{6}$/), amedas: code(q.amedas, /^\d{5}$/), name: String(q.name || "").slice(0, 30), areaLabel: String(q.label || q.name || "").slice(0, 40) };
  const [fc, wr] = await Promise.all([
    jmaFcJson("forecast", office),
    cachedJson(`${JMA}/warning/data/r8/${office}.json`, 60).catch(() => null),
  ]);
  const warns = wr ? activeWarnings(wr, place) : [];
  const now = jstParts();
  const half = now.mins < 12 * 60 ? "am" : now.mins < 17 * 60 ? "pm" : "ev";
  // 材料：予報・降水確率・気温・警報・アメダスの今の値
  const ts = fc?.[0]?.timeSeries || [];
  const c10 = place.c10Code || (place.itemKey === "class10Items" ? place.areaCode : "");
  const wa = (ts[0]?.areas || []).find((a) => a.area?.code === c10) || (ts[0]?.areas || [])[0];
  const pa = (ts[1]?.areas || []).find((a) => a.area?.code === c10) || (ts[1]?.areas || [])[0];
  const ta = await fcPoint(ts[2]?.areas, place.amedas);
  const lines = [];
  if (wa) (ts[0].timeDefines || []).slice(0, 2).forEach((t, i) => lines.push(`天気 ${String(t).slice(5, 10)}: ${String(wa.weathers?.[i] || "").replace(/\s+/g, " ")}${wa.winds?.[i] ? " / 風 " + String(wa.winds[i]).replace(/\s+/g, " ") : ""}`));
  if (pa) lines.push("降水確率(6時間ごと): " + (ts[1].timeDefines || []).map((t, i) => `${String(t).slice(5, 13).replace("T", " ")}時 ${pa.pops?.[i] ?? "-"}%`).join("、"));
  const tw = fcTemps(fc?.[0], ta);
  if (tw.length) lines.push(`予想気温（${ta.area?.name || ""}）: ` + tw.map((x) => `${Number(x.day.slice(5, 7))}月${Number(x.day.slice(8))}日 ${x.kind === "min" ? "朝の最低" : "日中の最高"} ${x.v}℃`).join("、"));
  let amedasUsed = "";
  if (place.amedas) {
    try {
      const latest = new Date((await (await fetch(`${JMA}/amedas/data/latest_time.txt`, { cf: { cacheTtl: 60 } })).text()).trim());
      const jp = jstParts(latest.getTime());
      const m = await cachedJson(`${JMA}/amedas/data/map/${jp.ymd}${jp.hh}${String(latest.getUTCMinutes()).padStart(2, "0")}00.json`, 300);
      const o = m[place.amedas];
      if (o) amedasUsed = place.amedas;
      if (o) lines.push(`アメダス今（${jp.hh}時台）: 気温 ${o.temp?.[0] ?? "-"}℃、1時間降水量 ${o.precipitation1h?.[0] ?? "-"}mm、積雪 ${o.snow?.[0] ?? "-"}cm、風速 ${o.wind?.[0] ?? "-"}m/s`);
    } catch (e) {}
  }
  lines.push("警報・注意報: " + (warns.length ? warns.map((w) => w.name).join("・") : "なし"));
  const heads = wr ? warnHeadlines(wr, place, warns) : [];
  if (heads.length) lines.push("警報の見出し（気象台）: " + heads.join(" ／ "));
  // 使い回しの区切りは、送られた番号そのものではなく、実際に材料に使った区域・地点で作る。
  // 予報やアメダスに無い番号を送られても別の区切りにならないので、番号を変えて何度も AI を呼ぶことはできない。
  const ck = `hk4:${office}:${wa?.area?.code || ""}:${ta?.area?.code || ""}:${amedasUsed}:${now.day}:${half}:${warns.map((w) => w.code).join(",")}`;
  const hit = await st.get(ck);
  if (hit && Date.now() - hit.at < 30 * 60e3) return { ok: true, ...hit, cached: true };
  if (!(await aiBudget(st, "ai:budget:public", AI_PUBLIC_DAY_MAX))) return { ok: false, error: AI_LIMIT_TEXT, limit: true };
  const prompt = [
    `あなたは北海道の地質調査会社で使う天気ボードの案内役です。${place.areaLabel || place.name}の「今日のひとこと」を書いてください。`,
    `今は日本時間 ${now.day} ${String(Math.floor(now.mins / 60)).padStart(2, "0")}時台です。`,
    "【書き方】1〜2文、全体で60字以内。現場作業・通勤の目線で、いちばん気をつけることを先に書く（雨・雪の時間帯、路面、風、気温の急変など）。警報があれば必ず触れ、見出しに「いつまで」があればそれも書く。",
    "【ルール】下の材料にないことは書かない。数字は材料どおり。予想気温は「朝の最低」「日中の最高」として書き、時刻をつけない。断定しすぎず、「〜の見込み」「〜に注意」で書く。挨拶・絵文字・前置きは書かない。",
    "",
    "■ 材料（気象庁）",
    ...lines,
  ].join("\n");
  const parse = (raw) => { const t = raw.replace(/\s*\n+\s*/g, " ").trim().slice(0, 120); return t ? { value: t, plain: t } : null; };
  // 今の日付・時刻の数字（「20日」「15時台」など）は材料の外でも使ってよい
  const hh = Math.floor(now.mins / 60), [, mo, dd] = now.day.split("-").map(Number);
  const [, mo2, dd2] = jstParts(Date.now() + 86400e3).day.split("-").map(Number);
  const w = await aiWrite(st, key, "hitokoto", prompt, { maxOutputTokens: 200 }, parse, lines.join("\n"), { warns: warns.map((x) => x.name), extraNums: [mo, dd, mo2, dd2, hh],
    check: (x) => [...toHalf(x).matchAll(/(\d{1,2})時[^。、]{0,8}℃/g)].some((m) => Number(m[1]) !== hh) ? ["予想気温に時刻をつけている（朝の最低・日中の最高として書く）"] : [] });
  if (!w.ok) return w;
  const rec = { text: w.value, model: w.model, at: Date.now(), warns: warns.map((x) => x.name), checked: true };
  await st.put(ck, rec);
  return { ok: true, ...rec };
}

// ---------------- 現場タブの AI（調査期間の文章・KY の提案） ----------------
// 受け取るのは数字と選択肢だけ。自由な文章・現場名・座標は受け取らない（AI に渡らないように、材料の文はすべてここで組み立てる）
const AI_DAY_MAX = 80; // 現場タブの AI は、全体で1日80回まで
// 今日のひとこと・天気概況の要約は、合わせて1日200回まで（現場タブとは別に数えるので、こちらを使い切られても現場タブは使える）。
// ふだんは登録都市の分で1日数十回。誰でも呼べる窓口なので、呼び出しが続いても AI の利用はここで止まる。
const AI_PUBLIC_DAY_MAX = 200;
async function aiRecent(st, ck) { return ((await st.get("ai:recent")) || {})[ck] || null; }
async function aiKeep(st, ck, rec) {
  const m = (await st.get("ai:recent")) || {};
  m[ck] = rec;
  await st.put("ai:recent", Object.fromEntries(Object.entries(m).sort((a, b) => b[1].at - a[1].at).slice(0, 40)));
}
async function aiBudget(st, name = "ai:budget", max = AI_DAY_MAX) {
  const day = jstParts().day, c = (await st.get(name)) || {};
  const n = c.day === day ? c.n : 0;
  if (n >= max) return false;
  await st.put(name, { day, n: n + 1 });
  return true;
}
const AI_LIMIT_TEXT = "今日の AI の上限に達しました。明日また使えます";
// 単位つきの数字（25mm・11m/s・-7.8℃・12月18日・2日）が、材料に同じ単位で出ているか
const unitNums = (t) => {
  const x = toHalf(t).replace(/(氷点下|マイナス|−|－)\s*(?=\d)/g, "-").replace(/メートル毎秒/g, "m/s").replace(/ミリ/g, "mm").replace(/センチ/g, "cm").replace(/度(?=[、。）\s以]|$)/g, "℃").replace(/日間/g, "日");
  return (x.match(/\d+月\d+日|(?:(?<![\d〜~])-)?\d+(?:\.\d+)?(?:mm|cm|km|kg|m\/s|m(?![\/m])|℃|%|日|時間|時|分|秒|人|名|回|倍|歳|枚|本)/g) || []).map((v) => v.replace(/^(-?)0+(?=\d)/, "$1"));
};
const unitCheck = (source) => { const ok = new Set(unitNums(source)); return (t) => { const bad = [...new Set(unitNums(t).filter((v) => !ok.has(v)))]; return bad.length ? [`材料と合わない値：${bad.join("・")}`] : []; }; };
// 日付と値の組み合わせ：「12月18日の25mm」のように1つの句に日付と値があれば、材料でも同じ日の値か
const dateCheck = (source) => {
  const pairs = {};
  const split = (x) => { const u = unitNums(x); return [u.filter((v) => /月/.test(v)), u.filter((v) => /(mm|cm|m\/s|℃)$/.test(v))]; };
  for (const ln of source.split("\n")) { const [ds, vs] = split(ln); if (ds.length === 1) vs.forEach((v) => { (pairs[v] ||= new Set()).add(ds[0]); }); }
  return (t) => toHalf(t).split(/[、。]/).flatMap((c) => { const [ds, vs] = split(c); return ds.length === 1 ? vs.filter((v) => pairs[v] && !pairs[v].has(ds[0])).map((v) => `日付と合わない値：${ds[0]}の${v}`) : []; });
};
const fin = (v, lo, hi) => { if (v === null || v === undefined || v === "") return null; const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? Math.round(n * 10) / 10 : null; };
const isoDay = (v) => (/^20\d\d-\d\d-\d\d$/.test(String(v || "")) && !isNaN(Date.parse(v)) ? String(v) : "");
const mdJa = (d) => `${Number(d.slice(5, 7))}月${Number(d.slice(8, 10))}日`;
const STOP_REASONS = ["雨", "風", "雪", "雷", "暑さ", "寒さ", "地震", "警報", "暗さ", "増水", "段取り・移動", "予定の休み", "その他", "理由なし"];

function periodSource(b) {
  const start = isoDay(b.start), end = isoDay(b.end);
  if (!start || !end || end < start) return null;
  const n = Math.round((Date.parse(end) - Date.parse(start)) / 86400e3) + 1;
  if (n > 400) return null;
  const cnt = (v) => fin(v, 0, 400) ?? 0;
  const ext = (e, lo, hi) => { const v = fin(e?.v, lo, hi), d = isoDay(e?.d); return v !== null && d ? { v, d } : null; };
  const w = { rainSum: fin(b.rainSum, 0, 20000), rainDays: cnt(b.rainDays), rainMax: ext(b.rainMax, 0, 2000), tmax: ext(b.tmax, -60, 60), tmin: ext(b.tmin, -60, 60), wind: ext(b.wind, 0, 100), snow: ext(b.snow, 0, 1000) };
  const reasons = Object.entries(b.reasons || {}).filter(([k, v]) => STOP_REASONS.includes(k) && cnt(v) > 0).map(([k, v]) => [k, cnt(v)]);
  const stops = (Array.isArray(b.stops) ? b.stops : []).slice(0, 20).map((x) => ({ d: isoDay(x?.d), reason: STOP_REASONS.includes(x?.reason) ? x.reason : "", rain: fin(x?.rain, 0, 2000), wind: fin(x?.wind, 0, 100), tmin: fin(x?.tmin, -60, 60) })).filter((x) => x.d);
  const c = { work: cnt(b.work), stop: cnt(b.stop), off: cnt(b.off), none: cnt(b.none) };
  const lines = [`期間: ${start.slice(0, 4)}年${mdJa(start)}〜${end.slice(0, 4)}年${mdJa(end)}（${n}日間）`];
  if (w.rainSum !== null) lines.push(`期間の降水量の合計: ${w.rainSum}mm、降水量1mm以上の日: ${w.rainDays}日`);
  if (w.rainMax && w.rainMax.v > 0) lines.push(`日降水量の最大: ${w.rainMax.v}mm（${mdJa(w.rainMax.d)}）`);
  if (w.tmax) lines.push(`最高気温: ${w.tmax.v}℃（${mdJa(w.tmax.d)}）`);
  if (w.tmin) lines.push(`最低気温: ${w.tmin.v}℃（${mdJa(w.tmin.d)}）`);
  if (w.wind) lines.push(`最大風速: ${w.wind.v}m/s（${mdJa(w.wind.d)}）`);
  if (w.snow && w.snow.v > 0) lines.push(`最大積雪深: ${w.snow.v}cm（${mdJa(w.snow.d)}）`);
  lines.push(`作業した日: ${c.work}日、作業を中止した日: ${c.stop}日${reasons.length ? `（理由：${reasons.map(([k, v]) => `${k}${v}日`).join("、")}）` : ""}、休み: ${c.off}日`);
  stops.forEach((x) => lines.push(`中止日 ${mdJa(x.d)}: 理由 ${x.reason || "記録なし"}${x.rain !== null ? `、日降水量 ${x.rain}mm` : ""}${x.wind !== null ? `、最大風速 ${x.wind}m/s` : ""}${x.tmin !== null ? `、最低気温 ${x.tmin}℃` : ""}`));
  return { text: lines.join("\n"), w, c };
}
// 値の取り違え（合計と日最大など）の点検。報告書用だけ
function roleCheck(w) {
  const roles = [["降水量の合計", /(?:合計|総降水量|積算降水量)[^、。]*?(\d+(?:\.\d+)?)mm/g, w.rainSum], ["最高気温", /最高気温[^、。]*?(-?\d+(?:\.\d+)?)℃/g, w.tmax?.v], ["最低気温", /最低気温[^、。]*?(-?\d+(?:\.\d+)?)℃/g, w.tmin?.v], ["最大風速", /最大風速[^、。]*?(\d+(?:\.\d+)?)m\/s/g, w.wind?.v], ["最大積雪深", /積雪[^、。]*?(\d+(?:\.\d+)?)cm/g, w.snow?.v]];
  return (t) => {
    const x = toHalf(t).replace(/(氷点下|マイナス|−)\s*(?=\d)/g, "-");
    return roles.flatMap(([name, re, v]) => [...x.matchAll(re)].some((m) => Number(m[1]) !== v) ? [`値の取り違え：${name}`] : []);
  };
}
const REPORT_NG = /(やむを得|不可抗力|妥当|適切に|遅延し|遅れが生じ|支障(は|が)なかった|影響(は|が)なかった|申し送)/;
async function siteReport(st, env, b) {
  const key = env.GEMINI_API_KEY;
  if (!key) return { ok: false, error: "AI のキーが未設定です", setup: true };
  const kind = b.kind === "delay" ? "delay" : "report";
  const src = periodSource(b);
  if (!src) return { ok: false, error: "期間が正しくありません" };
  if (kind === "report" && src.w.rainSum === null && !src.w.tmax) return { ok: false, error: "観測値がまだありません" };
  if (kind === "delay" && !src.c.stop) return { ok: false, error: "中止の記録がありません" };
  const ck = "rp1:" + await sha256hex(kind + src.text);
  const hit = await aiRecent(st, ck);
  if (hit) return { ok: true, ...hit, cached: true };
  if (!(await aiBudget(st))) return { ok: false, error: "今日の AI の上限に達しました。明日また使えます" };
  const prompt = [
    kind === "report" ? "地質調査報告書に載せる「調査期間中の気象」の文章を書いてください。" : "地質調査の発注者に渡す「天候による作業中止の状況」の説明文を書いてください。",
    kind === "report" ? "【内容】期間、降水量（合計・降水日数・日降水量の最大）、気温（最高・最低）、最大風速、積雪の順に、材料にあるものだけを書く。最後に作業を中止した日数と理由を1文で書く（中止が0日なら書かない）。" : "【内容】期間と中止した日数、理由の内訳、中止した日ごとの気象の値を書く。中止日が4日以上あるときは、理由ごとにまとめる。",
    "【書き方】「である・であった」調。3〜6文、300字以内。1つの段落。見出し・箇条書き・前置き・記号の※は書かない。",
    "【ルール】材料にない数字・原因・評価は書かない。数字と単位（mm・cm・m/s・℃・日）と日付は材料どおり。気温のマイナスは「-7.8℃」の形で書く。平年との比較、工程への影響、責任や妥当性の判断は書かない。場所の名前や観測地点の名前も書かない。",
    "", "■ 材料", src.text,
  ].join("\n");
  const parse = (raw) => { const t = raw.replace(/\s*\n+\s*/g, "").trim().slice(0, 600); return t.length > 30 ? { value: t, plain: t } : null; };
  const units = unitCheck(src.text), dates = dateCheck(src.text), role = kind === "report" ? roleCheck(src.w) : () => [];
  const check = (t) => { const ng = t.match(REPORT_NG); return [...units(t), ...dates(t), ...role(t), ...(ng ? [`判断を含む表現：${ng[0]}`] : [])]; };
  const w = await aiWrite(st, key, kind === "report" ? "report" : "delay", prompt, { maxOutputTokens: 700 }, parse, src.text, { check, secret: true, failText: "AI の文章が記録の値と合わなかったため表示しません" });
  if (!w.ok) return w;
  const rec = { text: w.value, model: w.model, at: Date.now(), checked: true };
  await aiKeep(st, ck, rec);
  return { ok: true, ...rec };
}

// KY：作業の種類と予報の値から「危険のポイント」と「対策」を3つ。作業の可否は書かせない
const KY_WORKS = {
  boring: ["機械ボーリング", "回転部への巻き込まれ、ロッド・ケーシングの落下や挟まれ、櫓の上での滑り、泥水や送水ホースの凍結、櫓の転倒"],
  haul: ["機材の搬入・搬出", "積み下ろしの挟まれ、荷崩れ、ぬかるみや凍結での滑り、車両のスタック、誘導時の接触"],
  river: ["河川内・水際の作業", "増水、流され、足元の滑り、低体温、退避路の確保"],
  scaffold: ["足場の組立・解体", "墜落、部材の落下、強風でのあおられ、床材の凍結や濡れ"],
  crane: ["クレーン・荷の吊り上げ", "荷の振れ、つり荷の下への立ち入り、地盤のゆるみによる転倒"],
  slope: ["斜面・法面での作業", "滑落、落石、降雨や融雪による地山のゆるみ、落雪"],
  excavation: ["試掘・掘削", "掘削面の崩壊、水のたまり、重機との接触、埋設物"],
  survey: ["測量・踏査", "転倒、交通との接触、単独での行動、見通しの悪さ、ヒグマなど野生動物"],
  drive: ["車での移動", "凍結路面でのスリップ、視界不良、吹きだまり、日没後の運転"],
  snow: ["除雪", "除雪機への巻き込まれ、腰の負担、屋根や樹木からの落雪、汗冷え"],
};
const KY_NG = /(法令|条例|安衛則|規則|義務|基準内|実施可能|作業可能|作業(は|を)?(して(も)?よい|行ってよい|続行|できる|できます))/;
const KY_WARN = new Set(Object.values(WARN_CODES).flatMap(([n]) => [n, n.replace(/^レベル\d/, "")]));
async function kySuggest(st, env, b) {
  const key = env.GEMINI_API_KEY;
  if (!key) return { ok: false, error: "AI のキーが未設定です", setup: true };
  const works = [...new Set(Array.isArray(b.works) ? b.works : [])].filter((x) => Object.hasOwn(KY_WORKS, x)).slice(0, 3);
  if (!works.length) return { ok: false, error: "作業を選んでください" };
  const day = isoDay(b.day);
  if (!day) return { ok: false, error: "日付が正しくありません" };
  const v = (k, lo, hi) => fin(b[k], lo, hi);
  const lines = [`日付: ${mdJa(day)}`];
  const tMin = v("tMin", -60, 60), tMax = v("tMax", -60, 60), wind = v("wind", 0, 100), gust = v("gust", 0, 150), rainH = v("rainH", 0, 300), rain = v("rain", 0, 2000), prev = v("prevRain", 0, 4000), snow = v("snow", 0, 500), wbgt = v("wbgt", -20, 50);
  if (tMin !== null && tMax !== null) lines.push(`作業時間の気温: 最低 ${tMin}℃、最高 ${tMax}℃`);
  if (wind !== null) lines.push(`最大の平均風速: ${wind}m/s`);
  if (gust !== null) lines.push(`最大の瞬間風速: ${gust}m/s`);
  if (rainH !== null) lines.push(`1時間雨量の最大: ${rainH}mm`);
  if (rain !== null) lines.push(`日降水量: ${rain}mm`);
  if (prev !== null) lines.push(`前日と当日の降水量の合計: ${prev}mm`);
  if (snow !== null) lines.push(`日降雪量: ${snow}cm`);
  if (wbgt !== null) lines.push(`暑さ指数の最大: ${wbgt}`);
  lines.push(`雷の予想: ${b.thunder ? "あり" : "なし"}`);
  const sunset = v("sunset", 0, 24), end = v("workEnd", 0, 24);
  if (sunset !== null) { const m = Math.round(Number(b.sunset) * 60); lines.push(`日没: ${Math.floor(m / 60)}時${m % 60}分${end !== null ? `、作業の終わり: ${end}時` : ""}`); }
  if (["3", "4", "5弱", "5強", "6弱", "6強", "7"].includes(String(b.quake))) lines.push(`直近の地震: 震度${b.quake}`);
  const warns = (Array.isArray(b.warns) ? b.warns : []).map(String).filter((x) => KY_WARN.has(x)).slice(0, 8);
  if (warns.length) lines.push(`発表中: ${warns.join("、")}`);
  const hrs = (a) => (Array.isArray(a) ? a : []).map((x) => fin(x, 0, 23)).filter((x) => x !== null).slice(0, 24);
  const ca = hrs(b.caution), sp = hrs(b.stop);
  if (ca.length) lines.push(`基準で「注意」の時間: ${ca.map((h) => `${h}時`).join("、")}`);
  if (sp.length) lines.push(`基準で「中止検討」の時間: ${sp.map((h) => `${h}時`).join("、")}`);
  const src = lines.join("\n");
  const ck = "ky1:" + await sha256hex([...works].sort().join(",") + src);
  const hit = await aiRecent(st, ck);
  if (hit) return { ok: true, ...hit, cached: true };
  if (!(await aiBudget(st))) return { ok: false, error: "今日の AI の上限に達しました。明日また使えます" };
  const prompt = [
    "北海道の地質調査の現場で、朝のKY（危険予知）に使う「危険のポイント」と「対策」を3つ書いてください。",
    `【今日の作業】${works.map((x) => `${KY_WORKS[x][0]}（起こりやすい危険：${KY_WORKS[x][1]}）`).join("／")}`,
    "【出力】JSON の配列だけを返す。各要素は {\"risk\": \"…\", \"act\": \"…\"}。ちょうど3つ。risk は「〜で〜して、〜する」の形で35字以内。act はその場ですぐできる行動で40字以内。",
    "【ルール】下の気象の値と今日の作業を組み合わせた、この日ならではの危険を選ぶ。3つは別の危険にする。作業が2つ以上あれば、それぞれに触れる。気象の数字は書くなら材料どおり。距離・人数・時間・回数など、材料にない数字は書かない。作業してよいか・中止するかの判断、法令の話は書かない。「絶対」「必ず」「確実に」は使わない。",
    "", "■ 気象の予報", src,
  ].join("\n");
  const cl = (x, n) => String(x || "").replace(/\s+/g, " ").trim().slice(0, n);
  const parse = (raw) => {
    try {
      const a = JSON.parse(raw.replace(/^```(?:json)?|```$/g, "").trim());
      const items = (Array.isArray(a) ? a : []).filter((x) => x && x.risk && x.act).slice(0, 3).map((x) => ({ risk: cl(x.risk, 60), act: cl(x.act, 70) }));
      return items.length === 3 ? { value: items, plain: items.map((x) => `${x.risk} ${x.act}`).join(" ") } : null;
    } catch (e) { return null; }
  };
  const units = unitCheck(src);
  const check = (t) => { const ng = t.match(KY_NG); return [...units(t), ...(ng ? [`判断・法令の表現：${ng[0]}`] : [])]; };
  const w = await aiWrite(st, key, "ky", prompt, { maxOutputTokens: 600, responseMimeType: "application/json" }, parse, src, { check, secret: true, failText: "AI の提案が予報の値と合わなかったため表示しません" });
  if (!w.ok) return w;
  const rec = { items: w.value, model: w.model, at: Date.now(), checked: true };
  await aiKeep(st, ck, rec);
  return { ok: true, ...rec };
}

// 動作確認用：架空の見本データだけで試す（入力は受け付けない。同じ見本は使い回すので、AI を何度も呼ばない）
const AI_SAMPLE = {
  report: { kind: "report", start: "2026-12-01", end: "2026-12-14", work: 9, stop: 3, off: 2, none: 0, reasons: { 風: 2, 雪: 1 }, rainSum: 46.5, rainDays: 6, rainMax: { v: 18.5, d: "2026-12-09" }, tmax: { v: 6.2, d: "2026-12-03" }, tmin: { v: -8.4, d: "2026-12-12" }, wind: { v: 12.3, d: "2026-12-09" }, snow: { v: 21, d: "2026-12-13" },
    stops: [{ d: "2026-12-09", reason: "風", rain: 18.5, wind: 12.3, tmin: -1.2 }, { d: "2026-12-10", reason: "風", rain: 2, wind: 10.8, tmin: -4.5 }, { d: "2026-12-13", reason: "雪", rain: 7.5, wind: 6.1, tmin: -7.7 }] },
  ky: { works: ["boring", "river"], day: "2026-12-15", tMin: -6.5, tMax: -1.2, wind: 8.4, gust: 16.1, rainH: 0, rain: 3, prevRain: 12, snow: 4, thunder: false, sunset: 16.0, workEnd: 17, warns: ["大雪注意報"], caution: [11, 13, 16], stop: [] },
};

// ---------------- Googleマップの短縮リンク ----------------
// 行き先のアドレスだけを返す（ページの中身は読まない・何も保存しない）。開くのは Google の決まったアドレスだけ
const MAP_SHORT = /^https:\/\/(?:maps\.app\.goo\.gl|goo\.gl\/maps)\/[\w-]{4,60}$/i;
const MAP_LONG = /^https:\/\/(?:www\.|maps\.)?google\.(?:com|co\.jp)\/(?:maps\b|\?)/i;
async function mapLink(u) {
  if (!MAP_SHORT.test(u)) return { ok: false, error: "Googleマップの短縮リンクではありません" };
  let at = u;
  for (let i = 0; i < 3; i++) {
    const r = await fetch(at, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(8000) });
    const to = r.headers.get("Location");
    try { await r.body?.cancel(); } catch (e) {}
    if (!to) return { ok: false, error: r.status === 404 ? "短縮リンクが見つかりません（期限切れか、途中で切れています）" : "短縮リンクの行き先が分かりませんでした" };
    let next;
    try { next = new URL(to, at); } catch (e) { return { ok: false, error: "短縮リンクの行き先が分かりませんでした" }; }
    // 同意の確認画面に回されたときは、本来の行き先が continue に入っている
    if (next.hostname === "consent.google.com" && next.searchParams.get("continue")) { try { next = new URL(next.searchParams.get("continue")); } catch (e) {} }
    if (MAP_LONG.test(next.href)) return { ok: true, url: next.href.slice(0, 4000) };
    if (!MAP_SHORT.test(next.origin + next.pathname)) return { ok: false, error: "Googleマップの地点のリンクではありません" };
    at = next.origin + next.pathname;
  }
  return { ok: false, error: "短縮リンクの行き先が分かりませんでした" };
}

function isValidPushEndpoint(raw) {
  let u;
  try { u = new URL(String(raw || "")); } catch (e) { return false; }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return false;
  const h = u.hostname.toLowerCase();
  return h === "fcm.googleapis.com" || h === "android.googleapis.com"
    || h === "updates.push.services.mozilla.com" || h.endsWith(".push.services.mozilla.com")
    || h.endsWith(".push.apple.com") || h.endsWith(".notify.windows.com");
}

// ---------------- HTTP ----------------
async function handle(request, env) {
  const url = new URL(request.url);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request) });
  const json = jsonFor(request);
  const st = store(env);
  const p = url.pathname;
  if (p === "/" || p === "/api") {
    const j = await st.get("jarticStat"); // 読めているかと時刻だけ（内容は出さない）
    return json({ ok: true, app: "weather-board-api", what: "天気ボードの通知と観測の記録", jartic: j ? { checked: j.t, ok: j.ok, error: j.error } : null }, 200, { "Cache-Control": "no-store" });
  }
  if (p === "/api/push/key") return json({ ok: true, key: (await vapidKeys(st)).pub });
  if (p === "/api/bundle") return json(await bundle(String(url.searchParams.get("office") || "")), 200, { "Cache-Control": "public, max-age=60" });
  if (p === "/api/traffic") return json(await traffic(), 200, { "Cache-Control": "public, max-age=120" });
  if (p === "/api/highway") { const r = await highway(env, request); return json(r, r.denied ? 403 : 200, { "Cache-Control": "no-store" }); }
  if (p === "/api/hitokoto") return json(await hitokoto(st, env, Object.fromEntries(url.searchParams)), 200, { "Cache-Control": "public, max-age=300" });
  if (p === "/api/overview") return json(await overview(st, env, String(url.searchParams.get("office") || "")), 200, { "Cache-Control": "public, max-age=300" });
  if (p === "/api/wbgt") {
    const ids = (url.searchParams.get("ids") || "").split(",").filter((x) => /^\d{5}$/.test(x)).slice(0, 5);
    const r = ids.length ? wbgtPick(await wbgtAll().catch(() => null), ids) : null;
    return json(r ? { ok: true, ...r, source: "環境省熱中症予防情報サイト" } : { ok: false }, 200, { "Cache-Control": "public, max-age=600" });
  }
  if (p === "/api/wbgt-history") {
    const id = String(url.searchParams.get("id") || ""), ym = String(url.searchParams.get("ym") || "");
    if (!/^\d{5}$/.test(id) || !/^20\d{2}-(0[4-9]|10)$/.test(ym) || ym < "2010-04" || ym > jstParts().day.slice(0, 7)) return json({ ok: false, error: "地点か年月が正しくありません" }, 400);
    const r = await wbgtHistory(id, ym);
    return json(r, 200, { "Cache-Control": r.ok ? `public, max-age=${ym === jstParts().day.slice(0, 7) ? 1800 : 86400}` : "no-store" });
  }
  if (p === "/api/normals") {
    const prec = String(url.searchParams.get("prec") || ""), block = String(url.searchParams.get("block") || "");
    if (!/^\d{2}$/.test(prec) || !/^\d{4,5}$/.test(block)) return json({ ok: false, error: "地点の番号が正しくありません" }, 400);
    try { return json({ ok: true, ...(await jmaNormals(st, prec, block)) }, 200, { "Cache-Control": "public, max-age=86400" }); }
    catch (e) { return json({ ok: false, error: String(e && e.message || e) }, 502); }
  }
  if (p === "/api/maplink") {
    const r = await mapLink(String(url.searchParams.get("u") || "")).catch(() => ({ ok: false, error: "短縮リンクを開けませんでした" }));
    return json(r, 200, { "Cache-Control": "no-store" });
  }
  if (p === "/api/relay-status") return json({ ok: true, targets: relayTargets(env) }, 200, { "Cache-Control": "no-store" });
  if (p === "/api/ai-sample") {
    if (request.method !== "POST") return json({ ok: false, error: "Method Not Allowed" }, 405, { "Cache-Control": "no-store" });
    if (!env.HIGHWAY_KEY || !sameKey(request.headers.get("X-Board-Key"), env.HIGHWAY_KEY)) {
      return json({ ok: false, denied: true, error: "認証が必要です" }, 403, { "Cache-Control": "no-store" });
    }
    const k = url.searchParams.get("kind");
    return json(k === "ky" ? await kySuggest(st, env, AI_SAMPLE.ky) : await siteReport(st, env, { ...AI_SAMPLE.report, kind: k === "delay" ? "delay" : "report" }), 200, { "Cache-Control": "no-store" });
  }
  if (p === "/api/ai-log") return json({ ok: true, what: "点検で弾いた AI の文章（最新30件）", rejects: (await st.get("ai:rejects")) || [], stats: (await st.get("ai:stats")) || {} }, 200, { "Cache-Control": "no-store" });
  if (p === "/api/accuracy") {
    const id = String(url.searchParams.get("id") || "");
    if (!/^\d{5}$/.test(id)) return json({ ok: false, error: "地点番号が正しくありません" }, 400);
    const days = Math.min(Math.max(Number(url.searchParams.get("days")) || 30, 1), 60);
    return json({ ok: true, id, since: (await st.get("fcSince")) || null, ...(await accuracy(st, id, days)) }, 200, { "Cache-Control": "public, max-age=300" });
  }
  if (p === "/api/site-weather") {
    const id = String(url.searchParams.get("id") || ""), from = String(url.searchParams.get("from") || ""), to = String(url.searchParams.get("to") || "");
    if (!/^\d{5}$/.test(id) || !/^\d{8}$/.test(from) || !/^\d{8}$/.test(to) || from > to) return json({ ok: false, error: "地点番号か期間が正しくありません" }, 400);
    const ws = Math.round(Number(url.searchParams.get("ws") || NaN)), we = Math.round(Number(url.searchParams.get("we") || NaN));
    const hours = ws >= 0 && we <= 24 && ws < we ? [ws, we] : null;
    const stations = (await st.get("stations")) || {};
    return json({ ok: true, id, recording: !!stations[id], since: (await st.get("since")) || null, days: await siteWeather(st, id, from, to, hours) }, 200, { "Cache-Control": "public, max-age=600" });
  }
  if (p === "/api/amedas-history") {
    const id = String(url.searchParams.get("id") || "");
    if (!/^\d{5}$/.test(id)) return json({ ok: false, error: "地点番号が正しくありません" }, 400);
    const days = Math.min(Math.max(Number(url.searchParams.get("days")) || 7, 1), 60);
    const stations = (await st.get("stations")) || {};
    return json({ ok: true, id, recording: !!stations[id], since: (await st.get("since")) || null, days: await amedasHistory(st, id, days) }, 200, { "Cache-Control": "public, max-age=300" });
  }
  if (request.method !== "POST") return json({ ok: false, error: "Not Found" }, 404);
  const reqOrigin = request.headers.get("Origin");
  if (reqOrigin && !allowedOrigin(reqOrigin)) {
    return json({ ok: false, error: "許可されていない送信元です" }, 403, { "Cache-Control": "no-store" });
  }
  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: "送信データが読めません" }, 400); }
  if (p === "/api/site-report") return json(await siteReport(st, env, body || {}), 200, { "Cache-Control": "no-store" });
  if (p === "/api/ky") return json(await kySuggest(st, env, body || {}), 200, { "Cache-Control": "no-store" });
  if (p === "/api/stations") {
    const ids = (Array.isArray(body.ids) ? body.ids : []).map(String).filter((x) => /^\d{5}$/.test(x)).slice(0, 12);
    if (!ids.length) return json({ ok: true, added: 0 });
    const stations = (await st.get("stations")) || {};
    let added = 0;
    ids.forEach((id) => { if (!stations[id]) added++; stations[id] = Date.now(); });
    const keep = Object.entries(stations).sort((a, b) => b[1] - a[1]).slice(0, MAX_STATIONS);
    await st.put("stations", Object.fromEntries(keep));
    if (!(await st.get("since"))) await st.put("since", jstParts().day);
    // 府県予報区（気象庁の地点予報を当たり具合の記録に使う）
    const offs = (Array.isArray(body.offices) ? body.offices : []).map(String).filter((x) => /^\d{6}$/.test(x)).slice(0, 8);
    if (offs.length) {
      const o = (await st.get("offices")) || {};
      offs.forEach((x) => { o[x] = Date.now(); });
      const cutO = Date.now() - 21 * 86400e3;
      await st.put("offices", Object.fromEntries(Object.entries(o).filter(([, v]) => v > cutO).slice(-20)));
      // 最初の予報の保存は次の17時台。その翌日の分から比べられる
      if (!(await st.get("fcSince"))) await st.put("fcSince", jstParts(Date.now() + (jstParts().mins < 17 * 60 ? 1 : 2) * 86400e3).day);
    }
    return json({ ok: true, added });
  }
  if (!p.startsWith("/api/push/")) return json({ ok: false, error: "Not Found" }, 404);
  const endpoint = String(body.sub?.endpoint || body.endpoint || "");
  if (!/^https:\/\//.test(endpoint)) return json({ ok: false, error: "通知の宛先がありません" }, 400);
  const id = await subId(endpoint), key = "sub:" + id;
  const action = p.slice("/api/push/".length);
  if (action === "pending") return json({ ok: true, msgs: (await st.get("msg:" + id)) || [] });
  if (action === "unsubscribe") { await st.del(key); await st.del("msg:" + id); return json({ ok: true }); }
  const rec = await st.get(key);
  if (action === "status") return json({ ok: true, registered: !!rec, place: rec?.place || null, prefs: rec?.prefs || null });
  if (action === "subscribe") {
    if (!isValidPushEndpoint(endpoint)) return json({ ok: false, error: "通知の宛先が対応していない形式です" }, 400);
    if (!body.sub?.keys) return json({ ok: false, error: "購読情報が足りません" }, 400);
    if (!rec && Object.keys(await st.list("sub:", MAX_SUBS + 1)).length >= MAX_SUBS) return json({ ok: false, error: "登録できる端末の上限に達しています" }, 429);
    const place = cleanPlace(body.place);
    if (!place.officeCode) return json({ ok: false, error: "地点の予報区が分かりません（日本国内の地点を選んでください）" }, 400);
    const samePlace = rec && rec.place?.areaCode === place.areaCode;
    const next = { ...(rec || {}), sub: body.sub, place, prefs: cleanPrefs(body.prefs), page: /^https:\/\//.test(body.page || "") ? String(body.page).slice(0, 200) : "", updated: Date.now(), created: rec?.created || Date.now(), warnState: samePlace ? rec.warnState : null };
    // 転送先（Slack・Google Chat）：転送をオンにしたときだけ保存。形式が正しくない URL は捨てる
    const urls = cleanRelayUrls(body.relayUrls);
    if (next.prefs.relay && (urls.slack || urls.gchat)) next.relayUrls = urls;
    else if (!next.prefs.relay) delete next.relayUrls;
    // 高速道路の通知は、鍵が合う端末だけ（鍵そのものは保存せず、照合用の値だけ持つ）
    let hwDenied = false;
    if (next.prefs.hw) {
      if (env.HIGHWAY_KEY && sameKey(body.hwKey, env.HIGHWAY_KEY)) {
        const h = await sha256hex(env.HIGHWAY_KEY);
        if (next.hwKeyHash !== h || JSON.stringify(rec?.prefs?.hwRoads || []) !== JSON.stringify(next.prefs.hwRoads)) { delete next.hwSeen; delete next.hwMiss; delete next.hwInfo; }
        next.hwKeyHash = h;
      } else { next.prefs.hw = false; delete next.hwKeyHash; hwDenied = true; }
    } else { delete next.hwKeyHash; delete next.hwSeen; delete next.hwMiss; delete next.hwInfo; }
    await st.put(key, next);
    if (place.amedas) {
      const stations = (await st.get("stations")) || {};
      stations[place.amedas] = Date.now();
      await st.put("stations", stations);
    }
    return json({ ok: true, id, hwDenied, relayOwn: { slack: !!next.relayUrls?.slack, gchat: !!next.relayUrls?.gchat } });
  }
  if (action === "test") {
    if (!rec) return json({ ok: false, error: "この端末の通知が登録されていません。いったんオフにしてからオンにしてください" }, 404);
    if (!isValidPushEndpoint(rec.sub?.endpoint)) return json({ ok: false, error: "通知の宛先が対応していない形式です" }, 400);
    let msg;
    try {
      const reports = await getJson(`${JMA}/warning/data/r8/${rec.place.officeCode}.json`).catch(() => null);
      msg = await morningMessage(rec, reports);
      msg.title = "🔔 テスト通知：" + msg.title.replace(/^☀\s*/, "");
    } catch (e) { msg = { title: "🔔 テスト通知", body: "通知は届いています（予報の取得には失敗しました）", tag: "test" }; }
    const { status, relay: rel } = await sendPush(st, id, rec, msg, env);
    const err = status === 0 ? "通知サービスへ接続できませんでした（時間切れまたは通信エラー）" : status >= 300 ? `通知サービスが受け付けませんでした（HTTP ${status}）` : "";
    return json({ ok: status >= 200 && status < 300, status, relay: rel, error: err });
  }
  return json({ ok: false, error: "Not Found" }, 404);
}

export default {
  async fetch(request, env) {
    try { return await handle(request, env); }
    catch (e) { return jsonFor(request)({ ok: false, error: String(e && e.message || e) }, 500); }
  },
  async scheduled(event, env, ctx) {
    const st = store(env);
    if (event.cron === "25 * * * *") { ctx.waitUntil(recordAmedas(st, event.scheduledTime).catch(() => {})); return; }
    ctx.waitUntil((async () => {
      const subs = Object.entries(await st.list("sub:", MAX_SUBS));
      if (!subs.length) return;
      for (const [, rec] of subs) { rec.place = cleanPlace(rec.place); rec.prefs = cleanPrefs(rec.prefs); }
      await checkWarnings(st, subs, env).catch(() => {});
      await checkQuakes(st, subs, env).catch(() => {});
      await checkMorning(st, subs, event.scheduledTime, env).catch(() => {});
      await checkSnow(st, subs, event.scheduledTime, env).catch(() => {});
      await checkSite(st, subs, event.scheduledTime, env).catch(() => {});
      await checkHighway(st, subs, env).catch(() => {});
    })());
  },
};
