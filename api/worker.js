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
}
const store = (env) => env.STORE.get(env.STORE.idFromName("main"));

// ---------------- helpers ----------------
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, X-Board-Key", "Access-Control-Max-Age": "86400" };
const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...CORS, ...extra } });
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
let ENV = {};
let LAST_RELAY = null;
const SLACK_RE = /^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_\/-]{10,200}$/;
const GCHAT_RE = /^https:\/\/chat\.googleapis\.com\/v1\/spaces\/[A-Za-z0-9_-]+\/messages\?[A-Za-z0-9_=&%.-]{10,400}$/;
function cleanRelayUrls(u) {
  u = u || {};
  return { slack: SLACK_RE.test(String(u.slack || "")) ? String(u.slack) : "", gchat: GCHAT_RE.test(String(u.gchat || "")) ? String(u.gchat) : "" };
}
const relayTargets = (env = ENV) => ({ slack: !!env.SLACK_WEBHOOK, gchat: !!env.GCHAT_WEBHOOK, mail: !!(env.RESEND_KEY && env.MAIL_TO) });
async function relay(msg, url, env = ENV, own = {}) {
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
  LAST_RELAY = Object.fromEntries(await Promise.all(jobs));
  return LAST_RELAY;
}
async function sendPush(st, id, rec, msg) {
  const box = (await st.get("msg:" + id)) || [];
  box.unshift({ ...msg, url: msg.url || rec.page || "https://montajun-coder.github.io/weather-board/", ts: Date.now() });
  await st.put("msg:" + id, box.slice(0, 5));
  const keys = await vapidKeys(st);
  const res = await fetch(rec.sub.endpoint, {
    method: "POST",
    headers: { Authorization: await vapidHeader(rec.sub.endpoint, keys), TTL: "21600", Urgency: msg.urgent ? "high" : "normal", "Content-Length": "0" },
  });
  if (res.status === 404 || res.status === 410) { await st.del("sub:" + id); await st.del("msg:" + id); }
  if (rec.prefs?.relay) await relay(msg, msg.url || rec.page, ENV, rec.relayUrls || {}).catch(() => {});
  return res.status;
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
    // よく通る高速道路の通行止め（鍵を確かめた端末だけ。路線が空なら北海道の全路線）
    hw: !!p.hw,
    hwRoads: (Array.isArray(p.hwRoads) ? p.hwRoads : []).map(String).filter((x) => HW_ROADS.includes(x)).slice(0, 10),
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
async function checkWarnings(st, subs) {
  const byOffice = {};
  for (const [key, rec] of subs) {
    if (!rec.prefs.warn || !rec.place.officeCode || !rec.place.areaCode) continue;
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
    rec.warnState = { codes: nowCodes, at: Date.now() };
    if (!before) { await st.put(key, rec); continue; } // first check after registering: remember, don't announce
    const added = now.filter((w) => !before.codes.includes(w.code));
    const hadWarning = before.codes.some((c) => (WARN_CODES[c] || [0, 2])[1] >= 3);
    const hasWarning = now.some((w) => w.level >= 3);
    const where = rec.place.areaLabel || rec.place.name;
    if (added.length) {
      const top = added[0];
      await sendPush(st, key.slice(4), rec, {
        title: `${top.level >= 4 ? "🟣" : top.level >= 3 ? "🔴" : "🟡"} ${where}：${added.map((w) => w.name).join("・")}`,
        body: `発表中：${now.map((w) => w.name).join("・")}`,
        tag: "warn", urgent: top.level >= 3,
      });
    } else if (hadWarning && !hasWarning) {
      await sendPush(st, key.slice(4), rec, { title: `✅ ${where}：警報は解除されました`, body: now.length ? `発表中：${now.map((w) => w.name).join("・")}` : "発表中の警報・注意報はありません", tag: "warn" });
    }
    await st.put(key, rec);
  }
}

// ---------------- earthquakes ----------------
async function checkQuakes(st, subs) {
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
      if (!rec.prefs.quake || !rec.place.areaCode) continue;
      const pref = String(rec.place.areaCode).slice(0, 2);
      const p = q.int.find((x) => String(x.code) === pref);
      if (!p) continue;
      const city = (p.city || []).find((c) => String(c.code) === String(rec.place.areaCode));
      const here = city ? city.maxi : "";
      const hit = (here && shindoRank(here) >= shindoRank(rec.prefs.quakeMin)) || shindoRank(p.maxi) >= shindoRank("5-");
      if (!hit) continue;
      await sendPush(st, key.slice(4), rec, {
        title: `🌏 地震 最大震度${shindoLabel(q.maxi)}（${q.anm || "震源不明"}）`,
        body: [here ? `${rec.place.areaLabel || rec.place.name}：震度${shindoLabel(here)}` : `${rec.place.areaLabel || rec.place.name} の震度は未発表`, q.mag ? `M${q.mag}` : ""].filter(Boolean).join("・"),
        tag: "quake-" + q.eid, urgent: shindoRank(here || p.maxi) >= shindoRank("4"),
      });
    }
  }
}

// ---------------- morning forecast ----------------
async function morningMessage(rec, warnReports) {
  const p = rec.place, lines = [];
  const fc = await getJson(`${JMA}/forecast/data/forecast/${p.officeCode}.json`);
  const ts = fc?.[0]?.timeSeries || [];
  const today = jstParts().day;
  const c10 = p.c10Code || (p.itemKey === "class10Items" ? p.areaCode : "");
  const wArea = (ts[0]?.areas || []).find((a) => a.area?.code === c10) || (ts[0]?.areas || [])[0];
  if (wArea) lines.push(String(wArea.weathers?.[0] || "").replace(/\s+/g, " "));
  const pArea = (ts[1]?.areas || []).find((a) => a.area?.code === c10) || (ts[1]?.areas || [])[0];
  const pops = pArea ? (ts[1].timeDefines || []).map((t, i) => (String(t).slice(0, 10) === today ? pArea.pops?.[i] : null)).filter((v) => v !== null && v !== "") : [];
  const tArea = (ts[2]?.areas || []).find((a) => a.area?.code === p.amedas) || (ts[2]?.areas || [])[0];
  const temps = tArea ? (ts[2].timeDefines || []).map((t, i) => (String(t).slice(0, 10) === today ? Number(tArea.temps?.[i]) : NaN)).filter((v) => Number.isFinite(v)) : [];
  const parts = [];
  if (temps.length) { const hi = Math.max(...temps), lo = Math.min(...temps); parts.push(hi === lo ? `気温 ${hi}℃` : `最高 ${hi}℃・最低 ${lo}℃`); }
  if (pops.length) { const mx = Math.max(...pops.map(Number)), mn = Math.min(...pops.map(Number)); parts.push(`降水確率 ${mn === mx ? mx : mn + "〜" + mx}%`); }
  if (parts.length) lines.push(parts.join("・"));
  if (warnReports) {
    const w = activeWarnings(warnReports, p);
    if (w.length) lines.push("⚠ " + w.map((x) => x.name).join("・"));
  }
  return { title: `☀ ${p.areaLabel || p.name} 今日の天気${tArea?.area?.name ? `（気温は${tArea.area.name}）` : ""}`, body: lines.filter(Boolean).join("\n") || "予報を取得できませんでした", tag: "morning" };
}
async function checkMorning(st, subs, t) {
  const now = jstParts(t);
  const warnCache = {};
  for (const [key, rec] of subs) {
    const m = rec.prefs.morning;
    if (!m || !rec.place.officeCode || rec.lastMorning === now.day) continue;
    const [h, mi] = m.split(":").map(Number), at = h * 60 + mi;
    if (now.mins < at || now.mins >= at + 30) continue; // within 30 minutes after the chosen time (cron runs every 10)
    try {
      if (warnCache[rec.place.officeCode] === undefined) warnCache[rec.place.officeCode] = await getJson(`${JMA}/warning/data/r8/${rec.place.officeCode}.json`).catch(() => null);
      const msg = await morningMessage(rec, warnCache[rec.place.officeCode]);
      rec.lastMorning = now.day;
      await st.put(key, rec);
      await sendPush(st, key.slice(4), rec, msg);
    } catch (e) {}
  }
}

// ---------------- 明日の現場（作業の目安） ----------------
// ボードの現場タブと同じ判定：Open-Meteo の毎時の値を、作業時間の1時間ごとに基準と比べる。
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

async function sitePlan(lat, lon, th, wbgt = null, rules = []) {
  const q = new URLSearchParams({ latitude: lat, longitude: lon, hourly: "temperature_2m,relative_humidity_2m,shortwave_radiation,wind_speed_10m,wind_gusts_10m,rain,snowfall,weather_code", daily: "precipitation_sum,snowfall_sum",
    wind_speed_unit: "ms", timezone: "Asia/Tokyo", forecast_days: "3", past_days: "1" });
  const r = await fetch(`https://api.open-meteo.com/v1/forecast?${q}`, { cf: { cacheTtl: 600, cacheEverything: true } });
  if (!r.ok) throw new Error(`Open-Meteo HTTP ${r.status}`);
  const j = await r.json(), h = j.hourly || {}, d = j.daily || {};
  const idx = new Map((h.time || []).map((t, i) => [t, i]));
  const day = jstParts(Date.now() + 86400e3).day;
  const at = (hh) => idx.get(`${day}T${String(hh).padStart(2, "0")}:00`);
  const val = (arr, i) => { const v = Number(arr?.[i]); return i === undefined || !Number.isFinite(v) ? null : v; };
  const slots = [];
  for (let hh = th.workStart; hh < th.workEnd; hh++) {
    const i = at(hh), e = at(hh + 1) ?? idx.get(`${jstParts(Date.now() + 2 * 86400e3).day}T00:00`);
    const s = { hh, temp: val(h.temperature_2m, i), wind: val(h.wind_speed_10m, i), gust: val(h.wind_gusts_10m, e), rain: val(h.rain, e), code: val(h.weather_code, e),
      rh: val(h.relative_humidity_2m, i), sr: val(h.shortwave_radiation, e) };
    const r3 = e === undefined ? [] : [val(h.rain, e), val(h.rain, e - 1), val(h.rain, e - 2)];
    s.rain3 = r3.length && r3.every((v) => v !== null) ? Math.round(r3.reduce((a, b) => a + b, 0) * 10) / 10 : null;
    const why = [];
    let level = 0; // 0 基準内, 1 注意, 2 中止検討
    const up = (lv, text) => { level = Math.max(level, lv); why.push({ lv, text }); };
    if (s.wind !== null) { if (s.wind >= th.windStop) up(2, `強風（風速${Math.round(s.wind)}m/s）`); else if (s.wind >= th.windCaution) up(1, `風やや強い（${Math.round(s.wind)}m/s）`); }
    if (s.gust !== null) { if (s.gust > 30) up(2, `暴風（瞬間${Math.round(s.gust)}m/s）`); else if (s.gust >= th.gustCaution) up(1, `突風（瞬間${Math.round(s.gust)}m/s）`); }
    if (s.rain !== null) { if (s.rain >= th.rainHourStop) up(2, `強い雨（${s.rain}mm/h）`); else if (s.rain >= th.rainHourCaution) up(1, `雨（${s.rain}mm/h）`); }
    if (s.code !== null && WX_THUNDER.has(s.code)) up(2, "雷の予想");
    if (s.temp !== null) { if (s.temp <= th.coldCaution) up(1, `低温（${Math.round(s.temp)}℃）`); if (s.temp >= th.heatCaution) up(1, `暑さ（${Math.round(s.temp)}℃）`); }
    slots.push({ ...s, level, why });
  }
  // 暑さ指数（夏の期間だけ）：環境省の予測値を優先し、なければ推定
  const tMaxDay = Math.max(...slots.map((x) => x.temp).filter(Number.isFinite));
  if (wbgtSeason(day, tMaxDay)) {
    for (const x of slots) {
      const official = wbgtSlot(wbgt?.points, day, x.hh);
      x.wbgt = official ?? wbgtEstimate(x.temp, x.rh, x.sr, x.wind);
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
  return { day, slots, dayWhy, dayRain, daySnow };
}
function siteMessage(rec, p, warns) {
  const mark = ["○", "△", "×"];
  const dayLv = Math.max(0, ...p.dayWhy.map((x) => x.lv));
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
    best && lv ? `作業しやすい：${best.from}〜${best.to}時` : "",
    warns.length ? `発表中：${warns.map((w) => w.name).join("・")}` : "",
    "参考の目安です。最終判断は気象庁の発表と現地で。",
  ].filter(Boolean).join("\n");
  return { title: `🏗 明日${mo}/${dd}の現場：${head}（${rec.place.areaLabel || rec.place.name}）`, body, tag: "site" };
}
async function checkSite(st, subs, t) {
  const now = jstParts(t);
  const warnCache = {};
  let wbgtCache;
  for (const [key, rec] of subs) {
    const s = rec.prefs.site;
    if (!s || rec.place.lat === null || rec.lastSite === now.day) continue;
    const at = Number(s.slice(0, 2)) * 60;
    if (now.mins < at || now.mins >= at + 30) continue;
    try {
      rec.lastSite = now.day;
      await st.put(key, rec);
      const m = Number(now.day.slice(5, 7));
      if (wbgtCache === undefined && m >= 4 && m <= 10) wbgtCache = await wbgtAll().catch(() => null);
      const p = await sitePlan(rec.place.lat, rec.place.lon, rec.prefs.th, rec.place.amedas ? wbgtPick(wbgtCache, [rec.place.amedas]) : null, rec.prefs.rules || []);
      if (!p) continue;
      const oc = rec.place.officeCode;
      if (oc && warnCache[oc] === undefined) warnCache[oc] = await getJson(`${JMA}/warning/data/r8/${oc}.json`).catch(() => null);
      const warns = oc && warnCache[oc] ? activeWarnings(warnCache[oc], rec.place).filter((w) => w.level >= 3 || w.name === "雷注意報") : [];
      await sendPush(st, key.slice(4), rec, siteMessage(rec, p, warns));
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
async function checkSnow(st, subs, t) {
  const now = jstParts(t);
  for (const [key, rec] of subs) {
    const s = rec.prefs.snow;
    if (!s || rec.place.lat === null || rec.lastSnow === now.day) continue;
    const [h, mi] = s.split(":").map(Number), at = h * 60 + mi;
    if (now.mins < at || now.mins >= at + 30) continue;
    try {
      rec.lastSnow = now.day;
      await st.put(key, rec);
      const p = await snowPlan(rec.place.lat, rec.place.lon);
      if (!p || p.total < rec.prefs.snowMin) continue;
      const level = p.total >= rec.prefs.snowMin * 2 ? "多め" : "必要";
      const q = snowQuality(p.meanT);
      await sendPush(st, key.slice(4), rec, {
        title: `❄ 明朝の雪かき ${level}：約${p.total}cm（${rec.place.areaLabel || rec.place.name}）`,
        body: [`今夜21時〜明朝7時の予想降雪量 ${p.total}cm（目安 ${rec.prefs.snowMin}cm）`,
          p.peak > 0 ? `降雪のピーク ${p.peakAt}時台（毎時${p.peak}cm）` : "",
          [p.seven !== null ? `明朝7時 ${Math.round(p.seven * 10) / 10}℃` : "", q].filter(Boolean).join("・")].filter(Boolean).join("\n"),
        tag: "snow",
      });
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
    for (const pre of ["hk:", "ov:"]) {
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
// 期間の日ごとの観測値：日まとめがあればそれを、なければ（直近70日の）毎時の記録から計算する
async function siteWeather(st, id, from, to) {
  const ymds = [];
  for (let t = Date.parse(`${from.slice(0, 4)}-${from.slice(4, 6)}-${from.slice(6, 8)}T00:00:00Z`), end = Date.parse(`${to.slice(0, 4)}-${to.slice(4, 6)}-${to.slice(6, 8)}T00:00:00Z`); t <= end && ymds.length < 400; t += 86400e3) {
    ymds.push(new Date(t).toISOString().slice(0, 10).replace(/-/g, ""));
  }
  const log = (await st.get("ad:" + id)) || {};
  const cut70 = jstParts(Date.now() - 69 * 86400e3).ymd;
  const need = ymds.filter((y) => !log[y] && y >= cut70);
  const got = need.length ? await st.getMany(need.map((y) => "am:" + y)) : {};
  return ymds.map((ymd) => {
    if (log[ymd]) return { date: ymd, ...Object.fromEntries(AD_KEYS.map((k, i) => [k, log[ymd][i]])) };
    const sum = daySummary(got["am:" + ymd]?.[id]);
    return sum ? { date: ymd, ...sum } : { date: ymd, hours: 0 };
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
      const fc = await cachedJson(`${JMA}/forecast/data/forecast/${off}.json`, 300);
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
    jobs.push(cachedJson(`${JMA}/forecast/data/forecast/${office}.json`, 300).then((v) => { out.forecast = v; }).catch(() => {}));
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
const HW_ROADS = ["道央道", "札樽道", "道東道", "後志道", "深川留萌道", "日高道", "旭川紋別道"];
const IHW_URL = "https://www.ihighway.jp/datas/json/traffic.json";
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
  return out;
}
const hwLine = (e) => `${e.road} ${e.title}${e.dir ? `（${e.dir}）` : ""}${e.reason ? ` ${e.reason}` : ""}`.slice(0, 80);
async function checkHighway(st, subs, env) {
  const targets = subs.filter(([, r]) => r.prefs.hw && r.hwKeyHash);
  if (!targets.length || !env.HIGHWAY_KEY) return;
  const want = await sha256hex(env.HIGHWAY_KEY);
  let ev;
  try { ev = await hwEvents(); } catch (e) { return; }
  for (const [key, rec] of targets) {
    if (rec.hwKeyHash !== want) continue; // 鍵を変えたら、登録し直した端末だけに送る
    const roads = rec.prefs.hwRoads || [];
    const mine = [...ev.entries()].filter(([, e]) => !roads.length || roads.includes(e.road));
    const cur = new Map(mine);
    const info = rec.hwInfo || {};
    if (!rec.hwSeen) { // はじめての確認は、今ある分を覚えるだけ（一覧はボードで見られる）
      rec.hwSeen = [...cur.keys()]; rec.hwMiss = {}; rec.hwInfo = Object.fromEntries(mine.map(([k, e]) => [k, hwLine(e)]));
      await st.put(key, rec);
      continue;
    }
    const seen = new Set(rec.hwSeen), miss = rec.hwMiss || {};
    const added = mine.filter(([k]) => !seen.has(k));
    const cleared = [];
    for (const k of seen) {
      if (cur.has(k)) { delete miss[k]; continue; }
      miss[k] = (miss[k] || 0) + 1;
      if (miss[k] >= 2) { cleared.push(k); delete miss[k]; } // 一瞬消えただけで「解除」と言わないよう、2回続けて無いときだけ
    }
    for (const [k, e] of mine) info[k] = hwLine(e);
    try {
      if (added.length) {
        const labels = [...new Set(added.map(([, e]) => e.label))].join("・");
        await sendPush(st, key.slice(4), rec, { title: `🚧 高速道路：${labels}`, body: added.slice(0, 4).map(([, e]) => hwLine(e)).join("\n") + (added.length > 4 ? `\nほか${added.length - 4}件` : ""), tag: "hw", urgent: true });
      }
      if (cleared.length) {
        await sendPush(st, key.slice(4), rec, { title: "✅ 高速道路：解除", body: cleared.slice(0, 4).map((k) => info[k] || k.split("#")[1]).join("\n") + (cleared.length > 4 ? `\nほか${cleared.length - 4}件` : ""), tag: "hw-clear" });
      }
    } catch (e) {}
    for (const k of cleared) delete info[k];
    rec.hwSeen = [...new Set([...cur.keys(), ...[...seen].filter((k) => !cur.has(k) && !cleared.includes(k))])];
    rec.hwMiss = miss;
    rec.hwInfo = Object.fromEntries(Object.entries(info).filter(([k]) => rec.hwSeen.includes(k)));
    await st.put(key, rec);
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
    items.sort((x, y) => y.lv - x.lv);
    return { ok: true, at: Date.now(), area: "北海道", source: "iHighway（NEXCO西日本）", count: items.length, items: items.slice(0, 60) };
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
// 作る → 点検 → だめなら理由を伝えて1回だけ作り直す → それでもだめなら出さない
async function aiWrite(st, key, kind, prompt, cfg, parse, source, opt = {}) {
  let last = { reasons: [] }, text = "";
  for (let i = 0; i < 2; i++) {
    const g = await gemini(key, i ? prompt + `\n\n【前回の出力は使えませんでした】理由：${last.reasons.join("、")}。材料にある数字と言葉だけで書き直してください。` : prompt, cfg);
    if (!g.text) return { ok: false, error: "AI の文章を作れませんでした" };
    const out = parse(g.text);
    if (!out) { last = { reasons: ["形式が正しくない"] }; text = g.text; continue; }
    text = out.plain;
    last = aiCheck(out.plain, source, opt);
    if (last.ok) return { ok: true, value: out.value, model: g.model, retried: i > 0 };
  }
  await aiReject(st, kind, last.reasons, text).catch(() => {});
  return { ok: false, error: "AI の文章が気象庁の発表と合わなかったため表示しません", rejected: true, reasons: last.reasons };
}

// ---------------- 天気概況の3行要約（AI） ----------------
// 気象台の発表（1日3回ほど）ごとに1回だけ作り、発表が変わるまで全員で使い回す
const OV_WHEN = ["今日", "今夜", "明日", "あさって"];
async function overview(st, env, office) {
  if (!/^\d{6}$/.test(office || "")) return { ok: false, error: "地域が分かりません" };
  const key = env.GEMINI_API_KEY;
  if (!key) return { ok: false, error: "AI のキーが未設定です", setup: true };
  const src = await cachedJson(`${JMA}/forecast/data/overview_forecast/${office}.json`, 300);
  const text = String(src.text || "").replace(/\s+/g, " ").trim();
  if (!text) return { ok: false, error: "概況の本文がありません" };
  const ck = `ov:v3:${office}:${src.reportDatetime}`;
  const hit = await st.get(ck);
  if (hit) return { ok: true, ...hit, cached: true };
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
async function hitokoto(st, env, q) {
  const key = env.GEMINI_API_KEY;
  if (!key) return { ok: false, error: "AI のキーが未設定です（Cloudflare の設定に GEMINI_API_KEY を入れてください）", setup: true };
  const office = /^\d{6}$/.test(q.office || "") ? q.office : "";
  if (!office) return { ok: false, error: "地域が分かりません" };
  const place = { officeCode: office, areaCode: q.area || "", itemKey: q.item === "class10Items" ? "class10Items" : "class20Items", c10Code: q.c10 || "", amedas: q.amedas || "", name: String(q.name || "").slice(0, 30), areaLabel: String(q.label || q.name || "").slice(0, 40) };
  const [fc, wr] = await Promise.all([
    cachedJson(`${JMA}/forecast/data/forecast/${office}.json`, 300),
    cachedJson(`${JMA}/warning/data/r8/${office}.json`, 60).catch(() => null),
  ]);
  const warns = wr ? activeWarnings(wr, place) : [];
  const now = jstParts();
  const half = now.mins < 12 * 60 ? "am" : now.mins < 17 * 60 ? "pm" : "ev";
  const ck = `hk2:${office}:${place.c10Code}:${place.amedas}:${now.day}:${half}:${warns.map((w) => w.code).join(",")}`;
  const hit = await st.get(ck);
  if (hit && Date.now() - hit.at < 30 * 60e3) return { ok: true, ...hit, cached: true };
  // 材料：予報・降水確率・気温・警報・アメダスの今の値
  const ts = fc?.[0]?.timeSeries || [];
  const c10 = place.c10Code || (place.itemKey === "class10Items" ? place.areaCode : "");
  const wa = (ts[0]?.areas || []).find((a) => a.area?.code === c10) || (ts[0]?.areas || [])[0];
  const pa = (ts[1]?.areas || []).find((a) => a.area?.code === c10) || (ts[1]?.areas || [])[0];
  const ta = (ts[2]?.areas || []).find((a) => a.area?.code === place.amedas) || (ts[2]?.areas || [])[0];
  const lines = [];
  if (wa) (ts[0].timeDefines || []).slice(0, 2).forEach((t, i) => lines.push(`天気 ${String(t).slice(5, 10)}: ${String(wa.weathers?.[i] || "").replace(/\s+/g, " ")}${wa.winds?.[i] ? " / 風 " + String(wa.winds[i]).replace(/\s+/g, " ") : ""}`));
  if (pa) lines.push("降水確率(6時間ごと): " + (ts[1].timeDefines || []).map((t, i) => `${String(t).slice(5, 13).replace("T", " ")}時 ${pa.pops?.[i] ?? "-"}%`).join("、"));
  if (ta) lines.push(`気温（${ta.area?.name || ""}）: ` + (ts[2].timeDefines || []).map((t, i) => `${String(t).slice(5, 13).replace("T", " ")}時 ${ta.temps?.[i] ?? "-"}℃`).join("、"));
  if (place.amedas) {
    try {
      const latest = new Date((await (await fetch(`${JMA}/amedas/data/latest_time.txt`)).text()).trim());
      const jp = jstParts(latest.getTime());
      const m = await cachedJson(`${JMA}/amedas/data/map/${jp.ymd}${jp.hh}${String(latest.getUTCMinutes()).padStart(2, "0")}00.json`, 300);
      const o = m[place.amedas];
      if (o) lines.push(`アメダス今（${jp.hh}時台）: 気温 ${o.temp?.[0] ?? "-"}℃、1時間降水量 ${o.precipitation1h?.[0] ?? "-"}mm、積雪 ${o.snow?.[0] ?? "-"}cm、風速 ${o.wind?.[0] ?? "-"}m/s`);
    } catch (e) {}
  }
  lines.push("警報・注意報: " + (warns.length ? warns.map((w) => w.name).join("・") : "なし"));
  const heads = wr ? warnHeadlines(wr, place, warns) : [];
  if (heads.length) lines.push("警報の見出し（気象台）: " + heads.join(" ／ "));
  const prompt = [
    `あなたは北海道の地質調査会社で使う天気ボードの案内役です。${place.areaLabel || place.name}の「今日のひとこと」を書いてください。`,
    `今は日本時間 ${now.day} ${String(Math.floor(now.mins / 60)).padStart(2, "0")}時台です。`,
    "【書き方】1〜2文、全体で60字以内。現場作業・通勤の目線で、いちばん気をつけることを先に書く（雨・雪の時間帯、路面、風、気温の急変など）。警報があれば必ず触れ、見出しに「いつまで」があればそれも書く。",
    "【ルール】下の材料にないことは書かない。数字は材料どおり。断定しすぎず、「〜の見込み」「〜に注意」で書く。挨拶・絵文字・前置きは書かない。",
    "",
    "■ 材料（気象庁）",
    ...lines,
  ].join("\n");
  const parse = (raw) => { const t = raw.replace(/\s*\n+\s*/g, " ").trim().slice(0, 120); return t ? { value: t, plain: t } : null; };
  // 今の日付・時刻の数字（「20日」「15時台」など）は材料の外でも使ってよい
  const hh = Math.floor(now.mins / 60), [, mo, dd] = now.day.split("-").map(Number);
  const w = await aiWrite(st, key, "hitokoto", prompt, { maxOutputTokens: 200 }, parse, lines.join("\n"), { warns: warns.map((x) => x.name), extraNums: [mo, dd, dd + 1, hh] });
  if (!w.ok) return w;
  const rec = { text: w.value, model: w.model, at: Date.now(), warns: warns.map((x) => x.name), checked: true };
  await st.put(ck, rec);
  return { ok: true, ...rec };
}

// ---------------- HTTP ----------------
async function handle(request, env) {
  const url = new URL(request.url);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const st = store(env);
  const p = url.pathname;
  if (p === "/" || p === "/api") return json({ ok: true, app: "weather-board-api", what: "天気ボードの通知と観測の記録" });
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
  if (p === "/api/relay-status") return json({ ok: true, targets: relayTargets(env) }, 200, { "Cache-Control": "no-store" });
  if (p === "/api/ai-log") return json({ ok: true, what: "点検で弾いた AI の文章（最新30件）", rejects: (await st.get("ai:rejects")) || [] }, 200, { "Cache-Control": "no-store" });
  if (p === "/api/accuracy") {
    const id = String(url.searchParams.get("id") || "");
    if (!/^\d{5}$/.test(id)) return json({ ok: false, error: "地点番号が正しくありません" }, 400);
    const days = Math.min(Math.max(Number(url.searchParams.get("days")) || 30, 1), 60);
    return json({ ok: true, id, since: (await st.get("fcSince")) || null, ...(await accuracy(st, id, days)) }, 200, { "Cache-Control": "public, max-age=300" });
  }
  if (p === "/api/site-weather") {
    const id = String(url.searchParams.get("id") || ""), from = String(url.searchParams.get("from") || ""), to = String(url.searchParams.get("to") || "");
    if (!/^\d{5}$/.test(id) || !/^\d{8}$/.test(from) || !/^\d{8}$/.test(to) || from > to) return json({ ok: false, error: "地点番号か期間が正しくありません" }, 400);
    const stations = (await st.get("stations")) || {};
    return json({ ok: true, id, recording: !!stations[id], since: (await st.get("since")) || null, days: await siteWeather(st, id, from, to) }, 200, { "Cache-Control": "public, max-age=600" });
  }
  if (p === "/api/amedas-history") {
    const id = String(url.searchParams.get("id") || "");
    if (!/^\d{5}$/.test(id)) return json({ ok: false, error: "地点番号が正しくありません" }, 400);
    const days = Math.min(Math.max(Number(url.searchParams.get("days")) || 7, 1), 60);
    const stations = (await st.get("stations")) || {};
    return json({ ok: true, id, recording: !!stations[id], since: (await st.get("since")) || null, days: await amedasHistory(st, id, days) }, 200, { "Cache-Control": "public, max-age=300" });
  }
  if (request.method !== "POST") return json({ ok: false, error: "Not Found" }, 404);
  let body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: "送信データが読めません" }, 400); }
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
    let msg;
    try {
      const reports = await getJson(`${JMA}/warning/data/r8/${rec.place.officeCode}.json`).catch(() => null);
      msg = await morningMessage(rec, reports);
      msg.title = "🔔 テスト通知：" + msg.title.replace(/^☀\s*/, "");
    } catch (e) { msg = { title: "🔔 テスト通知", body: "通知は届いています（予報の取得には失敗しました）", tag: "test" }; }
    LAST_RELAY = null;
    const status = await sendPush(st, id, rec, msg);
    return json({ ok: status >= 200 && status < 300, status, relay: LAST_RELAY, error: status >= 300 ? `通知サービスが受け付けませんでした（HTTP ${status}）` : "" });
  }
  return json({ ok: false, error: "Not Found" }, 404);
}

export default {
  async fetch(request, env) {
    ENV = env;
    try { return await handle(request, env); }
    catch (e) { return json({ ok: false, error: String(e && e.message || e) }, 500); }
  },
  async scheduled(event, env, ctx) {
    ENV = env;
    const st = store(env);
    if (event.cron === "25 * * * *") { ctx.waitUntil(recordAmedas(st, event.scheduledTime).catch(() => {})); return; }
    ctx.waitUntil((async () => {
      const subs = Object.entries(await st.list("sub:", MAX_SUBS));
      if (!subs.length) return;
      for (const [, rec] of subs) { rec.place = cleanPlace(rec.place); rec.prefs = cleanPrefs(rec.prefs); }
      await checkWarnings(st, subs).catch(() => {});
      await checkQuakes(st, subs).catch(() => {});
      await checkMorning(st, subs, event.scheduledTime).catch(() => {});
      await checkSnow(st, subs, event.scheduledTime).catch(() => {});
      await checkSite(st, subs, event.scheduledTime).catch(() => {});
      await checkHighway(st, subs, env).catch(() => {});
    })());
  },
};
