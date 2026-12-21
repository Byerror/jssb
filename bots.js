/**
 * Miracle Bot v7 — Telegram (Telegraf) + WhatsApp warmup engine
 * Node.js 18+ | SQLite | CryptoBot + xRocket | админ-панель
 */

const { Telegraf, Markup } = require("telegraf");
const QRCode = require("qrcode");
const Database = require("better-sqlite3");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFile } = require("child_process");
const { promisify } = require("util");

// ==================== БАЗОВЫЕ НАСТРОЙКИ ====================
// Движок: Baileys (прямое WebSocket-соединение с WhatsApp, без Chromium). ~30–50 МБ на аккаунт вместо ~400 МБ.
// Все аккаунты онлайн постоянно и сами переподключаются. MAX_PARALLEL — сколько раундов (серий сообщений) идёт одновременно.
// Установка: npm i @whiskeysockets/baileys   (для смены аватарки дополнительно: npm i sharp)
function memLimitMB() {
    for (const f of ["/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"]) {
        try { const v = Number(fs.readFileSync(f, "utf8").trim()); if (v > 0 && v < 9e15) return Math.min(v / 1048576, os.totalmem() / 1048576); } catch { /* нет файла */ }
    }
    return os.totalmem() / 1048576;
}
function freeMB() {
    try { const m = fs.readFileSync("/proc/meminfo", "utf8").match(/MemAvailable:\s+(\d+)/); if (m) return Number(m[1]) / 1024; } catch { /* нет /proc */ }
    return os.freemem() / 1048576;
}
// Раунд почти не расходует память сверх уже открытых соединений (~12 МБ на буферы), поэтому лимит параллельности считаем по 14 МБ, а не по 60.
// Реальный предел — число одновременно открытых соединений; при нехватке памяти бот сам усыпляет редкие аккаунты (см. memoryGuard).
const MAX_PARALLEL = Number(process.env.MAX_PARALLEL) || clamp0(Math.floor((memLimitMB() * 0.6) / 14), 8, 200);
function clamp0(x, a, b) { return Math.max(a, Math.min(b, x)); }
class Mutex {
    constructor() { this.p = Promise.resolve(); }
    run(fn) { const r = this.p.then(fn); this.p = r.catch(() => {}); return r; }
}
const TG_TOKEN = process.env.TG_TOKEN;
if (!TG_TOKEN) { console.error("Укажите TG_TOKEN"); process.exit(1); }
const ENV_ADMINS = (process.env.ADMIN_IDS || "").split(",").map(Number).filter(Boolean);
const XROCKET_API = "https://pay.xrocket.tg";
const TZ = process.env.TZ_NAME || "Europe/Moscow";
const BANNER_PATH = "banner.jpg";
const DB_FILE = "miracle.db";
const AUTH_DIR = ".wwebjs_auth";
const PERM_TS = 4102444800000;
const INVOICE_TTL_MIN = 60;

const bot = new Telegraf(TG_TOKEN);

// ==================== УТИЛИТЫ ====================
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (a, b) => a + Math.random() * (b - a);
const rndInt = (a, b) => Math.floor(rnd(a, b + 1));
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const esc = (t) => String(t).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));

// ---- Шум libsignal («Bad MAC», «Session error», «Failed to decrypt»…) ----
// libsignal пишет эти ошибки прямо в console.error на КАЖДОЕ недешифруемое сообщение — логи тонут в сотнях строк.
// Считаем их и печатаем одну сводку в минуту; наши собственные логи (начинаются с «[») не трогаем.
const SIG = { fail: 0, win: 0, healed: 0, throttled: 0, since: Date.now() };
{
    const NOISE = /Bad MAC|Session error|Failed to decrypt|No matching sessions|No session found|MessageCounterError|Key used already or never filled|Over \d+ messages into the future/i;
    for (const m of ["error", "warn", "log", "info"]) {
        const orig = console[m].bind(console);
        console[m] = (...a) => {
            const t = a.map((x) => (typeof x === "string" ? x : (x && x.message) || "")).join(" ");
            if (!t.startsWith("[") && NOISE.test(t)) { SIG.fail++; SIG.win++; return; }
            orig(...a);
        };
    }
    setInterval(() => { if (SIG.win) { console.log(`[Signal] не удалось расшифровать за минуту: ${SIG.win} (всего ${SIG.fail}, починено сессий ${SIG.healed})`); SIG.win = 0; } }, 60000).unref();
}


// ==================== ОФОРМЛЕНИЕ: ПРЕМИУМ-ЭМОДЗИ И ЦВЕТНЫЕ КНОПКИ ====================
// Все исходящие запросы к Telegram проходят через один фильтр (callApi):
//  • эмодзи в тексте → <tg-emoji> из пака ToolBox (на клиентах без Premium-показа виден обычный эмодзи);
//  • у всех inline-кнопок style:"primary" (синий), у подтверждения удаления — "danger" (красный), у оплаты — "success" (зелёный);
//  • первый эмодзи кнопки → icon_custom_emoji_id (премиум-иконка слева).
// Требования Telegram: кастомные эмодзи в сообщениях/иконки кнопок работают, если у владельца бота есть Telegram Premium
// (или у бота куплены доп. username на Fragment). Если Telegram их отклонит — бот сам отключит премиум-эмодзи и продолжит с обычными.
// Выключить вручную: PREMIUM_EMOJI=0. Цвет кнопок: BUTTON_STYLE=off чтобы отключить.
const EMOJI_IDS = {
    "💼": "5418343054857774673", "⚙️": "5420469884008047011", "⚙": "5420469884008047011", "➡️": "5420175588553956508", "➡": "5420175588553956508",
    "✅": "5420163523990821402", "📊": "5420141400614279386", "✨": "5418167407875235066", "📭": "5418008408185933612",
    "📄": "5420098725819228915", "🧾": "5420608207724782214", "📋": "5420608207724782214", "🛠": "5420157231863734855", "👥": "5420500631678922702",
    "💡": "5418337900897017699", "🌐": "5418017805574382414", "📞": "5420483632198358506", "🔧": "5417966927391793761",
    "👨": "5418282362674913945", "🗑": "5420349079462909844", "📜": "5418101931098808786", "📁": "5417961455603456032",
    "📲": "5417865712192493361", "📱": "5417865712192493361", "☁️": "5418081530004152465", "💭": "5420442001080360692",
    "🔍": "5418377028049082906", "🔑": "5420277589732273451", "🔐": "5420277589732273451", "👀": "5420129271626635594", "🗓": "5420217215376991635", "📅": "5420217215376991635",
    "▫️": "5420367268649410085", "◻️": "5420367268649410085", "🔓": "5420635987573255049", "➕": "5418006088903598301", "🔒": "5417907472159514882",
    "✉️": "5420275747191303620", "✏️": "5420482107484971199", "🔔": "5420184625165145942", "▶️": "5420084152995191884",
    "🚫": "5418048682094273743", "🔴": "5420188434801135360", "👤": "5418119888357074606", "🧍": "5418119888357074606", "🖼": "5418164281139045849", "📷": "5418164281139045849",
    "❌": "5420618262243219485", "🕓": "5420291294972910029", "⏳": "5420291294972910029", "⌛": "5420291294972910029",
    "ℹ️": "5418373351557080328", "🎵": "5418190909936279987", "🎙": "5418190909936279987", "💙": "5418310786768476367", "🔖": "5420354714460001806",
    "📍": "5420321973924305062", "🔄": "5420607383091062693", "🧩": "5420532826753771485", "✈️": "5417912853753536059",
    "☝️": "5417963182180313059", "💾": "5417916908202665486", "⭐️": "5420595133844331347", "⭐": "5420595133844331347",
    "⬅️": "5420408637774403205", "⬅": "5420408637774403205", "🔙": "5420591118049909222", "↩️": "5420591118049909222",
    "💸": "5418310786768476367", "⚡": "5418167407875235066", "🔥": "5418167407875235066", "🚀": "5417912853753536059", "💨": "5417912853753536059",
    "🐢": "5420291294972910029", "💤": "5420291294972910029", "⏸": "5420291294972910029", "🟡": "5420291294972910029", "🟢": "5417980559617990497",
    "⚠️": "5420188434801135360", "⚠": "5420188434801135360", "🔢": "5420608207724782214", "💎": "5420595133844331347", "🎁": "5420595133844331347", "👑": "5420595133844331347",
    "🎚": "5420610960798815570", "⚪": "5420367268649410085", "➖": "5420367268649410085", "💰": "5418343054857774673", "💵": "5418343054857774673",
    "📢": "5420184625165145942", "🧠": "5418337900897017699", "🧪": "5417966927391793761", "🤖": "5420532826753771485", "🎉": "5418167407875235066", "☀️": "5418167407875235066",
    "❤️": "5418310786768476367", "👇": "5417963182180313059", "🌿": "5418167407875235066", "💳": "5420608207724782214", "📦": "5417961455603456032", "🆔": "5418119888357074606",
    "🔗": "5769289093221454192", "📣": "6039422865189638057",
};
for (const k of Object.keys(EMOJI_IDS)) { const a = k.replace(/\uFE0F/g, ""); if (!(a in EMOJI_IDS)) EMOJI_IDS[a] = EMOJI_IDS[k]; if (!(a + "\uFE0F" in EMOJI_IDS)) EMOJI_IDS[a + "\uFE0F"] = EMOJI_IDS[k]; }
const bq = (t, expandable) => `<blockquote${expandable ? " expandable" : ""}>${t}</blockquote>`;   // цитата-блок
const HR = "";
const EMOJI_RE = new RegExp(Object.keys(EMOJI_IDS).sort((a, b) => b.length - a.length).map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "gu");
let PREMIUM_ON = process.env.PREMIUM_EMOJI !== "0";
const STYLE_ON = String(process.env.BUTTON_STYLE || "").toLowerCase() !== "off";

function premiumize(html) {
    if (!PREMIUM_ON || !html) return html;
    let inCustom = false;
    return String(html).split(/(<[^>]*>)/).map((seg) => {
        if (seg.startsWith("<")) { if (/^<tg-emoji/i.test(seg)) inCustom = true; else if (/^<\/tg-emoji/i.test(seg)) inCustom = false; return seg; }
        if (inCustom) return seg;
        return seg.replace(EMOJI_RE, (m) => `<tg-emoji emoji-id="${EMOJI_IDS[m]}">${m}</tg-emoji>`);
    }).join("");
}
const KEEP_EM = new Set(["🟢", "🟡", "🔴", "✅", "❌", "⏸", "▶", "🔑", "⌛", "⏳", "🚫"]);
/** Строгий вид: цитаты склеиваются в одну, декоративные эмодзи убираются (остаются только статусные), лишние пустые строки сжимаются. */
function tidy(html) {
    return String(html)
        .replace(/<\/blockquote>\s*<blockquote(?: expandable)?>/g, "\n")
        .split(/(<[^>]*>)/).map((seg) => (seg.startsWith("<") ? seg : seg.replace(/\p{Extended_Pictographic}\uFE0F?[ \t]?/gu, (m) => (KEEP_EM.has(m.replace(/[\uFE0F \t]/g, "")) ? m : "")))).join("")
        .replace(/[ \t]+\n/g, "\n").replace(/\n[ \t]+/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
function decorateKeyboard(kb) {
    if (!kb || !Array.isArray(kb.inline_keyboard)) return kb;
    return { ...kb, inline_keyboard: kb.inline_keyboard.map((row) => row.map((b) => {
        const nb = { ...b };
        if (STYLE_ON && !nb.style) {
            const t = String(nb.text || "");
            nb.style = nb.url && /оплат/i.test(t) ? "success" : /^✅\s*Да/u.test(t) && /удал/i.test(t) ? "danger" : "primary";
        }
        if (PREMIUM_ON && !nb.icon_custom_emoji_id) {
            const m = String(nb.text || "").match(new RegExp("^(" + EMOJI_RE.source + ")\\s*", "u"));
            if (m && EMOJI_IDS[m[1]]) {
                const rest = nb.text.slice(m[0].length);
                if (rest) { nb.icon_custom_emoji_id = EMOJI_IDS[m[1]]; nb.text = rest; }   // эмодзи уходит в иконку кнопки
            }
        }
        return nb;
    })) };
}
function decorate(method, p) {
    if (!p || typeof p !== "object") return p;
    const q = { ...p };
    const raw = q.__raw; 
    const field = ["sendMessage", "editMessageText"].includes(method) ? "text" : ["sendPhoto", "editMessageCaption", "sendDocument", "sendVideo"].includes(method) ? "caption" : null;
    if (field && typeof q[field] === "string") {
        if (!q.parse_mode) { q[field] = esc(q[field]); q.parse_mode = "HTML"; }   // простой текст экранируем, чтобы < > & не ломали разметку
        if (q.parse_mode === "HTML") q[field] = premiumize(raw ? q[field] : tidy(q[field]));
    }
    delete q.__raw;
    if (q.reply_markup) {
        let rm = q.reply_markup;
        if (typeof rm === "string") { try { rm = JSON.parse(rm); } catch { /* оставляем как есть */ } }
        if (rm && rm.inline_keyboard) q.reply_markup = decorateKeyboard(rm);
    }
    return q;
}
{
    const { Telegram } = require("telegraf");
    const origCall = Telegram.prototype.callApi;
    Telegram.prototype.callApi = async function patchedCallApi(method, payload, ...rest) {
        // клиенты зеркал (id m<N>x<tg>) — уведомления движка уходят через бота-зеркало на реальный chat_id
        if (payload && typeof payload.chat_id === "string") {
            const mm = /^m(\d+)x(\d+)$/.exec(payload.chat_id);
            if (mm) {
                const tg = mirrorTelegram(Number(mm[1]));
                if (!tg) throw new Error("mirror offline");
                return patchedCallApi.call(tg, method, { ...payload, chat_id: mm[2] }, ...rest);
            }
        }
        const styled = decorate(method, payload);
        try { return await origCall.call(this, method, styled, ...rest); }
        catch (e) {
            // Telegram не принял премиум-эмодзи / стили → один раз отключаем и повторяем с обычными
            if (/DOCUMENT_INVALID|custom emoji|icon_custom_emoji|can't parse entities|style/i.test(String(e.message)) && styled !== payload && PREMIUM_ON) {
                console.error("[Style] Telegram отклонил премиум-оформление, отключаю премиум-эмодзи:", e.message);
                PREMIUM_ON = false;
                return origCall.call(this, method, decorate(method, payload), ...rest);
            }
            throw e;
        }
    };
}

function fmtDate(ts) {
    if (!ts) return "—";
    if (ts >= PERM_TS) return "навсегда";
    return new Date(ts).toLocaleDateString("ru-RU", { timeZone: TZ });
}
function localHour() {
    return Number(new Intl.DateTimeFormat("en-GB", { hour: "numeric", hour12: false, timeZone: TZ }).format(new Date())) % 24;
}

// ==================== БАЗА ДАННЫХ ====================
const db = new Database(DB_FILE);
db.pragma("journal_mode = WAL");
db.exec(`
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, sub_until INTEGER DEFAULT 0, tariff TEXT, settings TEXT);
CREATE TABLE IF NOT EXISTS accounts (
    user_id TEXT NOT NULL, phone TEXT NOT NULL, status TEXT NOT NULL, added_at INTEGER NOT NULL,
    connected_at INTEGER, paused INTEGER DEFAULT 0, plan TEXT DEFAULT 'medium', done INTEGER DEFAULT 0, target INTEGER,
    PRIMARY KEY (user_id, phone)
);
CREATE TABLE IF NOT EXISTS invoices (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, provider TEXT NOT NULL, ext_id TEXT NOT NULL,
    tariff TEXT NOT NULL, amount REAL NOT NULL, url TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS conf (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS sent_log (k TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_sent ON sent_log (k, ts);
CREATE TABLE IF NOT EXISTS referrals (
    invitee TEXT PRIMARY KEY, inviter TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    minutes INTEGER DEFAULT 0, created_at INTEGER NOT NULL, credited_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_ref_inviter ON referrals (inviter, status);
`);
{   // миграции со старых версий
    const cols = db.prepare("PRAGMA table_info(accounts)").all().map((c) => c.name);
    if (!cols.includes("plan")) db.exec("ALTER TABLE accounts ADD COLUMN plan TEXT DEFAULT 'medium'");
    if (!cols.includes("done")) db.exec("ALTER TABLE accounts ADD COLUMN done INTEGER DEFAULT 0");
    if (!cols.includes("target")) db.exec("ALTER TABLE accounts ADD COLUMN target INTEGER");
    if (!cols.includes("wid")) db.exec("ALTER TABLE accounts ADD COLUMN wid TEXT");
    if (!cols.includes("sent_total")) db.exec("ALTER TABLE accounts ADD COLUMN sent_total REAL DEFAULT 0");   // реально отправлено (взвешено) — основа честного прогресса
    if (!cols.includes("last_round")) db.exec("ALTER TABLE accounts ADD COLUMN last_round INTEGER");
    if (!cols.includes("calls_done")) db.exec("ALTER TABLE accounts ADD COLUMN calls_done INTEGER DEFAULT 0");   // VIP: сколько звонков уже сделано
    const ucols = db.prepare("PRAGMA table_info(users)").all().map((c) => c.name);
    if (!ucols.includes("trial_used")) db.exec("ALTER TABLE users ADD COLUMN trial_used INTEGER DEFAULT 0");
    if (!ucols.includes("trial_started")) db.exec("ALTER TABLE users ADD COLUMN trial_started INTEGER DEFAULT 0");
    if (!ucols.includes("vip_until")) db.exec("ALTER TABLE users ADD COLUMN vip_until INTEGER DEFAULT 0");       // VIP — надстройка поверх подписки
    if (!ucols.includes("free_min")) db.exec("ALTER TABLE users ADD COLUMN free_min INTEGER DEFAULT 0");         // накопленные бесплатные минуты (за приглашения)
    if (!ucols.includes("ref_by")) db.exec("ALTER TABLE users ADD COLUMN ref_by TEXT");
}

// ==================== ЗЕРКАЛА: СХЕМА БД ====================
// Все таблицы создаются через CREATE TABLE IF NOT EXISTS, колонки в существующих таблицах — через ALTER TABLE (идемпотентно).
db.exec(`
CREATE TABLE IF NOT EXISTS mirrors (
    id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id TEXT NOT NULL, token_enc TEXT, bot_id TEXT, username TEXT, title TEXT,
    status TEXT NOT NULL DEFAULT 'draft',            -- draft | active | paused | frozen | invalid | deleted
    markup_mode TEXT NOT NULL DEFAULT 'pct', markup_value REAL NOT NULL DEFAULT 0,   -- наценка на всё зеркало: pct (%) | fixed ($)
    commission_pct REAL,                              -- персональная комиссия платформы с наценки (NULL = глобальная/по уровню)
    banner TEXT, welcome TEXT, support TEXT, created_at INTEGER NOT NULL,
    description TEXT, about TEXT, faq TEXT, after_buy TEXT, lang TEXT DEFAULT 'ru', emoji TEXT DEFAULT '🔹', menu_hide TEXT DEFAULT '[]',
    sale_pct REAL DEFAULT 0, sale_until INTEGER DEFAULT 0, ref_on INTEGER DEFAULT 0, ref_pct REAL DEFAULT 10,
    notify INTEGER DEFAULT 1, lb_opt INTEGER DEFAULT 0, balance REAL DEFAULT 0, earned REAL DEFAULT 0, turnover REAL DEFAULT 0,
    frozen_reason TEXT, token_changed_at INTEGER DEFAULT 0, reports INTEGER DEFAULT 0, last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_mirrors_owner ON mirrors (owner_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mirrors_botid ON mirrors (bot_id) WHERE status <> 'deleted' AND bot_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS mirror_prices (
    mirror_id INTEGER NOT NULL, tariff TEXT NOT NULL, markup_mode TEXT NOT NULL, markup_value REAL NOT NULL,   -- mode: pct | fixed | abs (абсолютная цена)
    PRIMARY KEY (mirror_id, tariff)
);
CREATE TABLE IF NOT EXISTS mirror_users (
    id INTEGER PRIMARY KEY AUTOINCREMENT, mirror_id INTEGER NOT NULL, tg_id TEXT NOT NULL, username TEXT, name TEXT,
    joined_at INTEGER NOT NULL, last_seen INTEGER, banned INTEGER DEFAULT 0, blocked INTEGER DEFAULT 0,
    purchases INTEGER DEFAULT 0, spent REAL DEFAULT 0, ref_by TEXT, bonus REAL DEFAULT 0, UNIQUE (mirror_id, tg_id)
);
CREATE INDEX IF NOT EXISTS idx_mu_mirror ON mirror_users (mirror_id, joined_at);
CREATE TABLE IF NOT EXISTS mirror_sales (
    id INTEGER PRIMARY KEY AUTOINCREMENT, mirror_id INTEGER NOT NULL, invoice_id INTEGER NOT NULL UNIQUE, buyer_id TEXT NOT NULL, tariff TEXT NOT NULL,
    amount REAL NOT NULL, base_amount REAL NOT NULL, markup_net REAL NOT NULL, commission_pct REAL NOT NULL, commission REAL NOT NULL,
    ref_reward REAL NOT NULL DEFAULT 0, owner_share REAL NOT NULL, platform_share REAL NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ms_mirror ON mirror_sales (mirror_id, created_at);
CREATE TABLE IF NOT EXISTS mirror_balance_log (      -- журнал баланса владельца зеркала: кто, сколько, за что, откуда
    id INTEGER PRIMARY KEY AUTOINCREMENT, mirror_id INTEGER NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL, amount REAL NOT NULL,
    balance_after REAL NOT NULL, ref TEXT, actor TEXT, note TEXT, ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mbl_mirror ON mirror_balance_log (mirror_id, ts);
CREATE TABLE IF NOT EXISTS platform_ledger (          -- доход владельца основного бота: базовая часть и комиссии
    id INTEGER PRIMARY KEY AUTOINCREMENT, mirror_id INTEGER NOT NULL, sale_id INTEGER, kind TEXT NOT NULL, amount REAL NOT NULL, note TEXT, ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pl_kind ON platform_ledger (kind, ts);
CREATE TABLE IF NOT EXISTS mirror_channels (
    id INTEGER PRIMARY KEY AUTOINCREMENT, mirror_id INTEGER NOT NULL, chat_id TEXT NOT NULL, title TEXT, link TEXT, created_at INTEGER NOT NULL, UNIQUE (mirror_id, chat_id)
);
CREATE TABLE IF NOT EXISTS mirror_promos (
    id INTEGER PRIMARY KEY AUTOINCREMENT, mirror_id INTEGER NOT NULL, code TEXT NOT NULL, kind TEXT NOT NULL, value REAL NOT NULL,
    max_uses INTEGER DEFAULT 0, used INTEGER DEFAULT 0, expires_at INTEGER DEFAULT 0, active INTEGER DEFAULT 1, created_at INTEGER NOT NULL, UNIQUE (mirror_id, code)
);
CREATE TABLE IF NOT EXISTS mirror_broadcasts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, mirror_id INTEGER NOT NULL, text TEXT, media_type TEXT, media_id TEXT, buttons TEXT,
    segment TEXT NOT NULL DEFAULT 'all', status TEXT NOT NULL DEFAULT 'scheduled', scheduled_at INTEGER, created_at INTEGER NOT NULL,
    started_at INTEGER, finished_at INTEGER, total INTEGER DEFAULT 0, sent INTEGER DEFAULT 0, failed INTEGER DEFAULT 0, blocked INTEGER DEFAULT 0, cursor INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_mb_status ON mirror_broadcasts (status, scheduled_at);
CREATE TABLE IF NOT EXISTS mirror_withdrawals (
    id INTEGER PRIMARY KEY AUTOINCREMENT, mirror_id INTEGER NOT NULL, owner_id TEXT NOT NULL, amount REAL NOT NULL, requisites TEXT,
    status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, processed_at INTEGER, note TEXT
);
CREATE TABLE IF NOT EXISTS mirror_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT, mirror_id INTEGER NOT NULL, reporter TEXT NOT NULL, reason TEXT, ts INTEGER NOT NULL
);
`);
{   // mirror_id в пользовательских таблицах (0 = основной бот)
    const addCol = (table, col, ddl) => {
        const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
        if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
    };
    addCol("users", "mirror_id", "INTEGER DEFAULT 0");
    addCol("accounts", "mirror_id", "INTEGER DEFAULT 0");
    addCol("invoices", "mirror_id", "INTEGER DEFAULT 0");
    addCol("invoices", "base_amount", "REAL");        // базовая часть суммы счёта (зафиксирована в момент создания счёта)
    addCol("invoices", "markup_amount", "REAL");      // чистая наценка зеркала (после скидок)
    addCol("invoices", "bonus_used", "REAL DEFAULT 0");
    addCol("invoices", "promo_code", "TEXT");
    // клиенты зеркала в движке — отдельные учётные записи с id вида m<mirror_id>x<tg_id>; mirror_id проставляется триггером
    db.exec(`
CREATE TRIGGER IF NOT EXISTS trg_users_mirror AFTER INSERT ON users WHEN NEW.id GLOB 'm[0-9]*x[0-9]*'
BEGIN UPDATE users SET mirror_id = CAST(substr(NEW.id, 2, instr(NEW.id, 'x') - 2) AS INTEGER) WHERE id = NEW.id; END;
CREATE TRIGGER IF NOT EXISTS trg_acc_mirror AFTER INSERT ON accounts WHEN NEW.user_id GLOB 'm[0-9]*x[0-9]*'
BEGIN UPDATE accounts SET mirror_id = CAST(substr(NEW.user_id, 2, instr(NEW.user_id, 'x') - 2) AS INTEGER) WHERE rowid = NEW.rowid; END;
`);
}

// ---- Конфиг (хранится в БД, правится из админки) ----
const getConf = (k, def = "") => { const r = db.prepare("SELECT v FROM conf WHERE k = ?").get(k); return r ? r.v : def; };
const setConf = (k, v) => db.prepare("INSERT INTO conf (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(k, String(v));
const delConf = (k) => db.prepare("DELETE FROM conf WHERE k = ?").run(k);

const cbToken = () => getConf("cryptobot_token") || process.env.CRYPTOBOT_TOKEN || "";
const xrToken = () => getConf("xrocket_token") || process.env.XROCKET_TOKEN || "";
const cbTestnet = () => getConf("cryptobot_testnet", process.env.CRYPTOBOT_TESTNET || "0") === "1";
const cbBase = () => (cbTestnet() ? "https://testnet-pay.crypt.bot/api" : "https://pay.crypt.bot/api");
const maskTok = (t) => (t ? `${t.slice(0, 5)}…${t.slice(-3)}` : "не задан");

function dbAdmins() { try { return JSON.parse(getConf("admins", "[]")); } catch { return []; } }
const isAdmin = (id) => ENV_ADMINS.includes(Number(id)) || dbAdmins().includes(Number(id));

// ---- Тарифы (правятся из админки) ----
const TARIFFS = {
    "3d":   { price: 3,  days: 3,    label: "3 дня",    maxAccounts: 1 },
    "7d":   { price: 5,  days: 7,    label: "7 дней",   maxAccounts: 2 },
    "1m":   { price: 15, days: 30,   label: "1 мес",    maxAccounts: 5 },
    "perm": { price: 50, days: null, label: "Навсегда", maxAccounts: 10 },
    // VIP — НЕ основной тариф, а надстройка: покупается только при активной подписке, лимит аккаунтов не меняет
    "trial": { price: 0, days: null, label: "Пробный", maxAccounts: 1, trial: true },   // бесплатный прогрев: 1 аккаунт, 1 час, один раз
    "vip":  { price: 5,  days: 30,   label: "VIP",      maxAccounts: 0, vip: true },
    // Proxy VIP — отдельная надстройка: доступ к вечному пулу прокси (регион, автозамена умерших). Лимит аккаунтов не меняет
    "proxy": { price: 3, days: 30,   label: "Proxy VIP", maxAccounts: 0, proxy: true },
    "free": { price: 0, days: null, label: "Бесплатный", maxAccounts: 1, trial: true, free: true },   // бесплатный режим за приглашения (лимит акк. — в админке)
};
function loadTariffs() {
    try {
        const o = JSON.parse(getConf("tariffs", "{}"));
        for (const k of Object.keys(o)) if (TARIFFS[k]) Object.assign(TARIFFS[k], o[k]);
    } catch { /* ignore */ }
}
function saveTariffs() {
    setConf("tariffs", JSON.stringify(Object.fromEntries(
        Object.entries(TARIFFS).map(([k, t]) => [k, { price: t.price, days: t.days, maxAccounts: t.maxAccounts }]))));
    try { mirrorRepriceAll(); } catch (e) { console.error("[Mirror] reprice:", e.message); }   // админ поднял базу → цены зеркал не ниже базы
}
loadTariffs();

// ---- Планы прогрева ----
// hours — длительность; awake — окно активности (часы по TZ); gap — пауза между раундами (мин);
// min/max — суточная цель сообщений (случайная для каждого аккаунта), правится в админке.
// short: true — режим короче суток; min/max тогда = сообщений за ВЕСЬ прогрев (а не в сутки).
const PLANS = {
    fast:   { label: "⚡ Быстрый · 1 день", hours: 24,  awake: [7, 24], gap: [4, 12],  min: 300, max: 700, speed: 0.45 },
    medium: { label: "🔥 Средний · 3 дня",  hours: 72,  awake: [8, 24], gap: [6, 18],  min: 150, max: 300, speed: 0.7 },
    long:   { label: "🐢 Долгий · 7 дней",  hours: 168, awake: [9, 23], gap: [10, 30], min: 80,  max: 150, speed: 1 },
    // короткие режимы работают в «непрерывном» режиме: браузеры закреплены (не засыпают), паузы между сериями — секунды
    turbo3: { label: "💨 Экспресс · 3 часа", hours: 3,  awake: [0, 24], gap: [0.2, 0.7], min: 450, max: 600, speed: 0.3, short: true },
    turbo1: { label: "🚀 Турбо · 1 час",     hours: 1,  awake: [0, 24], gap: [0.15, 0.5], min: 300, max: 340, speed: 0.25, short: true },
    // ---- VIP: премиум-прогрев (звонки между аккаунтами, больше стикеров/голосовых, геолокации, опросы) ----
    vip1:   { label: "👑 VIP Турбо · 1 час",     hours: 1,  awake: [0, 24], gap: [0.1, 0.4], min: 300, max: 340, speed: 0.22, short: true, vip: true, calls: [5, 8],   media: 0.3,  fallback: "turbo1" },
    vip3:   { label: "👑 VIP Экспресс · 3 часа", hours: 3,  awake: [0, 24], gap: [0.2, 0.6], min: 450, max: 600, speed: 0.28, short: true, vip: true, calls: [10, 16], media: 0.3,  fallback: "turbo3" },
    vipday: { label: "👑 VIP Премиум · 1 день",  hours: 24, awake: [7, 24], gap: [4, 10],    min: 400, max: 800, speed: 0.4,  vip: true, calls: [8, 14],  media: 0.25, fallback: "fast" },
};
const planRange = (p) => (p.short ? `${p.min}–${p.max} сообщ. за ${p.hours} ч` : `${p.min}–${p.max} сообщ./сутки`) + (p.calls ? (CALLS_OK === false ? " + премиум-активность" : ` + ${p.calls[0]}–${p.calls[1]} звонков`) : "");
for (const [k, p] of Object.entries(PLANS)) p.key = k;
const MAINT = { gap: [60, 180], factor: 0.2 };
function loadPlans() {
    try {
        const o = JSON.parse(getConf("plans", "{}"));
        for (const k of Object.keys(o)) if (PLANS[k]) Object.assign(PLANS[k], o[k]);
    } catch { /* ignore */ }
}
function savePlans() {
    setConf("plans", JSON.stringify(Object.fromEntries(Object.entries(PLANS).map(([k, p]) => [k, { min: p.min, max: p.max }]))));
}
loadPlans();
const planOf = (acc) => PLANS[(acc && acc.plan) || "medium"] || PLANS.medium;

// ---- Пользователи / аккаунты ----
const DEFAULT_SETTINGS = { typing: true, read: true, chat: true, reactions: true, media: true, pool: true };
// Разовая миграция: настройки старых пользователей сохранены с pool:false, поэтому одного нового значения по умолчанию мало.
if (getConf("mig_pool_default_v1") !== "1") {
    db.transaction(() => {
        for (const u of db.prepare("SELECT id, settings FROM users").all()) {
            let st = {}; try { st = JSON.parse(u.settings || "{}"); } catch { /* битые настройки */ }
            st.pool = true;
            db.prepare("UPDATE users SET settings = ? WHERE id = ?").run(JSON.stringify(st), u.id);
        }
        setConf("mig_pool_default_v1", "1");
    })();
}
// Связи с ЧУЖИМИ аккаунтами: ограничиваем, скольким посторонним раскрывается номер.
db.exec("CREATE TABLE IF NOT EXISTS pool_links (a TEXT NOT NULL, b TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (a, b))");
const EXT_MAX = Math.max(1, Number(process.env.POOL_EXT_MAX) || 3);   // новых/активных чужих собеседников за 7 дней
const extPeers = (key) => new Set(db.prepare("SELECT b FROM pool_links WHERE a = ? AND ts > ?").all(key, Date.now() - 7 * 86400000).map((r) => r.b));
function canPair(x, y) {
    if (x.userId === y.userId) return true;
    const px = extPeers(x.key), py = extPeers(y.key);
    return (px.has(y.key) || px.size < EXT_MAX) && (py.has(x.key) || py.size < EXT_MAX);
}
function linkPair(x, y) {
    if (x.userId === y.userId) return;
    const q = db.prepare("INSERT INTO pool_links (a, b, ts) VALUES (?, ?, ?) ON CONFLICT(a, b) DO UPDATE SET ts = excluded.ts");
    q.run(x.key, y.key, Date.now()); q.run(y.key, x.key, Date.now());
}

function getUser(userId) {
    const id = String(userId);
    let u = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
    if (!u) {
        db.prepare("INSERT INTO users (id, sub_until, tariff, settings) VALUES (?, 0, NULL, ?)").run(id, JSON.stringify(DEFAULT_SETTINGS));
        u = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
    }
    return u;
}
function getSettings(userId) {
    try { return { ...DEFAULT_SETTINGS, ...JSON.parse(getUser(userId).settings || "{}") }; }
    catch { return { ...DEFAULT_SETTINGS }; }
}
function setSetting(userId, key, val) {
    const s = getSettings(userId); s[key] = val;
    db.prepare("UPDATE users SET settings = ? WHERE id = ?").run(JSON.stringify(s), String(userId));
}
const subActive = (userId) => (getUser(userId).sub_until || 0) > Date.now();
const vipActive = (userId) => { const u = getUser(userId); return (u.sub_until || 0) > Date.now() && (u.vip_until || 0) > Date.now(); };

function activateSub(userId, tariffKey) {
    const t = TARIFFS[tariffKey]; const u = getUser(userId);
    if (t.proxy) {   // Proxy VIP продлевается независимо от основного тарифа
        const pu = t.days === null || (u.proxy_until || 0) >= PERM_TS ? PERM_TS : Math.max(Date.now(), u.proxy_until || 0) + t.days * 86400000;
        db.prepare("UPDATE users SET proxy_until = ? WHERE id = ?").run(pu, String(userId));
        return pu;
    }
    if (t.vip) {   // VIP продлевается независимо от основного тарифа
        const vu = t.days === null || (u.vip_until || 0) >= PERM_TS ? PERM_TS : Math.max(Date.now(), u.vip_until || 0) + t.days * 86400000;
        db.prepare("UPDATE users SET vip_until = ? WHERE id = ?").run(vu, String(userId));
        return vu;
    }
    let until;
    if (t.days === null || (u.sub_until || 0) >= PERM_TS) until = PERM_TS;
    else until = Math.max(Date.now(), u.sub_until || 0) + t.days * 86400000;
    db.prepare("UPDATE users SET sub_until = ?, tariff = ? WHERE id = ?").run(until, tariffKey, String(userId));
    return until;
}
function grantDays(userId, days) {
    const u = getUser(userId);
    const until = Math.max(Date.now(), u.sub_until || 0) + days * 86400000;
    db.prepare("UPDATE users SET sub_until = ?, tariff = COALESCE(tariff, '1m') WHERE id = ?").run(until, String(userId));
    return until;
}
const maxAccounts = (userId) => {
    const t = getUser(userId).tariff;
    if (t === "free") return Math.max(1, Number(getConf("free_max_acc", "1")) || 1);
    const x = TARIFFS[t];
    return (x && !x.vip && !x.proxy ? x : TARIFFS["3d"]).maxAccounts;
};

const getAccounts = (userId) => db.prepare("SELECT * FROM accounts WHERE user_id = ? ORDER BY added_at").all(String(userId));
const getAccount = (userId, phone) => db.prepare("SELECT * FROM accounts WHERE user_id = ? AND phone = ?").get(String(userId), phone);
function upsertAccount(userId, phone, status, plan = "medium") {
    const id = String(userId);
    if (getAccount(id, phone)) db.prepare("UPDATE accounts SET status = ? WHERE user_id = ? AND phone = ?").run(status, id, phone);
    else db.prepare("INSERT INTO accounts (user_id, phone, status, added_at, plan) VALUES (?, ?, ?, ?, ?)").run(id, phone, status, Date.now(), plan);
}
const setAccountStatus = (userId, phone, status) =>
    db.prepare("UPDATE accounts SET status = ? WHERE user_id = ? AND phone = ?").run(status, String(userId), phone);

function ensureTarget(acc) {
    const p = planOf(acc);
    // цель вне диапазона плана (остаток от старого режима/старых настроек, как 959 в Турбо) — пересчитываем
    if (acc.target && acc.target >= p.min && acc.target <= Math.max(p.min, p.max)) return acc.target;
    const t = rndInt(p.min, Math.max(p.min, p.max));
    db.prepare("UPDATE accounts SET target = ? WHERE user_id = ? AND phone = ?").run(t, acc.user_id, acc.phone);
    acc.target = t;
    return t;
}

// ---- Лог отправленных (скользящее окно 24ч переживает перезапуск) ----
const logSent = (s) => {
    db.prepare("INSERT INTO sent_log (k, ts) VALUES (?, ?)").run(s.key, Date.now());
    db.prepare("UPDATE accounts SET sent_total = COALESCE(sent_total, 0) + ? WHERE user_id = ? AND phone = ?").run(s.weight || 1, s.userId, s.phone);
};
/** Сколько отправлено с локальной полуночи (для оценки «отстаём ли от графика»). */
function sentToday(s) {
    const parts = new Intl.DateTimeFormat("en-GB", { hour: "numeric", minute: "numeric", hour12: false, timeZone: TZ }).formatToParts(new Date());
    const h = Number(parts.find((p) => p.type === "hour").value) % 24, m = Number(parts.find((p) => p.type === "minute").value);
    return sentSince(s, (h * 60 + m) * 60000);
}
const sentSince = (s, ms) => db.prepare("SELECT COUNT(*) c FROM sent_log WHERE k = ? AND ts > ?").get(s.key, Date.now() - ms).c;
/** Лёгкая «ссылка» на аккаунт из строки БД — работает и для спящих аккаунтов (без браузера). */
const refOf = (acc) => ({ key: `${acc.user_id}_${acc.phone}`, userId: String(acc.user_id), phone: acc.phone });
const sent24 = (s) => sentSince(s, 86400000);
setInterval(() => db.prepare("DELETE FROM sent_log WHERE ts < ?").run(Date.now() - 3 * 86400000), 3600000);

// ==================== ПЛАТЕЖИ ====================
async function httpJson(url, opts = {}) {
    const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(15000) });
    return { ok: res.ok, data: await res.json().catch(() => ({})) };
}

const cleanTok = (t) => String(t || "").trim().replace(/^Bearer\s+/i, "").replace(/^["'`]|["'`]$/g, "").replace(/\s+/g, "");
const CB_BASES = { main: "https://pay.crypt.bot/api", test: "https://testnet-pay.crypt.bot/api" };
async function cbCall(method, body) {
    // Пробуем текущую сеть, при 401 — другую (частая ошибка: токен от @CryptoTestnetBot с боевым адресом или наоборот)
    const order = cbTestnet() ? ["test", "main"] : ["main", "test"];
    let last;
    for (const net of order) {
        const { data } = await httpJson(`${CB_BASES[net]}/${method}`, {
            method: body ? "POST" : "GET",
            headers: { "Crypto-Pay-API-Token": cleanTok(cbToken()), "Content-Type": "application/json" },
            ...(body ? { body: JSON.stringify(body) } : {}),
        });
        if (data.ok) {
            if ((net === "test") !== cbTestnet()) setConf("cryptobot_testnet", net === "test" ? "1" : "0");   // сеть определили сами
            return data.result;
        }
        last = data.error || data;
        if (!(last && (last.code === 401 || /UNAUTHORIZED/i.test(last.name || "")))) break;
    }
    const e = last || {};
    if (e.code === 401 || /UNAUTHORIZED/i.test(e.name || "")) throw new Error("CryptoBot: токен неверный (проверьте, что это токен приложения из @CryptoBot → Crypto Pay → Мои приложения, а не токен бота)");
    throw new Error("CryptoBot: " + JSON.stringify(e));
}

// xRocket: новый API (Bearer, pay.api.xrocket.exchange); старый (Rocket-Pay-Key, pay.xrocket.tg) — как запасной вариант
const XR_NEW = { main: "https://pay.api.xrocket.exchange", test: "https://pay.api.testnet.xrocket.exchange" };
async function xrNew(pathq, body) {
    let last;
    for (const net of ["main", "test"]) {
        const r = await httpJson(XR_NEW[net] + pathq, {
            method: body ? "POST" : "GET",
            headers: { Authorization: "Bearer " + cleanTok(xrToken()), Accept: "application/json", "Content-Type": "application/json" },
            ...(body ? { body: JSON.stringify(body) } : {}),
        });
        if (r.ok) return r.data;
        last = r.data;
        if (!/401|unauthor|token/i.test(JSON.stringify(last))) break;
    }
    throw new Error("xRocket: " + JSON.stringify(last));
}
async function xrOld(pathq, body) {
    const { data } = await httpJson(XROCKET_API + pathq, {
        method: body ? "POST" : "GET",
        headers: { "Rocket-Pay-Key": cleanTok(xrToken()), "Content-Type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!data.success) throw new Error("xRocket: " + JSON.stringify(data));
    return data;
}
const xrIsJwt = () => /^eyJ[\w-]+\.[\w-]+\./.test(cleanTok(xrToken()));
const xrInv = (d) => (d && (d.data && (d.data.invoice || d.data))) || (d && d.invoice) || d || {};
const xrLink = (i) => (i.links && (i.links.telegramBotLink || i.links.webLink || i.links.telegramMiniAppLink)) || i.url || i.link;
const xrStatus = (st) => (st === "paid" ? "paid" : st === "expired" || st === "cancelled" ? "expired" : "pending");

const PROVIDERS = {
    cryptobot: {
        title: "🤖 CryptoBot",
        enabled: () => !!cbToken(),
        async create(amount, description, payload) {
            const r = await cbCall("createInvoice", {
                currency_type: "fiat", fiat: "USD", amount: String(amount),
                accepted_assets: "USDT,TON,BTC,ETH,LTC,TRX", description, payload, expires_in: INVOICE_TTL_MIN * 60,
            });
            return { extId: String(r.invoice_id), url: r.bot_invoice_url || r.pay_url || r.web_app_invoice_url };
        },
        async status(extId) {
            const r = await cbCall(`getInvoices?invoice_ids=${extId}`);
            const inv = r.items && r.items[0];
            if (!inv) return "pending";
            return inv.status === "paid" ? "paid" : inv.status === "expired" ? "expired" : "pending";
        },
        async test() {
            try { const r = await cbCall("getMe"); return `ок (${cbTestnet() ? "testnet" : "mainnet"}), приложение: ${r.name}`; }
            catch (e) { return "ошибка: " + e.message; }
        },
    },
    xrocket: {
        title: "🚀 xRocket",
        enabled: () => !!xrToken(),
        async create(amount, description) {
            if (xrIsJwt()) {
                // схема тела у нового API: пробуем актуальные варианты по очереди
                const bodies = [
                    { amount: Number(amount), currency: "USDT", numPayments: 1, description, expiredIn: INVOICE_TTL_MIN * 60 },
                    { priceAmount: String(amount), priceCurrency: "USDT", description, expiresIn: INVOICE_TTL_MIN * 60 },
                ];
                let err;
                for (const body of bodies) {
                    try {
                        const i = xrInv(await xrNew("/api/v1/invoices", body));
                        const url = xrLink(i);
                        if (i.id && url) return { extId: String(i.id), url };
                        err = new Error("xRocket: неожиданный ответ " + JSON.stringify(i).slice(0, 200));
                    } catch (e) { err = e; if (/401|unauthor/i.test(e.message)) break; }
                }
                throw err;
            }
            const d = await xrOld("/tg-invoices", { amount, currency: "USDT", numPayments: 1, description, expiredIn: INVOICE_TTL_MIN * 60 });
            return { extId: String(d.data.id), url: d.data.link };
        },
        async status(extId) {
            if (xrIsJwt()) return xrStatus(xrInv(await xrNew(`/api/v1/invoice?invoiceId=${encodeURIComponent(extId)}`)).status);
            return xrStatus((await xrOld(`/tg-invoices/${extId}`)).data.status);
        },
        async test() {
            try {
                if (xrIsJwt()) { await xrNew("/api/v1/app/info").catch(async () => xrNew("/api/v1/balances")); return "ок (новый API, токен принят)"; }
                const d = await xrOld("/app/info"); return `ок (старый API), приложение: ${d.data.name}`;
            } catch (e) {
                return "ошибка: " + e.message + (xrIsJwt() ? "" : " — токен не похож на новый (начинается с eyJ…). Выпустите токен в @xRocket → Pay → приложение → API.");
            }
        },
    },
};

const settleInvoice = db.transaction((inv) => {
    const r = db.prepare("UPDATE invoices SET status = 'paid' WHERE id = ? AND status = 'pending'").run(inv.id);
    if (r.changes !== 1) return null;
    if (inv.tariff === "__mirror") {   // оплата права на создание зеркала
        mirrorGrantPaid(inv.user_id);
        db.prepare("INSERT INTO platform_ledger (mirror_id, sale_id, kind, amount, note, ts) VALUES (0, NULL, 'create_fee', ?, ?, ?)").run(inv.amount, `Создание зеркала, user ${inv.user_id}`, Date.now());
        return Date.now();
    }
    const until = activateSub(inv.user_id, inv.tariff);
    if (inv.mirror_id > 0) mirrorSettleSale(inv);   // разнос денег: база → платформа, наценка → владелец зеркала (одна транзакция)
    return until;
});

async function checkInvoice(inv) {
    const st = await PROVIDERS[inv.provider].status(inv.ext_id);
    if (st === "paid") { const until = settleInvoice(inv); if (until !== null && inv.mirror_id > 0) mirrorAfterSale(inv); return { state: "paid", until, fresh: until !== null }; }
    if (st === "expired") db.prepare("UPDATE invoices SET status = 'expired' WHERE id = ? AND status = 'pending'").run(inv.id);
    return { state: st };
}

setInterval(async () => {
    const cutoff = Date.now() - (INVOICE_TTL_MIN + 10) * 60000;
    for (const inv of db.prepare("SELECT * FROM invoices WHERE status = 'pending' AND created_at > ?").all(cutoff)) {
        try {
            const r = await checkInvoice(inv);
            if (r.state === "paid" && r.fresh) {
                bot.telegram.sendMessage(inv.user_id,
                    payDone(inv.tariff, r.until),
                    { parse_mode: "HTML" }).catch(() => {});
            }
        } catch (e) { console.error("[Payments] poll:", e.message); }
    }
    db.prepare("UPDATE invoices SET status = 'expired' WHERE status = 'pending' AND created_at <= ?").run(cutoff);
}, 30000);

// ==================== КОНТЕНТ ДЛЯ ПЕРЕПИСКИ ====================
const DIALOGS = [
    ["привет, как дела?", "привет! норм, ты как?", "тоже норм, чем занят?", "да вот по делам катаюсь, а ты?", "сижу дома, кино думаю включить", "какое?", "ещё не выбрал 😄 посоветуй чё", "глянь новый боевик, там неплохо"],
    ["ты где пропал?", "да закрутился на работе", "понимаю, у меня тоже завал", "давай на выходных встретимся", "давай! в субботу как?", "суббота норм, по времени созвонимся", "ок 👍"],
    ["слушай, ты видел новости?", "нет, а что там?", "да там цены опять подняли", "ну класс...", "и не говори", "ладно, переживём", "как всегда)"],
    ["доброе утро ☀️", "доброе! ты уже на ногах?", "ага, кофе пью", "завидую, я только встал", "ничего, день длинный", "это точно"],
    ["что на ужин планируешь?", "не знаю ещё, может пиццу закажу", "о, хорошая идея", "присоединяйся", "хах, далековато ехать", "тогда в другой раз"],
    ["скинь адрес, где договаривались", "щас найду", "жду", "вот, держи", "спасибо, понял", "не за что"],
    ["как выходные прошли?", "отлично, на дачу ездили", "ого, здорово, погода была?", "да, солнце весь день", "повезло вам", "а ты чем занимался?", "отсыпался в основном 😅", "тоже вариант"],
    ["ты завтра свободен?", "после обеда да", "можем вместе по делам скататься?", "давай, во сколько?", "часа в 3 норм?", "норм, напиши как выедешь", "ок, договорились"],
    ["посоветуй хороший сериал", "смотрел недавно один, затягивает", "название скинь", "сейчас вспомню... напишу позже", "хорошо, жду)"],
    ["ты видел что вчера было?", "нет, расскажи", "долго писать, лучше голосом", "ого, интригуешь", "позвоню вечером", "окей"],
    ["ты на связи?", "да, что случилось?", "ничего срочного, просто спросить хотел", "спрашивай", "во сколько у тебя сегодня заканчивается всё?", "часов в шесть примерно", "ясно, тогда вечером наберу"],
    ["как здоровье?", "да нормально, чуть простыл", "выздоравливай, чай с лимоном", "спасибо, уже пью)", "береги себя", "ага, ты тоже"],
    ["ты уже купил билеты?", "нет ещё, смотрю варианты", "там на вечер дешевле", "о, спасибо, гляну", "потом скинь что выбрал", "обязательно"],
    ["у тебя зарядка есть?", "типа телефонная? есть", "можно одолжить на пару часов?", "забирай, она в сумке", "ты спаситель)", "да ладно, верни потом"],
    ["заедешь сегодня?", "постараюсь, но не точно", "понятно, тогда позвони заранее", "хорошо, наберу как освобожусь", "договорились"],
    ["что думаешь про переезд?", "честно, пока не решил", "понимаю, это не быстро", "ага, надо всё взвесить", "если что, обсудим вживую", "да, так лучше"],
    ["как там с ремонтом?", "двигается потихоньку", "мастера хоть нормальные?", "вроде да, но сроки сдвигают", "классика...", "и не говори", "главное, чтоб в итоге красиво вышло"],
    ["слушай, есть минутка?", "да, говори", "хотел спросить про вчерашнюю встречу", "а, там всё перенесли на четверг", "ага, понял, спасибо"],
    ["ты спишь?", "нет, ещё не лёг", "не могу уснуть что-то", "может, чаю с мятой?", "попробую, вдруг поможет", "спокойной ночи тогда, если что"],
    ["видел погоду на завтра?", "дождь обещают", "ну класс, а я на велике хотел", "перенеси на выходные", "так и сделаю", "там как раз солнце будет"],
    ["напомни, когда у Димы день рождения?", "в конце месяца вроде", "точную дату уточню и напишу", "было бы здорово", "ок, скину вечером"],
];
const SYN = [["привет", "здорово", "хай", "здарова"], ["спасибо", "благодарю", "спс", "thx"], ["хорошо", "отлично", "супер", "годно"], ["давай", "погнали", "ну давай", "го"], ["сегодня", "седня", "сёдня"], ["нормально", "норм", "в целом ок", "терпимо"], ["понял", "ясно", "принял", "уловил"]];
const TOPICS = ["работа", "погода", "цены", "дорога", "пробки", "ужин", "выходные", "кино", "футбол", "отпуск", "ремонт", "машина", "телефон", "учёба", "спорт", "планы на вечер", "интернет", "кофе"];
const STATEMENTS = [
    (t) => `кстати, ${t} — ты в курсе?`, (t) => `опять ${t}...`, (t) => `${t} — просто жесть`,
    (t) => `что там с темой: ${t}?`, (t) => `думал сегодня про ${t}`, (t) => `${t}? давай обсудим вечером`,
];
const ANSWERS = ["да, слышал", "не, не в курсе", "ха, и не говори", "потом расскажу подробнее", "у меня то же самое", "не знаю, посмотрим", "ну такое", "согласен полностью", "надо подумать", "ой, не начинай 😄"];
const FILLERS = ["ага", "ну да", "понял", "окей", "хорошо", "ясно", "серьёзно?", "ого", "хах", "😂", "👍", "🙂", "ладно", "точно", "согласен", "щас", "минутку", "ну ладно", "да уж", "норм", "класс", "жесть", "блин", "понятно"];
const N_VERBS = ["купить", "позвонить", "проверить", "оплатить", "написать", "заказать", "забрать", "напомнить про", "скинуть", "подготовить"];
const N_OBJ = ["продукты", "маме", "в банк", "интернет", "отчёт", "посылку", "документы", "врачу", "другу", "на почту", "квитанцию", "билеты"];
const N_WHEN = ["сегодня", "завтра", "до пятницы", "вечером", "на неделе", "", ""];
const REACTIONS = ["👍", "❤️", "😂", "🔥", "🙏"];
const ABOUTS = ["На связи", "Всем добра ✌️", "Занят, отвечу позже", "Available", "🌿", "Работаю"];

function variant(text) {
    let t = text;
    if (Math.random() < 0.35) {   // синонимы — одни и те же фразы не повторяются дословно у разных аккаунтов (контентный сигнал спама)
        for (const grp of SYN) { const w = grp.find((x) => new RegExp(`(^|\\s)${x}(?=[\\s,.!?)]|$)`, "i").test(t)); if (w) { t = t.replace(new RegExp(w, "i"), pick(grp)); break; } }
    }
    if (Math.random() < 0.3) t = t.charAt(0).toUpperCase() + t.slice(1);
    if (Math.random() < 0.12 && !/[?!.)]$/.test(t) && !/\p{Extended_Pictographic}$/u.test(t)) t += pick([".", " )", " 🙂"]);
    return t;
}
function uniqueText(s, text) {
    s.recent = s.recent || [];
    let t = text, tries = 0;
    while (s.recent.includes(t) && tries++ < 5) t = text + pick([" )", " 🙂", ".", " 👍", "!", " ну"]);
    s.recent.push(t);
    if (s.recent.length > 250) s.recent.shift();
    return t;
}
const selfNote = () => [pick(N_VERBS), pick(N_OBJ), pick(N_WHEN)].filter(Boolean).join(" ");

/** Сценарий переписки на n реплик: {who: 0|1, text} */
function buildScript(n) {
    const out = [];
    while (out.length < n) {
        const start = out.length ? rndInt(0, 1) : 0;
        if (Math.random() < 0.5) {
            pick(DIALOGS).forEach((t, i) => out.push({ who: (start + i) % 2, text: variant(t) }));
        } else {
            const t = pick(TOPICS);
            out.push({ who: start, text: variant(pick(STATEMENTS)(t)) });
            out.push({ who: 1 - start, text: variant(pick(ANSWERS)) });
            const extra = rndInt(0, 3);
            for (let i = 0; i < extra; i++) out.push({ who: (start + i) % 2, text: variant(pick(FILLERS)) });
        }
    }
    const res = out.slice(0, n);
    // иногда один пишет 2–3 раза подряд (как живой человек), но не больше: жёсткий потолок серии — MAX_RUN в converse()
    let run = 1;
    for (let i = 1; i < res.length; i++) {
        if (res[i].who === res[i - 1].who) run++; else run = 1;
        if (run < 3 && res[i].who !== res[i - 1].who && Math.random() < 0.1) { res[i].who = res[i - 1].who; run++; }
    }
    return res;
}

// ---- Медиа: media/voices (.ogg/.mp3), media/stickers (.webp), media/images, media/avatars ----
const MEDIA_KINDS = [["voices", { sendAudioAsVoice: true }], ["stickers", { sendMediaAsSticker: true }], ["images", {}]];
function listMedia(sub) {
    try { return fs.readdirSync(path.join("media", sub)).filter((f) => !f.startsWith(".")).map((f) => path.join("media", sub, f)); }
    catch { return []; }
}
const hasMedia = () => MEDIA_KINDS.some(([k]) => listMedia(k).length);

// ==================== WHATSAPP: ДВИЖОК ПРОГРЕВА ====================
/** key -> { key, client, userId, phone, method, ready, stopped, busy, wid, lastTalk, recent, errors, pausedUntil, loopRunning } */
const sessions = new Map();
const keyOf = (userId, phone) => `${userId}_${phone}`;

const timeProgress = (acc) => (acc && acc.connected_at ? clamp((Date.now() - acc.connected_at) / (planOf(acc).hours * 3600000), 0, 1) : 0);
/** Сколько (взвешенных) сообщений нужно, чтобы считать прогрев выполненным. */
function expectedTotal(acc) {
    const p = planOf(acc), t = ensureTarget(acc);
    return Math.max(1, p.short ? t * 0.9 : t * (p.hours / 24) * 0.6);
}
/** ЧЕСТНЫЙ прогресс = min(время, объём). Раньше считалось только по времени — проценты шли, даже когда
 *  аккаунт спал и ничего не отправлял. Теперь процент растёт только вместе с реальными сообщениями. */
function progressOf(s) {
    const acc = getAccount(s.userId, s.phone);
    if (!acc || !acc.connected_at) return 0;
    return clamp(Math.min(timeProgress(acc), (acc.sent_total || 0) / expectedTotal(acc)), 0, 1);
}

const capMemo = new Map();
/** Потолок сообщений за 24ч: цель × кривая разгона по ВРЕМЕНИ (× множитель соло). Кэш 10 с — функция горячая. */
function capNow(s) {
    const c = capMemo.get(s.key);
    if (c && Date.now() - c.t < 10000) return c.v;
    const acc = getAccount(s.userId, s.phone);
    if (!acc) return 0;
    const target = ensureTarget(acc);
    let v;
    if (acc.done) v = Math.max(10, Math.round(target * MAINT.factor));
    else {
        const p = timeProgress(acc), pl = planOf(acc);
        const ramp = pl.short ? 0.45 + 0.55 * Math.min(1, p * 4) : (acc.plan === "fast" || acc.plan === "vipday") ? 0.35 + 0.65 * Math.min(1, p * 1.6) : 0.2 + 0.8 * p;
        const solo = partnerRows(s).length === 0 ? 0.35 : 1;
        v = Math.max(solo < 1 ? 20 : 8, Math.round(target * ramp * solo));
    }
    capMemo.set(s.key, { t: Date.now(), v });
    return v;
}
/** Отставание от графика (в сообщениях): >0 — аккаунт должен был отправить больше. */
function deficitOf(acc) {
    const r = refOf(acc), pl = planOf(acc);
    if (acc.done) return 0;
    if (pl.short) return ensureTarget(acc) * timeProgress(acc) * 0.95 - (acc.sent_total || 0);
    const h = localHour() + 0.5, frac = clamp((h - pl.awake[0]) / (pl.awake[1] - pl.awake[0]), 0, 1);
    return capNow(r) * frac * 0.85 - sentToday(r);
}

const needsLogin = (acc) => /^(🔑|❌|⌛)/.test(acc.status || "");
// прогретые (done) аккаунты НЕ участвуют: ни раундов, ни соединений, ни роли партнёра — память не тратится
const eligible = (o) => !!o.connected_at && !o.done && !o.paused && subActive(o.user_id) && !needsLogin(o);
const widOf = (o) => o.wid || `${o.phone}@s.whatsapp.net`;

/** Потенциальные партнёры из БД (живые И спящие) — браузер поднимается только при необходимости. */
function partnerRows(s) {
    const pool = getConf("pool_enabled", "1") === "1" && getSettings(s.userId).pool;
    return db.prepare("SELECT * FROM accounts WHERE connected_at IS NOT NULL AND NOT (user_id = ? AND phone = ?)").all(s.userId, s.phone)
        .filter((o) => eligible(o) && (String(o.user_id) === s.userId || (pool && getSettings(o.user_id).pool)));
}
/** Живые партнёры (для реакций, где нужен готовый браузер). */
function partnersOf(s) {
    return partnerRows(s).map((o) => sessions.get(refOf(o).key)).filter((o) => o && o.ready && o.wid && !o.stopped);
}
const pauseMap = new Map();   // key -> ms: пауза после серии ошибок (переживает сон браузера, в отличие от поля сессии)
const talk = new Map();   // «кто с кем последний раз говорил» — переживает сон браузеров
const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

const diurnal = (h) => (h < 9 ? 0.6 : h < 12 ? 1 : h < 14 ? 0.9 : h < 18 ? 1 : h < 22 ? 1.4 : 0.8);
const typingTime = (text) => clamp(text.length * rnd(110, 230) + rnd(500, 1500), 1500, 15000);

// ---- Примитивы отправки (Baileys) ----
const jidOf = (phone) => `${phone}@s.whatsapp.net`;
const normJid = (j) => String(j || "").replace(/:\d+@/, "@");   // "7999…:12@s.whatsapp.net" → "7999…@s.whatsapp.net"
function withTimeout(p, ms, label = "таймаут операции") {
    let t;
    return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(label)), ms); })]).finally(() => clearTimeout(t));
}
const presence = async (s, jid, state) => {
    if (!s.sock || !s.ready) return;
    try {
        if ((state === "composing" || state === "recording") && jid && !s.subscribed.has(jid) && typeof s.sock.presenceSubscribe === "function") {
            s.subscribed.add(jid);   // как у настоящего клиента: сначала подписка на присутствие собеседника
            await withTimeout(s.sock.presenceSubscribe(jid), 8000).catch(() => {});
        }
        await withTimeout(s.sock.sendPresenceUpdate(state, jid), 10000);
    } catch { /* не критично */ }
};
/** «В сети» на время серии и «не в сети» после — а не вечный offline с набором текста (это выглядит как бот). */
const setOnline = async (s, on) => { if (s.sock && s.ready) { try { await withTimeout(s.sock.sendPresenceUpdate(on ? "available" : "unavailable"), 8000); } catch { /* ignore */ } } };

// ---- Антиспам: темп отправки, лимит в час, адаптивное замедление ----
const throttleMap = new Map();   // key -> множитель замедления (1…4), переживает переподключение
const throttleOf = (key) => throttleMap.get(key) || 1;
/** Максимум сообщений в час: короткие режимы — по их же цели (+25%), длинные — суточный потолок на окно бодрствования ×2.2. */
function hourLimit(s) {
    const acc = getAccount(s.userId, s.phone);
    if (!acc) return 0;
    const pl = planOf(acc), t = ensureTarget(acc);
    const lim = pl.short ? Math.ceil((t / pl.hours) * 1.25) : Math.max(25, Math.ceil((capNow(s) / (pl.awake[1] - pl.awake[0])) * 2.2));
    return Math.max(10, Math.floor(lim / throttleOf(s.key)));
}
const hourLeft = (s) => hourLimit(s) - sentSince(s, 3600000);
/** Пауза между отправками: у новых/коротких режимов быстрее, но не «пулемёт»; при замедлении растёт. */
function sendGap(s) {
    const acc = getAccount(s.userId, s.phone), short = acc && planOf(acc).short;
    return (short ? rnd(1800, 3600) : rnd(3000, 7500)) * throttleOf(s.key);
}
/** Принудительно обновить Signal-сессию с собеседником (лечит «No sessions» / «Bad MAC» на отправке и приёме). */
async function repairSession(s, jid) {
    if (!s.sock || !s.ready || typeof s.sock.assertSessions !== "function") return false;
    try { await withTimeout(s.sock.assertSessions([jid], true), 25000); SIG.healed++; return true; }
    catch (e) { console.error(`[Heal] +${s.phone} ${jid}:`, e.message); return false; }
}
async function ensureSessions(a, b) {   // до первого сообщения пары сессии должны существовать в обе стороны
    for (const [x, y] of [[a, b], [b, a]]) {
        if (!x.sock || !x.ready || typeof x.sock.assertSessions !== "function") continue;
        try { await withTimeout(x.sock.assertSessions([y.wid], false), 20000); } catch { /* повторим при отправке */ }
    }
}
const E_SESSION = /No sessions?|No session found|Bad MAC|SessionError|Invalid PreKey|No matching sessions|decrypt|PreKey/i;
const E_RATE = /rate-overlimit|overlimit|too many|spam|\b(429|463)\b/i;
const E_TRANSIENT = /Connection Closed|Connection Terminated|Timed Out|таймаут|не готово|Stream Errored|Socket|closed|на паузе|лимит в час/i;

async function safeSend(s, to, content, opts, retried = false) {
    if (Date.now() < (pauseMap.get(s.key) || 0)) throw new Error("на паузе");   // серию на паузе не продолжаем
    const wait = (s.lastSendAt || 0) + sendGap(s) - Date.now();
    if (wait > 0) await sleep(wait);
    if (!s.ready || s.stopped || !s.sock) throw new Error("соединение не готово");
    if (!subActive(s.userId)) throw new Error("подписка закончилась");
    if (hourLeft(s) <= 0) throw new Error("лимит в час");
    try {
        const res = await withTimeout(s.sock.sendMessage(to, content, opts), 30000, "таймаут отправки");
        s.errors = 0; s.lastSendAt = Date.now();
        if (res && res.key && res.key.id && res.message) {   // нужно для getMessage: без этого повторная доставка невозможна и чаты «ждут сообщение»
            s.sent.set(res.key.id, res.message);
            if (s.sent.size > 250) s.sent.delete(s.sent.keys().next().value);
        }
        logSent(s);
        return res;
    } catch (e) {
        const msg = String((e && e.message) || e), code = e && e.output && e.output.statusCode;
        if (E_SESSION.test(msg) && !retried && to !== s.wid) {   // битая Signal-сессия: чиним и повторяем один раз
            console.error(`[Send] ${s.phone}: ${msg} → обновляю сессию и повторяю`);
            if (await repairSession(s, to)) { await sleep(rnd(1500, 4000)); return safeSend(s, to, content, opts, true); }
        }
        if (E_RATE.test(msg) || code === 429 || code === 463) {   // WhatsApp ограничивает темп / возможный спамблок: замедляемся и ждём
            const t = Math.min(4, throttleOf(s.key) * 1.7);
            throttleMap.set(s.key, t); SIG.throttled++;
            const mins = Math.round(rnd(25, 55) * t / 1.7);
            s.errors = 0; pauseMap.set(s.key, Date.now() + mins * 60000);
            const ii = infoOf(s.key);
            if (Date.now() - (ii.rateNotified || 0) > 3 * 3600000) {
                ii.rateNotified = Date.now();
                bot.telegram.sendMessage(s.userId, `⚠️ +${s.phone}: WhatsApp притормаживает отправку. Темп автоматически снижен, пауза ~${mins} мин. Если повторяется — выберите режим помедленнее.`).catch(() => {});
            }
            console.error(`[Send] ${s.phone}: ограничение темпа (${code || msg}) → замедление ×${t.toFixed(1)}, пауза ${mins} мин`);
            throw e;
        }
        if (E_TRANSIENT.test(msg) && !retried && !s.stopped && !/на паузе|лимит в час|подписка/.test(msg)) {   // кратковременный обрыв: ждём переподключения и повторяем один раз
            try { await s.waitReady(25000); await sleep(rnd(1000, 3000)); return await safeSend(s, to, content, opts, true); } catch { /* падаем ниже */ }
        }
        if (!E_TRANSIENT.test(msg)) s.errors = (s.errors || 0) + 1;   // обрыв связи/таймауты — не повод для паузы, соединение переподключится само
        console.error(`[Send] ${s.phone}:`, msg);
        if (s.errors >= 3) {   // защита: серия настоящих ошибок → прогрессивная пауза (10, 20, 40, 60 мин)
            const ii = infoOf(s.key);
            ii.pauseLvl = Math.min(3, (ii.pauseLvl || 0) + 1);
            const mins = Math.min(60, 5 * 2 ** ii.pauseLvl);
            s.errors = 0; s.pausedUntil = Date.now() + mins * 60000; pauseMap.set(s.key, s.pausedUntil);
            if (ii.pauseLvl >= 2) bot.telegram.sendMessage(s.userId, `⚠️ +${s.phone}: повторные ошибки отправки, прогрев на паузе ${mins} мин (${esc(msg)}).`, { parse_mode: "HTML" }).catch(() => {});
        }
        throw e;
    }
}

async function sendHuman(s, jid, text, speed = 1) {
    const st = getSettings(s.userId);
    await sleep(rnd(600, 2500) * speed);
    if (jid !== s.wid && st.typing) {
        await presence(s, jid, "composing");
        await sleep(typingTime(text) * Math.max(0.5, speed));
        await presence(s, jid, "paused");
    }
    await safeSend(s, jid, { text: uniqueText(s, text) });
}

function mediaPayload(kind, file) {
    const buf = fs.readFileSync(file);
    const ext = path.extname(file).toLowerCase();
    if (kind === "voices") return { audio: buf, ptt: true, mimetype: ext === ".mp3" ? "audio/mpeg" : ext === ".m4a" ? "audio/mp4" : "audio/ogg; codecs=opus" };
    if (kind === "stickers") return { sticker: buf };
    return { image: buf };
}
async function sendMediaTo(s, target, speed = 1) {
    const avail = MEDIA_KINDS.filter(([k]) => listMedia(k).length);
    if (!avail.length) return false;
    const [kind] = pick(avail);
    const file = pick(listMedia(kind));
    if (target !== s.wid) {
        await presence(s, target, kind === "voices" ? "recording" : "composing");
        await sleep(rnd(2000, 7000) * Math.max(0.5, speed));
        await presence(s, target, "paused");
    }
    await safeSend(s, target, mediaPayload(kind, file));
    return true;
}

/** «Прочитать» накопленные входящие из чата (ключи сообщений приходят через messages.upsert). */
async function readInbox(s, jid) {
    const arr = s.inbox && s.inbox.get(jid);
    if (!arr || !s.sock || !s.ready) return;
    const fresh = arr.filter((x) => !x.read);
    if (!fresh.length) return;
    fresh.forEach((x) => (x.read = true));
    try { await withTimeout(s.sock.readMessages(fresh.map((x) => x.key)), 10000); } catch { /* ignore */ }
}
const markSeen = (s, peerJid) => readInbox(s, peerJid);

/** Диалог между двумя аккаунтами — РАВНОПРАВНЫЙ: один не может «спамить» другого.
 *  • не больше MAX_RUN (5) сообщений подряд от одного — дальше слово переходит собеседнику;
 *  • собеседник ОБЯЗАН ответить: если диалог закончился на чьей-то реплике, второй отвечает;
 *  • начинает тот, кто за историю пары отправил меньше — счёт выравнивается между раундами. */
const MAX_RUN = 5;
const pairStat = new Map();   // pairKey -> { [key]: сколько отправил }
function bumpPair(a, b, snd) {
    const k = pairKey(a.key, b.key);
    let st = pairStat.get(k);
    if (!st) { if (pairStat.size > 3000) pairStat.clear(); st = { [a.key]: 0, [b.key]: 0 }; pairStat.set(k, st); }
    st[snd.key] = (st[snd.key] || 0) + 1;
}
async function converse(a, b, n) {
    a.busy = b.busy = true;
    a.weight = b.weight = 1;
    const speed = planOf(getAccount(a.userId, a.phone)).speed;
    const media = getSettings(a.userId).media && getSettings(b.userId).media && hasMedia();
    const plan0 = planOf(getAccount(a.userId, a.phone)), prem = !!plan0.vip && vipActive(a.userId), mediaP = prem ? plan0.media || 0.3 : 0.08;
    let lineNo = 0;
    const st0 = pairStat.get(pairKey(a.key, b.key)) || {};
    const first = (st0[a.key] || 0) <= (st0[b.key] || 0) ? a : b, second = first === a ? b : a;
    const quota = (x) => Math.min(capNow(x) - sent24(x), hourLeft(x));
    let last = null, run = 0;
    await Promise.all([setOnline(a, true), setOnline(b, true)]);
    await ensureSessions(a, b);
    const speak = async (snd, rcv, text) => {
        if (last && last !== snd) await markSeen(snd, rcv.wid);          // читает предыдущее
        await sleep((Math.random() < 0.1 ? rnd(20000, 70000) : rnd(1200, 7000)) * speed); // иногда «отвлёкся»
        if (prem && Math.random() < 0.12) await premiumExtra(snd, rcv, speed);
        else if (media && Math.random() < mediaP) await sendMediaTo(snd, rcv.wid, speed);
        else await sendHuman(snd, rcv.wid, text, speed);
        talk.set(pairKey(a.key, b.key), Date.now());
        a.lastAct = b.lastAct = Date.now();
        bumpPair(a, b, snd);
        run = last === snd ? run + 1 : 1; last = snd;
    };
    try {
        for (const line of buildScript(n)) {
            if (prem && ++lineNo % 4 === 0) await maybeCall(a, b, plan0);
            let snd = line.who === 0 ? first : second;
            let rcv = snd === first ? second : first;
            if (snd.stopped || rcv.stopped || !snd.ready || !rcv.ready) break;
            if (last === snd && run >= MAX_RUN) [snd, rcv] = [rcv, snd];                 // лимит серии — слово собеседнику
            if (quota(snd) <= 0) {                                                       // у отправителя кончилась квота
                if (quota(rcv) <= 0 || (last === rcv && run >= MAX_RUN)) break;          // у обоих, либо ответить нельзя без нарушения серии
                [snd, rcv] = [rcv, snd];
            }
            await speak(snd, rcv, line.text);
        }
        // обязанность ответить: последняя реплика не должна остаться без ответа
        if (last && !last.stopped) {
            const rep = last === a ? b : a;
            if (!rep.stopped && rep.ready && last.ready && quota(rep) > -3) {
                await sleep(rnd(2500, 9000) * speed);
                await speak(rep, last, variant(pick(ANSWERS)));
            }
        }
        if (last) await markSeen(last === a ? b : a, last.wid).catch(() => {});
    } finally {
        a.busy = b.busy = false;
        setOnline(a, false).catch(() => {}); setOnline(b, false).catch(() => {});
    }
}

/** Соло: заметки и медиа в «Избранное». */
async function selfBurst(s, n) {
    const speed = planOf(getAccount(s.userId, s.phone)).speed;
    const media = getSettings(s.userId).media && hasMedia();
    for (let i = 0; i < n && !s.stopped; i++) {
        if (sent24(s) >= capNow(s) || hourLeft(s) <= 0) break;
        await sleep(rnd(1500, 6000) * speed);
        if (media && Math.random() < 0.08) await sendMediaTo(s, s.wid, speed);
        else await safeSend(s, s.wid, { text: uniqueText(s, variant(selfNote())) });
    }
}

// ---- Фоновая «жизнь» аккаунта ----
async function actionRead(s) {
    const jids = [...s.inbox.keys()].filter((j) => !j.endsWith("@g.us"));
    for (const j of jids.sort(() => Math.random() - 0.5).slice(0, rndInt(1, Math.min(3, jids.length || 1)))) {
        await sleep(rnd(2000, 9000));
        await readInbox(s, j);
    }
}
async function actionTyping(s) {
    const jids = [...s.inbox.keys()].filter((j) => j.endsWith("@s.whatsapp.net"));
    if (!jids.length) return;
    const j = pick(jids);
    await presence(s, j, "composing");
    await sleep(rnd(3000, 9000));
    await presence(s, j, "paused");
}
async function actionReact(s) {
    const ps = partnersOf(s);
    if (!ps.length) return;
    const p = pick(ps);
    const arr = (s.inbox.get(p.wid) || []).filter((m) => Date.now() - m.ts < 86400000);
    if (!arr.length) return;
    await sleep(rnd(3000, 12000));
    try { await withTimeout(s.sock.sendMessage(p.wid, { react: { text: pick(REACTIONS), key: pick(arr).key } }), 15000); } catch { /* ignore */ }
}
async function actionProfile(s) {
    try {
        const av = listMedia("avatars");
        if (av.length && !s.avatarSet) {
            s.avatarSet = true;   // нужен пакет sharp или jimp (npm i sharp) — иначе Baileys не сможет обработать аватар
            await withTimeout(s.sock.updateProfilePicture(s.wid, fs.readFileSync(pick(av))), 30000);
        } else {
            await withTimeout(s.sock.updateProfileStatus(pick(ABOUTS)), 15000);
        }
    } catch (e) { console.error(`[Profile] ${s.phone}:`, e.message); }
}

async function finishWarmup(s) {
    db.prepare("UPDATE accounts SET done = 1, status = ? WHERE user_id = ? AND phone = ?").run("✅ Прогрев завершён", s.userId, s.phone);
    bot.telegram.sendMessage(s.userId,
        `🎉 Аккаунт <b>+${s.phone}</b> полностью прогрет (${planOf(getAccount(s.userId, s.phone)).label}).\nСоединение закрыто — аккаунт больше не использует ресурсы сервера. Сессия сохранена.`,
        { parse_mode: "HTML" }).catch(() => {});
    await releaseAccount(s.key);
}

async function warmupRound(s, partner) {
    const acc = getAccount(s.userId, s.phone);
    const plan = planOf(acc);
    const st = getSettings(s.userId);
    const p = progressOf(s);
    const cap = capNow(s);
    const left = cap - sent24(s);
    const ps = partner ? [partner] : [];
    const hasPartners = partnerRows(s).length > 0;

    if (!acc.done) {
        setAccountStatus(s.userId, s.phone, `🟢 Прогрев ${Math.floor(p * 100)}% · ${hasPartners ? "👥" : "🧍"} ${sent24(s)}/${cap}`);
    } else {
        setAccountStatus(s.userId, s.phone, "✅ Прогрет");   // снимает «⚠️ Отключен» и т.п. после успешного восстановления
    }
    console.log(`[Warmup] ${s.phone} ${Math.floor(p * 100)}% ${hasPartners ? "партнёр:" + (partner ? partner.phone : "нет") : "соло"} 24ч=${sent24(s)}/${cap}`);

    // 1) фоновая жизнь (в коротких режимах — редко: серии идут почти непрерывно)
    const amb = plan.short ? 0.2 : 1;
    try {
        if (st.read && Math.random() < 0.35 * amb) await actionRead(s);
        if (st.typing && Math.random() < 0.1 * amb) await actionTyping(s);
        if (st.reactions && ps.length && p >= (plan.short ? 0.05 : 0.2) && Math.random() < 0.3 * amb) await actionReact(s);
        if (!acc.done && p >= 0.1 && Math.random() < 0.12 * amb) await actionProfile(s);
        if (plan.vip && vipActive(s.userId) && p >= 0.05 && Math.random() < (plan.short ? 0.35 : 0.2)) await postStatus(s);
    } catch (e) { console.error(`[Warmup] ${s.phone} ambient:`, e.message); }

    // 2) серия сообщений: размер подбирается под нужный темп
    if (!st.chat || left <= 0) {
        setAccountStatus(s.userId, s.phone, !st.chat ? "⚠️ Выключена «Переписка» в настройках" : `🟢 Прогрев ${Math.floor(p * 100)}% · лимит на 24ч выполнен ${sent24(s)}/${cap}`);
        return;
    }
    const gapAvg = (acc.done ? MAINT.gap : plan.gap).reduce((x, y) => x + y) / 2 * loadFactor();
    const awakeH = plan.short ? plan.hours : plan.awake[1] - plan.awake[0];
    const rate = (cap / awakeH) * (plan.short ? 1 : diurnal(localHour()));   // сообщений в час
    let n = Math.round(rate * (gapAvg / 60) * rnd(0.7, 1.4) * 1.25);
    // догоняем график: если аккаунт отстаёт (спал, был сбой), серия увеличивается
    const deficit = deficitOf(getAccount(s.userId, s.phone));
    if (deficit > 0) n = Math.max(n, Math.ceil(deficit * 0.6));
    if (plan.short) n = Math.max(n, 8);   // минимальная серия, чтобы накладные расходы раунда не съедали темп
    n = clamp(n, Math.min(2, left), Math.min(left, plan.short ? 120 : 70));

    infoOf(s.key).burstErr = "";
    try {
        if (partner) await converse(s, partner, n);
        else {
            // партнёры есть, но не удалось поднять ни одного → НЕ стоим вхолостую, пишем заметки (слабее по весу)
            s.weight = hasPartners ? 0.5 : 1 / 0.35;
            await selfBurst(s, hasPartners && !plan.short ? Math.ceil(n * 0.5) : n);
        }
    } catch (e) {
        console.error(`[Warmup] ${s.phone} burst:`, e.message);
        if (!/лимит в час|на паузе/.test(e.message)) {   // раньше ошибка отправки терялась, а раунд считался успешным
            infoOf(s.key).burstErr = e.message;
            setAccountStatus(s.userId, s.phone, `⚠️ Ошибка отправки: ${String(e.message).slice(0, 80)}`);
        }
    }
}

// ---- ПЛАНИРОВЩИК ----
// Все аккаунты держат постоянное WebSocket-соединение (Baileys, ~30 МБ на аккаунт, без браузеров) и сами переподключаются.
// Планировщик только решает, кому и когда начать серию сообщений: приоритет у отстающих от графика, партнёры подбираются по квоте.
const qrFails = new Map();     // key -> подряд неудачных восстановлений (оставлено для совместимости с меню)
const nextAt = new Map();      // key -> ms, когда аккаунту пора на следующий раунд
const working = new Set();     // key аккаунтов, участвующих в раунде прямо сейчас
let tickBusy = false;

const info = new Map();        // key -> { lastRound, lastErr, fails, notified } — для интерфейса и самолечения
const infoOf = (key) => { let i = info.get(key); if (!i) info.set(key, (i = { lastRound: 0, lastErr: "", fails: 0, notified: false })); return i; };
const ROUND_TIMEOUT_MS = 25 * 60000;   // раунд не может длиться вечно

/** Закрыть соединение аккаунта и забыть всё, что о нём держится в памяти (после слёта сессии, окончания прогрева, блокировки). */
function releaseAccount(key, removeAuth = false) {
    nextAt.delete(key); capMemo && capMemo.delete(key); info.delete(key); pauseMap.delete(key); qrFails.delete(key); workStart.delete(key);
    for (const k of [...talk.keys()]) if (k.split("|").includes(key)) talk.delete(k);
    for (const k of [...pairStat.keys()]) if (k.split("|").includes(key)) pairStat.delete(k);
    return destroySession(key, removeAuth);
}

/** Вернуть готовое соединение аккаунта (поднять, если его нет). Бросает ошибку при неудаче. */
async function wake(acc, ms) {
    const key = refOf(acc).key;
    let s = sessions.get(key);
    if (!s || s.stopped) s = await initializeWhatsAppClient(acc.user_id, acc.phone, { restoring: true });
    if (!s) throw new Error("движок WhatsApp недоступен");
    await s.waitReady(ms || (s.wasOpen ? 30000 : 90000));
    return s;
}

async function runJob(acc) {
    const me = refOf(acc), key = me.key;
    const plan = planOf(acc);
    let s = null, partner = null;
    working.add(key);
    try {
        // завершаем, когда выполнены и время, и объём; страховка — если времени прошло в 1.5× больше плана
        const overtime = acc.connected_at && Date.now() - acc.connected_at > plan.hours * 3600000 * 1.5 + 3600000;
        if (!acc.done && (progressOf(me) >= 1 || overtime)) { await finishWarmup(me); return; }   // прогрев окончен — закрываем, раунда нет
        const fresh = getAccount(acc.user_id, acc.phone);
        // партнёр: у кого есть запас квоты (≥6), приоритет — тем, с кем давно не говорили
        let cand = [];
        if (getSettings(acc.user_id).chat) {
            cand = partnerRows(me).filter((o) => { const r = refOf(o); return !working.has(r.key) && canPair(me, r) && Date.now() >= (pauseMap.get(r.key) || 0) && hourLeft(r) > 0 && capNow(r) - sent24(r) >= 6; })
                .sort((x, y) => (String(y.user_id) === me.userId) - (String(x.user_id) === me.userId) ||
                    ((sessions.get(refOf(y).key) || {}).ready ? 1 : 0) - ((sessions.get(refOf(x).key) || {}).ready ? 1 : 0) ||
                    ((talk.get(pairKey(key, refOf(x).key)) || 0) - (talk.get(pairKey(key, refOf(y).key)) || 0)))
                .slice(0, 4);
        }
        let usedPartner = null;
        const timer = { t: null };
        try {
            s = await wake(fresh);
            for (const pAcc of cand) {   // партнёр не поднялся — пробуем следующего, потом соло
                const pk = refOf(pAcc).key;
                if (working.has(pk) || !canPair(me, refOf(pAcc))) continue;
                working.add(pk);
                try { partner = await wake(pAcc, 20000); usedPartner = pAcc; break; }
                catch (e) { working.delete(pk); console.error(`[Sched] партнёр +${pAcc.phone}:`, e.message); }
            }
            s.busy = true; if (partner) { partner.busy = true; linkPair(s, partner); }
            await Promise.race([
                warmupRound(s, partner),
                new Promise((_, rej) => { timer.t = setTimeout(() => rej(new Error("таймаут раунда")), ROUND_TIMEOUT_MS); }),
            ]);
        } finally {
            clearTimeout(timer.t);
            if (usedPartner) working.delete(refOf(usedPartner).key);
            for (const x of [partner, s]) if (x) { x.busy = false; x.lastAct = Date.now(); }
        }
        const ii = infoOf(key); ii.lastRound = Date.now(); ii.lastErr = ii.burstErr || ""; ii.fails = 0; ii.notified = false;
        ii.pauseLvl = Math.max(0, (ii.pauseLvl || 0) - 1);
        if (throttleOf(key) > 1) throttleMap.set(key, Math.max(1, throttleOf(key) * 0.85));   // успешный раунд — темп постепенно возвращается
        db.prepare("UPDATE accounts SET last_round = ? WHERE user_id = ? AND phone = ?").run(Date.now(), acc.user_id, acc.phone);
        let gap = fresh.done ? MAINT.gap : plan.gap;
        if (!plan.short && !fresh.done && Math.random() < 0.15) gap = [gap[1], gap[1] * 2.5];   // длинный перерыв «занят»
        const afterAcc = getAccount(acc.user_id, acc.phone);
        const dfc = deficitOf(afterAcc);
        const behind = dfc > 0;
        const lf = plan.short || behind ? 1 : loadFactor();   // отстающим (и коротким режимам) паузу не растягиваем
        const mult = behind ? 0.6 : 1;
        let waitMs = rnd(gap[0], gap[1]) * 60000 * lf * mult;
        if (plan.short && !fresh.done) {
            // держим темп плана: опережаем график — ждём столько, сколько «лишних» сообщений набежало; лимит исчерпан — длинная пауза
            const perMin = ensureTarget(afterAcc) / (plan.hours * 60);
            if (sent24(me) >= capNow(me)) waitMs = 5 * 60000;
            else if (dfc < 0) waitMs = Math.max(waitMs, clamp((-dfc / perMin) * 0.8, 0, 6) * 60000);
        }
        nextAt.set(key, Date.now() + waitMs);
        if (usedPartner) {   // партнёр тоже только что писал — не гоняем его отдельным раундом сразу же
            const pk = refOf(usedPartner).key, pi = infoOf(pk);
            pi.lastRound = Date.now();
            nextAt.set(pk, Math.max(nextAt.get(pk) || 0, Date.now() + rnd(gap[0], gap[1]) * 60000 * 0.7));
            db.prepare("UPDATE accounts SET last_round = ? WHERE user_id = ? AND phone = ?").run(Date.now(), usedPartner.user_id, usedPartner.phone);
        }
    } catch (e) {
        console.error(`[Sched] +${acc.phone}:`, e.message);
        const ii = infoOf(key);
        ii.lastErr = e.message;
        ii.fails++;
        // экспоненциальный backoff: 1, 2, 4, 8, 15 мин (потолок) — аккаунт НИКОГДА не списывается; для коротких режимов быстрее
        const delay = plan.short ? Math.min(3, ii.fails) : Math.min(15, 2 ** (ii.fails - 1));
        nextAt.set(key, Date.now() + delay * 60000);
        if (ii.fails >= 3) destroySession(key).catch(() => {});   // пересоздадим соединение с нуля (авторизация сохраняется)
        if (ii.fails >= 4 && !ii.notified) {
            ii.notified = true;
            bot.telegram.sendMessage(acc.user_id, `⚠️ +${acc.phone}: не удаётся подключиться (${ii.fails} попыток подряд: ${esc(e.message)}). Продолжаю пробовать автоматически. Если не помогает — «Переподключить» в карточке аккаунта.`, { parse_mode: "HTML" }).catch(() => {});
        }
    } finally {
        working.delete(key);
    }
}

async function schedulerTick() {
    if (tickBusy) return;
    tickBusy = true;
    try {
        const hour = localHour(), now = Date.now();
        const rows = db.prepare("SELECT * FROM accounts WHERE connected_at IS NOT NULL").all();
        const due = rows.filter((a) => {
            const r = refOf(a);
            if (!eligible(a) || working.has(r.key)) return false;
            if (now < (pauseMap.get(r.key) || 0)) return false;
            const pl = planOf(a);
            if (!(hour >= pl.awake[0] && hour < pl.awake[1])) {
                const night = `💤 Перерыв до ${pl.awake[0]}:00`;
                if (a.status !== night) setAccountStatus(a.user_id, a.phone, night);
                return false;
            }
            if (!nextAt.has(r.key)) { nextAt.set(r.key, now + rnd(10, 90) * 1000); return false; }   // разносим старт
            if (now < nextAt.get(r.key)) return false;
            // иногда пропускаем раунд — «человек был занят» (только если аккаунт не отстаёт и это не короткий режим)
            if (!pl.short && deficitOf(a) <= 0 && Math.random() < (a.done ? 0.3 : 0.08)) { nextAt.set(r.key, now + rnd(10, 40) * 60000); return false; }
            return true;
        });
        // приоритет: у кого больше отставание от графика (дефицит), затем — кто дольше ждёт
        const score = (a) => deficitOf(a) / Math.max(10, capNow(refOf(a))) * 100 + (now - nextAt.get(refOf(a).key)) / 60000 + (planOf(a).vip && vipActive(a.user_id) ? 50 : 0);   // VIP — вперёд в очереди
        due.sort((x, y) => score(y) - score(x));
        // Хранитель соединений: все подходящие аккаунты должны быть онлайн (входящие читаются, нет холодного старта в раунде).
        // Подключаем не больше 3 за тик, чтобы не бить по WhatsApp залпом; упавшие сами переподключаются в onClose.
        let started = 0;
        for (const a of rows) {
            if (started >= 3 || memUsedFrac() > 0.85) break;   // памяти мало — новые соединения не открываем
            const r = refOf(a);
            if (sessions.has(r.key) || !eligible(a) || working.has(r.key) || now < (pauseMap.get(r.key) || 0)) continue;
            if (now < (nextAt.get(r.key) || 0) - 60000 && !planOf(a).short) continue;   // «спящему» по расписанию — рано
            if (!fs.existsSync(path.join(authPath(r.key), "creds.json"))) continue;
            started++;
            initializeWhatsAppClient(a.user_id, a.phone, { restoring: true }).catch(() => {});
            await sleep(rnd(200, 700));
        }
        const room = Math.max(1, parallelNow() - Math.ceil(working.size / 2));   // раунд занимает 1–2 аккаунта
        for (const a of due.slice(0, room)) { runJob(a); await sleep(rnd(150, 600)); }
    } catch (e) { console.error("[Sched]", e.message); }
    finally { tickBusy = false; }
}
setInterval(schedulerTick, 10000);

// Сторожевой таймер: «залипший» working (раунд завис дольше таймаута + запас) принудительно освобождаем.
const workStart = new Map();
setInterval(() => {
    for (const key of [...working]) {
        if (!workStart.has(key)) workStart.set(key, Date.now());
        else if (Date.now() - workStart.get(key) > ROUND_TIMEOUT_MS + 10 * 60000) {
            console.error(`[Watchdog] ${key}: зависший раунд — сброс`);
            working.delete(key); workStart.delete(key);
            destroySession(key).catch(() => {});
            nextAt.set(key, Date.now() + 60000);
        }
    }
    for (const key of [...workStart.keys()]) if (!working.has(key)) workStart.delete(key);
}, 60000);

/** Нагрузочный коэффициент: при очень большом числе аккаунтов паузы между раундами растягиваются. */
function loadFactor() {
    const n = db.prepare("SELECT COUNT(*) c FROM accounts WHERE connected_at IS NOT NULL AND paused = 0").get().c;
    return clamp(n / (MAX_PARALLEL * 4), 1, 3);
}

// ==================== ПАМЯТЬ: адаптивный параллелизм и «спячка» ====================
const HIB = { count: 0, last: 0 };
/** Доля занятой памяти (0..1): максимум из RSS процесса и занятости сервера. */
function memUsedFrac() {
    const lim = memLimitMB();
    return Math.max(process.memoryUsage().rss / 1048576 / lim, 1 - freeMB() / lim);
}
/** Сколько раундов можно вести параллельно прямо сейчас — урезается под давлением памяти. */
function parallelNow() {
    const f = memUsedFrac();
    return f > 0.9 ? Math.max(2, Math.floor(MAX_PARALLEL * 0.2)) : f > 0.8 ? Math.max(3, Math.ceil(MAX_PARALLEL * 0.5)) : MAX_PARALLEL;
}
/** При нехватке памяти усыпляем соединения тех аккаунтов, у кого следующий раунд нескоро (не короткие режимы, не занятые).
 *  Авторизация остаётся на диске — планировщик сам поднимет соединение за минуту до раунда. */
async function memoryGuard() {
    if (memUsedFrac() < 0.8) { if (global.gc && Date.now() - HIB.last > 120000) { HIB.last = Date.now(); global.gc(); } return; }
    const now = Date.now();
    const cands = [...sessions.values()].filter((x) => {
        if (!x.ready || x.busy || working.has(x.key)) return false;
        const acc = getAccount(x.userId, x.phone);
        return acc && !planOf(acc).short && now < (nextAt.get(x.key) || 0) - 120000;
    }).sort((x, y) => (nextAt.get(y.key) || 0) - (nextAt.get(x.key) || 0));
    let n = 0;
    for (const x of cands) {
        if (n >= 4 || memUsedFrac() < 0.72) break;
        await destroySession(x.key).catch(() => {});
        HIB.count++; n++;
    }
    if (n) { console.log(`[Memory] давление ${Math.round(memUsedFrac() * 100)}% — усыплено соединений: ${n}`); if (global.gc) global.gc(); }
}
setInterval(() => memoryGuard().catch((e) => console.error("[Memory]", e.message)), 20000);

// ==================== VIP: звонки и премиум-активность ====================
const PLACES = [
    [55.7539, 37.6200, "Красная площадь", "Москва"], [59.9398, 30.3146, "Дворцовая площадь", "Санкт-Петербург"], [56.8389, 60.6057, "Плотинка", "Екатеринбург"],
    [55.0302, 82.9204, "Площадь Ленина", "Новосибирск"], [55.7985, 49.1066, "Казанский Кремль", "Казань"], [43.1155, 131.8855, "Набережная Цесаревича", "Владивосток"],
    [45.0407, 39.0300, "Парк Галицкого", "Краснодар"], [54.7348, 55.9578, "Площадь Ленина", "Уфа"], [53.1914, 50.1112, "Набережная Волги", "Самара"], [56.3287, 44.0020, "Нижегородский кремль", "Нижний Новгород"],
];
const POLLS = [
    ["Куда пойдём?", ["Кино", "Кафе", "Прогулка"], 1], ["Во сколько встретимся?", ["18:00", "19:00", "20:00"], 1], ["Что на ужин?", ["Пицца", "Суши", "Домашнее"], 1],
    ["Какая погода лучше?", ["Тепло", "Прохладно", "Дождь"], 1], ["Что берём с собой?", ["Воду", "Перекус", "Зонт", "Powerbank"], 2], ["Как поедем?", ["На машине", "На метро", "Такси"], 1],
    ["Что смотрим вечером?", ["Фильм", "Сериал", "Ничего"], 1], ["Какие дни подходят?", ["Пятница", "Суббота", "Воскресенье"], 2], ["Кофе или чай?", ["Кофе", "Чай", "Сок"], 1], ["Где встречаемся?", ["У метро", "В кафе", "У меня"], 1],
];
const EMOJI_ONLY = ["👍", "😂", "🔥", "❤️", "🙏", "😅", "👌", "😉", "🤝", "😊"];
const FORMATTED = ["*Важно:* позвоню вечером", "_вроде_ договорились", "~не то~ ладно, в другой раз", "`ок`", "*Напомню* завтра утром", "_спасибо_, выручил"];
const LINKS = ["https://ru.wikipedia.org/wiki/Москва", "https://yandex.ru/pogoda", "https://www.google.com/maps", "https://ru.wikipedia.org/wiki/Кофе"];
const STATUS_TEXTS = ["Хорошего дня ☀️", "Всё будет хорошо", "На связи", "Новый день — новые планы", "Не сдаёмся 💪", "Отдых — тоже работа", "Лучшее впереди ✨", "Просто фото дня"];
const STATUS_COLORS = ["#316474", "#7d3f98", "#1a6b3c", "#a8321a", "#2c3e50", "#b8860b", "#0b5394"];

/** Премиум-активность без файлов: геолокация с названием, опросы, цитаты, правка/удаление сообщений, контакты, форматирование, реакции. */
async function premiumExtra(snd, rcv, speed) {
    await presence(snd, rcv.wid, "composing"); await sleep(rnd(1500, 4000) * Math.max(0.5, speed)); await presence(snd, rcv.wid, "paused");
    const kind = pick(["location", "poll", "poll", "contact", "quote", "quote", "edit", "unsend", "format", "link", "react", "emoji"]);
    const lastIn = ((snd.inbox && snd.inbox.get(rcv.wid)) || []).filter((m) => m.q && Date.now() - m.ts < 6 * 3600000).slice(-1)[0];
    if (kind === "location") {
        const [la, lo, name, city] = pick(PLACES);
        return safeSend(snd, rcv.wid, { location: { degreesLatitude: la + rnd(-0.002, 0.002), degreesLongitude: lo + rnd(-0.002, 0.002), name, address: city } });
    }
    if (kind === "poll") { const [q, v, n] = pick(POLLS); return safeSend(snd, rcv.wid, { poll: { name: q, values: v, selectableCount: n } }); }
    if (kind === "contact") {
        const other = partnerRows(snd).find((o) => String(o.user_id) === snd.userId && o.phone !== rcv.phone && o.phone !== snd.phone);
        if (other) {
            const nm = pick(["Коллега", "Знакомый", "Мастер", "Друг"]);
            return safeSend(snd, rcv.wid, { contacts: { displayName: nm, contacts: [{ vcard: `BEGIN:VCARD\nVERSION:3.0\nFN:${nm}\nTEL;type=CELL;waid=${other.phone}:+${other.phone}\nEND:VCARD` }] } });
        }
    }
    if (kind === "quote" && lastIn) return safeSend(snd, rcv.wid, { text: variant(pick(ANSWERS)) }, { quoted: lastIn.q });
    if (kind === "edit") {   // отправил с опечаткой → через несколько секунд исправил
        const base = variant(pick(ANSWERS)), r = await safeSend(snd, rcv.wid, { text: base + base.slice(-1) });
        if (r && r.key) { await sleep(rnd(4000, 9000)); try { await withTimeout(snd.sock.sendMessage(rcv.wid, { text: base, edit: r.key }), 15000); } catch { /* ignore */ } }
        return r;
    }
    if (kind === "unsend") {   // отправил «не туда» → удалил для всех
        const r = await safeSend(snd, rcv.wid, { text: pick(["ой, не сюда", "сорри, не тому", "это не для тебя было)"]) });
        if (r && r.key) { await sleep(rnd(3000, 8000)); try { await withTimeout(snd.sock.sendMessage(rcv.wid, { delete: r.key }), 15000); } catch { /* ignore */ } }
        return r;
    }
    if (kind === "format") return safeSend(snd, rcv.wid, { text: pick(FORMATTED) });
    if (kind === "link") return safeSend(snd, rcv.wid, { text: pick(LINKS) });
    if (kind === "react" && lastIn) { try { await withTimeout(snd.sock.sendMessage(rcv.wid, { react: { text: pick(REACTIONS), key: lastIn.key } }), 15000); logSent(snd); return; } catch { /* ignore */ } }
    return safeSend(snd, rcv.wid, { text: pick(EMOJI_ONLY) });
}
/** VIP: статус (история) — видна контактам-партнёрам, как у живого пользователя. */
async function postStatus(s) {
    if (!s.sock || !s.ready || (s.statusCount || 0) >= 3) return;
    const known = extPeers(s.key);   // статус видят только свои и уже знакомые аккаунты, а не весь пул
    const list = [s.wid, ...partnerRows(s).filter((o) => String(o.user_id) === s.userId || known.has(refOf(o).key)).map(widOf)].filter(Boolean);
    const col = pick(STATUS_COLORS), font = rndInt(0, 5);
    try {
        await withTimeout(s.sock.sendMessage("status@broadcast", { text: pick(STATUS_TEXTS), backgroundColor: col, font }, { backgroundColor: col, font, statusJidList: list }), 30000, "таймаут статуса");
        s.statusCount = (s.statusCount || 0) + 1; logSent(s);
    } catch (e) { console.error(`[Status] ${s.phone}:`, e.message); }
}
const CALL_METHODS = ["offerCall", "startCall", "makeCall", "placeCall"];
const callFn = (sock) => { for (const m of CALL_METHODS) if (sock && typeof sock[m] === "function") return m; return null; };
let CALLS_OK = null;   // null — ещё не проверяли; false — эта версия Baileys не умеет звонить
/** Звонок между двумя нашими аккаунтами: набор → гудки → второй сбрасывает (или остаётся «пропущенный»). Это именно вызов, без аудио. */
async function maybeCall(a, b, plan) {
    const acc = getAccount(a.userId, a.phone);
    if (!acc || !plan.calls || CALLS_OK === false) return;
    const done = acc.calls_done || 0, max = plan.calls[1];
    if (done >= max || done >= Math.ceil(timeProgress(acc) * max)) return;   // звонки равномерно по времени прогрева
    if (Date.now() - (a.lastCall || 0) < 45000 || !a.ready || !b.ready) return;
    const caller = Math.random() < 0.5 ? a : b, callee = caller === a ? b : a;
    const cm = callFn(caller.sock);
    if (!cm) { CALLS_OK = false; return; }
    a.lastCall = b.lastCall = Date.now();
    callee.expectCall = Date.now();
    try {
        await withTimeout(caller.sock[cm](callee.wid, Math.random() < 0.15), 20000, "таймаут звонка");
        CALLS_OK = true;
        for (const x of [a, b]) db.prepare("UPDATE accounts SET calls_done = COALESCE(calls_done, 0) + 1 WHERE user_id = ? AND phone = ?").run(x.userId, x.phone);
        logSent(caller);
        await sleep(rnd(8000, 22000));   // «дозвон»
    } catch (e) { console.error(`[Call] ${caller.phone}→${callee.phone}:`, e.message); }
}
/** Входящий звонок от своего же аккаунта: через несколько секунд сбрасываем (иногда оставляем «пропущенным»). Чужие звонки не трогаем. */
function onCall(s, calls) {
    for (const c of calls || []) {
        if (c.status !== "offer" || !s.expectCall || Date.now() - s.expectCall > 90000) continue;
        s.expectCall = 0;
        setTimeout(async () => {
            if (s.stopped || !s.sock || typeof s.sock.rejectCall !== "function") return;
            if (Math.random() < 0.65) { try { await s.sock.rejectCall(c.id, c.from); } catch { /* ignore */ } }
        }, rnd(4000, 14000));
    }
}

// ==================== ПРОКСИ: ВЕЧНЫЙ ПУЛ, ПРИВЯЗКА К АККАУНТАМ, УСТРОЙСТВА ====================
// Установка: npm i https-proxy-agent socks-proxy-agent geoip-lite   (geoip-lite нужен только для выбора региона)
// Идея: один аккаунт = один стабильный IP + один неизменный «браузер». Прокси меняется ТОЛЬКО когда умер/сбоит.
//  • Пул: до POOL_MAX (500) живых прокси из открытых списков (GitHub и т.п.). Каждую минуту все живые перепроверяются
//    реальным TLS-запросом к web.whatsapp.com (прокси с подменой сертификата отсеиваются сами), каждые 2 мин — добавка новых.
//  • Приоритет: дольше живёт и стабильнее отвечает — выше в выдаче. Один IP стараемся не раздавать двум аккаунтам.
//  • Свои прокси пользователя (список): рабочие сохраняются, мёртвые отбрасываются, перепроверка каждую минуту, при смерти — следующий из списка.
//  • Пул доступен всем тарифам: нет своих прокси — берётся прокси из пула.
const nodeHttps = require("https");
let HttpsProxyAgent = null, SocksProxyAgent = null, geoip = null;
try { ({ HttpsProxyAgent } = require("https-proxy-agent")); ({ SocksProxyAgent } = require("socks-proxy-agent")); }
catch { console.warn("[Proxy] не установлены https-proxy-agent / socks-proxy-agent — прокси отключены (npm i https-proxy-agent socks-proxy-agent)"); }
try { geoip = require("geoip-lite"); } catch { console.warn("[Proxy] geoip-lite не установлен — выбор региона недоступен (npm i geoip-lite)"); }
const PROXY_OK = !!(HttpsProxyAgent && SocksProxyAgent);
const PX_TEST_HOST = process.env.PROXY_TEST_HOST || "web.whatsapp.com";

db.exec(`CREATE TABLE IF NOT EXISTS proxies (
    id TEXT PRIMARY KEY, owner TEXT, proto TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL, user TEXT, pass TEXT,
    cc TEXT, alive INTEGER DEFAULT 0, since INTEGER, last_ok INTEGER, ok INTEGER DEFAULT 0, fail INTEGER DEFAULT 0, lat INTEGER DEFAULT 0, added INTEGER, src TEXT
);
CREATE INDEX IF NOT EXISTS idx_px_owner ON proxies (owner, alive);`);
{
    const cols = db.prepare("PRAGMA table_info(accounts)").all().map((c) => c.name);
    if (!cols.includes("proxy_mode")) db.exec("ALTER TABLE accounts ADD COLUMN proxy_mode TEXT DEFAULT 'auto'");   // auto | pool | own | none
    if (!cols.includes("proxy_id")) db.exec("ALTER TABLE accounts ADD COLUMN proxy_id TEXT");
    if (!cols.includes("proxy_cc")) db.exec("ALTER TABLE accounts ADD COLUMN proxy_cc TEXT");
    if (!cols.includes("device")) db.exec("ALTER TABLE accounts ADD COLUMN device TEXT");
    const ucols = db.prepare("PRAGMA table_info(users)").all().map((c) => c.name);
    if (!ucols.includes("proxy_until")) db.exec("ALTER TABLE users ADD COLUMN proxy_until INTEGER DEFAULT 0");
    if (!ucols.includes("proxy_region")) db.exec("ALTER TABLE users ADD COLUMN proxy_region TEXT");
}

const PX_SOURCES_DEFAULT = [
    "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt",
    "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt",
    "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt",
    "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt",
    "https://raw.githubusercontent.com/hookzof/socks5_list/master/proxy.txt",
    "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/socks5/data.txt",
    "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt",
    "https://raw.githubusercontent.com/ShiftyTR/Proxy-List/master/socks5.txt",
    "https://raw.githubusercontent.com/jetkai/proxy-list/main/online-proxies/txt/proxies-socks5.txt",
    "https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/socks5.txt",
    "https://api.proxyscrape.com/v2/?request=getproxies&protocol=socks5&timeout=6000&country=all",
    "https://api.proxyscrape.com/v2/?request=getproxies&protocol=http&timeout=6000&country=all&ssl=yes",
    "https://api.proxyscrape.com/v2/?request=getproxies&protocol=socks4&timeout=6000&country=all",
    "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks4.txt",
    "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks4.txt",
    "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/socks4/data.txt",
    "https://raw.githubusercontent.com/officialputuid/KangProxy/KangProxy/socks5/socks5.txt",
    "https://raw.githubusercontent.com/Zaeem20/FREE_PROXIES_LIST/master/socks5.txt",
    "https://raw.githubusercontent.com/roosterkid/openproxylist/main/SOCKS5_RAW.txt",
    "https://raw.githubusercontent.com/MuRongPIG/Proxy-Master/main/socks5.txt",
    "https://raw.githubusercontent.com/prxchk/proxy-list/main/socks5.txt",
    "https://raw.githubusercontent.com/ErcinDedeoglu/proxies/main/proxies/socks5.txt",
];
const pxSources = () => { try { const a = JSON.parse(getConf("px_sources", "[]")); return Array.isArray(a) && a.length ? a : PX_SOURCES_DEFAULT; } catch { return PX_SOURCES_DEFAULT; } };
const poolMax = () => clamp(Number(getConf("px_max", process.env.POOL_MAX || "500")) || 500, 10, 2000);
const pxEnabled = () => PROXY_OK && getConf("px_on", "1") === "1";
const PX_PER_USER = 500;

// ---------- разбор ----------
const normProto = (p) => (/^socks5h?$|^socks$/i.test(p) ? "socks5" : /^socks4a?$/i.test(p) ? "socks4" : "http");
const protoFromUrl = (u) => (/socks5/i.test(u) ? "socks5" : /socks4/i.test(u) ? "socks4" : "http");
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const HOSTRE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;
/** Форматы: ip:port | ip:port:user:pass | user:pass@ip:port | proto://[user:pass@]ip:port */
function parseProxyLine(line, defProto = null) {
    line = String(line || "").trim();
    if (!line || line[0] === "#" || line.length > 300) return null;
    let proto = defProto, rest = line;
    const m = /^(socks5h?|socks4a?|socks|https?):\/\/(.+)$/i.exec(line);
    if (m) { proto = normProto(m[1]); rest = m[2]; }
    rest = rest.replace(/\/+$/, "");
    let user = null, pass = null, host, port;
    if (rest.includes("@")) {
        const at = rest.lastIndexOf("@"), cred = rest.slice(0, at), hp = rest.slice(at + 1).split(":");
        const ci = cred.indexOf(":");
        user = ci < 0 ? cred : cred.slice(0, ci); pass = ci < 0 ? "" : cred.slice(ci + 1);
        [host, port] = hp;
    } else {
        const parts = rest.split(/[:\s;,|]+/).filter(Boolean);
        if (parts.length === 2) [host, port] = parts;
        else if (parts.length === 4) [host, port, user, pass] = parts;
        else return null;
    }
    port = Number(port);
    const ip = IPV4.exec(host || "");
    if (!(port >= 1 && port <= 65535)) return null;
    if (ip) { if (ip.slice(1).some((x) => Number(x) > 255) || /^(0|10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(host)) return null; }
    else if (!HOSTRE.test(host || "")) return null;
    return { proto, host: host.toLowerCase(), port, user: user || null, pass: pass || null };
}
const pxIdOf = (owner, p) => `${owner || "pool"}|${p.proto}|${p.host}:${p.port}|${p.user || ""}`;
const pxCountry = (host) => { try { if (geoip && IPV4.test(host)) { const g = geoip.lookup(host); if (g && g.country) return g.country; } } catch { /* нет базы */ } return "??"; };
function agentFor(p) {
    const auth = p.user ? `${encodeURIComponent(p.user)}:${encodeURIComponent(p.pass || "")}@` : "";
    const scheme = p.proto === "socks5" ? "socks5h" : p.proto === "socks4" ? "socks4a" : "http";
    const url = `${scheme}://${auth}${p.host}:${p.port}`;
    return p.proto === "http" ? new HttpsProxyAgent(url) : new SocksProxyAgent(url);
}
const maskHost = (h) => (IPV4.test(h) ? h.replace(/^(\d+\.\d+)\.\d+\.\d+$/, "$1.*.*") : String(h).replace(/^(.).*?(\.[^.]+\.[^.]+)$/, "$1***$2"));
const flag = (cc) => (cc && /^[A-Z]{2}$/.test(cc) ? String.fromCodePoint(...[...cc].map((c) => 127397 + c.charCodeAt(0))) : "🌐");
const ccName = (cc) => { try { return cc === "??" ? "Не определён" : new Intl.DisplayNames(["ru"], { type: "region" }).of(cc) || cc; } catch { return cc; } };

// ---------- проверка живости ----------
// Стадия 1: TCP-коннект к прокси (2.5 с) — отсекает ~90% мёртвых за доли секунды, почти без памяти.
// Стадия 2: реальный WebSocket-апгрейд к web.whatsapp.com/ws/chat через прокси (то, что делает Baileys). TLS проверяется строго —
// прокси с подменой сертификата и «не-туннели» отсеиваются. Принимаем апгрейд (101) либо осмысленный HTTP-ответ <500.
const nodeNet = require("net");
function tcpProbe(host, port, timeout = 2500) {
    return new Promise((resolve) => {
        const sock = nodeNet.connect({ host, port });
        let done = false;
        const fin = (v) => { if (done) return; done = true; try { sock.destroy(); } catch { /* ignore */ } resolve(v); };
        sock.setTimeout(timeout, () => fin(false));
        sock.once("connect", () => fin(true)); sock.once("error", () => fin(false));
    });
}
function testProxy(p, timeout = 7000) {
    return new Promise(async (resolve) => {
        if (!(await tcpProbe(p.host, p.port, Math.min(2500, timeout)))) return resolve(null);
        let done = false, req = null, agent = null;
        const t0 = Date.now();
        const fin = (v) => { if (done) return; done = true; clearTimeout(tm); try { req && req.destroy(); } catch { /* ignore */ } try { agent && agent.destroy && agent.destroy(); } catch { /* ignore */ } resolve(v); };
        const tm = setTimeout(() => fin(null), timeout);
        try { agent = agentFor(p); } catch { return fin(null); }
        try {
            req = nodeHttps.request({ host: PX_TEST_HOST, port: 443, path: "/ws/chat", method: "GET", agent, timeout, headers: {
                "User-Agent": "Mozilla/5.0", Origin: "https://web.whatsapp.com", Connection: "Upgrade", Upgrade: "websocket",
                "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": require("crypto").randomBytes(16).toString("base64") } },
                (res) => { res.resume(); fin(res.statusCode < 500 && res.statusCode !== 407 ? Date.now() - t0 : null); });
            req.on("upgrade", (res, sock) => { try { sock.destroy(); } catch { /* ignore */ } fin(Date.now() - t0); });
            req.on("error", () => fin(null)); req.on("timeout", () => fin(null)); req.end();
        } catch { fin(null); }
    });
}
async function pmap(arr, n, fn) {
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, arr.length) }, async () => { while (i < arr.length) { const k = i++; try { await fn(arr[k], k); } catch { /* ignore */ } } }));
}
function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }

// ---------- хранилище в памяти + БД ----------
const PXS = new Map();           // id -> прокси
const PXBL = new Map();          // «host:port» -> ts: недавно мёртвые, не проверяем повторно 30 мин
const PXSTAT = { lastHarvest: 0, lastCheck: 0, found: 0, srcOk: 0, srcFail: 0, harvests: 0 };
const blacklisted = (k) => { const t = PXBL.get(k); return t && Date.now() - t < 1800000; };
function blacklist(k) { PXBL.set(k, Date.now()); if (PXBL.size > 60000) for (const [kk, t] of PXBL) { if (Date.now() - t > 1800000) PXBL.delete(kk); if (PXBL.size < 40000) break; } }
function pxLoad() {
    for (const r of db.prepare("SELECT * FROM proxies").all()) PXS.set(r.id, { id: r.id, owner: r.owner, proto: r.proto, host: r.host, port: r.port, user: r.user, pass: r.pass, cc: r.cc || "??",
        alive: r.alive, since: r.since || Date.now(), lastOk: r.last_ok || 0, ok: r.ok || 0, fail: r.fail || 0, lat: r.lat || 0, streak: 0, added: r.added || Date.now(), src: r.src || "", lastTry: 0 });
}
const pxSaveStmt = db.prepare("INSERT OR REPLACE INTO proxies (id, owner, proto, host, port, user, pass, cc, alive, since, last_ok, ok, fail, lat, added, src) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
const pxPersist = db.transaction(() => { for (const p of PXS.values()) pxSaveStmt.run(p.id, p.owner, p.proto, p.host, p.port, p.user, p.pass, p.cc, p.alive ? 1 : 0, p.since, p.lastOk, p.ok, p.fail, p.lat, p.added, p.src); });
function pxDrop(id) { PXS.delete(id); db.prepare("DELETE FROM proxies WHERE id = ?").run(id); }
function pxAdd(owner, p, ms, src) {
    const id = pxIdOf(owner, p), now = Date.now();
    const rec = { id, owner: owner || null, proto: p.proto, host: p.host, port: p.port, user: p.user, pass: p.pass, cc: pxCountry(p.host), alive: 1, since: now, lastOk: now, ok: 1, fail: 0, lat: ms, streak: 0, added: now, src: src || "", lastTry: now };
    PXS.set(id, rec); return rec;
}
const poolAlive = () => [...PXS.values()].filter((p) => !p.owner && p.alive);
const ownOf = (uid) => [...PXS.values()].filter((p) => p.owner === String(uid));
/** Чем дольше живёт, чем стабильнее отвечает и чем быстрее — тем выше. */
const scoreOf = (p) => { const up = Math.min((Date.now() - p.since) / 60000, 2880), tot = p.ok + p.fail; return up + (tot ? p.ok / tot : 0.5) * 300 - Math.min(p.lat || 0, 5000) / 25; };
const poolAccess = () => pxEnabled();   // пул доступен всем тарифам

function pxPoolStats() {
    const a = poolAlive(), cc = new Map();
    for (const p of a) cc.set(p.cc, (cc.get(p.cc) || 0) + 1);
    return { alive: a.length, countries: [...cc.entries()].sort((x, y) => y[1] - x[1]), avgLat: a.length ? Math.round(a.reduce((s, p) => s + p.lat, 0) / a.length) : 0,
        topUp: a.length ? Math.max(...a.map((p) => (Date.now() - p.since) / 60000)) : 0, socks: a.filter((p) => p.proto !== "http").length };
}

// ---------- обновление пула ----------
async function fetchText(url, ms) {
    const r = await fetch(url, { signal: AbortSignal.timeout(ms), headers: { "User-Agent": "Mozilla/5.0" } });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return (await r.text()).slice(0, 8e6);
}
let pxBusyCheck = false, pxBusyHarvest = false;
/** Каждую минуту: перепроверка всех живых. Умерший пул-прокси удаляется, аккаунты на нём переезжают на другой. */
async function pxRecheck() {
    if (pxBusyCheck || !PROXY_OK) return;
    pxBusyCheck = true;
    try {
        const now = Date.now(), dead = new Set();
        const list = [...PXS.values()].filter((p) => p.alive || (p.owner && now - (p.lastTry || 0) > 300000));   // мёртвые свои — пробуем раз в 5 мин: вдруг ожили
        await pmap(list, 250, async (p) => {
            p.lastTry = Date.now();
            const ms = await testProxy(p, p.owner ? 10000 : 7000);
            if (ms !== null) {
                p.lat = p.lat ? Math.round(p.lat * 0.7 + ms * 0.3) : ms; p.ok++; p.streak = 0; p.lastOk = Date.now();
                if (!p.alive) { p.alive = 1; p.since = Date.now(); }
            } else {
                p.fail++; p.streak++;
                if (p.alive && p.streak >= 2) { p.alive = 0; dead.add(p.id); }
            }
        });
        for (const id of dead) { const p = PXS.get(id); if (p && !p.owner) { blacklist(`${p.proto}|${p.host}:${p.port}`); pxDrop(id); } }
        for (const p of [...PXS.values()]) if (p.owner && !p.alive && now - p.lastOk > 7 * 86400000 && now - p.added > 7 * 86400000) pxDrop(p.id);   // свои мёртвые >7 дней — убираем
        PXSTAT.lastCheck = Date.now();
        pxFailoverSessions(dead);
        pxPersist();
    } finally { pxBusyCheck = false; }
}
/** Раз в 2 минуты, пока живых меньше POOL_MAX: тянем свежие списки, проверяем, добавляем рабочие. */
async function pxHarvest(force = false) {
    if (pxBusyHarvest || !PROXY_OK) return;
    pxBusyHarvest = true;
    try {
        const max = poolMax();
        if (poolAlive().length >= max && !force) return;
        const seen = new Set(), cands = [];
        await pmap(pxSources(), 4, async (src) => {
            let txt;
            try { txt = await fetchText(src, 15000); PXSTAT.srcOk++; } catch (e) { PXSTAT.srcFail++; console.warn(`[Proxy] источник недоступен: ${src.slice(0, 80)} — ${e.message}`); return; }
            const def = protoFromUrl(src);
            for (const line of txt.split(/\r?\n/)) {
                const p = parseProxyLine(line, def);
                if (!p) continue;
                const k = `${p.proto}|${p.host}:${p.port}`;
                if (seen.has(k) || PXS.has(pxIdOf(null, p)) || blacklisted(k)) continue;
                seen.add(k); cands.push({ ...p, k, src });
            }
        });
        shuffle(cands);
        const batch = cands.slice(0, 8000);
        let added = 0, have = poolAlive().length;
        await pmap(batch, 400, async (c) => {
            if (have + added >= max && !force) return;
            const ms = await testProxy(c, 6000);
            if (ms === null || ms > 4500) { blacklist(c.k); return; }
            if (have + added >= max && !force) return;
            pxAdd(null, c, ms, c.src.replace(/^https?:\/\/(raw\.githubusercontent\.com|api\.[^/]+)\//, "").slice(0, 60)); added++;
        });
        PXSTAT.lastHarvest = Date.now(); PXSTAT.found += added; PXSTAT.harvests++;
        console.log(`[Proxy] пул: +${added} (кандидатов ${batch.length}/${cands.length}), живых ${poolAlive().length}/${max}`);
        pxPersist();
    } finally { pxBusyHarvest = false; }
}
function startProxyEngine() {
    if (!PROXY_OK) return;
    pxLoad();
    console.log(`[Proxy] движок прокси: в базе ${PXS.size}, живых в пуле ${poolAlive().length}/${poolMax()}${pxEnabled() ? "" : " (пул выключен в админке)"}`);
    setInterval(() => { if (pxEnabled() || ownProxyExists()) pxRecheck().catch((e) => console.error("[Proxy] recheck:", e.message)); }, 60000).unref();
    setInterval(() => { if (pxEnabled()) pxHarvest().catch((e) => console.error("[Proxy] harvest:", e.message)); }, 60000).unref();
    setTimeout(() => { pxRecheck().catch(() => {}).then(() => pxEnabled() && pxHarvest()).catch(() => {}); }, 4000).unref();
}
const ownProxyExists = () => { for (const p of PXS.values()) if (p.owner) return true; return false; };

// ---------- выбор прокси для сессии ----------
const exclSet = (s) => { const now = Date.now(), r = new Set(); for (const [id, t] of s.pxExclude) { if (now - t < 1800000) r.add(id); else s.pxExclude.delete(id); } return r; };
function hostLoad(exceptKey) {
    const m = new Map();
    for (const x of sessions.values()) if (x.key !== exceptKey && x.proxy) m.set(x.proxy.host, (m.get(x.proxy.host) || 0) + 1);
    return m;
}
/** null — прямое соединение; {wait} — нужен прокси, но рабочих нет; {p} — прокси. Без нужды IP аккаунта не меняем (sticky). */
function pickProxy(s, acc, excl) {
    const mode = acc.proxy_mode || "auto";
    if (mode === "none" || !PROXY_OK) return null;
    const uid = String(s.userId), vip = poolAccess();
    const mine = ownOf(uid), own = mine.filter((p) => p.alive && !excl.has(p.id));
    const pool = vip ? poolAlive().filter((p) => !excl.has(p.id)) : [];
    let cands;
    if (mode === "own") cands = own;
    else if (mode === "pool") { if (!vip) return null; cands = pool; }
    else {   // auto: сначала свои, нет рабочих — пул (если подписка)
        if (!mine.length && !vip) return null;
        cands = own.length ? own : pool;
    }
    // аккаунт, у которого прокси ещё не было, не ждёт наполнения пула (иначе он стоит без прогрева)
    if (!cands.length) return acc.proxy_id || mode !== "auto" ? { wait: true } : null;
    const region = getUser(uid).proxy_region;
    const load = hostLoad(s.key);
    const sticky = cands.find((p) => p.id === acc.proxy_id);
    if (sticky && (load.get(sticky.host) || 0) < 3 && (acc.connected_at || !region || sticky.owner || sticky.cc === region)) return { p: sticky };
    let list = cands;
    if (region && !cands[0].owner) { const r = cands.filter((p) => p.cc === region); if (r.length) list = r; }
    else if (acc.proxy_cc && acc.proxy_cc !== "??") { const r = cands.filter((p) => p.cc === acc.proxy_cc); if (r.length) list = r; }   // при замене остаёмся в той же стране
    list = [...list].sort((a, b) => ((load.get(a.host) || 0) * 1000 - scoreOf(a)) - ((load.get(b.host) || 0) * 1000 - scoreOf(b)));
    return { p: list[0] };
}
function assignProxy(s, p) {
    if (s.proxy && s.proxy.id !== p.id) console.log(`[Proxy] +${s.phone}: ${maskHost(s.proxy.host)} → ${maskHost(p.host)} (${p.cc})`);
    db.prepare("UPDATE accounts SET proxy_id = ?, proxy_cc = ? WHERE user_id = ? AND phone = ?").run(p.id, p.cc, s.userId, s.phone);
    s.proxy = p; s.proxySince = Date.now();
}
/** Сбой соединения не по вине WhatsApp: два «не открылось» подряд или три обрыва за 10 мин → прокси исключается для этого аккаунта на 30 мин. */
function pxOnDrop(s) {
    const p = s.proxy; if (!p) return;
    const now = Date.now(), opened = s.readyAt && s.readyAt >= s.proxySince;
    if (!opened) {
        if (++s.pxFails >= 2) { s.pxFails = 0; s.pxExclude.set(p.id, now); p.fail++; p.streak++; console.log(`[Proxy] +${s.phone}: ${maskHost(p.host)} не подключается → меняю`); }
    } else {
        s.pxDrops = s.pxDrops.filter((t) => now - t < 600000); s.pxDrops.push(now);
        if (s.pxDrops.length >= 3) { s.pxDrops = []; s.pxExclude.set(p.id, now); console.log(`[Proxy] +${s.phone}: ${maskHost(p.host)} часто рвётся → меняю`); }
    }
}
/** Прокси под живой сессией умер — тихо переоткрываем сокет на другом. */
function pxFailoverSessions(dead) {
    if (!BAILEYS) return;
    for (const s of sessions.values()) {
        if (s.stopped || !s.proxy || !s.sock) continue;
        const cur = PXS.get(s.proxy.id);
        if (dead.has(s.proxy.id) || !cur || !cur.alive) {
            console.log(`[Proxy] +${s.phone}: ${maskHost(s.proxy.host)} умер → переключаю`);
            s.pxExclude.set(s.proxy.id, Date.now());
            scheduleReopen(s, BAILEYS, rnd(500, 3000));
        }
    }
}
function pxReconnect(key, excludeCurrent) {
    const s = sessions.get(key);
    if (!s || s.stopped || !s.sock || !BAILEYS) return false;
    if (excludeCurrent && s.proxy) s.pxExclude.set(s.proxy.id, Date.now());
    scheduleReopen(s, BAILEYS, 500);
    return true;
}

// ---------- «устройство» аккаунта: фиксируется один раз и не меняется ----------
// Случайный браузер на КАЖДОЕ подключение — прямой путь к бану (для WhatsApp это «новое устройство» каждый раз).
// Поэтому: новый аккаунт получает случайный, но правдоподобный профиль, и он навсегда закрепляется за аккаунтом.
// Уже авторизованные аккаунты остаются на прежнем профиле (Ubuntu/Chrome), чтобы не менять их отпечаток.
const DEV_TEMPLATES = [
    { b: ["Windows", "Chrome", "10.0.22631"], ua: (v) => `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36` },
    { b: ["Windows", "Edge", "10.0.22631"], ua: (v) => `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36 Edg/${v}.0.0.0` },
    { b: ["Windows", "Firefox", "10.0.19045"], ua: (v) => `Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:${v}.0) Gecko/20100101 Firefox/${v}.0`, ff: true },
    { b: ["Mac OS", "Chrome", "14.4.1"], ua: (v) => `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36` },
    { b: ["Mac OS", "Safari", "14.4.1"], ua: () => "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15", fixed: true },
    { b: ["Ubuntu", "Chrome", "22.04.4"], ua: (v) => `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v}.0.0.0 Safari/537.36` },
];
const LEGACY_DEVICE = { b: ["Ubuntu", "Chrome", "22.04.4"], ua: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36" };
function makeDevice(seed) {
    const h = require("crypto").createHash("sha1").update(String(seed)).digest();
    const chromeOnly = DEV_TEMPLATES.filter((x) => x.b[1] === "Chrome");   // Firefox/Safari: WhatsApp не принимает код привязки
    const t = chromeOnly[h[0] % chromeOnly.length];
    const v = t.ff ? 122 + (h[1] % 8) : 124 + (h[1] % 8);
    return { b: t.b, ua: t.ua(v) };
}
function deviceOf(acc) {
    try { if (acc.device) { const d = JSON.parse(acc.device); if (d && d.b && d.ua && (acc.connected_at || /^(Chrome|Edge)$/.test(d.b[1]))) return d; } } catch { /* пересоздадим */ }
    const d = acc.connected_at ? LEGACY_DEVICE : makeDevice(`${acc.user_id}|${acc.phone}|${acc.added_at}`);
    db.prepare("UPDATE accounts SET device = ? WHERE user_id = ? AND phone = ?").run(JSON.stringify(d), String(acc.user_id), acc.phone);
    return d;
}
function pxLabel(acc) {
    const mode = acc.proxy_mode || "auto";
    if (mode === "none") return "выключен (прямое соединение)";
    const s = sessions.get(keyOf(acc.user_id, acc.phone));
    const p = (s && s.proxy) || (acc.proxy_id && PXS.get(acc.proxy_id));
    if (!p) return "ещё не назначен";
    const up = Math.max(0, Math.round((Date.now() - p.since) / 60000));
    return `${flag(p.cc)} ${maskHost(p.host)} · ${p.proto} · ${p.owner ? "свой" : "пул"} · живёт ${up >= 60 ? Math.floor(up / 60) + " ч" : up + " мин"}${p.alive ? "" : " · ⚠️ не отвечает"}`;
}

// ==================== ДВИЖОК: ПОДКЛЮЧЕНИЕ (Baileys) ====================
const authPath = (key) => path.join(AUTH_DIR, `ba-${key}`);
const silentLogger = (() => { const l = { level: "silent", child: () => l }; for (const m of ["trace", "debug", "info", "warn", "error", "fatal"]) l[m] = () => {}; return l; })();

let BAILEYS = null;
let BASE_RSS = 0;          // RSS процесса сразу после загрузки движка, до первого соединения — для оценки «МБ на аккаунт»
let PEAK_RSS = 0;
setInterval(() => { PEAK_RSS = Math.max(PEAK_RSS, process.memoryUsage().rss / 1048576); }, 15000);
/** Baileys v6 — CJS, v7 — ESM: dynamic import работает с обоими. */
async function baileys() {
    if (BAILEYS) return BAILEYS;
    const m = await import("@whiskeysockets/baileys");
    const d = m.default;
    const pickFn = (name) => m[name] || (d && d[name]);
    BAILEYS = {
        makeWASocket: typeof d === "function" ? d : (d && d.default) || m.makeWASocket,
        useMultiFileAuthState: pickFn("useMultiFileAuthState"),
        fetchLatestBaileysVersion: pickFn("fetchLatestBaileysVersion"),
        DisconnectReason: pickFn("DisconnectReason") || {},
        Browsers: pickFn("Browsers"),
        makeCacheableSignalKeyStore: pickFn("makeCacheableSignalKeyStore"),
    };
    if (typeof BAILEYS.makeWASocket !== "function" || !BAILEYS.useMultiFileAuthState) throw new Error("несовместимая версия Baileys");
    if (!BASE_RSS) BASE_RSS = process.memoryUsage().rss / 1048576;
    return BAILEYS;
}
let waVersion = null, waVersionAt = 0;
async function getWaVersion(B) {
    if (waVersion && Date.now() - waVersionAt < 6 * 3600000) return waVersion;
    try {
        const r = B.fetchLatestBaileysVersion && await withTimeout(B.fetchLatestBaileysVersion(), 8000);
        if (r && r.version) { waVersion = r.version; waVersionAt = Date.now(); }
    } catch { /* оффлайн — версия по умолчанию из пакета */ }
    return waVersion;
}

function flushWaiters(s, err) {
    const ws = s.waiters || []; s.waiters = [];
    for (const w of ws) { clearTimeout(w.t); err ? w.rej(err) : w.res(s); }
}

/** Дождаться, пока допишутся ключи/creds на диск. Закрытие сокета посреди записи — главная причина битых Signal-сессий (Bad MAC). */
async function flushAuth(s) {
    if (!s || !s.inflight || !s.inflight.size) return;
    await Promise.race([Promise.allSettled([...s.inflight]), sleep(5000)]);
}
const closing = new Map();   // key -> Promise: сессия ещё закрывается, новую поверх неё открывать нельзя
async function destroySession(key, removeAuth = false) {
    const prev = closing.get(key);
    if (prev) await prev.catch(() => {});
    const s = sessions.get(key);
    const job = (async () => {
        if (s) {
            s.stopped = true; s.ready = false;
            sessions.delete(key);
            clearTimeout(s.reconnectTimer); clearTimeout(s.codeTimer);
            flushWaiters(s, new Error("сессия закрыта"));
            const sock = s.sock; s.sock = null;
            if (sock) { try { sock.ev.removeAllListeners("connection.update"); sock.ev.removeAllListeners("messages.upsert"); sock.ev.removeAllListeners("call"); } catch { /* ignore */ } }
            await flushAuth(s);   // сначала дописываем состояние, потом закрываем сокет
            if (sock) { try { sock.end(undefined); } catch { /* ignore */ } }
            await sleep(250);
            await flushAuth(s);
        }
        // удаляем авторизацию только ПОСЛЕ сброса записи — иначе запоздавшая запись воссоздаёт «огрызок» сессии
        if (removeAuth) { fs.rmSync(authPath(key), { recursive: true, force: true }); fs.rmSync(path.join(AUTH_DIR, `session-${key}`), { recursive: true, force: true }); }
    })();
    closing.set(key, job);
    try { await job; } finally { if (closing.get(key) === job) closing.delete(key); }
}

function needRelogin(s, why) {
    setAccountStatus(s.userId, s.phone, "🔑 Нужен новый вход");
    bot.telegram.sendMessage(s.userId, `⚠️ +${s.phone}: ${why}. Откройте аккаунт и нажмите «Переподключить».`).catch(() => {});
    return releaseAccount(s.key, true);   // авторизация недействительна — удаляем и освобождаем память
}
function giveUp(s, status, text) {
    setAccountStatus(s.userId, s.phone, status);
    bot.telegram.sendMessage(s.userId, text).catch(() => {});
    return destroySession(s.key, true);
}

function scheduleReopen(s, B, ms) {
    clearTimeout(s.reconnectTimer);
    const old = s.sock; s.sock = null;   // события старого сокета игнорируются
    try { if (old) old.end(undefined); } catch { /* ignore */ }
    s.reconnectTimer = setTimeout(() => {
        if (s.stopped) return;
        openSocket(s, B).catch((e) => { console.error(`[WhatsApp] +${s.phone} переоткрытие:`, e.message); scheduleReopen(s, B, 30000); });
    }, ms);
}

async function handleQr(s, sock, qr) {
    if (s.restoring) return needRelogin(s, "сессия недействительна");
    if (s.method === "code") {
        if (s.codeBusy) return;
        s.codeBusy = true;
        if (++s.codeCount > 4) return giveUp(s, "⌛ Код не введён", `⌛ Код для +${s.phone} не был введён. Попробуйте снова.`);
        try {
            await sleep(1200);
            const code = await sock.requestPairingCode(s.phone);
            const pretty = code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
            const pairingText = `<b>Код для +${s.phone}</b>\n\n<code>${pretty}</code>\n\nНа телефоне с этим номером: WhatsApp → Связанные устройства → Привязка устройства → «Привязать по номеру телефона» → введите код.\n\n<i>Код ${s.codeCount}/4, обновляется каждые ~3 мин</i>`;
            const sendPairingMessage = () => bot.telegram.sendMessage(s.userId, pairingText, { parse_mode: "HTML" });
            try {
                await sendPairingMessage();
                console.info("[Telegram] pairing-code message delivered");
            } catch (sendError) {
                const status = Number(sendError?.response?.error_code || 0);
                const retryAfter = Number(sendError?.response?.parameters?.retry_after || 0);
                const transient = status === 429 || (status >= 500 && status < 600) || ["ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "EAI_AGAIN"].includes(sendError?.code);
                if (transient && (status !== 429 || retryAfter <= 25)) {
                    await sleep(status === 429 && retryAfter ? retryAfter * 1000 + 250 : 1200);
                    try {
                        await sendPairingMessage();
                        console.info("[Telegram] pairing-code message delivered after retry");
                    } catch (retryError) {
                        const retryStatus = retryError?.response?.error_code || retryError?.code || "unknown";
                        const retryReason = retryError?.response?.description || retryError?.message || "unknown error";
                        console.error(`[Telegram] pairing-code delivery failed after retry (${retryStatus}): ${retryReason}`);
                    }
                } else {
                    const errorCode = sendError?.response?.error_code || sendError?.code || "unknown";
                    const reason = sendError?.response?.description || sendError?.message || "unknown error";
                    console.error(`[Telegram] pairing-code delivery failed (${errorCode}): ${reason}`);
                }
            }
        } catch (e) {
            console.error(`[WhatsApp] +${s.phone} код:`, e.message); s.codeBusy = false;
            if (s.proxy) s.pxExclude.set(s.proxy.id, Date.now());
            s.codeErrs = (s.codeErrs || 0) + 1;
            if (s.codeErrs >= 2) s.forceDirect = true;
            if (s.codeErrs >= 4) return giveUp(s, "❌ Не удалось получить код", `❌ Не удалось получить код для +${s.phone}: ${esc(e.message)}. Попробуйте вход по QR или позже.`);
            s.refresh = true; try { sock.end(undefined); } catch { /* ignore */ }
            return;
        }
        clearTimeout(s.codeTimer);
        s.codeTimer = setTimeout(() => {   // код живёт ~3 мин: не введён — пересоздаём сокет и просим новый
            if (!s.ready && !s.stopped && s.sock === sock) { s.codeBusy = false; s.refresh = true; try { sock.end(undefined); } catch { /* ignore */ } }
        }, 170000);
        return;
    }
    if (++s.qrCount > 6) return giveUp(s, "⌛ QR не отсканирован", `⌛ QR для +${s.phone} не был отсканирован. Попробуйте снова.`);
    try {
        const png = await QRCode.toBuffer(qr, { width: 400 });
        await bot.telegram.sendPhoto(s.userId, { source: png }, {
            caption: `<b>QR для +${s.phone}</b>\n\nWhatsApp → Связанные устройства → Привязка устройства → отсканируйте код.\n\n<i>QR ${s.qrCount}/6</i>`,
        });
    } catch (e) { console.error("QR send:", e.message); }
}

function onOpen(s, sock) {
    s.ready = true; s.wasOpen = true; s.readyAt = Date.now(); s.reconnects = 0; s.pxFails = 0; s.pxWaitNotified = false;
    clearTimeout(s.codeTimer);
    s.wid = normJid(sock.user && sock.user.id);
    const { userId, phone, key } = s;
    const acc = getAccount(userId, phone);
    if (!acc) { destroySession(key, true); return; }
    if (s.wid && s.wid !== acc.wid) db.prepare("UPDATE accounts SET wid = ? WHERE user_id = ? AND phone = ?").run(s.wid, String(userId), phone);
    if (!acc.connected_at) { db.prepare("UPDATE accounts SET connected_at = ? WHERE user_id = ? AND phone = ?").run(Date.now(), String(userId), phone); if (freeCond() === "auth") creditReferral(userId);
        if (s.forceDirect && !s.proxy) db.prepare("UPDATE accounts SET proxy_mode = 'none' WHERE user_id = ? AND phone = ? AND COALESCE(proxy_mode, 'auto') = 'auto'").run(String(userId), phone);
    }
    ensureTarget(getAccount(userId, phone));
    if (CALLS_OK === null) {   // один раз определяем, умеет ли установленный движок начинать звонки
        CALLS_OK = callFn(sock) ? true : false;
        if (!CALLS_OK) console.warn("[VIP] установленный Baileys не умеет начинать звонки (нет offerCall/startCall) — VIP работает без звонков, остальное активно");
    }
    if (!s.restoring && !s.announced) {
        s.announced = true;
        setAccountStatus(userId, phone, acc.done ? "✅ Прогрет" : "🟢 Активен");
        nextAt.set(key, Date.now() + (planOf(acc).short ? rnd(2, 6) : acc.plan === "fast" ? rnd(10, 30) : rnd(30, 120)) * 1000);
        bot.telegram.sendMessage(userId,
            `<b>Аккаунт +${phone} авторизован</b>\n\nРежим: ${planOf(acc).label}\nПрогрев начнётся сразу.`,
            { parse_mode: "HTML" }).catch(() => {});
    } else if (!acc.done && /^(⚠️|💤|⏳|🟡|⏸)/.test(acc.status || "")) setAccountStatus(userId, phone, "🟢 Активен");
    flushWaiters(s);
}

function onClose(s, B, sock, lastDisconnect) {
    s.ready = false;
    const DR = B.DisconnectReason || {};
    const err = lastDisconnect && lastDisconnect.error;
    const code = err && err.output && err.output.statusCode;
    console.log(`[WhatsApp] +${s.phone} соединение закрыто: ${code || "?"} ${err && err.message ? err.message : ""}`);
    if (s.refresh) { s.refresh = false; return scheduleReopen(s, B, 300); }
    if (code === (DR.loggedOut || 401)) return needRelogin(s, "устройство отвязано в WhatsApp (выход из «Связанных устройств»)");
    if (code === (DR.forbidden || 403)) {
        setAccountStatus(s.userId, s.phone, "❌ Заблокирован WhatsApp");
        bot.telegram.sendMessage(s.userId, `🚫 +${s.phone}: WhatsApp ограничил аккаунт (403). Прогрев остановлен.`).catch(() => {});
        return releaseAccount(s.key);
    }
    if (code === (DR.connectionReplaced || 440)) {
        setAccountStatus(s.userId, s.phone, "🔑 Сессия открыта на другом сервере");
        bot.telegram.sendMessage(s.userId, `⚠️ +${s.phone}: эта сессия открыта в другом месте (другой сервер/бот). Закройте её там или нажмите «Переподключить».`).catch(() => {});
        return releaseAccount(s.key);
    }
    if (code === (DR.restartRequired || 515)) return scheduleReopen(s, B, 300);   // штатно после успешной привязки
    if (!s.restoring && !s.wasOpen && code === (DR.timedOut || 408) && (s.qrCount || s.codeCount)) {
        if (s.method === "qr") {
            // Истёкший QR — штатная ситуация: не удаляем сессию, а запрашиваем новый QR.
            s.qrCount = 0;
            s.refresh = true;
            console.warn(`[WhatsApp] +${s.phone}: QR истёк, запрашиваю новый QR`);
            return scheduleReopen(s, B, 300);
        }
        return giveUp(s, "⌛ Код не введён", `⌛ Вход для +${s.phone} не завершён. Попробуйте снова.`);
    }
    if (s.proxy) pxOnDrop(s);   // обрыв через прокси: считаем сбои, при необходимости ротация
    s.reconnects++;
    if (s.reconnects > 15) { setAccountStatus(s.userId, s.phone, "⚠️ Отключен (восстановлю)"); pauseMap.set(s.key, Date.now() + 10 * 60000); return releaseAccount(s.key); }
    scheduleReopen(s, B, Math.min(300000, 2000 * 2 ** Math.min(s.reconnects - 1, 7)));
}

/** 3 недешифруемых от одного собеседника за 10 минут → пересоздаём Signal-сессию с ним (не чаще раза в 5 минут). */
function onDecryptFail(s, jid) {
    const now = Date.now();
    s.decFail = s.decFail.filter((x) => now - x.ts < 600000);
    s.decFail.push({ ts: now, jid });
    if (s.decFail.filter((x) => x.jid === jid).length < 3 || now - (s.healedAt.get(jid) || 0) < 300000) return;
    s.healedAt.set(jid, now);
    repairSession(s, jid).then((ok) => console.log(`[Heal] +${s.phone} ↔ ${jid}: ${ok ? "сессия обновлена" : "не удалось обновить"}`));
}
function onIncoming(s, m) {
    if (!m || m.type !== "notify") return;
    for (const msg of m.messages || []) {
        if (!msg.key || msg.key.fromMe || msg.key.remoteJid === "status@broadcast") continue;
        const jid = msg.key.remoteJid;
        if (!msg.message && (msg.messageStubType === 2 || /Bad MAC|No matching sessions|No session|decrypt/i.test(JSON.stringify(msg.messageStubParameters || [])))) {
            onDecryptFail(s, jid);   // входящее не расшифровалось — сессия с этим собеседником битая
            continue;
        }
        let arr = s.inbox.get(jid);
        if (!arr) s.inbox.set(jid, (arr = []));
        const txt = msg.message && (msg.message.conversation || (msg.message.extendedTextMessage && msg.message.extendedTextMessage.text));
        arr.push({ key: msg.key, ts: Number(msg.messageTimestamp) * 1000 || Date.now(), read: false,
            q: txt && txt.length < 300 ? { key: msg.key, message: { conversation: txt } } : null });   // для ответа-цитаты (VIP)
        if (arr.length > 8) arr.shift();
        if (s.inbox.size > 30) s.inbox.delete(s.inbox.keys().next().value);
        // входящие читаем не мгновенно (во время серии читает сам прогрев)
        if (!s.busy && getSettings(s.userId).read) setTimeout(() => readInbox(s, jid).catch(() => {}), rnd(3000, Math.random() < 0.2 ? 90000 : 25000));
    }
}

const mkCache = (max = 600) => {   // простой кэш для счётчика повторных доставок (интерфейс CacheStore из Baileys)
    const m = new Map();
    return { get: (k) => m.get(k), set: (k, v) => { m.set(k, v); if (m.size > max) m.delete(m.keys().next().value); }, del: (k) => m.delete(k), flushAll: () => m.clear() };
};
async function openSocket(s, B) {
    if (s.stopped || s.opening) return;   // два одновременных открытия на одной авторизации = гарантированный Bad MAC
    s.opening = true;
    try {
        await flushAuth(s);
        const prev = closing.get(s.key);
        if (prev) await prev.catch(() => {});
        if (s.stopped) return;
        const { state, saveCreds } = await B.useMultiFileAuthState(authPath(s.key));
        if (s.stopped) return;
        if (s.restoring && !(state.creds && state.creds.registered)) { needRelogin(s, "сохранённой сессии нет"); return; }
        const version = await getWaVersion(B);
        if (s.stopped) return;
        // ---- прокси и «устройство» аккаунта (фиксируются за аккаунтом, не меняются без причины) ----
        const acc0 = getAccount(s.userId, s.phone);
        let netOpts = {}, dev = { b: ["Ubuntu", "Chrome", "22.04.4"], ua: null };
        if (acc0) {
            dev = deviceOf(acc0);
            const r = (!acc0.connected_at && s.forceDirect) ? null : pickProxy(s, acc0, exclSet(s));
            if (r && r.wait && !acc0.connected_at) { s.proxy = null; }   // первый вход: код/QR не должны зависеть от пула
            else if (r && r.wait) {   // прокси нужен, но рабочих нет: на голый IP сервера НЕ выходим (смена IP = риск слёта) — ждём
                setAccountStatus(s.userId, s.phone, "⏳ Жду рабочий прокси");
                if (!s.pxWaitNotified) { s.pxWaitNotified = true; bot.telegram.sendMessage(s.userId, `🌐 +${s.phone}: сейчас нет рабочего прокси, подключусь, как только появится. Можно добавить свои в разделе «Прокси».`).catch(() => {}); }
                scheduleReopen(s, B, 15000);
                return;
            }
            if (r && r.p) { assignProxy(s, r.p); netOpts = { agent: agentFor(r.p), fetchAgent: agentFor(r.p) }; }
            else s.proxy = null;
        }
        // все записи на диск отслеживаются: перед закрытием сокета (flushAuth) ждём их завершения
        const track = (p) => { const q = Promise.resolve(p).finally(() => s.inflight.delete(q)); s.inflight.add(q); return p; };
        const rawKeys = state.keys;
        const trackedKeys = { get: (...a) => rawKeys.get(...a), set: (d) => track(rawKeys.set(d)) };
        const keys = typeof B.makeCacheableSignalKeyStore === "function" ? B.makeCacheableSignalKeyStore(trackedKeys, silentLogger) : trackedKeys;
        const save = () => track(saveCreds());
        const sock = B.makeWASocket({
            ...(version ? { version } : {}),
            auth: { creds: state.creds, keys },
            logger: silentLogger,
            browser: dev.b,
            ...netOpts,
            ...(dev.ua ? { options: { headers: { "User-Agent": dev.ua } } } : {}),
            printQRInTerminal: false,
            markOnlineOnConnect: false,
            syncFullHistory: false,
            generateHighQualityLinkPreview: false,
            shouldSyncHistoryMessage: () => false,
            // ВАЖНО: раньше тут было «return undefined» — получатель не мог расшифровать сообщение, просил повторную отправку,
            // а бот ответить не мог → «Ожидание сообщения», чаты не появлялись, копились Bad MAC. Теперь отдаём исходное сообщение.
            getMessage: async (k) => (k && s.sent.get(k.id)) || undefined,
            msgRetryCounterCache: s.retryCache,
            maxMsgRetryCount: 4,
            retryRequestDelayMs: 400,
            defaultQueryTimeoutMs: 60000,
            connectTimeoutMs: 60000,
            emitOwnEvents: false,
            shouldIgnoreJid: (j) => typeof j === "string" && (j === "status@broadcast" || j.endsWith("@newsletter") || j.endsWith("@broadcast")),
            keepAliveIntervalMs: 30000,
        });
        s.sock = sock;
        wireSocket(s, B, sock, save);
        if (acc0 && !acc0.connected_at && !s.restoring) {   // первый вход: если за 30 с не пришёл QR/код — прокси мёртв, меняем, после 2 неудач идём напрямую
            clearTimeout(s.loginTimer);
            s.loginTimer = setTimeout(() => {
                if (s.stopped || s.ready || s.sock !== sock || s.qrCount || s.codeCount) return;
                s.loginFails = (s.loginFails || 0) + 1;
                console.error(`[Login] +${s.phone}: нет ответа от WhatsApp за 30 с (прокси: ${s.proxy ? maskHost(s.proxy.host) : "нет"}), попытка ${s.loginFails}`);
                if (s.proxy) s.pxExclude.set(s.proxy.id, Date.now());
                if (s.loginFails >= 2) s.forceDirect = true;
                scheduleReopen(s, B, 500);
            }, 30000);
        }
    } finally { s.opening = false; }
}
function wireSocket(s, B, sock, saveCreds) {
    sock.ev.on("creds.update", saveCreds);
    sock.ev.on("connection.update", (u) => {
        if (s.stopped || s.sock !== sock) return;
        if (u.qr) handleQr(s, sock, u.qr).catch((e) => console.error("[QR]", e.message));
        if (u.connection === "open") onOpen(s, sock);
        if (u.connection === "close") onClose(s, B, sock, u.lastDisconnect);
    });
    sock.ev.on("messages.upsert", (m) => { if (!s.stopped && s.sock === sock) onIncoming(s, m); });
    sock.ev.on("call", (c) => { if (!s.stopped && s.sock === sock) onCall(s, c); });
}

/** method: "qr" | "code". restoring: восстановление сохранённой сессии (без повторного входа). */
async function initializeWhatsAppClient(userId, phone, { restoring = false, method = "qr" } = {}) {
    const key = keyOf(userId, phone);
    if (sessions.has(key)) return sessions.get(key);
    let B;
    try { B = await baileys(); }
    catch (e) {
        console.error("[WhatsApp] движок Baileys недоступен (npm i @whiskeysockets/baileys):", e.message);
        if (!restoring) { setAccountStatus(userId, phone, "❌ Ошибка запуска"); bot.telegram.sendMessage(userId, "❌ Движок WhatsApp недоступен на сервере. Сообщите администратору.").catch(() => {}); }
        return null;
    }
    if (closing.has(key)) await closing.get(key).catch(() => {});   // старая сессия ещё дописывает ключи — ждём
    if (sessions.has(key)) return sessions.get(key);
    const s = {
        key, sock: null, userId: String(userId), phone, method, restoring, ready: false, stopped: false, busy: false, wasOpen: false,
        wid: null, recent: [], errors: 0, pausedUntil: 0, qrCount: 0, codeCount: 0, reconnects: 0, weight: 1,
        waiters: [], inbox: new Map(), readyAt: 0, lastAct: Date.now(), lastSendAt: 0,
        sent: new Map(), inflight: new Set(), subscribed: new Set(), retryCache: mkCache(), decFail: [], healedAt: new Map(), opening: false,
        proxy: null, proxySince: 0, pxExclude: new Map(), pxFails: 0, pxDrops: [], pxWaitNotified: false,
    };
    s.waitReady = (ms = 90000) => new Promise((res, rej) => {
        if (s.ready) return res(s);
        if (s.stopped) return rej(new Error("сессия закрыта"));
        const w = { res, rej, t: setTimeout(() => { s.waiters = s.waiters.filter((x) => x !== w); rej(new Error("таймаут подключения")); }, ms) };
        s.waiters.push(w);
    });
    sessions.set(key, s);
    openSocket(s, B).catch((e) => {
        console.error(`[WhatsApp] init +${phone}:`, e.message);
        if (!restoring && !s.wasOpen) { setAccountStatus(userId, phone, "❌ Ошибка запуска"); destroySession(key, true); }
        else scheduleReopen(s, B, 15000);   // при восстановлении сбой — временный (раньше он навсегда исключал аккаунт)
    });
    return s;
}

async function restoreSessions() {
    // Подключаем все аккаунты с небольшим разбросом, чтобы не бить по WhatsApp одним залпом.
    const rows = db.prepare("SELECT * FROM accounts WHERE connected_at IS NOT NULL").all();
    console.log(`[Restore] Аккаунтов: ${rows.length}, параллельных раундов: ${MAX_PARALLEL}`);
    const legacy = new Map();
    let i = 0;
    for (const acc of rows) {
        if (!subActive(acc.user_id) || needsLogin(acc) || acc.done) continue;   // прогретые не подключаем — память
        const key = refOf(acc).key;
        if (!fs.existsSync(path.join(authPath(key), "creds.json"))) {
            // сессия старого движка (Chromium) несовместима — нужен один новый вход
            setAccountStatus(acc.user_id, acc.phone, "🔑 Нужен новый вход");
            if (!legacy.has(acc.user_id)) legacy.set(acc.user_id, []);
            legacy.get(acc.user_id).push(acc.phone);
            continue;
        }
        if (!acc.done) setAccountStatus(acc.user_id, acc.phone, "🟡 Подключаюсь...");
        nextAt.set(key, Date.now() + 8000 + i * 400);
        setTimeout(() => initializeWhatsAppClient(acc.user_id, acc.phone, { restoring: true }).catch(() => {}), i++ * rnd(300, 700));
    }
    for (const [uid, phones] of legacy) {
        bot.telegram.sendMessage(uid, `🔄 Движок прогрева обновлён (без браузеров — быстрее и стабильнее). Один раз нужно заново войти в аккаунты: ${phones.map((p) => "+" + p).join(", ")}.\nОткройте аккаунт → «Переподключить».`).catch(() => {});
    }
}

// ---- СТРАЖ ПОДПИСОК: каждые 30 с ----
// • подписка кончилась → прогрев останавливается сразу: соединение закрыто, раунд прерывается, аккаунт убран из партнёров/пула;
//   авторизация и прогресс сохраняются, аккаунт НЕ удаляется;
// • за 24 ч и за 1 ч до конца — предупреждение (по одному разу);
// • подписку продлили/выдали — аккаунты сами возвращаются в прогрев (без «Переподключить»).
const EXPIRED = "⏸ Подписка истекла";
const fmtLeft = (ms) => (ms >= 3600000 ? `${Math.round(ms / 3600000)} ч` : `${Math.max(1, Math.round(ms / 60000))} мин`);
let guardBusy = false;
async function subscriptionGuard() {
    if (guardBusy) return;
    guardBusy = true;
    try {
        const now = Date.now();
        // 0) бесплатный прогрев: час считается с момента входа в WhatsApp; не вошёл за окно — попытка возвращается
        for (const u of db.prepare("SELECT id, sub_until FROM users WHERE tariff = 'trial' AND trial_started = 0").all()) {
            const first = db.prepare("SELECT MIN(connected_at) t FROM accounts WHERE user_id = ? AND connected_at IS NOT NULL").get(u.id).t;
            if (first) {
                const until = first + TRIAL_MIN * 60000;
                db.prepare("UPDATE users SET sub_until = ?, trial_started = 1 WHERE id = ?").run(until, u.id);
                bot.telegram.sendMessage(u.id, `Бесплатный прогрев начался. Он продлится до ${hhmm(until)}.`).catch(() => {});
            } else if (u.sub_until <= now) {
                db.prepare("UPDATE users SET sub_until = 0, tariff = NULL, trial_used = 0 WHERE id = ?").run(u.id);
                bot.telegram.sendMessage(u.id, "Время на вход в WhatsApp вышло, бесплатный прогрев не начался. Его можно активировать снова в главном меню.").catch(() => {});
            }
        }
        // 1) истёкшие
        const expired = db.prepare(
            "SELECT a.* FROM accounts a LEFT JOIN users u ON u.id = a.user_id WHERE COALESCE(u.sub_until, 0) <= ? AND a.status != ? AND (a.connected_at IS NOT NULL OR a.status LIKE '🟢%' OR a.status LIKE '🟡%')"
        ).all(now, EXPIRED);
        const notified = new Set();
        for (const a of expired) {
            const key = refOf(a).key;
            setAccountStatus(a.user_id, a.phone, EXPIRED);
            working.delete(key); nextAt.delete(key); capMemo.delete(key);
            await destroySession(key).catch(() => {});
            notified.add(a.user_id);
        }
        for (const [key, ss] of [...sessions.entries()]) if (!subActive(ss.userId)) await destroySession(key).catch(() => {});   // страховка
        for (const uid of notified) {
            const n = expired.filter((a) => a.user_id === uid).map((a) => "+" + a.phone).join(", ");
            bot.telegram.sendMessage(uid, ["trial", "free"].includes(getUser(uid).tariff) ? `Бесплатный прогрев закончился. Остановлены: ${n}.\n\nПрогресс сохранён. Выберите тариф в разделе «Подписка» — прогрев продолжится с того же места.` : `Подписка закончилась. Прогрев остановлен: ${n}.\n\nАккаунты и прогресс сохранены. После продления прогрев продолжится автоматически.`).catch(() => {});
        }
        // 2) продлённые → возвращаем в прогрев
        const back = db.prepare("SELECT a.* FROM accounts a JOIN users u ON u.id = a.user_id WHERE u.sub_until > ? AND a.status = ?").all(now, EXPIRED);
        const backBy = new Map();
        for (const a of back) {
            const key = refOf(a).key;
            if (a.connected_at && fs.existsSync(path.join(authPath(key), "creds.json"))) {
                setAccountStatus(a.user_id, a.phone, a.done ? "✅ Прогрев завершён" : "🟡 Подключаюсь...");
                nextAt.set(key, now + rnd(3, 20) * 1000); infoOf(key).fails = 0;
                if (!backBy.has(a.user_id)) backBy.set(a.user_id, []);
                backBy.get(a.user_id).push("+" + a.phone);
            } else setAccountStatus(a.user_id, a.phone, "🔑 Нужен новый вход");
        }
        for (const [uid, list] of backBy) bot.telegram.sendMessage(uid, `▶️ Подписка активна — прогрев возобновлён: ${list.join(", ")}.`).catch(() => {});
        // 3) предупреждения о скором окончании (только у тех, у кого есть аккаунты в прогреве)
        const soon = db.prepare(
            "SELECT u.id, u.sub_until FROM users u WHERE u.sub_until > ? AND u.sub_until < ? AND COALESCE(u.tariff, '') NOT IN ('trial', 'free') AND EXISTS (SELECT 1 FROM accounts a WHERE a.user_id = u.id AND a.connected_at IS NOT NULL AND a.paused = 0)"
        ).all(now, Math.min(now + 24 * 3600000, PERM_TS - 1));
        for (const u of soon) {
            const left = u.sub_until - now, tag = left <= 3600000 ? "1h" : "24h", ck = `warn_${tag}_${u.id}_${u.sub_until}`;
            if (getConf(ck)) continue;
            setConf(ck, "1");
            bot.telegram.sendMessage(u.id, `⏳ Подписка закончится через ~${fmtLeft(left)} (до ${new Date(u.sub_until).toLocaleString("ru-RU", { timeZone: TZ })}). После этого прогрев аккаунтов остановится — продлите заранее в главном меню.`).catch(() => {});
        }
        // 4) VIP закончился → премиум-режимы заменяются обычными (прогресс сохраняется)
        const vipKeys = Object.keys(PLANS).filter((k) => PLANS[k].vip);
        const lost = db.prepare(`SELECT a.* FROM accounts a LEFT JOIN users u ON u.id = a.user_id WHERE a.plan IN (${vipKeys.map(() => "?").join(",")}) AND a.done = 0 AND COALESCE(u.vip_until, 0) <= ?`).all(...vipKeys, now);
        const lostBy = new Map();
        for (const a of lost) {
            db.prepare("UPDATE accounts SET plan = ? WHERE user_id = ? AND phone = ?").run(PLANS[a.plan].fallback, a.user_id, a.phone);
            capMemo.delete(refOf(a).key);
            if (!lostBy.has(a.user_id)) lostBy.set(a.user_id, []);
            lostBy.get(a.user_id).push("+" + a.phone);
        }
        for (const [uid, list] of lostBy) bot.telegram.sendMessage(uid, `👑 VIP закончился — аккаунты ${list.join(", ")} переведены на обычный режим того же срока. Прогресс сохранён. Продлите VIP в разделе «👑 VIP», чтобы вернуть звонки и премиум-активность.`).catch(() => {});
    } catch (e) { console.error("[SubGuard]", e.message); }
    finally { guardBusy = false; }
}
setInterval(() => db.prepare("DELETE FROM conf WHERE k LIKE 'warn\\_%' ESCAPE '\\' ").run(), 7 * 86400000);
setInterval(subscriptionGuard, 30000);
setTimeout(subscriptionGuard, 3000);

// ==================== TELEGRAM: ОБЩЕЕ ====================
const userSession = {};
const getSession = (id) => (userSession[id] ||= { step: "main", page: 0 });

async function safeEdit(ctx, text, kb) {
    const extra = { parse_mode: "HTML", ...kb };
    try {
        if (ctx.callbackQuery && ctx.callbackQuery.message && ctx.callbackQuery.message.photo) await ctx.editMessageCaption(text, extra);
        else await ctx.editMessageText(text, extra);
    } catch (e) {
        if (/not modified/i.test(e.message)) return;
        console.error("[safeEdit]", e.message);
        await ctx.reply(text, extra).catch(() => {});
    }
}
const reply = (ctx, p) => ctx.reply(p.text, { parse_mode: "HTML", ...p.kb });

// ---- Обязательная подписка на канал ----
const REQ_CHAT = process.env.REQ_CHAT_ID || "-1004357158422";
const REQ_LINK = process.env.REQ_CHAT_LINK || "https://t.me/+SIIRwD37DHplNTAy";
const memberCache = new Map();   // userId -> ts последней успешной проверки
async function isMember(uid) {
    if (isAdmin(uid)) return true;
    if (Date.now() - (memberCache.get(uid) || 0) < 120000) return true;
    try {
        const m = await bot.telegram.getChatMember(REQ_CHAT, uid);
        const ok = ["creator", "administrator", "member"].includes(m.status) || (m.status === "restricted" && m.is_member);
        if (ok) memberCache.set(uid, Date.now());
        return ok;
    } catch (e) { console.error("[ReqSub] getChatMember:", e.message, "— бот должен быть админом канала; пропускаю проверку"); return true; }
}
// ---- Обязательное вступление в канал отключено ----
// Сохраняем совместимость со старыми сообщениями, где ещё есть кнопка проверки.
bot.action("reqsub_check", async (ctx) => {
    await ctx.answerCbQuery("Вступать в канал для работы с ботом не нужно").catch(() => {});
    await ctx.deleteMessage().catch(() => {});
    return ctx.reply(MAIN_TEXT, { parse_mode: "HTML", ...kbMain(ctx.from.id) });
});
const lastHit = new Map();
bot.use(async (ctx, next) => {
    const id = ctx.from && ctx.from.id;
    if (id && ctx.callbackQuery) {
        const now = Date.now();
        if (now - (lastHit.get(id) || 0) < 400) return ctx.answerCbQuery().catch(() => {});
        lastHit.set(id, now);
    }
    return next();
});
bot.catch((err, ctx) => console.error(`[Bot error] ${ctx.updateType}:`, err.message));

// ==================== ПОЛЬЗОВАТЕЛЬСКОЕ МЕНЮ ====================
const kbMain = (userId) => Markup.inlineKeyboard([
    ...(trialEligible(userId) ? [[Markup.button.callback("🎁 Бесплатный прогрев — 1 час", "menu_trial")]] : []),
    ...(freeOn() && !paidActive(userId) ? [[Markup.button.callback("🔗 Бесплатно за приглашения", "menu_free")]] : []),
    [Markup.button.callback("💎 Подписка", "menu_sub"), Markup.button.callback("🔥 Прогрев", "menu_warmup")],
    [Markup.button.callback("👤 Профиль", "menu_profile"), Markup.button.callback("👑 VIP", "menu_vip")],
    [Markup.button.callback("🌐 Прокси", "menu_proxy")],
    [Markup.button.callback("🪞 Моё зеркало", "mir:home")],
    ...(isAdmin(userId) ? [[Markup.button.callback("🛠 Админ-панель", "adm")]] : []),
]);
const MAIN_TEXT = `<b>Miracle</b>\nПрогрев WhatsApp-аккаунтов\n\n${bq("Переписка между аккаунтами, голосовые, стикеры, реакции и естественное поведение по расписанию.")}`;
const kbBack = Markup.inlineKeyboard([[Markup.button.callback("🔙 В главное меню", "back_to_main")]]);

bot.start(async (ctx) => {
    const isNewUser = !db.prepare("SELECT 1 FROM users WHERE id = ?").get(String(ctx.from.id));
    getUser(ctx.from.id);
    {   // реферальная ссылка: засчитывается только НОВОМУ пользователю, один раз, не самому себе
        const m = /^ref_(\d{4,15})$/.exec(ctx.startPayload || "");
        if (isNewUser && m && freeOn() && m[1] !== String(ctx.from.id) && db.prepare("SELECT 1 FROM users WHERE id = ?").get(m[1])) {
            const ins = db.prepare("INSERT OR IGNORE INTO referrals (invitee, inviter, created_at) VALUES (?, ?, ?)").run(String(ctx.from.id), m[1], Date.now());
            if (ins.changes === 1) {
                db.prepare("UPDATE users SET ref_by = ? WHERE id = ?").run(m[1], String(ctx.from.id));
                if (freeCond() === "start") creditReferral(ctx.from.id);
            }
        }
    }
    getSession(ctx.from.id).step = "main";
    const extra = { caption: MAIN_TEXT, parse_mode: "HTML", ...kbMain(ctx.from.id) };
    if (fs.existsSync(BANNER_PATH)) await ctx.replyWithPhoto({ source: BANNER_PATH }, extra);
    else await ctx.reply(MAIN_TEXT, { parse_mode: "HTML", ...kbMain(ctx.from.id) });
});

bot.action("back_to_main", async (ctx) => {
    getSession(ctx.from.id).step = "main";
    await safeEdit(ctx, MAIN_TEXT, kbMain(ctx.from.id));
    await ctx.answerCbQuery();
});

// ---- Подписка и оплата ----
const payDone = (tariffKey, until) => (tariffKey === "__mirror" ? "<b>Оплата получена</b>\n\nПраво создать зеркало активно. Откройте «🪞 Моё зеркало»." : TARIFFS[tariffKey] && TARIFFS[tariffKey].proxy
    ? `<b>Proxy VIP активирован</b>\n\nДействует до: <b>${fmtDate(until)}</b>\n\n${bq("Новые аккаунты и замены умерших прокси пойдут через вечный пул. Регион — в разделе «Прокси».")}`
    : TARIFFS[tariffKey] && TARIFFS[tariffKey].vip
    ? `<b>VIP активирован</b>\n\nДействует до: <b>${fmtDate(until)}</b>\n\n${bq("Премиум-режимы доступны при выборе режима прогрева.")}`
    : `<b>Оплата получена</b>\n\nПодписка до: <b>${fmtDate(until)}</b>`);
const kbTariffs = () => Markup.inlineKeyboard([
    ...Object.entries(TARIFFS).filter(([, t]) => !t.vip && !t.trial && !t.proxy).map(([k, t]) => [Markup.button.callback(`${t.label} — ${t.price}$`, `tariff_${k}`)]),
    [Markup.button.callback(`👑 VIP — ${TARIFFS.vip.price}$`, "menu_vip")],
    [Markup.button.callback("🌐 Прокси", "menu_proxy")],
    [Markup.button.callback("🔙 Назад", "back_to_main")],
]);
const kbPayments = (tariff, uid) => Markup.inlineKeyboard([
    Object.entries(PROVIDERS).filter(([, p]) => p.enabled()).map(([k, p]) => Markup.button.callback(p.title, `pay_${k}_${tariff}`)),
    ...(uid && TARIFFS[tariff] && db.prepare("SELECT 1 FROM mirrors WHERE owner_id = ? AND status <> 'deleted' AND balance >= ?").get(String(uid), TARIFFS[tariff].price) ? [[Markup.button.callback("💼 Баланс зеркала", `paybal_${tariff}`)]] : []),
    [Markup.button.callback("🔙 Назад к тарифам", "menu_sub")],
].filter((r) => r.length));

const TRIAL_MIN = Number(process.env.TRIAL_MIN) || 60;     // длительность бесплатного прогрева, мин
const TRIAL_SETUP_MIN = 30;                                  // окно на вход в WhatsApp; час прогрева считается с момента входа
const trialEligible = (uid) => { const u = getUser(uid); return !u.trial_used && !u.tariff && !(u.sub_until > 0); };
function activateTrial(uid) {
    const until = Date.now() + TRIAL_SETUP_MIN * 60000;
    db.prepare("UPDATE users SET sub_until = ?, tariff = 'trial', trial_used = 1, trial_started = 0 WHERE id = ?").run(until, String(uid));
    return until;
}
const hhmm = (ts) => new Date(ts).toLocaleTimeString("ru-RU", { timeZone: TZ, hour: "2-digit", minute: "2-digit" });
const subLabel = (u) => ((u.sub_until || 0) > Date.now()
    ? (u.tariff === "trial" ? (u.trial_started ? `пробная, до ${hhmm(u.sub_until)}` : "пробная, ожидает входа в аккаунт") : u.tariff === "free" ? `бесплатная, до ${new Date(u.sub_until).toLocaleString("ru-RU", { timeZone: TZ })}` : `до ${fmtDate(u.sub_until)}`)
    : "нет");

// ==================== БЕСПЛАТНЫЙ РЕЖИМ (за приглашения) ====================
// Включается в админке. Покупки не затрагиваются. 1 новый приглашённый = N минут (по умолчанию 60) прогрева на любом обычном режиме.
// Минуты суммируются на балансе; пользователь сам активирует их («Активировать»). Если пользователь уже на бесплатном — новые минуты сразу продлевают его.
// Выключение режима обнуляет все бесплатные минуты и завершает бесплатный прогрев (платные подписки не трогаются).
const freeOn = () => getConf("free_on", "0") === "1";
const freeMinPerRef = () => Math.max(1, Number(getConf("free_min_ref", "60")) || 60);
const freeCond = () => (getConf("free_cond", "start") === "auth" ? "auth" : "start");   // start — при первом запуске бота; auth — после входа приглашённого в WhatsApp
const freeMaxAcc = () => Math.max(1, Number(getConf("free_max_acc", "1")) || 1);
const paidActive = (uid) => { const u = getUser(uid); return (u.sub_until || 0) > Date.now() && u.tariff !== "free" && u.tariff !== "trial"; };
const freeActive = (u) => u.tariff === "free" && (u.sub_until || 0) > Date.now();
function fmtMin(m) {
    m = Math.round(m); const h = Math.floor(m / 60), r = m % 60;
    return h ? (r ? `${h} ч ${r} мин` : `${h} ч`) : `${r} мин`;
}
let BOT_USERNAME = "";
async function botUsername() {
    if (!BOT_USERNAME) { try { BOT_USERNAME = (await bot.telegram.getMe()).username; } catch { /* повторим позже */ } }
    return BOT_USERNAME;
}
function addFreeMinutes(uid, min) {
    const u = getUser(uid);
    if (freeActive(u)) db.prepare("UPDATE users SET sub_until = sub_until + ? WHERE id = ?").run(min * 60000, String(uid));
    else db.prepare("UPDATE users SET free_min = COALESCE(free_min, 0) + ? WHERE id = ?").run(min, String(uid));
}
function creditReferral(inviteeId) {
    if (!freeOn()) return;
    const r = db.prepare("SELECT * FROM referrals WHERE invitee = ? AND status = 'pending'").get(String(inviteeId));
    if (!r) return;
    const min = freeMinPerRef();
    const ok = db.prepare("UPDATE referrals SET status = 'paid', credited_at = ?, minutes = ? WHERE invitee = ? AND status = 'pending'").run(Date.now(), min, String(inviteeId));
    if (ok.changes !== 1) return;
    addFreeMinutes(r.inviter, min);
    const u = getUser(r.inviter);
    bot.telegram.sendMessage(r.inviter,
        `<b>Новый приглашённый</b>\n\nНачислено: <b>+${fmtMin(min)}</b> бесплатного прогрева.\n${freeActive(u) ? `Бесплатный прогрев продлён до ${new Date(u.sub_until).toLocaleString("ru-RU", { timeZone: TZ })}.` : `Баланс: <b>${fmtMin(u.free_min || 0)}</b>. Активируйте его в разделе «Бесплатно за приглашения».`}`,
        { parse_mode: "HTML" }).catch(() => {});
}
/** Выключение режима: обнуляем минуты, завершаем бесплатный прогрев, отменяем неначисленные приглашения. Платные подписки не трогаем. */
function freeWipe() {
    const bal = db.prepare("SELECT id FROM users WHERE COALESCE(free_min, 0) > 0").all().map((r) => r.id);
    const active = db.prepare("SELECT COUNT(*) c FROM users WHERE tariff = 'free' AND sub_until > ?").get(Date.now()).c;
    db.prepare("UPDATE users SET free_min = 0").run();
    db.prepare("UPDATE users SET sub_until = 0, tariff = NULL WHERE tariff = 'free'").run();   // подписка-охранник сам остановит их аккаунты
    db.prepare("UPDATE referrals SET status = 'void' WHERE status = 'pending'").run();
    for (const id of bal) bot.telegram.sendMessage(id, "Бесплатный режим отключён, накопленные бесплатные минуты сгорели. Прогрев доступен по тарифам.").catch(() => {});
    return { bal: bal.length, active };
}

bot.action("menu_free", async (ctx) => {
    if (!freeOn()) return ctx.answerCbQuery("Бесплатный режим сейчас выключен", { show_alert: true });
    const uid = ctx.from.id, u = getUser(uid), un = await botUsername();
    if (!un) return ctx.answerCbQuery("Не удалось получить ссылку, попробуйте позже", { show_alert: true });
    const link = `https://t.me/${un}?start=ref_${uid}`;
    const bal = u.free_min || 0, per = freeMinPerRef();
    const got = db.prepare("SELECT COUNT(*) c FROM referrals WHERE inviter = ? AND status = 'paid'").get(String(uid)).c;
    const pend = db.prepare("SELECT COUNT(*) c FROM referrals WHERE inviter = ? AND status = 'pending'").get(String(uid)).c;
    const canUse = bal > 0 && !paidActive(uid) && !(u.tariff === "trial" && (u.sub_until || 0) > Date.now());
    const kb = [];
    if (canUse) kb.push([Markup.button.callback(`Активировать ${fmtMin(bal)}`, "free_go")]);
    kb.push([Markup.button.url("🔗 Поделиться ссылкой", `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent("Прогрев WhatsApp-аккаунтов")}`)]);
    kb.push([Markup.button.callback("🔙 В главное меню", "back_to_main")]);
    await safeEdit(ctx,
        `<b>Бесплатный прогрев за приглашения</b>\n\nЗа каждого нового пользователя по вашей ссылке: <b>+${fmtMin(per)}</b> прогрева на любом режиме (кроме VIP). Время суммируется.\n\nВаша ссылка:\n<code>${link}</code>\n\nПриглашено: <b>${got}</b>${pend ? ` · ожидают входа в WhatsApp: ${pend}` : ""}\nБаланс: <b>${fmtMin(bal)}</b>\nСейчас: ${freeActive(u) ? `идёт до <b>${new Date(u.sub_until).toLocaleString("ru-RU", { timeZone: TZ })}</b>` : "не активен"}\nЛимит аккаунтов: ${freeMaxAcc()}\n\n${bq(freeCond() === "auth" ? "Приглашение засчитывается, когда новый пользователь запустит бота по вашей ссылке и войдёт в свой аккаунт WhatsApp. Каждый пользователь засчитывается один раз." : "Приглашение засчитывается, когда новый пользователь впервые запустит бота по вашей ссылке. Каждый пользователь засчитывается один раз.")}${paidActive(uid) ? `\n\n${bq("У вас активна платная подписка — бесплатные минуты можно активировать после её окончания.")}` : ""}`,
        Markup.inlineKeyboard(kb));
    await ctx.answerCbQuery();
});
bot.action("free_go", async (ctx) => {
    const uid = ctx.from.id;
    if (!freeOn()) return ctx.answerCbQuery("Бесплатный режим выключен", { show_alert: true });
    const u = getUser(uid), now = Date.now();
    if (paidActive(uid)) return ctx.answerCbQuery("Сначала дождитесь окончания платной подписки", { show_alert: true });
    if (u.tariff === "trial" && (u.sub_until || 0) > now) return ctx.answerCbQuery("Сначала завершится пробный прогрев", { show_alert: true });
    const bal = u.free_min || 0;
    if (bal <= 0) return ctx.answerCbQuery("Баланс пуст — пригласите пользователей", { show_alert: true });
    const until = (freeActive(u) ? u.sub_until : now) + bal * 60000;
    const r = db.prepare("UPDATE users SET sub_until = ?, tariff = 'free', free_min = 0 WHERE id = ? AND free_min = ?").run(until, String(uid), bal);
    if (r.changes !== 1) return ctx.answerCbQuery("Попробуйте ещё раз", { show_alert: true });
    await safeEdit(ctx,
        `<b>Бесплатный прогрев активирован</b>\n\nДобавлено: ${fmtMin(bal)}\nДействует до: <b>${new Date(until).toLocaleString("ru-RU", { timeZone: TZ })}</b>\n\nДобавьте аккаунт (до ${freeMaxAcc()} шт.) и выберите режим.`,
        Markup.inlineKeyboard([[Markup.button.callback("➕ Добавить аккаунт", "acc_add")], [Markup.button.callback("🔥 К аккаунтам", "menu_warmup")], [Markup.button.callback("🔙 В главное меню", "back_to_main")]]));
    await ctx.answerCbQuery("Активировано");
});

bot.action("menu_trial", async (ctx) => {
    if (!trialEligible(ctx.from.id)) return ctx.answerCbQuery("Бесплатный прогрев уже использован", { show_alert: true });
    await safeEdit(ctx,
        `<b>Бесплатный прогрев</b>\nДля новых пользователей, один раз\n\nАккаунтов: 1\nДлительность: ${TRIAL_MIN} мин.\nРежимы: любые, кроме VIP\n\n${bq(`Час прогрева считается с момента входа в WhatsApp, на вход даётся ${TRIAL_SETUP_MIN} мин. По окончании прогрев остановится, прогресс сохранится — его можно продолжить на любом тарифе.`)}`,
        Markup.inlineKeyboard([[Markup.button.callback("Активировать", "trial_go")], [Markup.button.callback("🔙 Назад", "back_to_main")]]));
    await ctx.answerCbQuery();
});
bot.action("trial_go", async (ctx) => {
    if (!trialEligible(ctx.from.id)) return ctx.answerCbQuery("Бесплатный прогрев уже использован", { show_alert: true });
    activateTrial(ctx.from.id);
    await safeEdit(ctx,
        `<b>Бесплатный прогрев активирован</b>\n\nДобавьте аккаунт и выберите режим. Прогрев начнётся сразу после входа в WhatsApp и продлится ${TRIAL_MIN} мин.`,
        Markup.inlineKeyboard([[Markup.button.callback("➕ Добавить аккаунт", "acc_add")], [Markup.button.callback("🔙 В главное меню", "back_to_main")]]));
    await ctx.answerCbQuery("Активировано");
});

bot.action("menu_vip", async (ctx) => {
    const u = getUser(ctx.from.id), t = TARIFFS.vip, on = vipActive(ctx.from.id), base = subActive(ctx.from.id) && u.tariff !== "trial" && u.tariff !== "free";
    const calls = CALLS_OK === false ? "Звонки — недоступны в установленной версии движка" : CALLS_OK === true ? "Звонки между вашими аккаунтами" : "Звонки — зависят от версии движка";
    const kb = [];
    if (base) kb.push([Markup.button.callback(`👑 ${on ? "Продлить" : "Купить"} — ${t.price}$`, "tariff_vip")]);
    kb.push([Markup.button.callback("🔙 Назад", "back_to_main")]);
    await safeEdit(ctx,
        `<b>VIP</b>\nПремиум-прогрев поверх подписки\n\nСтатус: ${on ? `активен до <b>${fmtDate(u.vip_until)}</b>` : "не активен"}\nСтоимость: <b>${t.price}$</b> · ${t.days === null ? "навсегда" : t.days + " дн."}\n\nВключено\n— Режимы: Турбо 1 ч, Экспресс 3 ч, Премиум-сутки\n— Стикеры, голосовые и фото в 3–4 раза чаще\n— Геолокации и опросы\n— Ответы-цитаты, правка и удаление сообщений, реакции\n— Контакты между аккаунтами и статусы\n— Приоритет в очереди\n— ${calls}${base ? "" : `\n\n${bq("VIP — надстройка: нужна активная платная подписка.")}`}`,
        Markup.inlineKeyboard(kb));
    await ctx.answerCbQuery();
});

bot.action("menu_sub", async (ctx) => {
    const lines = Object.values(TARIFFS).filter((t) => !t.vip && !t.trial && !t.proxy).map((t) => `${t.label} — ${t.price}$ · до ${t.maxAccounts} акк.`).join("\n");
    await safeEdit(ctx, `<b>Тарифы</b>\n\n${lines}\n\n${bq(`VIP — ${TARIFFS.vip.price}$. Надстройка поверх подписки: премиум-режимы прогрева.`)}\n${bq("Пул прокси включён во все тарифы.")}`, kbTariffs());
    await ctx.answerCbQuery();
});


bot.action(/^tariff_(\w+)$/, async (ctx) => {
    const t = TARIFFS[ctx.match[1]];
    if (!t || t.trial) return ctx.answerCbQuery();
    if (t.proxy) return ctx.answerCbQuery("Пул прокси уже включён во все тарифы", { show_alert: true });
    if (t.vip && (!subActive(ctx.from.id) || ["trial", "free"].includes(getUser(ctx.from.id).tariff))) return ctx.answerCbQuery("VIP покупается поверх платной подписки", { show_alert: true });
    if (!Object.values(PROVIDERS).some((p) => p.enabled())) return ctx.answerCbQuery("Оплата временно недоступна", { show_alert: true });
    await safeEdit(ctx, `<b>Оплата</b>\n\nТариф: <b>${t.label}</b>\nСумма: <b>${t.price}$</b>\n\nВыберите способ оплаты.`, kbPayments(ctx.match[1], ctx.from.id));
    await ctx.answerCbQuery();
});

bot.action(/^pay_(cryptobot|xrocket)_(\w+)$/, async (ctx) => {
    const [, provider, tariffKey] = ctx.match;
    const t = TARIFFS[tariffKey]; const p = PROVIDERS[provider];
    if (!t || t.trial || !p || !p.enabled()) return ctx.answerCbQuery("Недоступно", { show_alert: true });
    await ctx.answerCbQuery("Создаю счёт...");
    try {
        const { extId, url } = await p.create(t.price, `Miracle: ${t.label}`, `${ctx.from.id}:${tariffKey}`);
        const r = db.prepare("INSERT INTO invoices (user_id, provider, ext_id, tariff, amount, url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
            .run(String(ctx.from.id), provider, extId, tariffKey, t.price, url, Date.now());
        await safeEdit(ctx,
            `<b>Счёт создан</b>\n\nСпособ: ${p.title}\nТариф: <b>${t.label}</b>\nСумма: <b>${t.price}$</b>\nСрок счёта: ${INVOICE_TTL_MIN} мин.\n\n${bq("Подписка активируется автоматически после оплаты. Если этого не произошло, нажмите «Проверить оплату».")}`,
            Markup.inlineKeyboard([
                [Markup.button.url("💸 Оплатить", url)],
                [Markup.button.callback("🔄 Проверить оплату", `check_${r.lastInsertRowid}`)],
                [Markup.button.callback("❌ Отмена", "menu_sub")],
            ]));
    } catch (e) {
        console.error("[Pay] create:", e.message);
        await safeEdit(ctx, "❌ Не удалось создать счёт. Попробуйте позже или выберите другой способ.", kbPayments(tariffKey));
    }
});

bot.action(/^check_(\d+)$/, async (ctx) => {
    const inv = db.prepare("SELECT * FROM invoices WHERE id = ? AND user_id = ?").get(Number(ctx.match[1]), String(ctx.from.id));
    if (!inv) return ctx.answerCbQuery("Счёт не найден", { show_alert: true });
    if (inv.status === "paid") return ctx.answerCbQuery("Этот счёт уже оплачен ✅", { show_alert: true });
    try {
        const r = await checkInvoice(inv);
        if (r.state === "paid") {
            await safeEdit(ctx, payDone(inv.tariff, r.until || (TARIFFS[inv.tariff].proxy ? getUser(ctx.from.id).proxy_until : TARIFFS[inv.tariff].vip ? getUser(ctx.from.id).vip_until : getUser(ctx.from.id).sub_until)), kbBack);
            return ctx.answerCbQuery("Подписка активирована!");
        }
        if (r.state === "expired") { await safeEdit(ctx, "⌛ Счёт истёк. Создайте новый.", kbTariffs()); return ctx.answerCbQuery(); }
        return ctx.answerCbQuery("Оплата пока не найдена. Попробуйте через минуту.", { show_alert: true });
    } catch (e) {
        console.error("[Pay] check:", e.message);
        return ctx.answerCbQuery("Ошибка проверки, попробуйте позже", { show_alert: true });
    }
});

bot.action("menu_profile", async (ctx) => {
    const u = getUser(ctx.from.id);
    const sub = subLabel(u);
    await safeEdit(ctx,
        `<b>Профиль</b>\n\nID: <code>${ctx.from.id}</code>\nПодписка: ${sub}\nVIP: ${vipActive(ctx.from.id) ? "до " + fmtDate(u.vip_until) : "нет"}\nТариф: ${TARIFFS[u.tariff] ? TARIFFS[u.tariff].label : "нет"}\nАккаунтов: <b>${getAccounts(ctx.from.id).length}/${maxAccounts(ctx.from.id)}</b>`,
        kbBack);
    await ctx.answerCbQuery();
});

// ---- Прогрев / аккаунты ----
const PLAN_PER_PAGE = 3;
const planKeys = () => Object.keys(PLANS);
const planPages = () => Math.ceil(planKeys().length / PLAN_PER_PAGE);
/** Постраничный выбор режима. mode: "add" (новый аккаунт) | "chg" (смена режима у аккаунта phone). */
function planPicker(mode, page, phone, uid) {
    page = clamp(Number(page) || 0, 0, planPages() - 1);
    const keys = planKeys().slice(page * PLAN_PER_PAGE, (page + 1) * PLAN_PER_PAGE);
    const pick1 = (k) => (mode === "add" ? `addplan_${k}` : `setplan_${k}_${phone}`);
    const pg = (i) => (mode === "add" ? `planpg_add_${i}` : `planpg_chg_${phone}_${i}`);
    const rows = keys.map((k) => [Markup.button.callback((PLANS[k].vip && uid !== undefined && !vipActive(uid) ? "🔒 " : "") + PLANS[k].label, pick1(k))]);
    const nav = [];
    if (page > 0) nav.push(Markup.button.callback("⬅️", pg(page - 1)));
    if (planPages() > 1) nav.push(Markup.button.callback(`${page + 1}/${planPages()}`, "noop"));
    if (page < planPages() - 1) nav.push(Markup.button.callback("➡️", pg(page + 1)));
    if (nav.length) rows.push(nav);
    rows.push([Markup.button.callback("🔙 Назад", mode === "add" ? "menu_warmup" : `acc_info_${phone}`)]);
    const text = keys.map((k) => `${PLANS[k].label}: ${planRange(PLANS[k])}`).join("\n");
    return { text, kb: Markup.inlineKeyboard(rows) };
}
bot.action("noop", (ctx) => ctx.answerCbQuery());
const planDesc = () =>
    Object.values(PLANS).map((p) => `${p.label}: ${planRange(p)}`).join("\n") +
    "\n" + bq("👑 <b>VIP-режимы</b> — сообщения, стикеры, голосовые и звонки между аккаунтами. Нужна VIP-подписка.") +
    "\n" + bq("⚠️ <b>Короткие режимы</b> (Турбо/Экспресс) — высокий темп, выше риск блокировки WhatsApp на новом номере.") +
    "\n" + bq("👥 <b>Несколько аккаунтов</b> общаются между собой (переписка, голосовые, стикеры, реакции).\n🧍 <b>Один аккаунт</b> прогревается сам (заметки в «Избранное», чтение, статус) — с меньшим темпом. Включите «🌐 Общий пул» в настройках, чтобы одиночный аккаунт общался с аккаунтами других участников.", true);

function kbAccountsList(accounts, page = 0) {
    const perPage = 5;
    const kb = accounts.slice(page * perPage, (page + 1) * perPage)
        .map((a) => [Markup.button.callback(`📱 +${a.phone} [${a.paused ? "⏸ Пауза" : a.status}]`, `acc_info_${a.phone}`)]);
    const nav = [];
    if (page > 0) nav.push(Markup.button.callback("⬅️", `acc_page_${page - 1}`));
    if ((page + 1) * perPage < accounts.length) nav.push(Markup.button.callback("➡️", `acc_page_${page + 1}`));
    if (nav.length) kb.push(nav);
    kb.push([Markup.button.callback("➕ Добавить аккаунт", "acc_add")]);
    kb.push([Markup.button.callback("⚙️ Настройки прогрева", "warmup_settings")]);
    kb.push([Markup.button.callback("🔙 В главное меню", "back_to_main")]);
    return Markup.inlineKeyboard(kb);
}

async function showAccounts(ctx) {
    const session = getSession(ctx.from.id);
    session.step = "accounts";
    await safeEdit(ctx, `<b>Прогрев</b>\n\nАккаунтов: ${getAccounts(ctx.from.id).length}/${maxAccounts(ctx.from.id)}\nВыберите аккаунт или добавьте новый.`, kbAccountsList(getAccounts(ctx.from.id), session.page));
}

bot.action("menu_warmup", async (ctx) => {
    if (!subActive(ctx.from.id)) return ctx.answerCbQuery("❌ Прогрев доступен только по активной подписке!", { show_alert: true });
    getSession(ctx.from.id).page = 0;
    await showAccounts(ctx);
    await ctx.answerCbQuery();
});
bot.action(/^acc_page_(\d+)$/, async (ctx) => { getSession(ctx.from.id).page = parseInt(ctx.match[1]); await showAccounts(ctx); await ctx.answerCbQuery(); });

bot.action("acc_add", async (ctx) => {
    if (!subActive(ctx.from.id)) return ctx.answerCbQuery("Нужна активная подписка", { show_alert: true });
    if (getAccounts(ctx.from.id).length >= maxAccounts(ctx.from.id)) return ctx.answerCbQuery(`Лимит тарифа: ${maxAccounts(ctx.from.id)} акк.`, { show_alert: true });
    getSession(ctx.from.id).step = "choose_plan";
    const pp = planPicker("add", 0, undefined, ctx.from.id);
    await safeEdit(ctx, `<b>Новый аккаунт</b>\nВыберите режим прогрева\n\n${pp.text}\n\n${bq("Короткие режимы — высокий темп, выше риск блокировки нового номера.")}`, pp.kb);
    await ctx.answerCbQuery();
});
bot.action(/^planpg_add_(\d+)$/, async (ctx) => {
    const pp = planPicker("add", ctx.match[1], undefined, ctx.from.id);
    await safeEdit(ctx, `<b>Новый аккаунт</b>\nВыберите режим прогрева\n\n${pp.text}\n\n${bq("Короткие режимы — высокий темп, выше риск блокировки нового номера.")}`, pp.kb);
    await ctx.answerCbQuery();
});
bot.action(/^planpg_chg_(\d+)_(\d+)$/, async (ctx) => {
    const [, phone, page] = ctx.match;
    const pp = planPicker("chg", page, phone, ctx.from.id);
    await safeEdit(ctx, `<b>Режим для +${phone}</b>\n\n${pp.text}\n\n${bq("Смена режима запускает отсчёт прогрева заново.")}`, pp.kb);
    await ctx.answerCbQuery();
});
bot.action(/^addplan_(\w+)$/, async (ctx) => {
    if (!PLANS[ctx.match[1]]) return ctx.answerCbQuery();
    if (PLANS[ctx.match[1]].vip && !vipActive(ctx.from.id)) return ctx.answerCbQuery("👑 Режим доступен по VIP-подписке (раздел «VIP» в главном меню)", { show_alert: true });
    getSession(ctx.from.id).plan = ctx.match[1];
    await safeEdit(ctx, `<b>Вход в WhatsApp</b>\n\nQR-код — сканируете камерой другого устройства.\nКод — вводите 8 символов на самом телефоне.`, Markup.inlineKeyboard([
        [Markup.button.callback("📷 По QR-коду", "addmeth_qr"), Markup.button.callback("🔢 По коду", "addmeth_code")],
        [Markup.button.callback("📦 Из файла сессии (без QR)", "addmeth_file")],
        [Markup.button.callback("🔙 Назад", "acc_add")],
    ]));
    await ctx.answerCbQuery();
});
bot.action(/^addmeth_(qr|code)$/, async (ctx) => {
    const session = getSession(ctx.from.id);
    session.method = ctx.match[1]; session.step = "waiting_phone";
    await safeEdit(ctx,
        `<b>Номер аккаунта</b>\n\nОтправьте номер в международном формате без плюса, например <code>79991234567</code>.\n\n${bq(session.method === "code" ? "Код придёт сюда, а вводить его нужно на телефоне с этим номером." : "После этого пришлю QR-код.")}`,
        Markup.inlineKeyboard([[Markup.button.callback("🔙 К аккаунтам", "menu_warmup")]]));
    await ctx.answerCbQuery();
});

bot.action(/^acc_info_(\d+)$/, async (ctx) => {
    const phone = ctx.match[1];
    const acc = getAccount(ctx.from.id, phone);
    if (!acc) return ctx.answerCbQuery("Аккаунт не найден", { show_alert: true });
    const s = refOf(acc);
    let extra = "";
    if (acc.connected_at) {
        const ps = partnerRows(s);
        const own = ps.filter((o) => String(o.user_id) === s.userId).length;
        const mode = !ps.length ? "🧍 соло" : `👥 партнёров: ${own}${ps.length - own ? ` + 🌐 пул ${ps.length - own}` : ""}`;
        const ss = sessions.get(s.key);
        const live = ss && ss.ready ? "🟢 онлайн" : ss ? "🟡 подключается..." : "⚪ не подключён (подключится сам)";
        const inf = infoOf(s.key), na = nextAt.get(s.key);
        const mins = na ? Math.max(0, Math.round((na - Date.now()) / 60000)) : null;
        const hr = localHour(), pl = planOf(acc);
        const nextTxt = working.has(s.key) ? "идёт сейчас"
            : !eligible(acc) ? "—"
            : !(hr >= pl.awake[0] && hr < pl.awake[1]) ? `с ${pl.awake[0]}:00`
            : mins === null ? "скоро" : mins <= 0 ? "в очереди (секунды)" : `через ~${mins} мин`;
        const last = acc.last_round ? `${Math.max(0, Math.round((Date.now() - acc.last_round) / 60000))} мин назад` : "—";
        const progTxt = acc.done ? "100% ✅" : `${Math.floor(progressOf(s) * 100)}% (время ${Math.floor(timeProgress(acc) * 100)}% · объём ${Math.min(100, Math.floor(((acc.sent_total || 0) / expectedTotal(acc)) * 100))}%)`;
        extra = `\nПрогрев: <b>${progTxt}</b>\nПартнёры: ${mode}\nСоединение: ${live}\nПоследний раунд: ${last}\nСледующий: ${nextTxt}\nЗа 24 ч: <b>${sent24(s)}/${capNow(s)}</b> · цель ${acc.target || "—"}${inf.lastErr ? `\n\n${bq(`Последняя ошибка: ${esc(inf.lastErr)} (попыток: ${inf.fails})`)}` : ""}`;
    }
    await safeEdit(ctx, `<b>+${phone}</b>\n\nСтатус: ${acc.paused ? "⏸ Пауза" : acc.status}\nРежим: ${planOf(acc).label}\nПрокси: ${pxLabel(acc)}\nДобавлен: ${fmtDate(acc.added_at)}${extra}`,
        Markup.inlineKeyboard([
            [Markup.button.callback(acc.paused ? "▶️ Возобновить" : "⏸ Пауза", `acc_pause_${phone}`)],
            [Markup.button.callback("🎚 Сменить режим", `acc_plan_${phone}`)],
            [Markup.button.callback("🔄 Переподключить", `acc_reconn_${phone}`)],
            [Markup.button.callback("🌐 Прокси", `acc_px_${phone}`)],
            [Markup.button.callback("📦 Экспорт сессии (файл)", `acc_exp_${phone}`)],
            [Markup.button.callback("🗑 Удалить", `acc_del_${phone}`)],
            [Markup.button.callback("🔙 К аккаунтам", "menu_warmup")],
        ]));
    await ctx.answerCbQuery();
});

bot.action(/^acc_plan_(\d+)$/, async (ctx) => {
    const phone = ctx.match[1];
    const pp = planPicker("chg", 0, phone, ctx.from.id);
    await safeEdit(ctx, `<b>Режим для +${phone}</b>\n\n${pp.text}\n\n${bq("Смена режима запускает отсчёт прогрева заново.")}`, pp.kb);
    await ctx.answerCbQuery();
});
bot.action(/^setplan_(\w+)_(\d+)$/, async (ctx) => {
    const [, plan, phone] = ctx.match;
    const cur = getAccount(ctx.from.id, phone);
    if (!cur || !PLANS[plan]) return ctx.answerCbQuery();
    if (PLANS[plan].vip && !vipActive(ctx.from.id)) return ctx.answerCbQuery("👑 Режим доступен по VIP-подписке (раздел «VIP» в главном меню)", { show_alert: true });
    db.prepare("UPDATE accounts SET plan = ?, calls_done = 0, done = 0, target = NULL, sent_total = 0, connected_at = ? WHERE user_id = ? AND phone = ?")
        .run(plan, cur.connected_at ? Date.now() : null, String(ctx.from.id), phone);
    db.prepare("DELETE FROM sent_log WHERE k = ?").run(keyOf(ctx.from.id, phone));   // новый режим — новый счёт сообщений
    capMemo.delete(keyOf(ctx.from.id, phone));
    nextAt.set(keyOf(ctx.from.id, phone), Date.now() + (PLANS[plan].short ? 3000 : 30000));
    await ctx.answerCbQuery(`Режим: ${PLANS[plan].label}`);
    await showAccounts(ctx);
});
bot.action(/^acc_pause_(\d+)$/, async (ctx) => {
    const acc = getAccount(ctx.from.id, ctx.match[1]);
    if (!acc) return ctx.answerCbQuery();
    db.prepare("UPDATE accounts SET paused = ? WHERE user_id = ? AND phone = ?").run(acc.paused ? 0 : 1, String(ctx.from.id), acc.phone);
    await ctx.answerCbQuery(acc.paused ? "Возобновлено" : "Поставлено на паузу");
    await showAccounts(ctx);
});
bot.action(/^acc_reconn_(\d+)$/, async (ctx) => {
    const phone = ctx.match[1];
    if (!getAccount(ctx.from.id, phone)) return ctx.answerCbQuery();
    if (!subActive(ctx.from.id)) return ctx.answerCbQuery("Нужна активная подписка", { show_alert: true });
    await safeEdit(ctx, `<b>Переподключение +${phone}</b>\nВыберите способ входа`, Markup.inlineKeyboard([
        [Markup.button.callback("📷 По QR-коду", `rmeth_qr_${phone}`), Markup.button.callback("🔢 По коду", `rmeth_code_${phone}`)],
        [Markup.button.callback("📦 Из файла сессии", `rmeth_file_${phone}`)],
        [Markup.button.callback("🔙 Назад", `acc_info_${phone}`)],
    ]));
    await ctx.answerCbQuery();
});
bot.action(/^rmeth_(qr|code)_(\d+)$/, async (ctx) => {
    const [, method, phone] = ctx.match;
    if (!getAccount(ctx.from.id, phone)) return ctx.answerCbQuery();
    await destroySession(keyOf(ctx.from.id, phone), true);
    db.prepare("UPDATE accounts SET connected_at = NULL, done = 0, sent_total = 0 WHERE user_id = ? AND phone = ?").run(String(ctx.from.id), phone);
    infoOf(keyOf(ctx.from.id, phone)).fails = 0; qrFails.delete(keyOf(ctx.from.id, phone));
    db.prepare("DELETE FROM sent_log WHERE k = ?").run(keyOf(ctx.from.id, phone)); capMemo.delete(keyOf(ctx.from.id, phone));
    setAccountStatus(ctx.from.id, phone, method === "code" ? "⏳ Запрос кода..." : "⏳ Генерация QR...");
    initializeWhatsAppClient(ctx.from.id, phone, { method });
    await ctx.answerCbQuery("Запускаю, подождите...");
    await showAccounts(ctx);
});
bot.action(/^acc_del_(\d+)$/, async (ctx) => {
    await safeEdit(ctx, `<b>Удалить +${ctx.match[1]}?</b>\nСессия WhatsApp будет сброшена.`, Markup.inlineKeyboard([
        [Markup.button.callback("✅ Да, удалить", `acc_delok_${ctx.match[1]}`)],
        [Markup.button.callback("🔙 Отмена", `acc_info_${ctx.match[1]}`)],
    ]));
    await ctx.answerCbQuery();
});
bot.action(/^acc_delok_(\d+)$/, async (ctx) => {
    const phone = ctx.match[1];
    await destroySession(keyOf(ctx.from.id, phone), true);
    db.prepare("DELETE FROM accounts WHERE user_id = ? AND phone = ?").run(String(ctx.from.id), phone);
    db.prepare("DELETE FROM sent_log WHERE k = ?").run(keyOf(ctx.from.id, phone));
    nextAt.delete(keyOf(ctx.from.id, phone)); info.delete(keyOf(ctx.from.id, phone)); capMemo.delete(keyOf(ctx.from.id, phone));
    await ctx.answerCbQuery("Удалено");
    await showAccounts(ctx);
});

// ---- Сессии файлом: экспорт / импорт (перенос аккаунта между серверами/ботами без QR) ----
// Файл .tgz = папка сессии WhatsApp (без кэшей, обычно 2–15 МБ) + meta.json с номером.
// ВНИМАНИЕ: кто получил файл — полностью владеет аккаунтом. Бот отдаёт его только владельцу аккаунта.
const execFileP = promisify(execFile);
const rmQuiet = (p) => { try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* ignore */ } };

bot.action(/^acc_exp_(\d+)$/, async (ctx) => {
    const phone = ctx.match[1];
    const acc = getAccount(ctx.from.id, phone);
    if (!acc) return ctx.answerCbQuery("Аккаунт не найден", { show_alert: true });
    if (!acc.connected_at) return ctx.answerCbQuery("Аккаунт ещё не авторизован — экспортировать нечего", { show_alert: true });
    await safeEdit(ctx, `<b>Экспорт сессии +${phone}</b>\n\nБот пришлёт файл <code>.tgz</code> с сессией WhatsApp. Его можно загрузить в этого же бота («Добавить аккаунт → Из файла сессии») без QR. Соединение аккаунта на несколько секунд переподключится, прогрев продолжится.\n\n${bq("Файл даёт полный доступ к аккаунту. Никому не пересылайте и удалите из чата после использования.")}`,
        Markup.inlineKeyboard([
            [Markup.button.callback("✅ Получить файл", `acc_expok_${phone}`)],
            [Markup.button.callback("🔙 Назад", `acc_info_${phone}`)],
        ]));
    await ctx.answerCbQuery();
});

bot.action(/^acc_expok_(\d+)$/, async (ctx) => {
    const phone = ctx.match[1], userId = ctx.from.id;
    const acc = getAccount(userId, phone);
    if (!acc || !acc.connected_at) return ctx.answerCbQuery("Недоступно", { show_alert: true });
    const key = keyOf(userId, phone);
    if (working.has(key)) return ctx.answerCbQuery("Сейчас идёт раунд прогрева — повторите через минуту", { show_alert: true });
    await ctx.answerCbQuery("Готовлю файл...");
    working.add(key);   // планировщик не трогает аккаунт, пока копируем папку
    let stage = null;
    try {
        await destroySession(key);   // штатно закрываем Chromium — сессия полностью сброшена на диск
        const src = authPath(key);
        if (!fs.existsSync(src)) throw new Error("папка сессии не найдена");
        stage = fs.mkdtempSync(path.join(os.tmpdir(), "wa-exp-"));
        fs.cpSync(src, path.join(stage, "session"), { recursive: true });
        fs.writeFileSync(path.join(stage, "meta.json"), JSON.stringify({ v: 1, phone, wid: acc.wid || null, exportedAt: Date.now() }));
        const out = path.join(stage, `wa_session_${phone}.tgz`);
        await execFileP("tar", ["-czf", out, "-C", stage, "session", "meta.json"], { maxBuffer: 1 << 20 });
        const size = fs.statSync(out).size;
        if (size > 49 * 1024 * 1024) throw new Error(`архив ${Math.round(size / 1048576)} МБ — больше лимита Telegram (50 МБ)`);
        await ctx.replyWithDocument({ source: out, filename: `wa_session_${phone}.tgz` }, {
            caption: `<b>Сессия +${phone}</b> · ${(size / 1048576).toFixed(1)} МБ\n\n${bq("Полный доступ к аккаунту — не пересылайте. Удалите это сообщение, когда файл больше не нужен.")}`,
            parse_mode: "HTML",
        });
    } catch (e) {
        console.error("[Export]", e.message);
        await ctx.reply(`❌ Не удалось собрать файл: ${esc(e.message)}`, { parse_mode: "HTML" }).catch(() => {});
    } finally {
        if (stage) rmQuiet(stage);
        working.delete(key);
        nextAt.set(key, Date.now() + 15000);   // аккаунт сам проснётся и продолжит прогрев
    }
});

function askSessionFile(ctx, reimportPhone) {
    const session = getSession(ctx.from.id);
    session.step = "waiting_file"; session.reimport = reimportPhone || null;
    return safeEdit(ctx,
        `<b>Загрузка сессии</b>\n\nПришлите файл <code>.tgz</code>, полученный через «Экспорт сессии» (до 20 МБ). Номер будет взят из файла.\n\n${bq("Если WhatsApp не примет сессию, бот пришлёт QR для входа. Сообщение с файлом будет удалено из чата.")}`,
        Markup.inlineKeyboard([[Markup.button.callback("🔙 К аккаунтам", "menu_warmup")]]));
}
bot.action("addmeth_file", async (ctx) => {
    if (!subActive(ctx.from.id)) return ctx.answerCbQuery("Нужна активная подписка", { show_alert: true });
    await askSessionFile(ctx, null);
    await ctx.answerCbQuery();
});
bot.action(/^rmeth_file_(\d+)$/, async (ctx) => {
    if (!getAccount(ctx.from.id, ctx.match[1])) return ctx.answerCbQuery();
    await askSessionFile(ctx, ctx.match[1]);
    await ctx.answerCbQuery();
});

bot.on("document", async (ctx) => {
    const userId = ctx.from.id, session = getSession(userId);
    if (session.step === "proxy_own") return pxOwnDocument(ctx);
    if (session.step !== "waiting_file") return;
    const doc = ctx.message.document;
    if (!/\.(tgz|tar\.gz)$/i.test(doc.file_name || "")) return ctx.reply("⚠️ Нужен файл .tgz — тот, что бот выдаёт при экспорте сессии.");
    if ((doc.file_size || 0) > 20 * 1024 * 1024) return ctx.reply("⚠️ Файл больше 20 МБ — Telegram не позволяет боту скачать такой.");
    if (!subActive(userId)) { session.step = "main"; return ctx.reply("❌ Подписка не активна."); }
    const re = session.reimport;
    await ctx.deleteMessage().catch(() => {});   // сессия — секрет, убираем из чата
    const note = await ctx.reply("⏳ Проверяю файл сессии...");
    let tmp = null;
    try {
        tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wa-imp-"));
        const link = await ctx.telegram.getFileLink(doc.file_id);
        const res = await fetch(String(link.href || link), { signal: AbortSignal.timeout(60000) });
        if (!res.ok) throw new Error("не удалось скачать файл из Telegram");
        const arc = path.join(tmp, "in.tgz");
        fs.writeFileSync(arc, Buffer.from(await res.arrayBuffer()));

        // безопасная распаковка: только session/… и meta.json, без «..», абсолютных путей и ссылок
        const big = { maxBuffer: 128 * 1024 * 1024 };
        const names = (await execFileP("tar", ["-tzf", arc], big)).stdout.split("\n").filter(Boolean);
        const types = (await execFileP("tar", ["-tvzf", arc], big)).stdout.split("\n").filter(Boolean).map((l) => l[0]);
        const okName = (n) => /^(\.\/)?(session(\/.*)?|meta\.json)$/.test(n) && !n.split("/").includes("..");
        if (!names.length || !names.every(okName)) throw new Error("в архиве посторонние или небезопасные пути");
        if (!types.every((t) => t === "-" || t === "d")) throw new Error("в архиве есть ссылки/спецфайлы");
        const ex = path.join(tmp, "ex"); fs.mkdirSync(ex);
        await execFileP("tar", ["-xzf", arc, "-C", ex, "--no-same-owner"], big);
        if (!fs.existsSync(path.join(ex, "session")) || !fs.existsSync(path.join(ex, "meta.json"))) throw new Error("это не файл сессии Miracle");
        const meta = JSON.parse(fs.readFileSync(path.join(ex, "meta.json"), "utf8"));
        const phone = String(meta.phone || "").replace(/\D/g, "");
        if (phone.length < 10 || phone.length > 15) throw new Error("в файле нет корректного номера");

        if (re) { if (phone !== re) throw new Error(`файл от другого номера (+${phone}), а нужен +${re}`); }
        else {
            if (getAccount(userId, phone)) throw new Error(`+${phone} уже добавлен — используйте «Переподключить → Из файла»`);
            if (getAccounts(userId).length >= maxAccounts(userId)) throw new Error(`лимит тарифа: ${maxAccounts(userId)} акк.`);
        }

        const key = keyOf(userId, phone);
        working.add(key);
        try {
            await destroySession(key, true);   // сносим старую сессию, если была
            fs.mkdirSync(AUTH_DIR, { recursive: true });
            if (!fs.existsSync(path.join(ex, "session", "creds.json"))) throw new Error("в архиве нет creds.json (файл от старой версии бота на Chromium — нужен вход по QR)");
            fs.cpSync(path.join(ex, "session"), authPath(key), { recursive: true });
        } finally { working.delete(key); }

        if (re) {
            db.prepare("UPDATE accounts SET connected_at = NULL, done = 0, sent_total = 0, target = NULL, status = ? WHERE user_id = ? AND phone = ?").run("⏳ Проверка сессии...", String(userId), phone);
            db.prepare("DELETE FROM sent_log WHERE k = ?").run(key);
        } else upsertAccount(userId, phone, "⏳ Проверка сессии...", session.plan || "medium");
        infoOf(key).fails = 0; qrFails.delete(key); capMemo.delete(key);
        session.step = "accounts"; session.reimport = null;
        initializeWhatsAppClient(userId, phone, { method: "qr" });   // валидная сессия → сразу онлайн; нет → пришлёт QR

        await ctx.telegram.deleteMessage(note.chat.id, note.message_id).catch(() => {});
        await ctx.reply(`<b>Сессия +${phone} загружена</b>\n\nПроверяю вход, прогрев начнётся автоматически. Если WhatsApp не примет сессию, бот пришлёт QR.`,
            { parse_mode: "HTML", ...Markup.inlineKeyboard([[Markup.button.callback("🔥 К аккаунтам", "menu_warmup")]]) });
    } catch (e) {
        console.error("[Import]", e.message);
        await ctx.telegram.deleteMessage(note.chat.id, note.message_id).catch(() => {});
        await ctx.reply(`❌ Не удалось загрузить сессию: ${esc(e.message)}`, { parse_mode: "HTML" }).catch(() => {});
    } finally {
        if (tmp) rmQuiet(tmp);
    }
});

// ---- Настройки прогрева ----
function kbSettings(userId) {
    const st = getSettings(userId);
    const b = (label, key) => [Markup.button.callback(`${st[key] ? "✅" : "▫️"} ${label}`, `set_${key}`)];
    return Markup.inlineKeyboard([
        b("Имитация набора текста", "typing"), b("Чтение входящих", "read"),
        b("Переписка между аккаунтами", "chat"), b("Реакции", "reactions"),
        b("Голосовые / стикеры / фото", "media"), b("🌐 Общий пул (аккаунты других участников)", "pool"),
        [Markup.button.callback("🔙 К аккаунтам", "menu_warmup")],
    ]);
}
const SETTINGS_TEXT =
    `<b>Настройки прогрева</b>\n\nАктивность идёт в окне бодрствования выбранного режима: разный темп по часам, паузы и случайные пропуски.\n\nГолосовые, стикеры, фото: папки <code>media/voices</code>, <code>media/stickers</code>, <code>media/images</code>. Аватарки: <code>media/avatars</code>.\n\n${bq("Общий пул: аккаунт переписывается с аккаунтами других участников пула, они увидят ваш номер как собеседника. Включён по умолчанию и объединяет основной бот и все зеркала. Балансы, оплаты и клиенты зеркал не объединяются. Число чужих собеседников ограничено. Отключить можно кнопкой ниже.")}`;
bot.action("warmup_settings", async (ctx) => { await safeEdit(ctx, SETTINGS_TEXT, kbSettings(ctx.from.id)); await ctx.answerCbQuery(); });
bot.action(/^set_(typing|read|chat|reactions|media|pool)$/, async (ctx) => {
    const key = ctx.match[1];
    setSetting(ctx.from.id, key, !getSettings(ctx.from.id)[key]);
    await safeEdit(ctx, SETTINGS_TEXT, kbSettings(ctx.from.id));
    await ctx.answerCbQuery();
});

// ==================== АДМИН-ПАНЕЛЬ ====================
const admOnly = (fn) => async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("Нет доступа", { show_alert: true });
    return fn(ctx);
};
const kbAdmBack = Markup.inlineKeyboard([[Markup.button.callback("🔙 В админку", "adm")]]);
const btn = (t, d) => Markup.button.callback(t, d);

function admMain() {
    return {
        text: "🛠 <b>Админ-панель</b>",
        kb: Markup.inlineKeyboard([
            [btn("📊 Статистика", "adm_stats"), btn("🧾 Оплаты", "adm_inv")],
            [btn("👤 Пользователь / выдать тариф", "adm_user")],
            [btn("💰 Тарифы", "adm_tariffs"), btn("💳 Платёжки", "adm_pay")],
            [btn("🔥 Нагрузка прогрева", "adm_load"), btn("🌐 Пул", "adm_pool")],
            [btn("🛰 Прокси-пул", "adm_proxy")],
            [btn("🪞 Зеркала", "madm:home")],
            [btn(`🔗 Бесплатный режим: ${freeOn() ? "вкл" : "выкл"}`, "adm_free")],
            [btn("📢 Рассылка", "adm_bc"), btn("👑 Админы", "adm_admins")],
            [btn("🔙 В главное меню", "back_to_main")],
        ]),
    };
}
function admStats() {
    const c = (sql, ...a) => db.prepare(sql).get(...a).c;
    const now = Date.now();
    const paid = db.prepare("SELECT COALESCE(SUM(amount),0) s FROM invoices WHERE status='paid'").get().s;
    // «в прогреве» = реально греется сейчас: авторизован, не завершён, не на паузе, подписка активна, не требует входа
    const warming = db.prepare(
        "SELECT a.* FROM accounts a JOIN users u ON u.id = a.user_id WHERE a.connected_at IS NOT NULL AND a.done = 0 AND a.paused = 0 AND u.sub_until > ? AND a.status NOT LIKE '🔑%' AND a.status NOT LIKE '❌%' AND a.status NOT LIKE '⌛%'"
    ).all(now);
    const online = warming.filter((a) => (sessions.get(refOf(a).key) || {}).ready).length;
    const byPlan = {};
    for (const a of warming) { const l = planOf(a).label; byPlan[l] = (byPlan[l] || 0) + 1; }
    const planLines = Object.entries(byPlan).map(([l, n]) => `   ${l}: <b>${n}</b>`).join("\n");
    // память
    const mu = process.memoryUsage(), rss = mu.rss / 1048576, lim = memLimitMB(), free = freeMB();
    const live = [...sessions.values()].filter((x) => x.ready).length;
    const per = BASE_RSS && live > 0 && rss > BASE_RSS ? (rss - BASE_RSS) / live : null;
    const reserve = Math.max(150, lim * 0.1);
    const canAdd = per && per > 1 ? Math.max(0, Math.floor((free - reserve) / per)) : null;
    const f = (x) => Math.round(x);
    const memText = `🧠 <b>Память</b>\nБот (RSS): <b>${f(rss)} МБ</b> · пик ${f(Math.max(PEAK_RSS, rss))} МБ\nКуча JS: ${f(mu.heapUsed / 1048576)} / ${f(mu.heapTotal / 1048576)} МБ\nСервер: свободно <b>${f(free)}</b> из ${f(lim)} МБ (занято ${f(100 - (free / lim) * 100)}%)\nСоединений: ${live} онлайн${sessions.size !== live ? ` (+${sessions.size - live} подключаются)` : ""}\n≈ на аккаунт: ${per ? "<b>" + per.toFixed(1) + " МБ</b>" : "— (нужен хотя бы 1 онлайн)"}\n🔐 Signal: не расшифровано <b>${SIG.fail}</b> · пересоздано сессий <b>${SIG.healed}</b> · замедлений темпа <b>${SIG.throttled}</b> (с ${new Date(SIG.since).toLocaleString("ru-RU", { timeZone: TZ })})${canAdd !== null ? `\nЗапас: ещё ~${canAdd} акк.` : ""}\nРаундов параллельно: до <b>${parallelNow()}</b> (макс. ${MAX_PARALLEL}) · усыплено за сессию: ${HIB.count}`;
    return {
        text: `📊 <b>Статистика</b>\n\nПользователей: ${c("SELECT COUNT(*) c FROM users")}\nС подпиской: ${c("SELECT COUNT(*) c FROM users WHERE sub_until > ? AND tariff != 'trial'", now)}\nБесплатных прогревов: ${c("SELECT COUNT(*) c FROM users WHERE trial_used = 1")}\n👑 VIP активен: <b>${c("SELECT COUNT(*) c FROM users WHERE sub_until > ? AND vip_until > ?", now, now)}</b>\nВыручка: ${paid}$\n\n🔥 <b>В прогреве сейчас: ${warming.length}</b> (онлайн: ${online})${planLines ? "\n" + planLines : ""}\nСообщений: за час <b>${c("SELECT COUNT(*) c FROM sent_log WHERE ts > ?", now - 3600000)}</b> · за 24ч <b>${c("SELECT COUNT(*) c FROM sent_log WHERE ts > ?", now - 86400000)}</b>\n\n${memText}\n\n<i>обновлено ${new Date().toLocaleTimeString("ru-RU", { timeZone: TZ })}</i>`,
        kb: Markup.inlineKeyboard([[Markup.button.callback("🔄 Обновить", "adm_stats")], [Markup.button.callback("🔙 В админку", "adm")]]),
    };
}
function admPay() {
    return {
        text: `<b>Платёжные системы</b>\n\nCryptoBot: <code>${esc(maskTok(cbToken()))}</code>${cbTestnet() ? " (testnet)" : ""}\nxRocket: <code>${esc(maskTok(xrToken()))}</code>\n\n${bq("Токен CryptoBot: @CryptoBot → Crypto Pay → Create App. Токен xRocket: @xRocket → API. После отправки токена сообщение с ним удаляется.")}`,
        kb: Markup.inlineKeyboard([
            [btn("🤖 Задать токен CryptoBot", "adm_tok_cryptobot"), btn("🚀 Задать токен xRocket", "adm_tok_xrocket")],
            [btn(`🧪 Testnet CryptoBot: ${cbTestnet() ? "вкл" : "выкл"}`, "adm_cbtest")],
            [btn("✅ Проверить подключение", "adm_paytest")],
            [btn("🗑 Удалить токены", "adm_toklear")],
            [btn("🔙 В админку", "adm")],
        ]),
    };
}
function admTariffs() {
    return {
        text: `<b>Тарифы</b>\n\n` + Object.entries(TARIFFS).filter(([, t]) => !t.trial).map(([k, t]) => `<b>${t.label}</b> (${k}): ${t.price}$, ${t.days === null ? "навсегда" : t.days + " дн."}${t.vip || t.proxy ? ", надстройка" : ", до " + t.maxAccounts + " акк."}`).join("\n"),
        kb: Markup.inlineKeyboard([
            ...Object.entries(TARIFFS).map(([k, t]) => [btn(`✏️ ${t.label}`, `adm_tc_${k}`)]),
            [btn("🔙 В админку", "adm")],
        ]),
    };
}
function admTariffCard(k) {
    const t = TARIFFS[k];
    return {
        text: `✏️ <b>${t.label}</b> (${k})\n\nЦена: ${t.price}$\nСрок: ${t.days === null ? "навсегда" : t.days + " дн."}\nЛимит аккаунтов: ${t.maxAccounts}`,
        kb: Markup.inlineKeyboard([
            [btn("💵 Цена", `adm_tf_price_${k}`), ...(t.days !== null ? [btn("📅 Дни", `adm_tf_days_${k}`)] : []), ...(t.vip || t.proxy ? [] : [btn("📱 Лимит акк.", `adm_tf_max_${k}`)])],
            [btn("🔙 К тарифам", "adm_tariffs")],
        ]),
    };
}
function admLoad() {
    return {
        text: `<b>Нагрузка прогрева</b>\n\nСуточная цель сообщений на аккаунт: для каждого выбирается случайное значение из диапазона. Реальный объём зависит от разгона по дням, режима соло и дневной кривой.\n\n` +
            Object.values(PLANS).map((p) => `${p.label}: <b>${planRange(p)}</b>`).join("\n") + "\n\n" +
            bq("Чем выше объём у нового номера, тем выше шанс блокировки WhatsApp. Новые значения применяются к аккаунтам сразу (цель пересчитается)."),
        kb: Markup.inlineKeyboard([
            ...Object.entries(PLANS).map(([k, p]) => [btn(`✏️ ${p.label}`, `adm_pl_${k}`)]),
            [btn("🔙 В админку", "adm")],
        ]),
    };
}
function admUserCard(id) {
    const u = getUser(id);
    const accs = getAccounts(id);
    return {
        text: `<b>Пользователь</b> <code>${id}</code>\n\nПодписка: ${subLabel(u)}\nТариф: ${TARIFFS[u.tariff] ? TARIFFS[u.tariff].label : "—"}\nVIP: ${vipActive(id) ? "до " + fmtDate(u.vip_until) : "нет"}\nАккаунтов: ${accs.length}${accs.length ? "\n" + accs.map((a) => `· +${a.phone} ${a.status}`).join("\n") : ""}`,
        kb: Markup.inlineKeyboard([
            ...Object.entries(TARIFFS).filter(([, t]) => !t.trial).reduce((rows, [k, t], i) => { if (i % 2 === 0) rows.push([]); rows[rows.length - 1].push(btn(`🎁 ${t.label}`, `adm_ug_${id}_${k}`)); return rows; }, []),
            [btn("📅 Выдать N дней", `adm_ud_${id}`), btn("🚫 Отозвать", `adm_ur_${id}`)],
            [btn("🔙 В админку", "adm")],
        ]),
    };
}
function admFree() {
    const c = (sql, ...a) => db.prepare(sql).get(...a).c;
    const now = Date.now(), on = freeOn();
    return {
        text: `🔗 <b>Бесплатный режим</b>\n\nСтатус: <b>${on ? "включён" : "выключен"}</b>\nЗа одного приглашённого: <b>${fmtMin(freeMinPerRef())}</b>\nЗасчитывать: ${freeCond() === "auth" ? "после входа приглашённого в WhatsApp" : "при первом запуске бота по ссылке"}\nЛимит аккаунтов на бесплатном: <b>${freeMaxAcc()}</b>\n\nПриглашений засчитано: <b>${c("SELECT COUNT(*) c FROM referrals WHERE status = 'paid'")}</b> · ожидают: ${c("SELECT COUNT(*) c FROM referrals WHERE status = 'pending'")}\nСейчас на бесплатном: <b>${c("SELECT COUNT(*) c FROM users WHERE tariff = 'free' AND sub_until > ?", now)}</b>\nМинут на балансах: <b>${c("SELECT COALESCE(SUM(free_min), 0) c FROM users")}</b>\n\n${bq("Включено: пользователи получают ссылку-приглашение, 1 новый пользователь = N минут прогрева на любом режиме (кроме VIP), минуты суммируются. Покупки тарифов работают как обычно. Выключение обнуляет все бесплатные минуты и завершает бесплатный прогрев (платные подписки не трогаются).")}`,
        kb: Markup.inlineKeyboard([
            [btn(on ? "⏸ Выключить" : "▶️ Включить", "adm_free_t")],
            [btn("⏰ Минут за приглашение", "adm_free_min"), btn("📱 Лимит акк.", "adm_free_max")],
            [btn(`🔗 Засчитывать: ${freeCond() === "auth" ? "после входа в WA" : "при запуске бота"}`, "adm_free_cond")],
            [btn("🔙 В админку", "adm")],
        ]),
    };
}
function admAdmins() {
    const list = dbAdmins();
    return {
        text: `👑 <b>Админы</b>\n\nИз ADMIN_IDS: ${ENV_ADMINS.join(", ") || "—"}\nДобавленные: ${list.join(", ") || "—"}`,
        kb: Markup.inlineKeyboard([
            [btn("➕ Добавить админа", "adm_addadmin")],
            ...list.map((id) => [btn(`➖ ${id}`, `adm_rmadmin_${id}`)]),
            [btn("🔙 В админку", "adm")],
        ]),
    };
}

async function askAdmin(ctx, step, prompt, extra = {}) {
    const session = getSession(ctx.from.id);
    session.step = step;
    Object.assign(session, extra);
    await safeEdit(ctx, prompt, Markup.inlineKeyboard([[btn("❌ Отмена", "adm")]]));
    await ctx.answerCbQuery();
}
const show = (fn) => admOnly(async (ctx) => { getSession(ctx.from.id).step = "main"; const p = fn(ctx); await safeEdit(ctx, p.text, p.kb); await ctx.answerCbQuery(); });

bot.command("admin", async (ctx) => { if (isAdmin(ctx.from.id)) await reply(ctx, admMain()); });
bot.action("adm", show(() => admMain()));
bot.action("adm_stats", show(() => admStats()));
bot.action("adm_pay", show(() => admPay()));
bot.action("adm_tariffs", show(() => admTariffs()));
bot.action("adm_load", show(() => admLoad()));
bot.action("adm_free", show(() => admFree()));
bot.action("adm_free_t", admOnly(async (ctx) => {
    let note = "Бесплатный режим включён";
    if (freeOn()) {
        setConf("free_on", "0");
        const w = freeWipe();
        note = `Выключено. Сгорели минуты у ${w.bal} польз., остановлен бесплатный прогрев у ${w.active}`;
    } else setConf("free_on", "1");
    const p = admFree(); await safeEdit(ctx, p.text, p.kb); await ctx.answerCbQuery(note, { show_alert: true });
}));
bot.action("adm_free_cond", admOnly(async (ctx) => {
    setConf("free_cond", freeCond() === "auth" ? "start" : "auth");
    const p = admFree(); await safeEdit(ctx, p.text, p.kb); await ctx.answerCbQuery("Изменено");
}));
bot.action("adm_free_min", admOnly((ctx) => askAdmin(ctx, "adm_freemin", "Сколько минут бесплатного прогрева давать за одного приглашённого? (целое число, 1…100000):")));
bot.action("adm_free_max", admOnly((ctx) => askAdmin(ctx, "adm_freemax", "Сколько аккаунтов можно греть на бесплатном режиме? (1…50):")));
bot.action("adm_admins", show(() => admAdmins()));
bot.action(/^adm_tc_(\w+)$/, show((ctx) => admTariffCard(ctx.match[1])));

bot.action("adm_inv", admOnly(async (ctx) => {
    const rows = db.prepare("SELECT * FROM invoices ORDER BY id DESC LIMIT 10").all();
    const icon = { paid: "✅", pending: "⏳", expired: "⌛" };
    await safeEdit(ctx, "🧾 <b>Последние счета</b>\n\n" + (rows.map((r) => `${icon[r.status] || "•"} #${r.id} · ${r.user_id} · ${r.provider} · ${r.amount}$ · ${r.tariff}`).join("\n") || "пока нет"), kbAdmBack);
    await ctx.answerCbQuery();
}));

bot.action(/^adm_tok_(cryptobot|xrocket)$/, admOnly((ctx) =>
    askAdmin(ctx, `adm_token_${ctx.match[1]}`, `Отправьте токен ${ctx.match[1] === "cryptobot" ? "CryptoBot" : "xRocket"} одним сообщением (оно будет удалено):`)));
bot.action("adm_cbtest", admOnly(async (ctx) => {
    setConf("cryptobot_testnet", cbTestnet() ? "0" : "1");
    const p = admPay(); await safeEdit(ctx, p.text, p.kb); await ctx.answerCbQuery("Переключено");
}));
bot.action("adm_toklear", admOnly(async (ctx) => {
    delConf("cryptobot_token"); delConf("xrocket_token");
    const p = admPay(); await safeEdit(ctx, p.text, p.kb); await ctx.answerCbQuery("Токены из панели удалены");
}));
bot.action("adm_paytest", admOnly(async (ctx) => {
    await ctx.answerCbQuery("Проверяю...");
    const lines = [];
    for (const [k, p] of Object.entries(PROVIDERS)) {
        if (!p.enabled()) { lines.push(`${p.title}: токен не задан`); continue; }
        try { lines.push(`${p.title}: ${await p.test()}`); } catch (e) { lines.push(`${p.title}: ошибка ${esc(e.message)}`); }
    }
    await safeEdit(ctx, "✅ <b>Проверка подключения</b>\n\n" + lines.join("\n"), Markup.inlineKeyboard([[btn("🔙 К платёжкам", "adm_pay")]]));
}));

bot.action(/^adm_tf_(price|days|max)_(\w+)$/, admOnly((ctx) => {
    const [, field, k] = ctx.match;
    const names = { price: "цену в $ (число)", days: "срок в днях (целое)", max: "лимит аккаунтов (целое)" };
    return askAdmin(ctx, "adm_tf", `Введите ${names[field]} для тарифа «${TARIFFS[k].label}»:`, { admField: field, admKey: k });
}));
bot.action(/^adm_pl_(\w+)$/, admOnly((ctx) => {
    const p = PLANS[ctx.match[1]];
    if (!p) return ctx.answerCbQuery();
    return askAdmin(ctx, "adm_plan", `Введите диапазон сообщений ${p.short ? `за весь прогрев (${p.hours} ч)` : "в сутки"} для «${p.label}» в формате <code>300-700</code> (10…1000):`, { admKey: ctx.match[1] });
}));
bot.action("adm_pool", admOnly(async (ctx) => {
    setConf("pool_enabled", getConf("pool_enabled", "1") === "1" ? "0" : "1");
    await ctx.answerCbQuery(`Общий пул: ${getConf("pool_enabled", "1") === "1" ? "включён" : "выключен"}`, { show_alert: true });
}));
bot.action("adm_user", admOnly((ctx) => askAdmin(ctx, "adm_user_id", "Введите Telegram ID пользователя:")));
bot.action(/^adm_ug_(\d+)_(\w+)$/, admOnly(async (ctx) => {
    const [, id, k] = ctx.match;
    if (!TARIFFS[k] || TARIFFS[k].trial) return ctx.answerCbQuery();
    const until = activateSub(id, k);
    bot.telegram.sendMessage(id, `🎁 Вам выдана подписка «${TARIFFS[k].label}» до ${fmtDate(until)}`).catch(() => {});
    const p = admUserCard(id); await safeEdit(ctx, p.text, p.kb); await ctx.answerCbQuery("Выдано");
}));
bot.action(/^adm_ud_(\d+)$/, admOnly((ctx) => askAdmin(ctx, "adm_days", `Сколько дней выдать пользователю ${ctx.match[1]}?`, { admTarget: ctx.match[1] })));
bot.action(/^adm_ur_(\d+)$/, admOnly(async (ctx) => {
    db.prepare("UPDATE users SET sub_until = 0 WHERE id = ?").run(ctx.match[1]);
    const p = admUserCard(ctx.match[1]); await safeEdit(ctx, p.text, p.kb); await ctx.answerCbQuery("Подписка отозвана");
}));
bot.action("adm_bc", admOnly((ctx) => askAdmin(ctx, "adm_broadcast", "Отправьте текст рассылки (HTML допустим). Уйдёт всем пользователям бота:")));
bot.action("adm_addadmin", admOnly((ctx) => askAdmin(ctx, "adm_addadmin", "Введите Telegram ID нового админа:")));
bot.action(/^adm_rmadmin_(\d+)$/, admOnly(async (ctx) => {
    setConf("admins", JSON.stringify(dbAdmins().filter((x) => x !== Number(ctx.match[1]))));
    const p = admAdmins(); await safeEdit(ctx, p.text, p.kb); await ctx.answerCbQuery("Удалён");
}));

// Быстрые команды
bot.command("grant", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const [, id, tariff] = ctx.message.text.split(/\s+/);
    if (!id || !TARIFFS[tariff] || TARIFFS[tariff].trial) return ctx.reply("Использование: /grant <user_id> <3d|7d|1m|perm>");
    const until = activateSub(id, tariff);
    await ctx.reply(`✅ Выдано ${TARIFFS[tariff].label} для ${id}, до ${fmtDate(until)}`);
    bot.telegram.sendMessage(id, `🎁 Вам выдана подписка до ${fmtDate(until)}`).catch(() => {});
});

// /diag — для админа: почему аккаунты не пишут (соединение, пауза, квота, лимит в час, прокси, последняя ошибка)
bot.command("diag", async (ctx) => {
    if (!isAdmin(ctx.from.id)) return;
    const rows = db.prepare("SELECT * FROM accounts").all();
    const lines = rows.slice(0, 40).map((a) => {
        const r = refOf(a), ss = sessions.get(r.key), i = infoOf(r.key), pm = Math.max(0, Math.round(((pauseMap.get(r.key) || 0) - Date.now()) / 60000));
        return `+${a.phone} · статус: ${a.status} · ${a.connected_at ? "" : "вход не завершён · "}${ss ? (ss.ready ? "онлайн" : "подключается") : "нет сокета"} · ${eligible(a) ? "активен" : "не в прогреве"}${pm ? " · пауза " + pm + " мин" : ""} · 24ч ${sent24(r)}/${capNow(r)} · час осталось ${hourLeft(r)} · замедл. ×${throttleOf(r.key).toFixed(1)} · прокси: ${ss && ss.proxy ? ss.proxy.proto + " " + maskHost(ss.proxy.host) : "нет"}${i.lastErr ? " · ошибка: " + i.lastErr : ""}`;
    });
    await ctx.reply(esc("Диагностика (" + rows.length + " акк.)\n\n" + (lines.join("\n") || "нет аккаунтов") + "\n\nПрокси в пуле: " + poolAlive().length + "/" + poolMax() + " · раундов сейчас: " + working.size), { parse_mode: "HTML" });
});

// ==================== ПРОКСИ: МЕНЮ ПОЛЬЗОВАТЕЛЯ И АДМИНКА ====================
const PX_REG_PER_PAGE = 8;
const upTxt = (ms) => { const m = Math.max(0, Math.round(ms / 60000)); return m >= 1440 ? `${Math.floor(m / 1440)} д ${Math.floor((m % 1440) / 60)} ч` : m >= 60 ? `${Math.floor(m / 60)} ч ${m % 60} мин` : `${m} мин`; };

function pxMenu(uid) {
    const u = getUser(uid), st = pxPoolStats(), mine = ownOf(uid);
    const accs = getAccounts(uid), via = accs.filter((a) => { const s = sessions.get(keyOf(uid, a.phone)); return s && s.proxy; }).length;
    const reg = u.proxy_region ? `${flag(u.proxy_region)} ${ccName(u.proxy_region)}` : "любой";
    const text = `<b>Прокси</b>\nОдин аккаунт — один стабильный IP\n\nПул: ${poolAccess() ? "доступен на всех тарифах" : "временно выключен"}\nВечный пул: живых <b>${st.alive}</b> из ${poolMax()} · стран ${st.countries.filter(([c]) => c !== "??").length}\nРегион: <b>${reg}</b>\nСвои прокси: <b>${mine.filter((p) => p.alive).length}</b> рабочих из ${mine.length}\nАккаунтов через прокси: <b>${via}</b> из ${accs.length}\n\n`
        + bq("Пул обновляется каждую минуту: умершие уходят, живые остаются, чем дольше прокси живёт — тем раньше его получают аккаунты. Аккаунт держится за один IP и меняет его только если прокси перестал отвечать — тогда подключается к следующему лучшему в той же стране.")
        + (PROXY_OK ? "" : "\n" + bq("На сервере не установлены https-proxy-agent и socks-proxy-agent — прокси пока не работают."));
    const kb = [

        [btn("🌍 Регион пула", "px_reg_0"), btn("➕ Свои прокси", "px_own")],
        [btn(`📋 Мои прокси (${mine.length})`, "px_mine")],
        [btn("🔙 В главное меню", "back_to_main")],
    ];
    return { text, kb: Markup.inlineKeyboard(kb) };
}
bot.action("menu_proxy", async (ctx) => { getSession(ctx.from.id).step = "main"; const p = pxMenu(ctx.from.id); await safeEdit(ctx, p.text, p.kb); await ctx.answerCbQuery(); });

// ---- регион (постранично) ----
bot.action(/^px_reg_(\d+)$/, async (ctx) => {
    const uid = ctx.from.id;
    const list = pxPoolStats().countries.filter(([c]) => c !== "??");
    if (!list.length) return ctx.answerCbQuery(geoip ? "Пул ещё наполняется, попробуйте через пару минут" : "На сервере нет geoip-lite — регионы недоступны", { show_alert: true });
    const pages = Math.ceil(list.length / PX_REG_PER_PAGE), page = clamp(Number(ctx.match[1]), 0, pages - 1), cur = getUser(uid).proxy_region;
    const items = list.slice(page * PX_REG_PER_PAGE, (page + 1) * PX_REG_PER_PAGE).map(([cc, n]) => btn(`${cc === cur ? "✅ " : ""}${flag(cc)} ${ccName(cc)} · ${n}`, `px_setreg_${cc}`));
    const rows = [[btn(`${cur ? "" : "✅ "}🌐 Любой регион`, "px_setreg_ANY")]];
    for (let i = 0; i < items.length; i += 2) rows.push(items.slice(i, i + 2));
    const nav = [];
    if (page > 0) nav.push(btn("⬅️", `px_reg_${page - 1}`));
    if (pages > 1) nav.push(btn(`${page + 1}/${pages}`, "noop"));
    if (page < pages - 1) nav.push(btn("➡️", `px_reg_${page + 1}`));
    if (nav.length) rows.push(nav);
    rows.push([btn("🔙 Назад", "menu_proxy")]);
    await safeEdit(ctx, `<b>Регион пула</b>\nСтрана, из которой брать прокси. Число — сколько живых сейчас.\n\n${bq("Регион применяется к новым подключениям и к замене умершего прокси. Уже работающие аккаунты IP не меняют — чтобы не слетали. Сменить сразу можно в карточке аккаунта → «Прокси».")}`, Markup.inlineKeyboard(rows));
    await ctx.answerCbQuery();
});
bot.action(/^px_setreg_([A-Z]{2}|ANY)$/, async (ctx) => {
    db.prepare("UPDATE users SET proxy_region = ? WHERE id = ?").run(ctx.match[1] === "ANY" ? null : ctx.match[1], String(ctx.from.id));
    await ctx.answerCbQuery(ctx.match[1] === "ANY" ? "Регион: любой" : `Регион: ${ccName(ctx.match[1])}`);
    const p = pxMenu(ctx.from.id); await safeEdit(ctx, p.text, p.kb);
});

// ---- свои прокси ----
bot.action("px_own", async (ctx) => {
    getSession(ctx.from.id).step = "proxy_own";
    await safeEdit(ctx,
        `<b>Свои прокси</b>\n\nПришлите список — по одному в строке (или файл .txt):\n<code>ip:port\nip:port:login:pass\nlogin:pass@ip:port\nsocks5://login:pass@ip:port\nhttp://ip:port</code>\n\n${bq("Тип определю сам. Каждый прокси проверяется реальным подключением к WhatsApp: рабочие сохраню, мёртвые отброшу (до 300 за раз, до 500 всего). Дальше бот сам перепроверяет их каждую минуту, а когда один умирает — переключает аккаунт на следующий из вашего списка (или на общий пул). Сообщение со списком удаляется.")}`,
        Markup.inlineKeyboard([[btn("🔙 Назад", "menu_proxy")]]));
    await ctx.answerCbQuery();
});
async function pxImportOwn(ctx, text) {
    const uid = String(ctx.from.id), session = getSession(ctx.from.id);
    session.step = "main";
    if (!PROXY_OK) return ctx.reply("❌ На сервере не установлены https-proxy-agent и socks-proxy-agent.");
    const items = [], seen = new Set();
    for (const line of String(text).split(/\r?\n/)) { const p = parseProxyLine(line, null); if (p) { const k = `${p.proto || "?"}|${p.host}:${p.port}|${p.user || ""}`; if (!seen.has(k)) { seen.add(k); items.push(p); } } if (items.length >= 300) break; }
    if (!items.length) { session.step = "proxy_own"; return ctx.reply("⚠️ Не нашёл ни одного прокси в нужном формате. Пример: 1.2.3.4:1080 или socks5://user:pass@1.2.3.4:1080"); }
    const room = PX_PER_USER - ownOf(uid).length;
    if (room <= 0) return ctx.reply("⚠️ Достигнут лимит 500 своих прокси. Удалите старые в «Мои прокси».");
    const note = await ctx.reply(`⏳ Проверяю ${items.length} прокси...`);
    let good = 0, dup = 0, lat = 0;
    await pmap(items, 25, async (it) => {
        const protos = it.proto ? [it.proto] : ["socks5", "http", "socks4"];
        for (const pr of protos) {
            const cand = { ...it, proto: pr };
            const id = pxIdOf(uid, cand);
            if (PXS.has(id)) { if (PXS.get(id).alive) dup++; if (PXS.get(id).alive) return; }
            const ms = await testProxy(cand, 10000);
            if (ms !== null) { if (good >= room) return; pxAdd(uid, cand, ms, "own"); good++; lat += ms; return; }
        }
    });
    pxPersist();
    bot.telegram.deleteMessage(ctx.chat.id, note.message_id).catch(() => {});
    await reply(ctx, { text: `<b>Проверка завершена</b>\n\nРабочих добавлено: <b>${good}</b> из ${items.length}${dup ? ` (уже были: ${dup})` : ""}${good ? `\nСредний отклик: ${Math.round(lat / good)} мс` : ""}\nОтброшено мёртвых: ${items.length - good - dup}\n\n${bq("Новые аккаунты и замены пойдут через ваши прокси. Подключённые сейчас аккаунты остаются на своём IP — сменить можно в карточке аккаунта → «Прокси».")}`,
        kb: Markup.inlineKeyboard([[btn("📋 Мои прокси", "px_mine")], [btn("🔙 Прокси", "menu_proxy")]]) });
}
async function pxOwnDocument(ctx) {
    const doc = ctx.message.document;
    if (!/\.(txt|csv|list)$/i.test(doc.file_name || "") && !/^text\//.test(doc.mime_type || "")) return ctx.reply("⚠️ Пришлите текстовый файл .txt со списком прокси.");
    if ((doc.file_size || 0) > 2 * 1024 * 1024) return ctx.reply("⚠️ Файл больше 2 МБ.");
    await ctx.deleteMessage().catch(() => {});
    try { const link = await ctx.telegram.getFileLink(doc.file_id); await pxImportOwn(ctx, await fetchText(String(link), 20000)); }
    catch (e) { await ctx.reply("❌ Не удалось прочитать файл: " + e.message); }
}
bot.action("px_mine", async (ctx) => {
    const uid = String(ctx.from.id), mine = ownOf(uid).sort((a, b) => (b.alive - a.alive) || (b.since - a.since));
    const lines = mine.slice(0, 12).map((p) => `${p.alive ? "🟢" : "🔴"} ${p.proto} ${maskHost(p.host)}:${p.port} · ${p.alive ? `${p.lat} мс · ${upTxt(Date.now() - p.since)}` : "не отвечает"}`).join("\n");
    await safeEdit(ctx, `<b>Мои прокси</b>\n\nРабочих: <b>${mine.filter((p) => p.alive).length}</b> из ${mine.length}\n\n${lines || "Список пуст."}${mine.length > 12 ? `\n…и ещё ${mine.length - 12}` : ""}`,
        Markup.inlineKeyboard([[btn("➕ Добавить", "px_own"), btn("🔄 Проверить", "px_recheck")], ...(mine.length ? [[btn("🗑 Удалить все", "px_delall")]] : []), [btn("🔙 Назад", "menu_proxy")]]));
    await ctx.answerCbQuery();
});
bot.action("px_recheck", async (ctx) => {
    await ctx.answerCbQuery("Проверяю...");
    const mine = ownOf(ctx.from.id);
    await pmap(mine, 25, async (p) => { const ms = await testProxy(p, 10000); p.lastTry = Date.now(); if (ms !== null) { p.alive = 1; p.streak = 0; p.lat = ms; p.lastOk = Date.now(); p.ok++; } else { p.fail++; p.alive = 0; } });
    pxPersist();
    const m = ownOf(ctx.from.id);
    await safeEdit(ctx, `<b>Мои прокси</b>\n\nПосле проверки рабочих: <b>${m.filter((p) => p.alive).length}</b> из ${m.length}`, Markup.inlineKeyboard([[btn("📋 Список", "px_mine")], [btn("🔙 Назад", "menu_proxy")]]));
});
bot.action("px_delall", async (ctx) => {
    await safeEdit(ctx, "<b>Удалить все свои прокси?</b>\nАккаунты на них переключатся на другие (общий пул) либо подключатся напрямую.", Markup.inlineKeyboard([[btn("✅ Да, удалить", "px_delok")], [btn("🔙 Отмена", "px_mine")]]));
    await ctx.answerCbQuery();
});
bot.action("px_delok", async (ctx) => {
    for (const p of ownOf(ctx.from.id)) pxDrop(p.id);
    await ctx.answerCbQuery("Удалено");
    const p = pxMenu(ctx.from.id); await safeEdit(ctx, p.text, p.kb);
});

// ---- прокси конкретного аккаунта ----
const PX_MODES = { auto: "🤖 Авто", pool: "🌐 Только пул", own: "📋 Только мои", none: "🚫 Без прокси" };
function pxAccScreen(uid, phone) {
    const acc = getAccount(uid, phone), mode = acc.proxy_mode || "auto";
    const rows = Object.entries(PX_MODES).map(([k, t]) => btn(`${mode === k ? "✅ " : ""}${t}`, `acc_pxm_${k}_${phone}`));
    return { text: `<b>Прокси для +${phone}</b>\n\nСейчас: ${pxLabel(acc)}\nРежим: <b>${PX_MODES[mode]}</b>\n\n${bq("Авто — свои прокси, если они есть; иначе общий пул. Аккаунт держится за один IP и переезжает только когда прокси умер. Смена прокси или режима переподключает аккаунт — делайте это только при необходимости.")}`,
        kb: Markup.inlineKeyboard([rows.slice(0, 2), rows.slice(2), [btn("🔄 Сменить прокси сейчас", `acc_pxn_${phone}`)], [btn("🔙 К аккаунту", `acc_info_${phone}`)]]) };
}
bot.action(/^acc_px_(\d+)$/, async (ctx) => {
    if (!getAccount(ctx.from.id, ctx.match[1])) return ctx.answerCbQuery("Аккаунт не найден", { show_alert: true });
    const p = pxAccScreen(ctx.from.id, ctx.match[1]); await safeEdit(ctx, p.text, p.kb); await ctx.answerCbQuery();
});
bot.action(/^acc_pxm_(auto|pool|own|none)_(\d+)$/, async (ctx) => {
    const [, mode, phone] = ctx.match;
    if (!getAccount(ctx.from.id, phone)) return ctx.answerCbQuery();
    db.prepare("UPDATE accounts SET proxy_mode = ?, proxy_id = NULL WHERE user_id = ? AND phone = ?").run(mode, String(ctx.from.id), phone);
    pxReconnect(keyOf(ctx.from.id, phone), true);
    await ctx.answerCbQuery("Режим сохранён, переподключаю");
    const p = pxAccScreen(ctx.from.id, phone); await safeEdit(ctx, p.text, p.kb);
});
bot.action(/^acc_pxn_(\d+)$/, async (ctx) => {
    const phone = ctx.match[1];
    if (!getAccount(ctx.from.id, phone)) return ctx.answerCbQuery();
    db.prepare("UPDATE accounts SET proxy_id = NULL WHERE user_id = ? AND phone = ?").run(String(ctx.from.id), phone);
    const ok = pxReconnect(keyOf(ctx.from.id, phone), true);
    await ctx.answerCbQuery(ok ? "Меняю прокси, аккаунт переподключится" : "Аккаунт не в сети — прокси сменится при подключении", { show_alert: !ok });
    const p = pxAccScreen(ctx.from.id, phone); await safeEdit(ctx, p.text, p.kb);
});

// ---- админка ----
function admProxy() {
    const st = pxPoolStats(), n = ownProxyExists() ? [...PXS.values()].filter((p) => p.owner).length : 0;

    const used = new Set([...sessions.values()].filter((s) => s.proxy).map((s) => s.proxy.host)).size;
    return {
        text: `🌐 <b>Прокси-пул</b>\n\nСтатус: <b>${pxEnabled() ? "включён" : PROXY_OK ? "выключен" : "нет пакетов"}</b>\nЖивых: <b>${st.alive}</b> / ${poolMax()} (socks: ${st.socks}, http: ${st.alive - st.socks})\nСредний отклик: ${st.avgLat} мс · дольше всех живёт: ${upTxt(st.topUp * 60000)}\nСтран: ${st.countries.filter(([c]) => c !== "??").length}${geoip ? "" : " (geoip-lite не установлен)"}\nИсточников: ${pxSources().length} (ответили ${PXSTAT.srcOk}, сбоев ${PXSTAT.srcFail})\nПоследняя проверка: ${PXSTAT.lastCheck ? upTxt(Date.now() - PXSTAT.lastCheck) + " назад" : "—"}\nПоследний сбор: ${PXSTAT.lastHarvest ? upTxt(Date.now() - PXSTAT.lastHarvest) + " назад" : "—"} · найдено всего ${PXSTAT.found}\nЧёрный список: ${PXBL.size}\n\nСвоих прокси у пользователей: ${n}\nАккаунтов на прокси: ${[...sessions.values()].filter((s) => s.proxy).length} (уникальных IP ${used})\n\n${bq("Публичные бесплатные прокси живут недолго и часто с плохой репутацией IP. Пул держит живыми до POOL_MAX, но для критичных аккаунтов надёжнее платные резидентные — их пользователи добавляют в «Свои прокси».")}`,
        kb: Markup.inlineKeyboard([
            [btn(pxEnabled() ? "⏸ Выключить пул" : "▶️ Включить пул", "adm_px_toggle")],
            [btn("🔄 Собрать сейчас", "adm_px_now"), btn("🎯 Размер пула", "adm_px_max")],
            [btn("🧩 Источники", "adm_px_src")],
            [btn("🔙 В админку", "adm")],
        ]),
    };
}
bot.action("adm_proxy", show(() => admProxy()));
bot.action("adm_px_toggle", admOnly(async (ctx) => { setConf("px_on", pxEnabled() ? "0" : "1"); const p = admProxy(); await safeEdit(ctx, p.text, p.kb); await ctx.answerCbQuery(pxEnabled() ? "Включён" : "Выключен"); }));
bot.action("adm_px_now", admOnly(async (ctx) => {
    await ctx.answerCbQuery("Сбор запущен, это займёт до минуты");
    pxHarvest(true).then(() => pxRecheck()).then(() => { const p = admProxy(); return safeEdit(ctx, p.text, p.kb); }).catch(() => {});
}));
bot.action("adm_px_max", admOnly((ctx) => askAdmin(ctx, "adm_pxmax", `Сколько живых прокси держать в пуле? Сейчас ${poolMax()}. (10…2000):`)));
bot.action("adm_px_src", admOnly((ctx) => askAdmin(ctx, "adm_pxsrc", `<b>Источники прокси</b>\n\nСейчас: ${pxSources().length} шт.\n${pxSources().map((u) => "· " + esc(u.replace(/^https?:\/\//, "").slice(0, 70))).join("\n")}\n\nПришлите новый список ссылок (по одной в строке; в ссылке должно быть socks5 / socks4 / http, чтобы понять тип) или слово <code>сброс</code> для списка по умолчанию:`)));

// ==================== ТЕКСТОВЫЙ ВВОД ====================
bot.on("text", async (ctx) => {
    const userId = ctx.from.id;
    const session = getSession(userId);
    const text = ctx.message.text.trim();

    if (session.step.startsWith("mir_")) return mirrorMainText(ctx, session, text);
    if (session.step.startsWith("madm_")) return mirrorAdminText(ctx, session, text);
    // ---- админские шаги ----
    if (session.step.startsWith("adm_")) {
        if (!isAdmin(userId)) { session.step = "main"; return; }
        const step = session.step;
        session.step = "main";

        if (step === "adm_token_cryptobot" || step === "adm_token_xrocket") {
            await ctx.deleteMessage().catch(() => {});
            setConf(step === "adm_token_cryptobot" ? "cryptobot_token" : "xrocket_token", cleanTok(text));
            const p = admPay();
            return reply(ctx, { text: "✅ Токен сохранён.\n\n" + p.text, kb: p.kb });
        }
        if (step === "adm_user_id") {
            if (!/^\d{4,15}$/.test(text)) { session.step = step; return ctx.reply("⚠️ Нужен числовой Telegram ID:"); }
            return reply(ctx, admUserCard(text));
        }
        if (step === "adm_days") {
            const d = parseInt(text);
            if (!(d >= 1 && d <= 3650)) { session.step = step; return ctx.reply("⚠️ Введите число дней от 1 до 3650:"); }
            const until = grantDays(session.admTarget, d);
            bot.telegram.sendMessage(session.admTarget, `🎁 Вам выдано ${d} дн. подписки, до ${fmtDate(until)}`).catch(() => {});
            return reply(ctx, admUserCard(session.admTarget));
        }
        if (step === "adm_tf") {
            const v = Number(text.replace(",", "."));
            const { admField: f, admKey: k } = session;
            const ok = f === "price" ? v > 0 : Number.isInteger(v) && v >= 1;
            if (!ok) { session.step = step; return ctx.reply("⚠️ Некорректное значение, попробуйте ещё раз:"); }
            if (f === "price") TARIFFS[k].price = v;
            else if (f === "days") TARIFFS[k].days = v;
            else TARIFFS[k].maxAccounts = v;
            saveTariffs();
            return reply(ctx, admTariffCard(k));
        }
        if (step === "adm_plan") {
            const m = text.match(/^(\d{2,4})\s*[-–—]\s*(\d{2,4})$/);
            const a = m && Number(m[1]), b = m && Number(m[2]);
            if (!m || a < 10 || b > 1000 || a > b) { session.step = step; return ctx.reply("⚠️ Формат: 300-700 (от 10 до 1000, первое число не больше второго):"); }
            PLANS[session.admKey].min = a; PLANS[session.admKey].max = b;
            savePlans();
            db.prepare("UPDATE accounts SET target = NULL WHERE plan = ?").run(session.admKey);
            return reply(ctx, admLoad());
        }
        if (step === "adm_pxmax") {
            const v = parseInt(text);
            if (!(v >= 10 && v <= 2000)) { session.step = step; return ctx.reply("⚠️ Введите число от 10 до 2000:"); }
            setConf("px_max", v);
            return reply(ctx, admProxy());
        }
        if (step === "adm_pxsrc") {
            if (/^(сброс|reset)$/i.test(text)) delConf("px_sources");
            else {
                const urls = [...new Set(text.split(/\s+/).filter((u) => /^https?:\/\/\S+$/i.test(u)))].slice(0, 40);
                if (!urls.length) { session.step = step; return ctx.reply("⚠️ Не нашёл ссылок. Пришлите http(s)-ссылки по одной в строке или «сброс»:"); }
                setConf("px_sources", JSON.stringify(urls));
            }
            return reply(ctx, admProxy());
        }
        if (step === "adm_freemin") {
            const v = parseInt(text);
            if (!(v >= 1 && v <= 100000)) { session.step = step; return ctx.reply("⚠️ Введите целое число минут от 1 до 100000:"); }
            setConf("free_min_ref", v);
            return reply(ctx, admFree());
        }
        if (step === "adm_freemax") {
            const v = parseInt(text);
            if (!(v >= 1 && v <= 50)) { session.step = step; return ctx.reply("⚠️ Введите число от 1 до 50:"); }
            setConf("free_max_acc", v);
            return reply(ctx, admFree());
        }
        if (step === "adm_addadmin") {
            if (!/^\d{4,15}$/.test(text)) { session.step = step; return ctx.reply("⚠️ Нужен числовой ID:"); }
            const list = dbAdmins();
            if (!list.includes(Number(text))) list.push(Number(text));
            setConf("admins", JSON.stringify(list));
            return reply(ctx, admAdmins());
        }
        if (step === "adm_broadcast") {
            const ids = db.prepare("SELECT id FROM users").all().map((r) => r.id);
            await ctx.reply(`📢 Отправляю ${ids.length} пользователям...`);
            let ok = 0, fail = 0;
            for (const id of ids) {
                try { await bot.telegram.sendMessage(id, text, { parse_mode: "HTML", __raw: true }); ok++; } catch { fail++; }
                await sleep(60);
            }
            return reply(ctx, { text: `✅ Доставлено: ${ok}, ошибок: ${fail}`, kb: kbAdmBack });
        }
        return;
    }

    // ---- свои прокси списком ----
    if (session.step === "proxy_own") { await ctx.deleteMessage().catch(() => {}); return pxImportOwn(ctx, text); }

    // ---- ввод номера WhatsApp ----
    if (session.step !== "waiting_phone") return;
    const phone = text.replace(/\D/g, "");
    if (phone.length < 10 || phone.length > 15) return ctx.reply("⚠️ Неверный формат. Пример: 79991234567");
    if (!subActive(userId)) { session.step = "main"; return ctx.reply("❌ Подписка не активна."); }
    if (getAccount(userId, phone)) return ctx.reply("⚠️ Этот номер уже добавлен.");
    if (getAccounts(userId).length >= maxAccounts(userId)) { session.step = "accounts"; return ctx.reply(`⚠️ Лимит тарифа: ${maxAccounts(userId)} акк.`); }

    const plan = session.plan || "medium";
    const method = session.method || "qr";
    session.step = "accounts";
    upsertAccount(userId, phone, method === "code" ? "⏳ Запрос кода..." : "⏳ Генерация QR...", plan);
    await ctx.reply(`🔄 Подключаю <b>+${phone}</b> (${PLANS[plan].label}, вход ${method === "code" ? "по коду" : "по QR"})... подождите до минуты.`, { parse_mode: "HTML" });
    initializeWhatsAppClient(userId, phone, { method });
});

// ==== MIRRORS BEGIN ====

// ==================== ЗЕРКАЛА: ЯДРО (white-label) ====================
// Клиент зеркала = отдельная учётная запись движка с id "m<mirror_id>x<tg_id>" (users/accounts/invoices помечены mirror_id).
// Все Telegram-вызовы движка на такой id прозрачно уходят через бота-зеркало (см. callApi-патч), поэтому прогрев, очередь и
// аккаунты работают на общем движке, а баланс/покупки/клиенты не пересекаются с основным ботом и другими зеркалами.
const crypto = require("crypto");
const MIRROR_ID_RE = /^m(\d+)x(\d+)$/;
const MIRROR_DIR = "mirror_media";
const r2 = (x) => Math.round((Number(x) + 1e-9) * 100) / 100;
const dt = (ts) => new Date(ts).toLocaleString("ru-RU", { timeZone: TZ });
const usd = (x) => `${r2(x)}$`;

// ---- Шифрование токенов (AES-256-GCM, ключ из env MIRROR_KEY) ----
const MIRROR_KEY = (() => {
    let raw = process.env.MIRROR_KEY;
    if (!raw) {
        const f = ".mirror_key";
        try { raw = fs.readFileSync(f, "utf8").trim(); } catch { /* нет файла */ }
        if (!raw) {
            raw = crypto.randomBytes(32).toString("hex");
            try { fs.writeFileSync(f, raw, { mode: 0o600 }); } catch { /* ignore */ }
            console.warn("[Mirror] MIRROR_KEY не задан в env — сгенерирован и сохранён в .mirror_key. Задайте MIRROR_KEY (и не теряйте), иначе токены зеркал не расшифруются.");
        }
    }
    return crypto.createHash("sha256").update(String(raw)).digest();
})();
function encTok(t) {
    const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", MIRROR_KEY, iv);
    const e = Buffer.concat([c.update(String(t), "utf8"), c.final()]);
    return [iv, c.getAuthTag(), e].map((b) => b.toString("base64")).join(".");
}
function decTok(s) {
    const [iv, tag, e] = String(s).split(".").map((x) => Buffer.from(x, "base64"));
    const d = crypto.createDecipheriv("aes-256-gcm", MIRROR_KEY, iv); d.setAuthTag(tag);
    return Buffer.concat([d.update(e), d.final()]).toString("utf8");
}

// ---- Глобальные настройки (conf) ----
const MC = {
    mode: () => getConf("mirror_mode", "open"),                                   // open | allow | paid
    price: () => Number(getConf("mirror_price", "5")) || 0,                        // цена создания (режим paid)
    limit: () => Math.max(1, Number(getConf("mirror_limit", "1")) || 1),
    userLimit: (uid) => { const v = Number(getConf(`mirror_limit_u:${uid}`, "")); return v >= 1 ? v : MC.limit(); },
    sign: () => getConf("mirror_sign", "1") === "1",                              // «Работает на Miracle»
    minWd: () => Math.max(0.1, Number(getConf("mirror_min_wd", "5")) || 5),
    commission: () => clamp(Number(getConf("mirror_commission", "0")) || 0, 0, 100),
    bcDay: () => Math.max(1, Number(getConf("mirror_bc_day", "3")) || 3),
    maxCh: () => Math.max(0, Number(getConf("mirror_max_ch", "3")) || 3),
    platSub: () => getConf("mirror_plat_sub", "0") === "1",
    allowed: () => { try { return JSON.parse(getConf("mirror_allowed", "[]")).map(String); } catch { return []; } },
    banned: () => { try { return JSON.parse(getConf("mirror_banned", "[]")).map(String); } catch { return []; } },
    credits: (uid) => Number(getConf(`mirror_credit:${uid}`, "0")) || 0,
    blacklist: () => getConf("mirror_blacklist", "porn,порно,наркот,casino,казино,кардинг,carding,обнал,ddos,детск").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
};
const LEVELS = [{ name: "Bronze", from: 0, mult: 1 }, { name: "Silver", from: 200, mult: 0.8 }, { name: "Gold", from: 1000, mult: 0.6 }, { name: "Platinum", from: 5000, mult: 0.4 }];
const levelOf = (m) => [...LEVELS].reverse().find((l) => (m.turnover || 0) >= l.from) || LEVELS[0];
function mirrorCommission(m) {   // персональная комиссия приоритетнее; иначе глобальная × коэффициент уровня партнёра
    if (m.commission_pct !== null && m.commission_pct !== undefined) return clamp(Number(m.commission_pct) || 0, 0, 100);
    return r2(MC.commission() * levelOf(m).mult);
}
const getMirror = (id) => db.prepare("SELECT * FROM mirrors WHERE id = ?").get(Number(id));
const mirrorsOf = (uid) => db.prepare("SELECT * FROM mirrors WHERE owner_id = ? AND status <> 'deleted' ORDER BY id").all(String(uid));
const badWord = (t) => { const l = String(t || "").toLowerCase(); return MC.blacklist().find((w) => l.includes(w)) || null; };

// ---- Цены ----
const mirrorTariffKeys = () => Object.keys(TARIFFS).filter((k) => !TARIFFS[k].trial && !TARIFFS[k].free && TARIFFS[k].price > 0 && !TARIFFS[k].proxy);   // тариф выключен в основном боте (цена 0) → скрыт во всех зеркалах
function mirrorMarkup(m, key) {   // наценка в $ над базой; никогда не отрицательная
    const base = TARIFFS[key].price;
    const row = db.prepare("SELECT * FROM mirror_prices WHERE mirror_id = ? AND tariff = ?").get(m.id, key);
    const mode = row ? row.markup_mode : m.markup_mode, v = Math.max(0, Number(row ? row.markup_value : m.markup_value) || 0);
    if (mode === "abs") return Math.max(0, r2(v - base));
    if (mode === "fixed") return r2(v);
    return r2(base * v / 100);
}
function getPromo(m, code) {
    if (!code) return null;
    const p = db.prepare("SELECT * FROM mirror_promos WHERE mirror_id = ? AND code = ? AND active = 1").get(m.id, String(code).toUpperCase());
    if (!p) return null;
    if (p.expires_at && p.expires_at < Date.now()) return null;
    if (p.max_uses && p.used >= p.max_uses) return null;
    return p;
}
// Единственное место расчёта цены. Вызывается при показе И при создании счёта (цена читается из БД в момент оплаты).
// Инвариант: price >= base. Скидки/промокоды/бонусы вычитаются только из наценки.
function mirrorQuote(m, key, o = {}) {
    const t = TARIFFS[key];
    if (!t || t.trial || t.free || !(t.price > 0)) return { ok: false, err: "Тариф недоступен" };
    const base = r2(t.price), markup = mirrorMarkup(m, key), gross = r2(base + markup);
    let left = markup, saleDisc = 0, promoDisc = 0, bonus = 0;
    if (m.sale_pct > 0 && m.sale_until > Date.now()) { saleDisc = Math.min(left, r2(gross * m.sale_pct / 100)); left = r2(left - saleDisc); }
    if (o.promo) { promoDisc = Math.min(left, o.promo.kind === "pct" ? r2(gross * o.promo.value / 100) : r2(o.promo.value)); left = r2(left - promoDisc); }
    if (o.bonus > 0) { bonus = Math.min(left, r2(o.bonus)); left = r2(left - bonus); }
    const price = r2(base + left);
    if (price < base - 0.0001) return { ok: false, err: "Ошибка расчёта цены" };
    return { ok: true, key, label: t.label, base, markup, gross, saleDisc, promoDisc, bonus, markupNet: left, price };
}
function mirrorRepriceAll() {   // админ поднял базу → абсолютные цены ниже новой базы поднимаются автоматически + уведомление владельцу
    for (const row of db.prepare("SELECT * FROM mirror_prices WHERE markup_mode = 'abs'").all()) {
        const t = TARIFFS[row.tariff];
        if (!t || !(t.price > 0) || row.markup_value >= t.price) continue;
        db.prepare("UPDATE mirror_prices SET markup_value = ? WHERE mirror_id = ? AND tariff = ?").run(t.price, row.mirror_id, row.tariff);
        const m = getMirror(row.mirror_id);
        if (m && m.status !== "deleted") mirrorNotify(m, `⚠️ Базовая цена тарифа «${esc(t.label)}» выросла до ${usd(t.price)}. Ваша цена в зеркале автоматически поднята до ${usd(t.price)} (наценка 0).`, true);
    }
}

// ---- Деньги: проводки ----
function mirrorLog(m, kind, amount, ref, actor, note) {
    const bal = db.prepare("SELECT balance FROM mirrors WHERE id = ?").get(m.id).balance;
    db.prepare("INSERT INTO mirror_balance_log (mirror_id, owner_id, kind, amount, balance_after, ref, actor, note, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(m.id, m.owner_id, kind, r2(amount), r2(bal), ref || null, actor || null, note || null, Date.now());
}
// Вызывается ВНУТРИ транзакции settleInvoice: разнос оплаты клиента зеркала.
// база → platform_ledger (баланс владельца основного бота), наценка → баланс владельца зеркала (минус комиссия платформы и реф-награда).
function mirrorSettleSale(inv) {
    const m = getMirror(inv.mirror_id);
    if (!m) return;
    const amount = r2(inv.amount);
    const base = r2(clamp(Number(inv.base_amount) || 0, 0, amount));
    const markup = r2(amount - base);
    const pct = mirrorCommission(m), comm = r2(markup * pct / 100);
    const buyer = String(inv.user_id), mt = MIRROR_ID_RE.exec(buyer), tg = mt ? mt[2] : buyer;
    let ref = 0, refBy = null;
    const bu = db.prepare("SELECT * FROM mirror_users WHERE mirror_id = ? AND tg_id = ?").get(m.id, tg);
    if (m.ref_on && bu && bu.ref_by && bu.ref_by !== tg) { refBy = bu.ref_by; ref = Math.min(r2(markup * clamp(m.ref_pct, 0, 90) / 100), r2(markup - comm)); }
    const ownerShare = r2(markup - comm - ref), platform = r2(base + comm), now = Date.now();
    const s = db.prepare("INSERT INTO mirror_sales (mirror_id, invoice_id, buyer_id, tariff, amount, base_amount, markup_net, commission_pct, commission, ref_reward, owner_share, platform_share, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(m.id, inv.id, tg, inv.tariff, amount, base, markup, pct, comm, ref, ownerShare, platform, now);
    const sid = s.lastInsertRowid;
    db.prepare("INSERT INTO platform_ledger (mirror_id, sale_id, kind, amount, note, ts) VALUES (?,?,?,?,?,?)").run(m.id, sid, "base", base, `Базовая часть, тариф ${inv.tariff}`, now);
    if (comm > 0) db.prepare("INSERT INTO platform_ledger (mirror_id, sale_id, kind, amount, note, ts) VALUES (?,?,?,?,?,?)").run(m.id, sid, "commission", comm, `Комиссия ${pct}% с наценки`, now);
    db.prepare("UPDATE mirrors SET balance = balance + ?, earned = earned + ?, turnover = turnover + ? WHERE id = ?").run(ownerShare, ownerShare, amount, m.id);
    mirrorLog(m, "sale", ownerShare, `sale:${sid}`, tg, `Покупка ${inv.tariff}: ${usd(amount)} = база ${usd(base)} + наценка ${usd(markup)} − комиссия ${usd(comm)}${ref ? ` − реф ${usd(ref)}` : ""}`);
    db.prepare("UPDATE mirror_users SET purchases = purchases + 1, spent = spent + ?, bonus = MAX(0, bonus - ?) WHERE mirror_id = ? AND tg_id = ?").run(amount, Number(inv.bonus_used) || 0, m.id, tg);
    if (refBy && ref > 0) db.prepare("UPDATE mirror_users SET bonus = bonus + ? WHERE mirror_id = ? AND tg_id = ?").run(ref, m.id, refBy);
    if (inv.promo_code) db.prepare("UPDATE mirror_promos SET used = used + 1 WHERE mirror_id = ? AND code = ?").run(m.id, inv.promo_code);
}
function mirrorAfterSale(inv) {   // вне транзакции: уведомления
    try {
        const m = getMirror(inv.mirror_id); if (!m) return;
        const sale = db.prepare("SELECT * FROM mirror_sales WHERE invoice_id = ?").get(inv.id); if (!sale) return;
        const label = TARIFFS[inv.tariff] ? TARIFFS[inv.tariff].label : inv.tariff;
        if (m.notify) mirrorNotify(m, `💰 <b>Новая покупка</b>\n${esc(label)} · ${usd(sale.amount)}\nВаш заработок: <b>+${usd(sale.owner_share)}</b>\nБаланс: ${usd(getMirror(m.id).balance)}`);
        if (m.after_buy) bot.telegram.sendMessage(inv.user_id, esc(m.after_buy), { parse_mode: "HTML" }).catch(() => {});
        if (sale.ref_reward > 0) {
            const bu = db.prepare("SELECT ref_by FROM mirror_users WHERE mirror_id = ? AND tg_id = ?").get(m.id, sale.buyer_id);
            if (bu && bu.ref_by) bot.telegram.sendMessage(`m${m.id}x${bu.ref_by}`, `🤝 Ваш приглашённый совершил покупку. Бонус <b>${usd(sale.ref_reward)}</b> будет учтён скидкой на следующую покупку.`, { parse_mode: "HTML" }).catch(() => {});
        }
    } catch (e) { console.error("[Mirror] afterSale:", e.message); }
}
// Баланс владельца зеркала → оплата своих покупок в ОСНОВНОМ боте по базовой цене (атомарно)
const mirrorPayFromBalance = db.transaction((uid, tariffKey) => {
    const t = TARIFFS[tariffKey]; if (!t || t.trial || t.free || !(t.price > 0)) return { ok: false, err: "Тариф недоступен" };
    const price = r2(t.price);
    const m = db.prepare("SELECT * FROM mirrors WHERE owner_id = ? AND status <> 'deleted' AND balance >= ? ORDER BY balance DESC LIMIT 1").get(String(uid), price);
    if (!m) return { ok: false, err: "Недостаточно средств на балансе зеркала" };
    db.prepare("UPDATE mirrors SET balance = balance - ? WHERE id = ? AND balance >= ?").run(price, m.id, price);
    mirrorLog(m, "spend", -price, `tariff:${tariffKey}`, String(uid), `Оплата тарифа ${t.label} в основном боте`);
    db.prepare("INSERT INTO platform_ledger (mirror_id, sale_id, kind, amount, note, ts) VALUES (?,?,?,?,?,?)").run(m.id, null, "balance_spend", 0, `Оплата с баланса: ${t.label} ${usd(price)}`, Date.now());
    return { ok: true, until: activateSub(uid, tariffKey), price };
});
const mirrorWithdrawRequest = db.transaction((m, amount, req) => {
    const cur = db.prepare("SELECT balance FROM mirrors WHERE id = ?").get(m.id);
    if (amount < MC.minWd()) return { ok: false, err: `Минимальная сумма вывода — ${usd(MC.minWd())}` };
    if (amount > cur.balance + 1e-9) return { ok: false, err: "Недостаточно средств" };
    db.prepare("UPDATE mirrors SET balance = balance - ? WHERE id = ?").run(amount, m.id);
    const w = db.prepare("INSERT INTO mirror_withdrawals (mirror_id, owner_id, amount, requisites, created_at) VALUES (?,?,?,?,?)").run(m.id, m.owner_id, amount, req, Date.now());
    mirrorLog(m, "withdraw_hold", -amount, `wd:${w.lastInsertRowid}`, m.owner_id, "Заявка на вывод (средства зарезервированы)");
    return { ok: true, id: w.lastInsertRowid };
});
const mirrorWithdrawResolve = db.transaction((id, approve, adminId, note) => {
    const w = db.prepare("SELECT * FROM mirror_withdrawals WHERE id = ?").get(id);
    if (!w || w.status !== "pending") return null;
    db.prepare("UPDATE mirror_withdrawals SET status = ?, processed_at = ?, note = ? WHERE id = ?").run(approve ? "paid" : "rejected", Date.now(), note || null, id);
    const m = getMirror(w.mirror_id);
    if (!approve) { db.prepare("UPDATE mirrors SET balance = balance + ? WHERE id = ?").run(w.amount, w.mirror_id); mirrorLog(m, "withdraw_refund", w.amount, `wd:${id}`, String(adminId), "Заявка отклонена — возврат на баланс"); }
    else mirrorLog(m, "withdraw_paid", 0, `wd:${id}`, String(adminId), `Выплачено ${usd(w.amount)}`);
    return w;
});

// ---- Уведомления ----
function mirrorTelegram(id) { const rt = mirrorRT.get(Number(id)); return rt && rt.up ? rt.bot.telegram : null; }
function mirrorNotify(m, text, viaMainOnly = false) {
    const send = (tg) => tg.sendMessage(m.owner_id, text, { parse_mode: "HTML" });
    const tg = viaMainOnly ? null : mirrorTelegram(m.id);
    (tg ? send(tg).catch(() => send(bot.telegram)) : send(bot.telegram)).catch(() => {});
}

// ---- Запуск экземпляров зеркал (long polling, каждый в своём Telegraf, изолированно) ----
const mirrorRT = new Map();
function stopMirror(id) {
    const rt = mirrorRT.get(Number(id)); if (!rt) return;
    rt.stopping = true; clearTimeout(rt.timer); mirrorRT.delete(Number(id));
    try { rt.bot.stop("mirror"); } catch { /* не был запущен */ }
}
function setMirrorStatus(id, status, err) { db.prepare("UPDATE mirrors SET status = ?, last_error = ? WHERE id = ?").run(status, err || null, Number(id)); }
async function startMirror(id) {
    id = Number(id); stopMirror(id);
    const m = getMirror(id);
    if (!m || m.status !== "active" || !m.token_enc) return false;
    let token;
    try { token = decTok(m.token_enc); } catch { setMirrorStatus(id, "invalid", "токен не расшифрован (MIRROR_KEY изменился?)"); return false; }
    const rt = { id, bot: new Telegraf(token), stopping: false, up: false, fails: 0, timer: null };
    rt.bot.catch((e) => console.error(`[Mirror#${id}] ${e.message}`));
    rt.bot.use(mirrorPipeline(id));
    mirrorRT.set(id, rt);
    runMirror(rt);
    return true;
}
function runMirror(rt) {
    if (rt.stopping) return;
    let p;
    try {
        p = rt.bot.launch({ allowedUpdates: ["message", "callback_query"] }, () => { rt.up = true; rt.fails = 0; console.log(`[Mirror#${rt.id}] запущено`); });
    } catch (e) { return mirrorCrash(rt, e); }
    Promise.resolve(p).then(() => { if (!rt.stopping) mirrorCrash(rt, new Error("polling остановился")); }).catch((e) => { if (!rt.stopping) mirrorCrash(rt, e); });
}
function mirrorCrash(rt, e) {
    rt.up = false;
    const code = e && ((e.response && e.response.error_code) || e.code);
    if (code === 401) {   // токен отозван в BotFather → пауза + уведомление владельцу в основной бот
        const m = getMirror(rt.id);
        setMirrorStatus(rt.id, "invalid", "токен отозван (401)"); stopMirror(rt.id);
        if (m) mirrorNotify(m, `⚠️ Токен вашего зеркала <b>${esc(m.title || "")}</b> стал недействителен (отозван в BotFather). Зеркало поставлено на паузу.\nОткройте «🪞 Моё зеркало» и отправьте новый токен.`, true);
        return;
    }
    rt.fails++;
    const delay = Math.min(300000, 5000 * 2 ** Math.min(rt.fails, 6));
    console.error(`[Mirror#${rt.id}] сбой: ${e && e.message}; перезапуск через ${Math.round(delay / 1000)} с`);
    clearTimeout(rt.timer);
    rt.timer = setTimeout(() => { if (mirrorRT.get(rt.id) === rt && !rt.stopping) startMirror(rt.id).catch((x) => console.error("[Mirror] restart:", x.message)); }, delay);
}
async function startAllMirrors() {
    for (const m of db.prepare("SELECT id FROM mirrors WHERE status = 'active'").all()) {
        startMirror(m.id).catch((e) => console.error(`[Mirror#${m.id}] старт:`, e.message));
        await sleep(300);
    }
}
function stopAllMirrors() { for (const id of [...mirrorRT.keys()]) stopMirror(id); }

// валидация токена через getMe: возвращает {ok, me} / {ok:false, err}
async function mirrorCheckToken(token, exceptId = 0) {
    token = String(token || "").trim();
    if (!/^\d{6,12}:[\w-]{30,50}$/.test(token)) return { ok: false, err: "Это не похоже на токен бота. Формат: 123456789:AA…" };
    let me;
    try { me = await new Telegraf(token).telegram.getMe(); } catch { return { ok: false, err: "Telegram не принял токен. Проверьте, что он актуален (@BotFather → /token)." }; }
    if (!me.is_bot) return { ok: false, err: "Это не бот." };
    if (String(me.id) === String(TG_TOKEN.split(":")[0])) return { ok: false, err: "Это токен основного бота — нужен токен нового бота." };
    const dup = db.prepare("SELECT id FROM mirrors WHERE bot_id = ? AND status <> 'deleted' AND id <> ?").get(String(me.id), Number(exceptId));
    if (dup) return { ok: false, err: "Этот бот уже используется как зеркало." };
    return { ok: true, me };
}

// ---- Лимиты на создание / смену токена / рассылки ----
const mirrorRate = new Map();
function rateOk(key, max, windowMs) {
    const now = Date.now(), arr = (mirrorRate.get(key) || []).filter((t) => now - t < windowMs);
    if (arr.length >= max) { mirrorRate.set(key, arr); return false; }
    arr.push(now); mirrorRate.set(key, arr); return true;
}
function canCreateMirror(uid) {
    uid = String(uid);
    if (MC.banned().includes(uid)) return { ok: false, err: "Вам запрещено создавать зеркала." };
    if (mirrorsOf(uid).length >= MC.userLimit(uid)) return { ok: false, err: `Лимит зеркал на пользователя: ${MC.userLimit(uid)}.` };
    const mode = MC.mode();
    if (mode === "allow" && !MC.allowed().includes(uid) && !isAdmin(uid)) return { ok: false, err: "Создание зеркал доступно только по разрешению администратора." };
    if (mode === "paid" && !isAdmin(uid) && MC.credits(uid) < 1) return { ok: false, need_pay: true, err: `Создание зеркала платное: ${usd(MC.price())}.` };
    return { ok: true };
}
const mirrorGrantPaid = (uid) => { setConf(`mirror_credit:${uid}`, MC.credits(uid) + 1); };

// ==================== ЗЕРКАЛА: ПОЛЯ, БАННЕР, ПОДПИСКИ ====================
const MF = {
    title: { label: "Название", max: 64, req: true },
    welcome: { label: "Приветственный текст", max: 900 },
    description: { label: "Описание", max: 300 },
    support: { label: "Поддержка (@username или ссылка)", max: 120, link: true },
    about: { label: "Текст «О нас»", max: 1500 },
    faq: { label: "FAQ", max: 2500 },
    after_buy: { label: "Текст после покупки", max: 500 },
};
function normLink(v) {
    v = String(v).trim();
    if (/^@?[A-Za-z][\w]{3,31}$/.test(v)) return "https://t.me/" + v.replace(/^@/, "");
    if (/^https?:\/\/[^\s<>"]+$/i.test(v)) return v;
    return null;
}
function setMirrorField(mid, f, raw) {
    const d = MF[f]; if (!d) return { ok: false, err: "Неизвестное поле" };
    let v = String(raw || "").trim();
    if (v === "-" && !d.req) v = "";
    if (d.req && !v) return { ok: false, err: "Поле не может быть пустым." };
    if (v.length > d.max) return { ok: false, err: `Слишком длинно: максимум ${d.max} символов.` };
    const bw = badWord(v); if (bw) return { ok: false, err: "Текст содержит запрещённый контент." };
    if (d.link && v) { v = normLink(v); if (!v) return { ok: false, err: "Нужен @username или ссылка https://…" }; }
    db.prepare(`UPDATE mirrors SET ${f} = ? WHERE id = ?`).run(v || null, Number(mid));
    return { ok: true };
}
const MEDIA_SEND = { photo: "sendPhoto", animation: "sendAnimation", video: "sendVideo" };
function mediaOf(msg) {
    if (msg.photo) return { type: "photo", fid: msg.photo[msg.photo.length - 1].file_id };
    if (msg.animation) return { type: "animation", fid: msg.animation.file_id };
    if (msg.video) return { type: "video", fid: msg.video.file_id };
    return null;
}
async function sendBanner(tg, chatId, m, caption, extra) {   // true — баннер отправлен; false — отправить текстом
    let b; try { b = JSON.parse(m.banner || "null"); } catch { b = null; }
    if (!b || !MEDIA_SEND[b.type]) return false;
    const ex = { caption, parse_mode: "HTML", ...extra };
    const send = (src) => tg[MEDIA_SEND[b.type]](chatId, src, ex);
    if (b.fid) { try { await send(b.fid); return true; } catch (e) { if (!/file|wrong|invalid/i.test(e.message)) return false; } }
    if (b.path && fs.existsSync(b.path)) {
        try {
            const r = await send({ source: b.path });
            const f = r.photo ? r.photo[r.photo.length - 1].file_id : (r.animation || r.video || {}).file_id;
            if (f) { b.fid = f; db.prepare("UPDATE mirrors SET banner = ? WHERE id = ?").run(JSON.stringify(b), m.id); }
            return true;
        } catch { return false; }
    }
    return false;
}
async function downloadMedia(tg, fid, mid, type) {   // file_id принадлежит конкретному боту → сохраняем файл локально, чтобы зеркало могло его отправить
    const link = await tg.getFileLink(fid);
    const res = await fetch(String(link));
    if (!res.ok) throw new Error("download " + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    fs.mkdirSync(MIRROR_DIR, { recursive: true });
    const p = path.join(MIRROR_DIR, `${mid}_${Date.now()}.${type === "photo" ? "jpg" : "mp4"}`);
    fs.writeFileSync(p, buf);
    return p;
}
async function setMirrorBanner(ctx, mid, ownerIsMirror) {   // возвращает {ok, err}
    const md = mediaOf(ctx.message); if (!md) return { ok: false, err: "Пришлите фото, анимацию (GIF) или видео." };
    const m = getMirror(mid); let b = { type: md.type, fid: null, path: null };
    try {
        if (ownerIsMirror) {   // файл уже принадлежит боту-зеркалу: проверяем, что он отправляется
            b.fid = md.fid;
            await ctx.telegram[MEDIA_SEND[md.type]](ctx.chat.id, md.fid, { caption: "✅ Баннер принят — так его увидят клиенты." });
            try { b.path = await downloadMedia(ctx.telegram, md.fid, mid, md.type); } catch { /* путь необязателен */ }
        } else {
            b.path = await downloadMedia(ctx.telegram, md.fid, mid, md.type);   // в основном боте: скачиваем и отдаём зеркалу файлом
        }
    } catch (e) { return { ok: false, err: "Не удалось обработать файл (до 20 МБ). " + e.message }; }
    db.prepare("UPDATE mirrors SET banner = ? WHERE id = ?").run(JSON.stringify(b), Number(mid));
    return { ok: true };
}
// обязательная подписка: сначала основной канал платформы (если включено админом), затем каналы владельца
const chanCache = new Map();
async function mirrorMissingChannels(ctx, m, rid) {
    const out = [];
    if (MC.platSub() && !(await isMember(Number(rid)))) out.push({ title: "Канал платформы", link: REQ_LINK });
    for (const c of db.prepare("SELECT * FROM mirror_channels WHERE mirror_id = ?").all(m.id)) {
        const k = `${c.chat_id}:${rid}`;
        if (Date.now() - (chanCache.get(k) || 0) < 120000) continue;
        try {
            const x = await ctx.telegram.getChatMember(c.chat_id, Number(rid));
            if (["creator", "administrator", "member"].includes(x.status) || (x.status === "restricted" && x.is_member)) chanCache.set(k, Date.now());
            else out.push(c);
        } catch { /* бот не админ канала — проверку пропускаем, владелец увидит подсказку в панели */ }
    }
    return out;
}

// ==================== ЗЕРКАЛА: ЭКРАНЫ КЛИЕНТА ====================
const TT = {
    ru: { sub: "Тарифы", warm: "Прогрев", prof: "Профиль", vip: "VIP", prox: "Прокси", supp: "Поддержка", about: "О нас", faq: "FAQ", ref: "Рефералы", panel: "Панель владельца", back: "В главное меню", promo: "Промокод", chk: "Проверить подписку", pay: "Оплатить", checkp: "Проверить оплату", sign: "Работает на Miracle" },
    en: { sub: "Plans", warm: "Warm-up", prof: "Profile", vip: "VIP", prox: "Proxy", supp: "Support", about: "About", faq: "FAQ", ref: "Referrals", panel: "Owner panel", back: "Main menu", promo: "Promo code", chk: "Check subscription", pay: "Pay", checkp: "Check payment", sign: "Powered by Miracle" },
};
const tt = (m) => TT[m.lang] || TT.ru;
const hid = (m) => { try { return JSON.parse(m.menu_hide || "[]"); } catch { return []; } };
const sign = (m) => (MC.sign() ? `\n\n<i>${tt(m).sign}</i>` : "");
function mirrorMenu(m, rid) {
    const T = tt(m), h = hid(m), e = m.emoji || "🔹", rows = [];
    const add = (key, label, data) => { if (!h.includes(key)) return Markup.button.callback(`${e} ${label}`, data); return null; };
    const pair = (...bs) => { const r = bs.filter(Boolean); if (r.length) rows.push(r); };
    rows.push([Markup.button.callback(`💎 ${T.sub}`, "mb_sub")]);
    pair(add("warmup", T.warm, "menu_warmup"), add("profile", T.prof, "menu_profile"));
    pair(add("vip", T.vip, "menu_vip"), add("proxy", T.prox, "menu_proxy"));
    const sup = !h.includes("support") && m.support ? Markup.button.url(`${e} ${T.supp}`, m.support) : null;
    pair(sup, add("about", T.about, "mb_about"));
    pair(add("faq", T.faq, "mb_faq"), m.ref_on ? Markup.button.callback(`🤝 ${T.ref}`, "mb_ref") : null);
    if (String(rid) === String(m.owner_id)) rows.push([Markup.button.callback(`🛠 ${T.panel}`, "mo:home")]);
    return Markup.inlineKeyboard(rows);
}
const mirrorMenuText = (m) => `<b>${esc(m.title || "")}</b>\n${m.description ? esc(m.description) + "\n" : ""}\n${esc(m.welcome || (m.lang === "en" ? "Welcome!" : "Добро пожаловать!"))}${sign(m)}`;
async function mirrorShowMenu(ctx, m, rid, edit) {
    const text = mirrorMenuText(m), kb = mirrorMenu(m, rid);
    if (edit) return safeEdit(ctx, text, kb);
    if (text.length <= 1000 && await sendBanner(ctx.telegram, ctx.chat.id, m, text, kb)) return;
    return ctx.reply(text, { parse_mode: "HTML", ...kb });
}
const custSess = new Map();   // `${mid}:${rid}` -> { step, promo }
const csGet = (m, rid) => { const k = `${m.id}:${rid}`; if (!custSess.has(k)) custSess.set(k, {}); return custSess.get(k); };
function mirrorBonus(m, rid) { const u = db.prepare("SELECT bonus FROM mirror_users WHERE mirror_id = ? AND tg_id = ?").get(m.id, String(rid)); return u ? u.bonus : 0; }
function mirrorTariffScreen(m, rid) {
    const cs = csGet(m, rid), promo = cs.promo ? getPromo(m, cs.promo) : null, bonus = mirrorBonus(m, rid);
    const rows = [], lines = [];
    for (const k of mirrorTariffKeys()) {
        const q = mirrorQuote(m, k, { promo, bonus }); if (!q.ok) continue;
        const t = TARIFFS[k], old = q.price < q.gross - 0.001 ? ` <s>${usd(q.gross)}</s>` : "";
        lines.push(`${esc(t.label)} — <b>${usd(q.price)}</b>${old}${t.vip || t.proxy ? "" : ` · до ${t.maxAccounts} акк.`}`);
        rows.push([Markup.button.callback(`${t.label} — ${usd(q.price)}`, `tariff_${k}`)]);
    }
    const sale = m.sale_pct > 0 && m.sale_until > Date.now() ? `\n🔥 Акция −${m.sale_pct}% до ${dt(m.sale_until)}` : "";
    const extra = (promo ? `\n🎟 Промокод <b>${esc(promo.code)}</b> применён` : "") + (bonus > 0 ? `\n🎁 Бонусный баланс: ${usd(bonus)} (спишется скидкой)` : "");
    rows.push([Markup.button.callback(`🎟 ${tt(m).promo}`, "mb_promo")], [Markup.button.callback(`🔙 ${tt(m).back}`, "back_to_main")]);
    return { text: `<b>${tt(m).sub}</b>\n\n${lines.join("\n") || "Тарифы временно недоступны"}${sale}${extra}${sign(m)}`, kb: Markup.inlineKeyboard(rows) };
}
function mirrorPayKb(m, key) {
    const rows = [Object.entries(PROVIDERS).filter(([, p]) => p.enabled()).map(([k, p]) => Markup.button.callback(p.title, `pay_${k}_${key}`))].filter((r) => r.length);
    rows.push([Markup.button.callback("🔙 " + tt(m).sub, "mb_sub")]);
    return Markup.inlineKeyboard(rows);
}
// счёт: цена пересчитывается из БД именно сейчас; база и наценка фиксируются в счёте
async function mirrorCreateInvoice(ctx, m, rid, provider, key) {
    const cs = csGet(m, rid), promo = cs.promo ? getPromo(m, cs.promo) : null;
    const q = mirrorQuote(m, key, { promo, bonus: mirrorBonus(m, rid) });
    const p = PROVIDERS[provider];
    if (!q.ok || !p || !p.enabled()) return ctx.answerCbQuery(q.err || "Недоступно", { show_alert: true });
    const ekey = `m${m.id}x${rid}`;
    if (TARIFFS[key].vip && (!subActive(ekey) || ["trial", "free"].includes(getUser(ekey).tariff))) return ctx.answerCbQuery("VIP покупается поверх платной подписки", { show_alert: true });
    await ctx.answerCbQuery("Создаю счёт...");
    try {
        const { extId, url } = await p.create(q.price, `${m.title || "Miracle"}: ${q.label}`, `${ekey}:${key}`);
        const r = db.prepare("INSERT INTO invoices (user_id, provider, ext_id, tariff, amount, url, created_at, mirror_id, base_amount, markup_amount, bonus_used, promo_code) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
            .run(ekey, provider, extId, key, q.price, url, Date.now(), m.id, q.base, q.markupNet, q.bonus, promo ? promo.code : null);
        await safeEdit(ctx, `<b>Счёт создан</b>\n\nСпособ: ${p.title}\nТариф: <b>${esc(q.label)}</b>\nСумма: <b>${usd(q.price)}</b>\nСрок счёта: ${INVOICE_TTL_MIN} мин.\n\n${bq("Подписка активируется автоматически после оплаты.")}${sign(m)}`,
            Markup.inlineKeyboard([[Markup.button.url("💸 " + tt(m).pay, url)], [Markup.button.callback("🔄 " + tt(m).checkp, `check_${r.lastInsertRowid}`)], [Markup.button.callback("❌", "mb_sub")]]));
    } catch (e) { console.error("[Mirror] invoice:", e.message); await safeEdit(ctx, "❌ Не удалось создать счёт. Попробуйте позже или другой способ.", mirrorPayKb(m, key)); }
}
async function mirrorCheckInvoice(ctx, m, rid, id) {
    const inv = db.prepare("SELECT * FROM invoices WHERE id = ? AND user_id = ? AND mirror_id = ?").get(Number(id), `m${m.id}x${rid}`, m.id);
    if (!inv) return ctx.answerCbQuery("Счёт не найден", { show_alert: true });
    if (inv.status === "paid") return ctx.answerCbQuery("Этот счёт уже оплачен ✅", { show_alert: true });
    try {
        const r = await checkInvoice(inv);
        if (r.state === "paid") { await safeEdit(ctx, payDone(inv.tariff, r.until) + sign(m), Markup.inlineKeyboard([[Markup.button.callback(`🔙 ${tt(m).back}`, "back_to_main")]])); return ctx.answerCbQuery("Готово!"); }
        if (r.state === "expired") { const s = mirrorTariffScreen(m, rid); await safeEdit(ctx, "⌛ Счёт истёк. Создайте новый.\n\n" + s.text, s.kb); return ctx.answerCbQuery(); }
        return ctx.answerCbQuery("Оплата пока не найдена. Попробуйте через минуту.", { show_alert: true });
    } catch (e) { return ctx.answerCbQuery("Ошибка проверки, попробуйте позже", { show_alert: true }); }
}

// ==================== ЗЕРКАЛА: КОНВЕЙЕР ОБРАБОТКИ ОБНОВЛЕНИЙ ====================
function touchMirrorUser(m, from, payload) {
    const tg = String(from.id), now = Date.now();
    let u = db.prepare("SELECT * FROM mirror_users WHERE mirror_id = ? AND tg_id = ?").get(m.id, tg);
    if (!u) {
        let ref = null; const mm = /^mr_(\d{4,15})$/.exec(payload || "");
        if (mm && mm[1] !== tg && db.prepare("SELECT 1 FROM mirror_users WHERE mirror_id = ? AND tg_id = ?").get(m.id, mm[1])) ref = mm[1];
        db.prepare("INSERT INTO mirror_users (mirror_id, tg_id, username, name, joined_at, last_seen, ref_by) VALUES (?,?,?,?,?,?,?)").run(m.id, tg, from.username || null, [from.first_name, from.last_name].filter(Boolean).join(" ").slice(0, 80), now, now, ref);
        u = db.prepare("SELECT * FROM mirror_users WHERE mirror_id = ? AND tg_id = ?").get(m.id, tg);
    } else db.prepare("UPDATE mirror_users SET last_seen = ?, username = ?, blocked = 0 WHERE id = ?").run(now, from.username || null, u.id);
    return u;
}
function mirrorPipeline(mid) {
    let engine = null;
    return async (ctx) => {
        try {
            if (!engine) engine = bot.middleware();   // все обработчики движка уже зарегистрированы к моменту первого апдейта
            await mirrorHandle(ctx, mid, engine);
        } catch (e) {   // падение обработки не влияет ни на основной бот, ни на другие зеркала
            console.error(`[Mirror#${mid}] ${e.stack || e.message}`);
            if (ctx.callbackQuery) ctx.answerCbQuery("Ошибка, попробуйте ещё раз").catch(() => {});
        }
    };
}
const BLOCKED_FOR_MIRROR = /^(menu_trial|trial_go|menu_free|adm.*|px_own|px_reg_.*|px_setreg_.*)$/;
async function mirrorHandle(ctx, mid, engine) {
    const m = getMirror(mid);
    if (!m || m.status === "deleted" || !ctx.from || !ctx.chat || ctx.chat.type !== "private") return;
    if (!ctx.message && !ctx.callbackQuery) return;
    const rid = String(ctx.from.id), isOwner = rid === String(m.owner_id) && !MC.banned().includes(rid);
    ctx.mirror = m;
    const text = ctx.message && ctx.message.text, data = ctx.callbackQuery && ctx.callbackQuery.data;
    const payload = text ? ((/^\/start(?:@\w+)?\s+(\S+)/.exec(text) || [])[1]) : null;
    const cu = touchMirrorUser(m, ctx.from, payload);
    const ok = () => ctx.callbackQuery && ctx.answerCbQuery().catch(() => {});
    if (m.status !== "active") {   // пауза / заморозка / невалидный токен: клиентам — заглушка, владельцу — панель
        if (!isOwner) { if (ctx.callbackQuery) return ctx.answerCbQuery("Бот временно недоступен", { show_alert: true }).catch(() => {}); return ctx.reply("⏸ Бот временно недоступен.").catch(() => {}); }
    }
    if (cu.banned && !isOwner) { if (ctx.callbackQuery) return ok(); return ctx.reply("⛔ Доступ ограничен.").catch(() => {}); }
    // ---- панель владельца (проверка owner_id в каждом входе) ----
    if (isOwner) {
        if (data && data.startsWith("mo:")) return ownerCallback(ctx, m, rid, data.slice(3));
        const os = ownerState.get(`${m.id}:${rid}`);
        if (ctx.message && os && !(text && /^\/start/.test(text))) return ownerInput(ctx, m, rid, os);
        if (text && /^\/(panel|owner)\b/.test(text)) return ownerHome(ctx, m, false);
    } else if (data && data.startsWith("mo:")) return ctx.answerCbQuery("Только для владельца", { show_alert: true }).catch(() => {});
    if (m.status !== "active") { if (text && /^\/start/.test(text)) return ownerHome(ctx, m, false); return; }
    // ---- обязательная подписка ----
    if (!isOwner) {
        if (data === "mb_chk") { for (const k of chanCache.keys()) if (k.endsWith(":" + rid)) chanCache.delete(k); memberCache.delete(Number(rid)); }
        const miss = await mirrorMissingChannels(ctx, m, rid);
        if (miss.length) {
            await ok();
            const rows = miss.map((c) => [Markup.button.url("📣 " + (c.title || "Канал"), c.link)]);
            rows.push([Markup.button.callback("✅ " + tt(m).chk, "mb_chk")]);
            return ctx.reply(`<b>Для работы с ботом подпишитесь на каналы</b>\n\nПосле подписки нажмите «${tt(m).chk}».`, { parse_mode: "HTML", ...Markup.inlineKeyboard(rows) }).catch(() => {});
        }
        if (data === "mb_chk") { await ok(); await ctx.deleteMessage().catch(() => {}); return mirrorShowMenu(ctx, m, rid, false); }
    }
    const cs = csGet(m, rid);
    // ---- команды и ввод клиента ----
    if (text) {
        if (/^\/start/.test(text)) { cs.step = null; await mirrorShowMenu(ctx, m, rid, false); return; }
        if (/^\/menu\b/.test(text)) { cs.step = null; return mirrorShowMenu(ctx, m, rid, false); }
        if (cs.step === "promo") {
            cs.step = null; const code = text.trim().toUpperCase().slice(0, 32), p = getPromo(m, code);
            if (!p) { await ctx.reply("⚠️ Промокод не найден или недействителен."); }
            else { cs.promo = p.code; await ctx.reply(`✅ Промокод ${esc(p.code)} применён.`, { parse_mode: "HTML" }); }
            const s = mirrorTariffScreen(m, rid); return ctx.reply(s.text, { parse_mode: "HTML", ...s.kb });
        }
        if (cs.step === "report") {
            cs.step = null; db.prepare("INSERT INTO mirror_reports (mirror_id, reporter, reason, ts) VALUES (?,?,?,?)").run(m.id, rid, text.slice(0, 500), Date.now());
            db.prepare("UPDATE mirrors SET reports = reports + 1 WHERE id = ?").run(m.id);
            for (const a of [...new Set([...ENV_ADMINS, ...dbAdmins()])]) bot.telegram.sendMessage(a, `🚩 Жалоба на зеркало #${m.id} (@${esc(m.username || "")}):\n${esc(text.slice(0, 300))}`, { parse_mode: "HTML" }).catch(() => {});
            return ctx.reply("Спасибо, жалоба отправлена администрации.");
        }
    }
    // ---- кнопки клиента ----
    if (data) {
        const back = Markup.inlineKeyboard([[Markup.button.callback(`🔙 ${tt(m).back}`, "back_to_main")]]);
        if (data === "back_to_main") { cs.step = null; await ok(); return mirrorShowMenu(ctx, m, rid, true).catch(() => mirrorShowMenu(ctx, m, rid, false)); }
        if (data === "menu_sub" || data === "mb_sub") { await ok(); const s = mirrorTariffScreen(m, rid); return safeEdit(ctx, s.text, s.kb); }
        if (data === "mb_promo") { cs.step = "promo"; await ok(); return ctx.reply("Введите промокод:"); }
        if (data === "mb_about") { await ok(); return safeEdit(ctx, `<b>${tt(m).about}</b>\n\n${esc(m.about || "—")}${m.support ? `\n\n${tt(m).supp}: ${esc(m.support)}` : ""}${sign(m)}`, Markup.inlineKeyboard([[Markup.button.callback("🚩 Пожаловаться", "mb_report")], [Markup.button.callback(`🔙 ${tt(m).back}`, "back_to_main")]])); }
        if (data === "mb_report") { cs.step = "report"; await ok(); return ctx.reply("Опишите проблему одним сообщением:"); }
        if (data === "mb_faq") { await ok(); return safeEdit(ctx, `<b>FAQ</b>\n\n${esc(m.faq || "—")}${sign(m)}`, back); }
        if (data === "mb_ref") {
            await ok();
            const n = db.prepare("SELECT COUNT(*) c FROM mirror_users WHERE mirror_id = ? AND ref_by = ?").get(m.id, rid).c;
            return safeEdit(ctx, `<b>${tt(m).ref}</b>\n\nПриглашайте друзей и получайте <b>${m.ref_pct}%</b> с их покупок бонусом (скидка на ваши покупки).\n\nВаша ссылка:\nhttps://t.me/${esc(m.username)}?start=mr_${rid}\n\nПриглашено: ${n}\nБонусный баланс: <b>${usd(mirrorBonus(m, rid))}</b>${sign(m)}`, back);
        }
        if (data === "menu_vip") {
            await ok(); const k = "vip", q = TARIFFS[k] && mirrorQuote(m, k, { bonus: mirrorBonus(m, rid) }), key = `m${m.id}x${rid}`;
            const on = vipActive(key), base = subActive(key) && !["trial", "free"].includes(getUser(key).tariff);
            return safeEdit(ctx, `<b>VIP</b>\nПремиум-прогрев поверх подписки\n\nСтатус: ${on ? `активен до <b>${fmtDate(getUser(key).vip_until)}</b>` : "не активен"}${q && q.ok ? `\nСтоимость: <b>${usd(q.price)}</b>` : ""}${sign(m)}`,
                Markup.inlineKeyboard([...(base && q && q.ok ? [[Markup.button.callback(`👑 ${on ? "Продлить" : "Купить"} — ${usd(q.price)}`, "tariff_vip")]] : []), [Markup.button.callback(`🔙 ${tt(m).back}`, "back_to_main")]]));
        }
        let mm;
        if ((mm = /^tariff_(\w+)$/.exec(data))) {
            if (TARIFFS[mm[1]] && TARIFFS[mm[1]].proxy) return ctx.answerCbQuery("Пул прокси уже включён во все тарифы", { show_alert: true }).catch(() => {});
            const key = mm[1], promo = cs.promo ? getPromo(m, cs.promo) : null, q = mirrorQuote(m, key, { promo, bonus: mirrorBonus(m, rid) });
            if (!q.ok) return ctx.answerCbQuery(q.err, { show_alert: true }).catch(() => {});
            const ek = `m${m.id}x${rid}`;
            if (TARIFFS[key].vip && (!subActive(ek) || ["trial", "free"].includes(getUser(ek).tariff))) return ctx.answerCbQuery("VIP покупается поверх платной подписки", { show_alert: true }).catch(() => {});
            if (!Object.values(PROVIDERS).some((p) => p.enabled())) return ctx.answerCbQuery("Оплата временно недоступна", { show_alert: true }).catch(() => {});
            await ok();
            return safeEdit(ctx, `<b>Оплата</b>\n\nТариф: <b>${esc(q.label)}</b>\nСумма: <b>${usd(q.price)}</b>${q.price < q.gross - 0.001 ? ` <s>${usd(q.gross)}</s>` : ""}\n\nВыберите способ оплаты.${sign(m)}`, mirrorPayKb(m, key));
        }
        if ((mm = /^pay_(cryptobot|xrocket)_(\w+)$/.exec(data))) return mirrorCreateInvoice(ctx, m, rid, mm[1], mm[2]);
        if ((mm = /^check_(\d+)$/.exec(data))) return mirrorCheckInvoice(ctx, m, rid, mm[1]);
        if (BLOCKED_FOR_MIRROR.test(data)) return ctx.answerCbQuery("Недоступно в этом боте", { show_alert: true }).catch(() => {});
    }
    // ---- всё остальное (аккаунты, прогрев, профиль, прокси-меню…) — общий движок под отдельной учётной записью клиента зеркала ----
    const key = `m${m.id}x${rid}`, src = ctx.callbackQuery || ctx.message;
    src.from = { ...src.from, id: key };
    getUser(key);
    if (ctx.message && ctx.message.text && /^\/(admin)\b/.test(ctx.message.text)) return;
    return engine(ctx, async () => {});
}

// ==================== ЗЕРКАЛА: ПАНЕЛЬ ВЛАДЕЛЬЦА (внутри бота-зеркала) ====================
const ownerState = new Map();   // `${mid}:${rid}` -> { step, ... }
const ob = (t, d) => Markup.button.callback(t, d);
const obk = (rows) => Markup.inlineKeyboard(rows);
const OBACK = [ob("🔙 Панель", "mo:home")];
const sc = (m, rid, s) => ownerState.set(`${m.id}:${rid}`, s);
const stAsk = async (ctx, m, rid, state, prompt) => { sc(m, rid, state); await ctx.reply(prompt, { parse_mode: "HTML", ...obk([[ob("✖️ Отмена", "mo:cancel")]]) }); };

function mirrorStats(m) {
    const q = (sql, ...a) => db.prepare(sql).get(m.id, ...a), now = Date.now(), day = now - 86400000, week = now - 7 * 86400000;
    const total = q("SELECT COUNT(*) c FROM mirror_users WHERE mirror_id = ?").c;
    const buyers = q("SELECT COUNT(*) c FROM mirror_users WHERE mirror_id = ? AND purchases > 0").c;
    const s = q("SELECT COUNT(*) c, COALESCE(SUM(amount),0) a, COALESCE(SUM(owner_share),0) o, COALESCE(SUM(base_amount),0) b FROM mirror_sales WHERE mirror_id = ?");
    const top = db.prepare("SELECT tariff, COUNT(*) c FROM mirror_sales WHERE mirror_id = ? GROUP BY tariff ORDER BY c DESC LIMIT 3").all(m.id);
    const days = [];
    for (let i = 6; i >= 0; i--) {
        const from = new Date(new Date().toLocaleString("en-US", { timeZone: TZ })); from.setHours(0, 0, 0, 0); from.setDate(from.getDate() - i);
        const a = from.getTime() - (new Date().getTime() - new Date(new Date().toLocaleString("en-US", { timeZone: TZ })).getTime()), b = a + 86400000;
        days.push({ d: from.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" }), v: db.prepare("SELECT COALESCE(SUM(amount),0) s FROM mirror_sales WHERE mirror_id = ? AND created_at >= ? AND created_at < ?").get(m.id, a, b).s });
    }
    return { total, buyers, newDay: q("SELECT COUNT(*) c FROM mirror_users WHERE mirror_id = ? AND joined_at > ?", day).c, newWeek: q("SELECT COUNT(*) c FROM mirror_users WHERE mirror_id = ? AND joined_at > ?", week).c, sales: s.c, turnover: s.a, earned: s.o, base: s.b, conv: total ? Math.round(buyers * 100 / total) : 0, top, days };
}
function statsText(m) {
    const s = mirrorStats(m), mx = Math.max(1, ...s.days.map((d) => d.v));
    const chart = s.days.map((d) => `${d.d} ${"▇".repeat(Math.round(d.v / mx * 10)) || "·"} ${usd(d.v)}`).join("\n");
    return `📊 <b>Статистика</b>\n\nКлиенты: <b>${s.total}</b> (сегодня +${s.newDay}, за неделю +${s.newWeek})\nПокупки: <b>${s.sales}</b> · конверсия ${s.conv}%\nОборот: <b>${usd(s.turnover)}</b>\nВаш заработок: <b>${usd(s.earned)}</b>\n\nТоп тарифов: ${s.top.map((t) => `${esc((TARIFFS[t.tariff] || {}).label || t.tariff)} ×${t.c}`).join(", ") || "—"}\n\n<pre>${chart}</pre>`;
}
function ownerHome(ctx, m, edit) {
    const lv = levelOf(m), p = { text: `🛠 <b>Панель владельца</b>\n@${esc(m.username || "")} · ${m.status === "active" ? "🟢 работает" : "⏸ " + m.status}\n\nБаланс: <b>${usd(m.balance)}</b> · заработано ${usd(m.earned)}\nУровень партнёра: <b>${lv.name}</b> · комиссия платформы ${mirrorCommission(m)}%`,
        kb: obk([[ob("📊 Статистика", "mo:stats"), ob("🎨 Брендинг", "mo:brand")], [ob("💰 Тарифы и наценка", "mo:price"), ob("📣 Рассылка", "mo:bc")], [ob("🔒 Обяз. подписка", "mo:sub"), ob("👥 Клиенты", "mo:cl:0")], [ob("🤝 Рефералы", "mo:ref"), ob("🧾 Финансы", "mo:fin")], [ob("⚙️ Настройки", "mo:set"), ob("🔗 Поделиться", "mo:share")], [ob("🏆 Рейтинг", "mo:lb"), ob("🔙 Меню бота", "back_to_main")]]) };
    return edit ? safeEdit(ctx, p.text, p.kb) : ctx.reply(p.text, { parse_mode: "HTML", ...p.kb });
}
async function ownerCallback(ctx, m, rid, d) {
    const ans = (t, alert) => ctx.answerCbQuery(t, alert ? { show_alert: true } : undefined).catch(() => {});
    const E = (text, kb) => safeEdit(ctx, text, kb);
    const key = `${m.id}:${rid}`;
    if (d === "cancel") { ownerState.delete(key); await ans(); return ownerHome(ctx, m, false); }
    if (d !== "home") ownerState.delete(key);
    let x;
    if (d === "home") { await ans(); return ownerHome(ctx, m, true); }
    if (d === "stats") { await ans(); return E(statsText(m), obk([OBACK])); }
    // ---- брендинг ----
    if (d === "brand") {
        await ans(); const h = hid(m);
        return E(`🎨 <b>Брендинг</b>\n\nНазвание: ${esc(m.title || "—")}\nЯзык: ${m.lang} · акцент: ${m.emoji}\nБаннер: ${m.banner ? "есть" : "нет"}`, obk([
            [ob("✏️ Название", "mo:f:title"), ob("👋 Приветствие", "mo:f:welcome")], [ob("📝 Описание", "mo:f:description"), ob("🖼 Баннер", "mo:banner")],
            [ob("💬 Поддержка", "mo:f:support"), ob("ℹ️ О нас", "mo:f:about")], [ob("❓ FAQ", "mo:f:faq"), ob("🧾 Текст после покупки", "mo:f:after_buy")],
            [ob("🔘 Кнопки меню", "mo:menu"), ob("🌐 Язык: " + m.lang.toUpperCase(), "mo:lang")], [...["🔹", "🟢", "🟣", "🟠", "🔴"].map((e) => ob(e, "mo:emo:" + e))], OBACK]));
    }
    if ((x = /^f:(\w+)$/.exec(d)) && MF[x[1]]) { await ans(); return stAsk(ctx, m, rid, { step: "field", f: x[1] }, `${MF[x[1]].label} (до ${MF[x[1]].max} симв.). Отправьте текст${MF[x[1]].req ? "" : " или «-» чтобы очистить"}:`); }
    if (d === "banner") { await ans(); return stAsk(ctx, m, rid, { step: "banner" }, "Пришлите баннер: фото, GIF или видео (или «-» чтобы убрать)."); }
    if (d === "lang") { db.prepare("UPDATE mirrors SET lang = ? WHERE id = ?").run(m.lang === "ru" ? "en" : "ru", m.id); await ans("Готово"); return ownerCallback(ctx, getMirror(m.id), rid, "brand"); }
    if ((x = /^emo:(.+)$/.exec(d))) { if (["🔹", "🟢", "🟣", "🟠", "🔴"].includes(x[1])) db.prepare("UPDATE mirrors SET emoji = ? WHERE id = ?").run(x[1], m.id); await ans("Готово"); return ownerCallback(ctx, getMirror(m.id), rid, "brand"); }
    if (d === "menu" || (x = /^mt:(\w+)$/.exec(d))) {
        let h = hid(m); if (x) { h = h.includes(x[1]) ? h.filter((k) => k !== x[1]) : [...h, x[1]]; db.prepare("UPDATE mirrors SET menu_hide = ? WHERE id = ?").run(JSON.stringify(h), m.id); }
        await ans(); const names = { warmup: "Прогрев", profile: "Профиль", vip: "VIP", proxy: "Прокси", support: "Поддержка", about: "О нас", faq: "FAQ" };
        return E("🔘 <b>Кнопки меню</b> (нажмите, чтобы скрыть/показать)", obk([...Object.entries(names).map(([k, n]) => [ob(`${h.includes(k) ? "🚫" : "✅"} ${n}`, "mo:mt:" + k)]), [ob("🔙 Брендинг", "mo:brand")]]));
    }
    // ---- цены ----
    if (d === "price") {
        await ans(); const rows = [], lines = [];
        for (const k of mirrorTariffKeys()) { const q = mirrorQuote(m, k); lines.push(`${esc(TARIFFS[k].label)}: база ${usd(q.base)} + наценка ${usd(q.markup)} = <b>${usd(q.gross)}</b>`); rows.push([ob(`✏️ ${TARIFFS[k].label}`, "mo:pt:" + k)]); }
        return E(`💰 <b>Тарифы и наценка</b>\n\nОбщая наценка: <b>${m.markup_mode === "pct" ? m.markup_value + "%" : usd(m.markup_value)}</b>\n\n${lines.join("\n")}\n\n${bq("Цена не может быть ниже базовой. Скидки, акции и промокоды работают только за счёт вашей наценки.")}`,
            obk([[ob("📈 Общая наценка", "mo:gm"), ob("♻️ Сбросить индивидуальные", "mo:greset")], [ob("🔥 Акция", "mo:sale"), ob("🎟 Промокоды", "mo:promo")], ...rows, OBACK]));
    }
    if (d === "gm") { await ans(); return stAsk(ctx, m, rid, { step: "gm" }, "Общая наценка: «20%» — процент от базы, «+1.5» — фиксированная сумма в $ на каждый тариф."); }
    if (d === "greset") { db.prepare("DELETE FROM mirror_prices WHERE mirror_id = ?").run(m.id); await ans("Индивидуальные цены сброшены"); return ownerCallback(ctx, m, rid, "price"); }
    if ((x = /^pt:(\w+)$/.exec(d)) && TARIFFS[x[1]]) { await ans(); const q = mirrorQuote(m, x[1]); return stAsk(ctx, m, rid, { step: "pt", k: x[1] }, `Тариф «${esc(TARIFFS[x[1]].label)}». Базовая цена: <b>${usd(q.base)}</b> (минимум).\nСейчас: <b>${usd(q.gross)}</b>.\n\nОтправьте: цену в $ (например <code>${r2(q.base + 1)}</code>), «+1.5» (наценка $), «20%» (наценка %) или «сброс».`); }
    if (d === "sale") { await ans(); return stAsk(ctx, m, rid, { step: "sale" }, "Акция: «процент часы», например <code>15 48</code> — скидка 15% на 48 часов. «0» — выключить.\nСкидка берётся только из вашей наценки: цена не упадёт ниже базовой."); }
    if (d === "promo") {
        await ans(); const ps = db.prepare("SELECT * FROM mirror_promos WHERE mirror_id = ? ORDER BY id DESC LIMIT 10").all(m.id);
        return E(`🎟 <b>Промокоды</b>\n\n${ps.map((p) => `<code>${esc(p.code)}</code> −${p.kind === "pct" ? p.value + "%" : usd(p.value)} · ${p.used}/${p.max_uses || "∞"}${p.expires_at ? " · до " + dt(p.expires_at) : ""}`).join("\n") || "Пока нет"}`,
            obk([[ob("➕ Создать", "mo:pn")], ...ps.map((p) => [ob("🗑 " + p.code, "mo:pd:" + p.id)]), [ob("🔙 Цены", "mo:price")]]));
    }
    if (d === "pn") { await ans(); return stAsk(ctx, m, rid, { step: "pn" }, "Промокод: <code>КОД значение лимит дни</code>\nПримеры: <code>SALE10 10% 50 7</code> (10%, 50 использований, 7 дней), <code>GIFT 0.5 0 0</code> (0.5$, без лимита и срока).\nПромокод работает только за счёт вашей наценки."); }
    if ((x = /^pd:(\d+)$/.exec(d))) { db.prepare("DELETE FROM mirror_promos WHERE id = ? AND mirror_id = ?").run(Number(x[1]), m.id); await ans("Удалён"); return ownerCallback(ctx, m, rid, "promo"); }
    // ---- рассылка ----
    if (d === "bc") {
        await ans(); const list = db.prepare("SELECT * FROM mirror_broadcasts WHERE mirror_id = ? ORDER BY id DESC LIMIT 6").all(m.id);
        const used = db.prepare("SELECT COUNT(*) c FROM mirror_broadcasts WHERE mirror_id = ? AND created_at > ? AND status <> 'cancelled'").get(m.id, Date.now() - 86400000).c;
        return E(`📣 <b>Рассылка</b> (только по клиентам вашего зеркала)\nСегодня: ${used}/${MC.bcDay()}\n\n${list.map((b) => `#${b.id} ${bcStatus(b)}`).join("\n") || "Рассылок ещё не было"}`,
            obk([[ob("➕ Новая рассылка", "mo:bn")], ...list.filter((b) => ["scheduled", "running"].includes(b.status)).map((b) => [ob(`🛑 Отменить #${b.id}`, "mo:bx:" + b.id)]), OBACK]));
    }
    if (d === "bn") {
        await ans();
        if (db.prepare("SELECT COUNT(*) c FROM mirror_broadcasts WHERE mirror_id = ? AND created_at > ? AND status <> 'cancelled'").get(m.id, Date.now() - 86400000).c >= MC.bcDay()) return ctx.reply(`⚠️ Лимит рассылок в сутки: ${MC.bcDay()}.`);
        return stAsk(ctx, m, rid, { step: "bc_text", draft: { segment: "all" } }, "Текст рассылки (HTML-теги не поддерживаются, обычный текст):");
    }
    if ((x = /^bx:(\d+)$/.exec(d))) { db.prepare("UPDATE mirror_broadcasts SET status = 'cancelled' WHERE id = ? AND mirror_id = ? AND status IN ('scheduled','running')").run(Number(x[1]), m.id); await ans("Отменена"); return ownerCallback(ctx, m, rid, "bc"); }
    if ((x = /^bs:(.+)$/.exec(d))) { const st = ownerState.get(key) || null; await ans(); const dr = ownerDraft.get(key); if (!dr) return; dr.segment = x[1]; if (x[1] === "new") return stAsk(ctx, m, rid, { step: "bc_newdays" }, "За сколько последних дней считать клиента новым? (число):"); return bcCard(ctx, m, rid); }
    if (d === "bprev" || d === "btest") { await ans(); const dr = ownerDraft.get(key); if (!dr) return; await bcSend(ctx.telegram, rid, dr).catch((e) => ctx.reply("⚠️ Не отправилось: " + esc(e.message), { parse_mode: "HTML" })); return; }
    if (d === "bnow" || d === "bsched") {
        const dr = ownerDraft.get(key); if (!dr) return ans("Черновик потерян", true);
        if (d === "bsched") { await ans(); return stAsk(ctx, m, rid, { step: "bc_when" }, "Когда отправить? «через 30» (минут) или «ЧЧ:ММ» (по времени бота, ближайшее)."); }
        await ans("Запускаю"); return bcCreate(ctx, m, rid, dr, Date.now());
    }
    // ---- обязательная подписка ----
    if (d === "sub") {
        await ans(); const cs = db.prepare("SELECT * FROM mirror_channels WHERE mirror_id = ?").all(m.id);
        return E(`🔒 <b>Обязательная подписка</b>\n\nКаналов: ${cs.length}/${MC.maxCh()}${MC.platSub() ? "\n• Канал платформы включён для всех зеркал" : ""}\n\n${cs.map((c) => `• ${esc(c.title || c.chat_id)}`).join("\n") || "Не добавлены"}\n\n${bq("Добавьте бота зеркала администратором канала/чата — иначе проверка невозможна.")}`,
            obk([[ob("➕ Добавить канал", "mo:chadd")], ...cs.map((c) => [ob("🗑 " + (c.title || c.chat_id), "mo:chdel:" + c.id)]), OBACK]));
    }
    if (d === "chadd") { await ans(); if (db.prepare("SELECT COUNT(*) c FROM mirror_channels WHERE mirror_id = ?").get(m.id).c >= MC.maxCh()) return ctx.reply("⚠️ Достигнут лимит каналов."); return stAsk(ctx, m, rid, { step: "chadd" }, "Отправьте @username публичного канала/чата (бот зеркала должен быть там админом):"); }
    if ((x = /^chdel:(\d+)$/.exec(d))) { db.prepare("DELETE FROM mirror_channels WHERE id = ? AND mirror_id = ?").run(Number(x[1]), m.id); await ans("Удалён"); return ownerCallback(ctx, m, rid, "sub"); }
    // ---- клиенты ----
    if ((x = /^cl:(\d+)$/.exec(d))) {
        await ans(); const pg = Number(x[1]), per = 8, tot = db.prepare("SELECT COUNT(*) c FROM mirror_users WHERE mirror_id = ?").get(m.id).c;
        const us = db.prepare("SELECT * FROM mirror_users WHERE mirror_id = ? ORDER BY joined_at DESC LIMIT ? OFFSET ?").all(m.id, per, pg * per);
        const nav = []; if (pg > 0) nav.push(ob("◀️", `mo:cl:${pg - 1}`)); if ((pg + 1) * per < tot) nav.push(ob("▶️", `mo:cl:${pg + 1}`));
        return E(`👥 <b>Клиенты</b> (${tot})`, obk([...us.map((u) => [ob(`${u.banned ? "⛔ " : ""}${u.username ? "@" + u.username : u.name || u.tg_id} · ${usd(u.spent)}`, "mo:cc:" + u.tg_id)]), ...(nav.length ? [nav] : []), [ob("🔎 Поиск", "mo:cs")], OBACK]));
    }
    if (d === "cs") { await ans(); return stAsk(ctx, m, rid, { step: "cs" }, "Введите ID или @username клиента:"); }
    if ((x = /^cc:(\d+)$/.exec(d))) return ownerClientCard(ctx, m, x[1], ans);
    if ((x = /^cb:(\d+)$/.exec(d))) { if (x[1] !== rid) db.prepare("UPDATE mirror_users SET banned = 1 - banned WHERE mirror_id = ? AND tg_id = ?").run(m.id, x[1]); await ans("Готово"); return ownerClientCard(ctx, m, x[1], () => {}); }
    if ((x = /^cm:(\d+)$/.exec(d))) { await ans(); return stAsk(ctx, m, rid, { step: "cm", to: x[1] }, "Текст личного сообщения клиенту:"); }
    // ---- рефералы ----
    if (d === "ref" || d === "reft" || (x = /^refp$/.exec(d))) {
        if (d === "reft") db.prepare("UPDATE mirrors SET ref_on = 1 - ref_on WHERE id = ?").run(m.id);
        const mm = getMirror(m.id); await ans();
        return E(`🤝 <b>Реферальная программа</b>\n\nСтатус: ${mm.ref_on ? "🟢 включена" : "⚪ выключена"}\nНаграда клиенту: <b>${mm.ref_pct}%</b> от вашей наценки с покупки приглашённого\n\n${bq("Выплачивается только из вашей наценки, базовая часть не затрагивается. Награда копится бонусом клиента и списывается скидкой.")}`, obk([[ob(mm.ref_on ? "Выключить" : "Включить", "mo:reft"), ob("% награды", "mo:refpct")], OBACK]));
    }
    if (d === "refpct") { await ans(); return stAsk(ctx, m, rid, { step: "refpct" }, "Процент награды (1–50):"); }
    // ---- финансы ----
    if (d === "fin") {
        await ans(); const mm = getMirror(m.id), log = db.prepare("SELECT * FROM mirror_balance_log WHERE mirror_id = ? ORDER BY id DESC LIMIT 8").all(m.id);
        const wd = db.prepare("SELECT * FROM mirror_withdrawals WHERE mirror_id = ? ORDER BY id DESC LIMIT 5").all(m.id);
        return E(`🧾 <b>Финансы</b>\n\nБаланс: <b>${usd(mm.balance)}</b>\nЗаработано всего: ${usd(mm.earned)}\nМин. вывод: ${usd(MC.minWd())}\n\n<b>Последние начисления</b>\n${log.map((l) => `${dt(l.ts).slice(0, 14)} ${l.amount >= 0 ? "+" : ""}${usd(l.amount)} · ${esc(l.kind)}`).join("\n") || "—"}\n\n<b>Заявки на вывод</b>\n${wd.map((w) => `#${w.id} ${usd(w.amount)} · ${w.status}`).join("\n") || "—"}${bq("Заработок можно тратить на покупки в основном боте: способ оплаты «💼 Баланс зеркала».")}`,
            obk([[ob("💸 Вывести", "mo:wd"), ob("📄 Экспорт CSV", "mo:csv")], OBACK]));
    }
    if (d === "wd") { await ans(); return stAsk(ctx, m, rid, { step: "wd" }, `Сумма вывода (мин. ${usd(MC.minWd())}, доступно ${usd(getMirror(m.id).balance)}):`); }
    if (d === "csv") {
        await ans(); const rows = db.prepare("SELECT * FROM mirror_balance_log WHERE mirror_id = ? ORDER BY id").all(m.id);
        const csv = "id,date,kind,amount,balance_after,ref,note\n" + rows.map((l) => [l.id, new Date(l.ts).toISOString(), l.kind, l.amount, l.balance_after, l.ref || "", `"${String(l.note || "").replace(/"/g, '""')}"`].join(",")).join("\n");
        return ctx.replyWithDocument({ source: Buffer.from("﻿" + csv), filename: `mirror_${m.id}_finance.csv` });
    }
    // ---- настройки ----
    if (d === "set" || d === "pause" || d === "notif" || d === "lbt") {
        if (d === "pause") { if (m.status === "active") { setMirrorStatus(m.id, "paused"); stopMirror(m.id); m.status = "paused"; await ans("Пауза"); } else if (m.status === "paused") { setMirrorStatus(m.id, "active"); await ans("Запускаю"); startMirror(m.id).catch(() => {}); m.status = "active"; } else return ans("Статус изменить нельзя: " + m.status + (m.frozen_reason ? " — " + m.frozen_reason : ""), true); }
        if (d === "notif") db.prepare("UPDATE mirrors SET notify = 1 - notify WHERE id = ?").run(m.id);
        if (d === "lbt") db.prepare("UPDATE mirrors SET lb_opt = 1 - lb_opt WHERE id = ?").run(m.id);
        const mm = getMirror(m.id); if (d === "set") await ans();
        return E(`⚙️ <b>Настройки</b>\n\nСтатус: ${mm.status}${mm.frozen_reason ? " (" + esc(mm.frozen_reason) + ")" : ""}`, obk([[ob(mm.status === "paused" ? "▶️ Возобновить" : "⏸ Пауза", "mo:pause")], [ob(`🔔 Уведомления о покупках: ${mm.notify ? "вкл" : "выкл"}`, "mo:notif")], [ob(`🏆 Участие в рейтинге: ${mm.lb_opt ? "да" : "нет"}`, "mo:lbt")], [ob("🔑 Сменить токен", "mo:tok"), ob("🎁 Передать", "mo:xfer")], [ob("🗑 Удалить зеркало", "mo:del")], OBACK]));
    }
    if (d === "tok") { await ans(); if (!rateOk(`tok:${m.id}`, 3, 3600000)) return ctx.reply("⚠️ Слишком часто. Повторите позже."); return stAsk(ctx, m, rid, { step: "tok" }, "Пришлите новый токен (сообщение будет удалено). Бот должен остаться тем же или новым — не занятым другим зеркалом:"); }
    if (d === "xfer") { await ans(); return stAsk(ctx, m, rid, { step: "xfer" }, "Telegram ID нового владельца (он должен был запускать основной бот). Передача необратима:"); }
    if (d === "del") { await ans(); return E("🗑 Удалить зеркало? Бот будет остановлен, клиентам он станет недоступен. Баланс должен быть 0.", obk([[ob("Да, удалить", "mo:delok"), ob("Нет", "mo:set")]])); }
    if (d === "delok") {
        const mm = getMirror(m.id);
        if (mm.balance > 0.001 || db.prepare("SELECT 1 FROM mirror_withdrawals WHERE mirror_id = ? AND status = 'pending'").get(m.id)) return ans("Сначала выведите баланс / дождитесь заявок", true);
        stopMirror(m.id); db.prepare("UPDATE mirrors SET status = 'deleted', token_enc = NULL WHERE id = ?").run(m.id); await ans("Удалено");
        return ctx.reply("Зеркало удалено.").catch(() => {});
    }
    // ---- поделиться / рейтинг ----
    if (d === "share") {
        await ans(); const link = `https://t.me/${m.username}`, txt = `${m.title}: ${m.description || "прогрев WhatsApp-аккаунтов"}. Заходи 👉 ${link}`;
        return E(`🔗 <b>Поделиться зеркалом</b>\n\nСсылка: ${link}\n\nГотовый текст:\n<code>${esc(txt)}</code>`, obk([[Markup.button.url("📤 Отправить друзьям", `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(m.title + ": " + (m.description || ""))}`)], OBACK]));
    }
    if (d === "lb") {
        await ans(); const all = db.prepare("SELECT id, turnover FROM mirrors WHERE status = 'active' AND lb_opt = 1 ORDER BY turnover DESC").all(), my = all.findIndex((r) => r.id === m.id);
        return E(`🏆 <b>Рейтинг зеркал</b> (анонимно, по обороту)\n\n${all.slice(0, 10).map((r, i) => `${i + 1}. ${r.id === m.id ? "<b>вы</b>" : "зеркало"} — ${usd(r.turnover)}`).join("\n") || "Пока пусто"}\n\n${my < 0 ? "Включите участие в «⚙️ Настройки»." : `Ваше место: ${my + 1} из ${all.length}`}`, obk([OBACK]));
    }
    return ans();
}
function ownerClientCard(ctx, m, tg, ans) {
    const u = db.prepare("SELECT * FROM mirror_users WHERE mirror_id = ? AND tg_id = ?").get(m.id, tg);
    if (!u) return ans("Клиент не найден", true);
    ans();
    return safeEdit(ctx, `👤 <b>${esc(u.name || u.tg_id)}</b> ${u.username ? "@" + esc(u.username) : ""}\nID: <code>${u.tg_id}</code>\nС нами с: ${dt(u.joined_at)}\nПокупок: ${u.purchases} · потрачено ${usd(u.spent)}\nСтатус: ${u.banned ? "⛔ забанен" : "активен"}${u.blocked ? " (заблокировал бота)" : ""}`,
        obk([[ob(u.banned ? "✅ Разбанить" : "⛔ Бан", "mo:cb:" + tg), ob("✉️ Написать", "mo:cm:" + tg)], [ob("🔙 Клиенты", "mo:cl:0")]]));
}
const ownerDraft = new Map();
const bcStatus = (b) => `${{ scheduled: "⏳", running: "▶️", done: "✅", cancelled: "🚫" }[b.status] || b.status} ${b.sent}/${b.total} · ошибок ${b.failed} · заблок. ${b.blocked}${b.status === "scheduled" ? " · на " + dt(b.scheduled_at) : ""}`;
function bcKb(dr) { return (dr.buttons || []).length ? Markup.inlineKeyboard(dr.buttons.map((b) => [Markup.button.url(b.t, b.u)])) : {}; }
async function bcSend(tg, chat, b) {
    const ex = { ...bcKb({ buttons: typeof b.buttons === "string" ? JSON.parse(b.buttons || "[]") : b.buttons }) };
    if (b.media_type && MEDIA_SEND[b.media_type]) return tg[MEDIA_SEND[b.media_type]](chat, b.media_id, { caption: b.text || undefined, ...ex });
    return tg.sendMessage(chat, b.text, { ...ex, disable_web_page_preview: true });
}
function bcCard(ctx, m, rid) {
    const dr = ownerDraft.get(`${m.id}:${rid}`), n = bcRecipients(m.id, dr.segment, dr.days, 0, 1e9).length;
    return ctx.reply(`📣 <b>Рассылка — предпросмотр</b>\nСегмент: <b>${{ all: "все", buyers: "купившие", nobuy: "не покупавшие", new: "новые за " + dr.days + " дн." }[dr.segment]}</b> · получателей: ${n}\nКнопок: ${(dr.buttons || []).length}`, { parse_mode: "HTML", ...obk([
        [ob("Все", "mo:bs:all"), ob("Купившие", "mo:bs:buyers")], [ob("Не покупавшие", "mo:bs:nobuy"), ob("Новые за N дн.", "mo:bs:new")],
        [ob("👁 Предпросмотр", "mo:bprev"), ob("🧪 Тест себе", "mo:btest")], [ob("🚀 Отправить сейчас", "mo:bnow"), ob("🕒 Отложить", "mo:bsched")], [ob("✖️ Отмена", "mo:cancel")]]) });
}
function bcRecipients(mid, segment, days, cursor, limit) {
    let w = "mirror_id = ? AND banned = 0 AND blocked = 0 AND id > ?"; const a = [mid, cursor];
    if (segment === "buyers") w += " AND purchases > 0"; else if (segment === "nobuy") w += " AND purchases = 0";
    else if (segment === "new") { w += " AND joined_at > ?"; a.push(Date.now() - (Number(days) || 7) * 86400000); }
    return db.prepare(`SELECT id, tg_id FROM mirror_users WHERE ${w} ORDER BY id LIMIT ?`).all(...a, limit);
}
function bcCreate(ctx, m, rid, dr, when) {
    const seg = dr.segment === "new" ? `new:${dr.days || 7}` : dr.segment;
    const total = bcRecipients(m.id, dr.segment, dr.days, 0, 1e9).length;
    const r = db.prepare("INSERT INTO mirror_broadcasts (mirror_id, text, media_type, media_id, buttons, segment, status, scheduled_at, created_at, total) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run(m.id, dr.text, dr.media_type || null, dr.media_id || null, JSON.stringify(dr.buttons || []), seg, "scheduled", when, Date.now(), total);
    ownerDraft.delete(`${m.id}:${rid}`); ownerState.delete(`${m.id}:${rid}`);
    return ctx.reply(`✅ Рассылка #${r.lastInsertRowid} ${when <= Date.now() + 1000 ? "запущена" : "запланирована на " + dt(when)}. Получателей: ${total}. Отчёт придёт по завершении.`);
}
async function ownerInput(ctx, m, rid, st) {
    const key = `${m.id}:${rid}`, text = ctx.message.text ? ctx.message.text.trim() : null;
    const done = () => ownerState.delete(key);
    const again = (msg) => ctx.reply("⚠️ " + msg);
    if (st.step === "banner") {
        if (text === "-") { db.prepare("UPDATE mirrors SET banner = NULL WHERE id = ?").run(m.id); done(); return ctx.reply("Баннер убран."); }
        const r = await setMirrorBanner(ctx, m.id, true); if (!r.ok) return again(r.err); done(); return ownerHome(ctx, m, false);
    }
    if (st.step === "bc_media") {
        if (text === "-") { st.step = "bc_btn"; return ctx.reply("Кнопки-ссылки: по одной на строку «Текст - https://…» (до 5) или «-» без кнопок:"); }
        const md = mediaOf(ctx.message); if (!md) return again("Пришлите фото/видео/GIF или «-».");
        const dr = ownerDraft.get(key); dr.media_type = md.type; dr.media_id = md.fid; st.step = "bc_btn"; return ctx.reply("Кнопки-ссылки: по одной на строку «Текст - https://…» (до 5) или «-» без кнопок:");
    }
    if (!text) return again("Нужен текстовый ответ.");
    switch (st.step) {
        case "field": { const r = setMirrorField(m.id, st.f, text); if (!r.ok) return again(r.err); done(); await ctx.reply("✅ Сохранено."); return ownerHome(ctx, getMirror(m.id), false); }
        case "gm": {
            const mt = /^(\+)?\s*(\d+(?:[.,]\d+)?)\s*(%)?$/.exec(text); if (!mt || (!mt[1] && !mt[3])) return again("Формат: «20%» или «+1.5»");
            const v = Number(mt[2].replace(",", ".")); if (v > (mt[3] ? 1000 : 1000)) return again("Слишком большое значение.");
            db.prepare("UPDATE mirrors SET markup_mode = ?, markup_value = ? WHERE id = ?").run(mt[3] ? "pct" : "fixed", v, m.id); done(); return ctx.reply("✅ Общая наценка сохранена.", obk([[ob("💰 К ценам", "mo:price")]]));
        }
        case "pt": {
            const base = r2(TARIFFS[st.k].price);
            if (/^(сброс|reset)$/i.test(text)) { db.prepare("DELETE FROM mirror_prices WHERE mirror_id = ? AND tariff = ?").run(m.id, st.k); done(); return ctx.reply("✅ Сброшено на общую наценку.", obk([[ob("💰 К ценам", "mo:price")]])); }
            const mt = /^(\+)?\s*(\d+(?:[.,]\d+)?)\s*(%)?\$?$/.exec(text); if (!mt) return again("Формат: 12.5 / +1.5 / 20% / сброс");
            const v = Number(mt[2].replace(",", ".")); let mode, val;
            if (mt[3]) { mode = "pct"; val = v; } else if (mt[1]) { mode = "fixed"; val = v; } else {
                if (v < base - 1e-9) return again(`Цена не может быть ниже базовой. Минимум: ${usd(base)}.`);
                mode = "abs"; val = v;
            }
            db.prepare("INSERT INTO mirror_prices (mirror_id, tariff, markup_mode, markup_value) VALUES (?,?,?,?) ON CONFLICT(mirror_id, tariff) DO UPDATE SET markup_mode = excluded.markup_mode, markup_value = excluded.markup_value").run(m.id, st.k, mode, val);
            done(); return ctx.reply(`✅ Цена тарифа «${esc(TARIFFS[st.k].label)}» теперь ${usd(mirrorQuote(getMirror(m.id), st.k).gross)}.`, { parse_mode: "HTML", ...obk([[ob("💰 К ценам", "mo:price")]]) });
        }
        case "sale": {
            if (text === "0") { db.prepare("UPDATE mirrors SET sale_pct = 0, sale_until = 0 WHERE id = ?").run(m.id); done(); return ctx.reply("Акция выключена."); }
            const mt = /^(\d+(?:[.,]\d+)?)\s+(\d{1,4})$/.exec(text); if (!mt || Number(mt[1].replace(",", ".")) > 90 || !Number(mt[2])) return again("Формат: «15 48» (процент до 90, часы).");
            db.prepare("UPDATE mirrors SET sale_pct = ?, sale_until = ? WHERE id = ?").run(Number(mt[1].replace(",", ".")), Date.now() + Number(mt[2]) * 3600000, m.id); done(); return ctx.reply("🔥 Акция запущена (скидка берётся только из вашей наценки).");
        }
        case "pn": {
            const mt = /^([A-Za-z0-9_-]{3,20})\s+(\d+(?:[.,]\d+)?)(%)?\s+(\d+)\s+(\d+)$/.exec(text); if (!mt) return again("Формат: КОД 10% 50 7");
            const v = Number(mt[2].replace(",", ".")); if (mt[3] && v > 100) return again("Процент не больше 100.");
            try { db.prepare("INSERT INTO mirror_promos (mirror_id, code, kind, value, max_uses, expires_at, created_at) VALUES (?,?,?,?,?,?,?)").run(m.id, mt[1].toUpperCase(), mt[3] ? "pct" : "fixed", v, Number(mt[4]), Number(mt[5]) ? Date.now() + Number(mt[5]) * 86400000 : 0, Date.now()); } catch { return again("Такой код уже есть."); }
            done(); return ctx.reply("✅ Промокод создан.", obk([[ob("🎟 Промокоды", "mo:promo")]]));
        }
        case "chadd": {
            if (!/^@[A-Za-z][\w]{4,31}$/.test(text)) return again("Нужен @username публичного канала/чата.");
            if (db.prepare("SELECT COUNT(*) c FROM mirror_channels WHERE mirror_id = ?").get(m.id).c >= MC.maxCh()) return again("Лимит каналов.");
            try {
                const chat = await ctx.telegram.getChat(text), me = await ctx.telegram.getChatMember(chat.id, ctx.botInfo ? ctx.botInfo.id : Number(m.bot_id));
                if (!["administrator", "creator"].includes(me.status)) return again("Бот зеркала не администратор этого канала. Добавьте его админом и повторите.");
                db.prepare("INSERT OR IGNORE INTO mirror_channels (mirror_id, chat_id, title, link, created_at) VALUES (?,?,?,?,?)").run(m.id, String(chat.id), chat.title || text, `https://t.me/${text.slice(1)}`, Date.now());
            } catch { return again("Не удалось найти канал или бот не админ. Добавьте бота администратором и повторите."); }
            done(); return ctx.reply("✅ Канал добавлен.", obk([[ob("🔒 К подписке", "mo:sub")]]));
        }
        case "cs": { const t = text.replace(/^@/, ""), u = db.prepare("SELECT tg_id FROM mirror_users WHERE mirror_id = ? AND (tg_id = ? OR LOWER(username) = LOWER(?))").get(m.id, t, t); done(); if (!u) return ctx.reply("Не найден."); return ctx.reply("Открыть карточку:", obk([[ob("👤 Карточка", "mo:cc:" + u.tg_id)]])); }
        case "cm": { done(); try { await ctx.telegram.sendMessage(st.to, esc(text), { parse_mode: "HTML" }); return ctx.reply("✅ Отправлено."); } catch { return ctx.reply("⚠️ Не доставлено (клиент заблокировал бота?)."); } }
        case "refpct": { const v = Number(text.replace(",", ".")); if (!(v >= 1 && v <= 50)) return again("От 1 до 50."); db.prepare("UPDATE mirrors SET ref_pct = ? WHERE id = ?").run(v, m.id); done(); return ctx.reply("✅ Сохранено.", obk([[ob("🤝 Рефералы", "mo:ref")]])); }
        case "wd": { st.amount = r2(Number(text.replace(",", "."))); if (!(st.amount > 0)) return again("Введите сумму."); const mm = getMirror(m.id); if (st.amount < MC.minWd()) return again(`Минимум ${usd(MC.minWd())}`); if (st.amount > mm.balance) return again("Недостаточно средств."); st.step = "wd_req"; return ctx.reply("Реквизиты для выплаты (кошелёк/сеть, например USDT TRC20 …):"); }
        case "wd_req": { const r = mirrorWithdrawRequest(getMirror(m.id), st.amount, text.slice(0, 200)); done(); if (!r.ok) return ctx.reply("⚠️ " + r.err); for (const a of [...new Set([...ENV_ADMINS, ...dbAdmins()])]) bot.telegram.sendMessage(a, `💸 Заявка на вывод #${r.id}: ${usd(st.amount)} от зеркала #${m.id}`, { ...Markup.inlineKeyboard([[Markup.button.callback("Открыть", "madm:wd")]]) }).catch(() => {}); return ctx.reply(`✅ Заявка #${r.id} создана, ожидайте подтверждения.`); }
        case "tok": {
            await ctx.deleteMessage().catch(() => {});
            const r = await mirrorCheckToken(text, m.id); if (!r.ok) return again(r.err);
            if (String(r.me.id) !== String(m.bot_id) && !rateOk(`tokn:${rid}`, 3, 86400000)) return again("Слишком много смен бота за сутки.");
            done(); db.prepare("UPDATE mirrors SET token_enc = ?, bot_id = ?, username = ?, token_changed_at = ?, status = 'active', last_error = NULL WHERE id = ?").run(encTok(text), String(r.me.id), r.me.username, Date.now(), m.id);
            await ctx.reply("✅ Токен заменён, зеркало перезапускается."); setTimeout(() => startMirror(m.id).catch(() => {}), 500); return;
        }
        case "xfer": { if (!/^\d{4,15}$/.test(text)) return again("Нужен числовой ID."); if (!db.prepare("SELECT 1 FROM users WHERE id = ?").get(text)) return again("Этот пользователь не запускал основной бот."); if (mirrorsOf(text).length >= MC.userLimit(text)) return again("У получателя исчерпан лимит зеркал."); done(); db.prepare("UPDATE mirrors SET owner_id = ? WHERE id = ?").run(text, m.id); bot.telegram.sendMessage(text, `🪞 Вам передано зеркало @${m.username}. Откройте «🪞 Моё зеркало».`).catch(() => {}); return ctx.reply("✅ Зеркало передано. Вы больше не владелец."); }
        case "bc_text": { if (text.length > 3500) return again("Максимум 3500 символов."); if (badWord(text)) return again("Запрещённый контент."); st.draft.text = text; ownerDraft.set(key, st.draft); st.step = "bc_media"; return ctx.reply("Фото/видео/GIF для рассылки или «-» без медиа:"); }
        case "bc_btn": {
            const dr = ownerDraft.get(key); dr.buttons = [];
            if (text !== "-") for (const l of text.split("\n").slice(0, 5)) { const mt = /^(.{1,40}?)\s+-\s+(https?:\/\/\S+)$/.exec(l.trim()); if (!mt) return again(`Неверная строка: «${esc(l)}». Формат: Текст - https://…`); dr.buttons.push({ t: mt[1], u: mt[2] }); }
            done(); return bcCard(ctx, m, rid);
        }
        case "bc_newdays": { const n = Number(text); if (!(n >= 1 && n <= 365)) return again("1–365."); ownerDraft.get(key).days = n; done(); return bcCard(ctx, m, rid); }
        case "bc_when": {
            let when = null, mt;
            if ((mt = /^через\s+(\d{1,5})$/i.exec(text))) when = Date.now() + Number(mt[1]) * 60000;
            else if ((mt = /^(\d{1,2}):(\d{2})$/.exec(text))) { const now = new Date(), loc = new Date(now.toLocaleString("en-US", { timeZone: TZ })); const t = new Date(loc); t.setHours(Number(mt[1]), Number(mt[2]), 0, 0); if (t <= loc) t.setDate(t.getDate() + 1); when = now.getTime() + (t - loc); }
            if (!when) return again("Формат: «через 30» или «18:30»."); const dr = ownerDraft.get(key); if (!dr) { done(); return; } return bcCreate(ctx, m, rid, dr, when);
        }
    }
    done();
}

// ---- Воркер рассылок: ~25 сообщений/сек на зеркало, обработка 403/429, чистка заблокировавших, отчёт ----
let bcBusy = false;
async function broadcastTick() {
    if (bcBusy) return; bcBusy = true;
    try {
        const due = db.prepare("SELECT b.* FROM mirror_broadcasts b JOIN mirrors m ON m.id = b.mirror_id WHERE b.status IN ('scheduled','running') AND b.scheduled_at <= ? AND m.status = 'active' ORDER BY b.id LIMIT 3").all(Date.now());
        await Promise.all(due.map((b) => runBroadcast(b).catch((e) => console.error("[Mirror] broadcast:", e.message))));
    } finally { bcBusy = false; }
}
async function runBroadcast(b) {
    const tg = mirrorTelegram(b.mirror_id); if (!tg) return;
    const [seg, days] = String(b.segment).split(":");
    db.prepare("UPDATE mirror_broadcasts SET status = 'running', started_at = COALESCE(started_at, ?) WHERE id = ?").run(Date.now(), b.id);
    let cursor = b.cursor || 0, sent = b.sent, failed = b.failed, blocked = b.blocked;
    for (;;) {
        if (db.prepare("SELECT status FROM mirror_broadcasts WHERE id = ?").get(b.id).status !== "running") return;
        const chunk = bcRecipients(b.mirror_id, seg, days, cursor, 25); if (!chunk.length) break;
        const t0 = Date.now();
        await Promise.all(chunk.map(async (u) => {
            for (let a = 0; a < 2; a++) {
                try { await bcSend(tg, u.tg_id, b); sent++; return; }
                catch (e) {
                    const code = e.response && e.response.error_code;
                    if (code === 429) { await sleep(((e.response.parameters && e.response.parameters.retry_after) || 5) * 1000 + 500); continue; }
                    if (code === 403 || (code === 400 && /chat not found|deactivated/i.test(e.message))) { blocked++; db.prepare("UPDATE mirror_users SET blocked = 1 WHERE mirror_id = ? AND tg_id = ?").run(b.mirror_id, u.tg_id); return; }
                    failed++; return;
                }
            }
            failed++;
        }));
        cursor = chunk[chunk.length - 1].id;
        db.prepare("UPDATE mirror_broadcasts SET cursor = ?, sent = ?, failed = ?, blocked = ? WHERE id = ?").run(cursor, sent, failed, blocked, b.id);
        await sleep(Math.max(0, 1050 - (Date.now() - t0)));
    }
    db.prepare("UPDATE mirror_broadcasts SET status = 'done', finished_at = ? WHERE id = ? AND status = 'running'").run(Date.now(), b.id);
    const m = getMirror(b.mirror_id);
    if (m) mirrorNotify(m, `📣 <b>Рассылка #${b.id} завершена</b>\nДоставлено: ${sent}\nОшибки: ${failed}\nЗаблокировали бота: ${blocked}`);
}
setInterval(() => broadcastTick().catch(() => {}), 5000);
db.prepare("UPDATE mirror_broadcasts SET status = 'scheduled' WHERE status = 'running'").run();   // после рестарта продолжаем с курсора

// ==================== ЗЕРКАЛА: МАСТЕР В ОСНОВНОМ БОТЕ («🪞 Моё зеркало») ====================
const WIZ = ["title", "welcome", "banner", "support", "about", "faq", "markup"];
const WIZ_PROMPT = {
    title: "<b>Шаг 2/6 · Название</b>\nКак назвать ваше зеркало? Это увидят клиенты.",
    welcome: "<b>Приветственный текст</b>\nЧто увидит клиент при /start?",
    banner: "<b>Шаг 3/6 · Баннер</b>\nПришлите фото, GIF или видео для приветствия.",
    support: "<b>Шаг 4/6 · Поддержка</b>\nВаш @username или ссылка для связи с клиентами.",
    about: "<b>Текст «О нас»</b>\nКоротко о вашем сервисе.",
    faq: "<b>FAQ</b>\nЧастые вопросы и ответы одним сообщением.",
    markup: "<b>Шаг 5/6 · Цены</b>\nВаша наценка поверх базовых цен:\n«20%» — процент, «+1.5» — фиксированная сумма на каждый тариф.\n\nБазовые цены (ниже них продавать нельзя):\n",
};
const wizSkip = (id) => Markup.inlineKeyboard([[Markup.button.callback("⏭ Пропустить", `mir:skip`)]]);
const baseTable = () => mirrorTariffKeys().map((k) => `${esc(TARIFFS[k].label)} — ${usd(TARIFFS[k].price)}`).join("\n");
async function wizNext(ctx, session) {
    const q = session.mirQ || [];
    if (!q.length) {
        session.step = "main"; const m = getMirror(session.mirId);
        return ctx.reply(`<b>Шаг 6/6 · Запуск</b>\n\nЗеркало <b>${esc(m.title)}</b> (@${esc(m.username)}) готово.\nНаценка: ${m.markup_mode === "pct" ? m.markup_value + "%" : usd(m.markup_value)}\n\nНажмите «Запустить» — бот поднимется сразу, без перезапуска.`, { parse_mode: "HTML", ...Markup.inlineKeyboard([[Markup.button.callback("🚀 Запустить", `mir:launch_${m.id}`)], [Markup.button.callback("🔙 Назад", "mir:home")]]) });
    }
    const step = q.shift();
    if (step === "banner") session.step = "mir_banner";
    else if (step === "markup") session.step = "mir_gm";
    else { session.step = "mir_f"; session.mirField = step; }
    const extra = step === "markup" ? baseTable() : "";
    return ctx.reply(WIZ_PROMPT[step] + extra + (MF[step] && !MF[step].req ? `\n\n(до ${MF[step].max} символов)` : ""), { parse_mode: "HTML", ...(step === "title" ? {} : wizSkip()) });
}
function mirHome(uid) {
    const ms = mirrorsOf(uid), rows = [];
    const lines = ms.map((m) => `#${m.id} @${esc(m.username || "—")} · ${esc(m.title || "")} · ${m.status === "active" ? "🟢" : m.status === "draft" ? "📝" : "⏸ " + m.status} · баланс ${usd(m.balance)}`);
    for (const m of ms) rows.push([Markup.button.callback(`🪞 ${m.title || "#" + m.id}`, `mir:open_${m.id}`)]);
    const c = canCreateMirror(uid);
    if (c.ok || c.need_pay) rows.push([Markup.button.callback("➕ Создать зеркало", "mir:new")]);
    rows.push([Markup.button.callback("🔙 В главное меню", "back_to_main")]);
    return { text: `<b>🪞 Моё зеркало</b>\n\nСвой бот с вашим брендом, вашей наценкой и вашей базой клиентов. Работает на нашем движке и аккаунтах — вы зарабатываете на наценке.\n\n${lines.join("\n") || "У вас пока нет зеркал."}${!c.ok && !c.need_pay && !ms.length ? `\n\n⚠️ ${c.err}` : ""}`, kb: Markup.inlineKeyboard(rows) };
}
bot.action(/^mir:(.+)$/, async (ctx) => {
    const uid = String(ctx.from.id), s = getSession(ctx.from.id), d = ctx.match[1], ans = (t, a) => ctx.answerCbQuery(t, a ? { show_alert: true } : undefined).catch(() => {});
    let x;
    if (d === "home") { s.step = "main"; await ans(); const p = mirHome(uid); return safeEdit(ctx, p.text, p.kb); }
    if (d === "new") {
        const c = canCreateMirror(uid);
        if (!c.ok && c.need_pay) {
            await ans(); const ps = Object.entries(PROVIDERS).filter(([, p]) => p.enabled());
            return safeEdit(ctx, `<b>Создание зеркала</b>\n\n${esc(c.err)}`, Markup.inlineKeyboard([ps.map(([k, p]) => Markup.button.callback(p.title, `mir:payc_${k}`)), [Markup.button.callback("🔙 Назад", "mir:home")]].filter((r) => r.length)));
        }
        if (!c.ok) return ans(c.err, true);
        if (!rateOk(`create:${uid}`, 5, 3600000)) return ans("Слишком часто, повторите через час", true);
        s.step = "mir_token"; await ans();
        return safeEdit(ctx, "<b>Шаг 1/6 · Токен бота</b>\n\n1. Откройте @BotFather → /newbot\n2. Придумайте имя и username (на «bot»)\n3. Пришлите сюда полученный токен\n\n" + bq("Токен хранится в зашифрованном виде, сообщение с ним будет удалено из чата."), Markup.inlineKeyboard([[Markup.button.callback("🔙 Назад", "mir:home")]]));
    }
    if ((x = /^payc_(cryptobot|xrocket)$/.exec(d))) {
        const p = PROVIDERS[x[1]]; if (!p || !p.enabled()) return ans("Недоступно", true); await ans("Создаю счёт...");
        try {
            const { extId, url } = await p.create(MC.price(), "Miracle: создание зеркала", `${uid}:__mirror`);
            const r = db.prepare("INSERT INTO invoices (user_id, provider, ext_id, tariff, amount, url, created_at) VALUES (?,?,?,?,?,?,?)").run(uid, x[1], extId, "__mirror", MC.price(), url, Date.now());
            return safeEdit(ctx, `<b>Счёт на создание зеркала</b>\nСумма: <b>${usd(MC.price())}</b>`, Markup.inlineKeyboard([[Markup.button.url("💸 Оплатить", url)], [Markup.button.callback("🔄 Проверить оплату", `check_${r.lastInsertRowid}`)], [Markup.button.callback("🔙 Назад", "mir:home")]]));
        } catch (e) { return safeEdit(ctx, "❌ Не удалось создать счёт.", Markup.inlineKeyboard([[Markup.button.callback("🔙 Назад", "mir:home")]])); }
    }
    if (d === "skip") { await ans(); if (s.step === "mir_banner" || s.step === "mir_f" || s.step === "mir_gm") return wizNext(ctx, s); return; }
    if ((x = /^open_(\d+)$/.exec(d))) {
        const m = getMirror(x[1]); if (!m || m.owner_id !== uid || m.status === "deleted") return ans("Не найдено", true);
        await ans(); const rows = [];
        if (["draft", "paused", "invalid"].includes(m.status)) rows.push([Markup.button.callback("🚀 Запустить", `mir:launch_${m.id}`)]);
        rows.push([Markup.button.callback("🔑 Сменить токен", `mir:tok_${m.id}`)]);
        if (m.username) rows.push([Markup.button.url("🤖 Открыть бота", `https://t.me/${m.username}`)]);
        rows.push([Markup.button.callback("🔙 Назад", "mir:home")]);
        return safeEdit(ctx, `<b>${esc(m.title || "")}</b> @${esc(m.username || "")}\nСтатус: ${m.status}${m.frozen_reason ? " — " + esc(m.frozen_reason) : ""}${m.last_error ? "\n⚠️ " + esc(m.last_error) : ""}\nБаланс: <b>${usd(m.balance)}</b> · оборот ${usd(m.turnover)}\n\n${bq("Управление (брендинг, цены, рассылки, клиенты, финансы) — в самом боте-зеркале: откройте его и нажмите «🛠 Панель владельца».")}`, Markup.inlineKeyboard(rows));
    }
    if ((x = /^tok_(\d+)$/.exec(d))) { const m = getMirror(x[1]); if (!m || m.owner_id !== uid) return ans("Не найдено", true); s.step = "mir_tok"; s.mirId = m.id; await ans(); return ctx.reply("Пришлите новый токен бота (сообщение будет удалено):"); }
    if ((x = /^launch_(\d+)$/.exec(d))) {
        const m = getMirror(x[1]); if (!m || m.owner_id !== uid) return ans("Не найдено", true);
        if (m.status === "frozen") return ans("Зеркало заморожено администратором", true);
        if (MC.banned().includes(uid)) return ans("Вы заблокированы", true);
        setMirrorStatus(m.id, "active"); await ans("Запускаю..."); const ok = await startMirror(m.id);
        return safeEdit(ctx, ok ? `🟢 <b>Зеркало запущено!</b>\n\nhttps://t.me/${esc(m.username)}\n\nОткройте бота и нажмите «🛠 Панель владельца»: там статистика, цены, рассылки, подписка, клиенты, финансы.` : "⚠️ Не удалось запустить, проверьте токен.", Markup.inlineKeyboard([[Markup.button.url("🤖 Открыть", `https://t.me/${m.username}`)], [Markup.button.callback("🔙 К зеркалам", "mir:home")]]));
    }
    return ans();
});
async function mirrorMainText(ctx, session, text) {
    const uid = String(ctx.from.id), step = session.step, again = (t) => { return ctx.reply("⚠️ " + t); };
    if (step === "mir_token" || step === "mir_tok") {
        await ctx.deleteMessage().catch(() => {});
        const exc = step === "mir_tok" ? session.mirId : 0, r = await mirrorCheckToken(text, exc);
        if (!r.ok) return again(r.err);
        if (step === "mir_tok") {
            const m = getMirror(session.mirId); if (!m || m.owner_id !== uid) { session.step = "main"; return; }
            if (!rateOk(`tokn:${uid}`, 3, 86400000)) return again("Слишком много смен токена за сутки.");
            session.step = "main"; db.prepare("UPDATE mirrors SET token_enc = ?, bot_id = ?, username = ?, token_changed_at = ?, last_error = NULL, status = CASE WHEN status IN ('invalid','paused') THEN 'active' ELSE status END WHERE id = ?").run(encTok(text), String(r.me.id), r.me.username, Date.now(), m.id);
            if (getMirror(m.id).status === "active") startMirror(m.id).catch(() => {});
            return ctx.reply("✅ Токен заменён.");
        }
        const c = canCreateMirror(uid); if (!c.ok) { session.step = "main"; return again(c.err); }
        if (badWord(r.me.first_name) || badWord(r.me.username)) return again("Название бота содержит запрещённый контент.");
        if (MC.mode() === "paid" && !isAdmin(uid)) setConf(`mirror_credit:${uid}`, MC.credits(uid) - 1);
        const ins = db.prepare("INSERT INTO mirrors (owner_id, token_enc, bot_id, username, title, status, created_at) VALUES (?,?,?,?,?,'draft',?)").run(uid, encTok(text), String(r.me.id), r.me.username, String(r.me.first_name).slice(0, 64), Date.now());
        session.mirId = Number(ins.lastInsertRowid); session.mirQ = [...WIZ];
        await ctx.reply(`✅ Бот принят: <b>${esc(r.me.first_name)}</b> (@${esc(r.me.username)})`, { parse_mode: "HTML" });
        return wizNext(ctx, session);
    }
    const m = getMirror(session.mirId); if (!m || m.owner_id !== uid) { session.step = "main"; return; }
    if (step === "mir_f") {
        const r = setMirrorField(m.id, session.mirField, text); if (!r.ok) return again(r.err);
        return wizNext(ctx, session);
    }
    if (step === "mir_gm") {
        const mt = /^(\+)?\s*(\d+(?:[.,]\d+)?)\s*(%)?$/.exec(text); if (!mt || (!mt[1] && !mt[3])) return again("Формат: «20%» или «+1.5»");
        db.prepare("UPDATE mirrors SET markup_mode = ?, markup_value = ? WHERE id = ?").run(mt[3] ? "pct" : "fixed", Math.min(1000, Number(mt[2].replace(",", "."))), m.id);
        return wizNext(ctx, session);
    }
    if (step === "mir_banner") { if (text === "-") return wizNext(ctx, session); return again("Пришлите фото/GIF/видео или нажмите «Пропустить»."); }
}
bot.on(["photo", "animation", "video"], async (ctx) => {
    const s = getSession(ctx.from.id);
    if (s.step !== "mir_banner") return;
    const m = getMirror(s.mirId); if (!m || m.owner_id !== String(ctx.from.id)) return;
    const r = await setMirrorBanner(ctx, m.id, false);
    if (!r.ok) return ctx.reply("⚠️ " + r.err);
    await ctx.reply("✅ Баннер сохранён.");
    return wizNext(ctx, s);
});
bot.action(/^paybal_(\w+)$/, async (ctx) => {   // оплата в основном боте заработком зеркала
    const r = mirrorPayFromBalance(ctx.from.id, ctx.match[1]);
    if (!r.ok) return ctx.answerCbQuery(r.err, { show_alert: true }).catch(() => {});
    await safeEdit(ctx, payDone(ctx.match[1], r.until), kbBack); return ctx.answerCbQuery("Оплачено с баланса зеркала").catch(() => {});
});

// ==================== ЗЕРКАЛА: АДМИН-ПАНЕЛЬ ОСНОВНОГО БОТА ====================
const mdm = (t, d) => Markup.button.callback(t, d);
const MODE_NAMES = { open: "открыто всем", allow: "по разрешению", paid: "за плату" };
function madmHome() {
    const c = (w) => db.prepare(`SELECT COUNT(*) c FROM mirrors WHERE ${w}`).get().c;
    const pend = db.prepare("SELECT COUNT(*) c FROM mirror_withdrawals WHERE status = 'pending'").get().c;
    return { text: `🪞 <b>Зеркала</b>\n\nВсего: ${c("status <> 'deleted'")} · активных: ${c("status = 'active'")} · заморожено: ${c("status = 'frozen'")}\nЗаявок на вывод: <b>${pend}</b>`, kb: Markup.inlineKeyboard([[mdm("📋 Список", "madm:ls_all_0"), mdm("🟢 Активные", "madm:ls_active_0")], [mdm("⏸ Паузы/невалидные", "madm:ls_paused_0"), mdm("❄️ Замороженные", "madm:ls_frozen_0")], [mdm(`💸 Выводы (${pend})`, "madm:wd"), mdm("📈 Отчёт", "madm:rep")], [mdm("⚙️ Настройки", "madm:set")], [mdm("🔙 Админ-панель", "adm")]]) };
}
function madmSettings() {
    return { text: `⚙️ <b>Настройки зеркал</b>\n\nСоздание: <b>${MODE_NAMES[MC.mode()]}</b>\nЦена создания: ${usd(MC.price())}\nЛимит зеркал на человека: ${MC.limit()}\nПодпись «Работает на Miracle»: ${MC.sign() ? "вкл" : "выкл"}\nМин. вывод: ${usd(MC.minWd())}\nКомиссия платформы с наценки: ${MC.commission()}%\nРассылок в сутки: ${MC.bcDay()}\nКаналов подписки на зеркало: ${MC.maxCh()}\nОбяз. подписка на канал платформы: ${MC.platSub() ? "вкл" : "выкл"}\nРазрешённых пользователей: ${MC.allowed().length}`,
        kb: Markup.inlineKeyboard([[mdm("🔁 Режим создания", "madm:mode"), mdm("💵 Цена создания", "madm:v_mirror_price")], [mdm("👤 Лимит на человека", "madm:v_mirror_limit"), mdm("✍️ Подпись", "madm:sign")], [mdm("💸 Мин. вывод", "madm:v_mirror_min_wd"), mdm("% Комиссия", "madm:v_mirror_commission")], [mdm("📣 Рассылок/сутки", "madm:v_mirror_bc_day"), mdm("🔒 Каналов", "madm:v_mirror_max_ch")], [mdm("📌 Обяз. подписка платформы", "madm:plat")], [mdm("➕ Разрешить ID", "madm:v_allow"), mdm("🚫 Чёрный список слов", "madm:v_blacklist")], [mdm("🔙 Зеркала", "madm:home")]]) };
}
function madmCard(id) {
    const m = getMirror(id); if (!m) return { text: "Не найдено", kb: Markup.inlineKeyboard([[mdm("🔙", "madm:home")]]) };
    const cl = db.prepare("SELECT COUNT(*) c FROM mirror_users WHERE mirror_id = ?").get(id).c, ad = db.prepare("SELECT COALESCE(SUM(base_amount + commission),0) s FROM mirror_sales WHERE mirror_id = ?").get(id).s;
    return { text: `🪞 <b>#${m.id}</b> ${esc(m.title || "")} @${esc(m.username || "")}\nВладелец: <code>${m.owner_id}</code>\nСтатус: ${m.status}${m.frozen_reason ? " (" + esc(m.frozen_reason) + ")" : ""}\nКлиентов: ${cl} · жалоб: ${m.reports}\nОборот: ${usd(m.turnover)} · заработок владельца: ${usd(m.earned)} · баланс ${usd(m.balance)}\nДоход платформы: ${usd(ad)}\nКомиссия: ${mirrorCommission(m)}%${m.commission_pct === null ? " (глобальная/по уровню " + levelOf(m).name + ")" : " (персональная)"}`,
        kb: Markup.inlineKeyboard([[mdm(m.status === "frozen" ? "☀️ Разморозить" : "❄️ Заморозить", `madm:fr_${id}`), mdm("📊 Статистика", `madm:st_${id}`)], [mdm("% Комиссия", `madm:cm_${id}`), mdm("⬆️ Поднять цены до базы", `madm:rp_${id}`)], [mdm("⛔ Бан владельца", `madm:bo_${id}`), mdm("🗑 Удалить", `madm:del_${id}`)], [mdm("🔙 Список", "madm:ls_all_0")]]) };
}
bot.action(/^madm:(.+)$/, async (ctx) => {
    if (!isAdmin(ctx.from.id)) return ctx.answerCbQuery("Нет доступа", { show_alert: true }).catch(() => {});
    const s = getSession(ctx.from.id), d = ctx.match[1], ans = (t, a) => ctx.answerCbQuery(t, a ? { show_alert: true } : undefined).catch(() => {}); let x;
    s.step = "main";
    const E = (p) => safeEdit(ctx, p.text, p.kb);
    if (d === "home") { await ans(); return E(madmHome()); }
    if (d === "set") { await ans(); return E(madmSettings()); }
    if (d === "mode") { const o = ["open", "allow", "paid"]; setConf("mirror_mode", o[(o.indexOf(MC.mode()) + 1) % 3]); await ans(); return E(madmSettings()); }
    if (d === "sign") { setConf("mirror_sign", MC.sign() ? "0" : "1"); await ans(); return E(madmSettings()); }
    if (d === "plat") { setConf("mirror_plat_sub", MC.platSub() ? "0" : "1"); await ans(); return E(madmSettings()); }
    if ((x = /^v_(\w+)$/.exec(d))) { s.step = "madm_val"; s.madmKey = x[1]; await ans(); return ctx.reply(x[1] === "allow" ? "Telegram ID пользователя, которому разрешено создавать зеркала:" : x[1] === "blacklist" ? `Слова через запятую (сейчас: ${esc(MC.blacklist().join(", "))}):` : "Новое значение (число):", { parse_mode: "HTML" }); }
    if ((x = /^ls_(\w+)_(\d+)$/.exec(d))) {
        await ans(); const f = x[1], pg = Number(x[2]), per = 8, w = f === "active" ? "status = 'active'" : f === "paused" ? "status IN ('paused','invalid','draft')" : f === "frozen" ? "status = 'frozen'" : "status <> 'deleted'";
        const tot = db.prepare(`SELECT COUNT(*) c FROM mirrors WHERE ${w}`).get().c, ms = db.prepare(`SELECT * FROM mirrors WHERE ${w} ORDER BY turnover DESC LIMIT ? OFFSET ?`).all(per, pg * per);
        const nav = []; if (pg > 0) nav.push(mdm("◀️", `madm:ls_${f}_${pg - 1}`)); if ((pg + 1) * per < tot) nav.push(mdm("▶️", `madm:ls_${f}_${pg + 1}`));
        return E({ text: `🪞 <b>Зеркала</b> (${tot})`, kb: Markup.inlineKeyboard([...ms.map((m) => [mdm(`#${m.id} @${m.username || "—"} · ${usd(m.turnover)} / ${usd(m.earned)} · ${m.status}`, `madm:c_${m.id}`)]), ...(nav.length ? [nav] : []), [mdm("🔙 Зеркала", "madm:home")]]) });
    }
    if ((x = /^c_(\d+)$/.exec(d))) { await ans(); return E(madmCard(x[1])); }
    if ((x = /^st_(\d+)$/.exec(d))) { const m = getMirror(x[1]); await ans(); return E({ text: statsText(m), kb: Markup.inlineKeyboard([[mdm("🔙", `madm:c_${m.id}`)]]) }); }
    if ((x = /^fr_(\d+)$/.exec(d))) {
        const m = getMirror(x[1]); if (m.status === "frozen") { setMirrorStatus(m.id, "active"); db.prepare("UPDATE mirrors SET frozen_reason = NULL WHERE id = ?").run(m.id); startMirror(m.id).catch(() => {}); mirrorNotify(m, "☀️ Ваше зеркало разморожено.", true); }
        else { setMirrorStatus(m.id, "frozen"); db.prepare("UPDATE mirrors SET frozen_reason = ? WHERE id = ?").run("заморожено администратором", m.id); stopMirror(m.id); mirrorNotify(m, "❄️ Ваше зеркало заморожено администратором.", true); }
        await ans("Готово"); return E(madmCard(m.id));
    }
    if ((x = /^rp_(\d+)$/.exec(d))) {
        const m = getMirror(x[1]); db.prepare("DELETE FROM mirror_prices WHERE mirror_id = ? AND markup_mode = 'abs' AND markup_value < ?").run(m.id, 0);
        mirrorRepriceAll(); await ans("Цены не ниже базовых (проверено)"); return E(madmCard(m.id));
    }
    if ((x = /^cm_(\d+)$/.exec(d))) { s.step = "madm_comm"; s.madmId = Number(x[1]); await ans(); return ctx.reply("Персональная комиссия платформы с наценки, % (0–100), «-» — вернуть глобальную:"); }
    if ((x = /^bo_(\d+)$/.exec(d))) {
        const m = getMirror(x[1]), b = MC.banned(); if (!b.includes(m.owner_id)) { b.push(m.owner_id); setConf("mirror_banned", JSON.stringify(b)); }
        for (const o of mirrorsOf(m.owner_id)) { setMirrorStatus(o.id, "frozen"); db.prepare("UPDATE mirrors SET frozen_reason = 'владелец заблокирован' WHERE id = ?").run(o.id); stopMirror(o.id); }
        await ans("Владелец заблокирован"); return E(madmCard(m.id));
    }
    if ((x = /^del_(\d+)$/.exec(d))) { await ans(); return E({ text: `Удалить зеркало #${x[1]}? Бот будет остановлен.`, kb: Markup.inlineKeyboard([[mdm("Да, удалить", `madm:delok_${x[1]}`), mdm("Нет", `madm:c_${x[1]}`)]]) }); }
    if ((x = /^delok_(\d+)$/.exec(d))) { const m = getMirror(x[1]); stopMirror(m.id); db.prepare("UPDATE mirrors SET status = 'deleted', token_enc = NULL WHERE id = ?").run(m.id); mirrorNotify(m, "🗑 Ваше зеркало удалено администратором.", true); await ans("Удалено"); return E(madmHome()); }
    if (d === "wd") {
        await ans(); const ws = db.prepare("SELECT * FROM mirror_withdrawals WHERE status = 'pending' ORDER BY id LIMIT 10").all();
        return E({ text: `💸 <b>Заявки на вывод</b>\n\n${ws.map((w) => `#${w.id} · зеркало #${w.mirror_id} · <b>${usd(w.amount)}</b>\n${esc(w.requisites || "")}`).join("\n\n") || "Нет заявок"}`, kb: Markup.inlineKeyboard([...ws.map((w) => [mdm(`✅ #${w.id} выплачено`, `madm:wa_${w.id}`), mdm(`❌ #${w.id}`, `madm:wr_${w.id}`)]), [mdm("🔙 Зеркала", "madm:home")]]) });
    }
    if ((x = /^w([ar])_(\d+)$/.exec(d))) {
        const w = mirrorWithdrawResolve(Number(x[2]), x[1] === "a", ctx.from.id, null); await ans(w ? "Готово" : "Уже обработано");
        if (w) { const m = getMirror(w.mirror_id); mirrorNotify(m, x[1] === "a" ? `✅ Вывод #${w.id} на ${usd(w.amount)} выплачен.` : `❌ Вывод #${w.id} отклонён, средства возвращены на баланс.`, true); }
        s.step = "main"; return safeEdit(ctx, ...Object.values((() => { const q = db.prepare("SELECT * FROM mirror_withdrawals WHERE status = 'pending' ORDER BY id LIMIT 10").all(); return { text: `💸 <b>Заявки на вывод</b>\n\n${q.map((w2) => `#${w2.id} · зеркало #${w2.mirror_id} · <b>${usd(w2.amount)}</b>\n${esc(w2.requisites || "")}`).join("\n\n") || "Нет заявок"}`, kb: Markup.inlineKeyboard([...q.map((w2) => [mdm(`✅ #${w2.id} выплачено`, `madm:wa_${w2.id}`), mdm(`❌ #${w2.id}`, `madm:wr_${w2.id}`)]), [mdm("🔙 Зеркала", "madm:home")]]) }; })()));
    }
    if (d === "rep") {
        await ans(); const g = (k) => db.prepare("SELECT COALESCE(SUM(amount),0) s FROM platform_ledger WHERE kind = ?").get(k).s;
        const t = db.prepare("SELECT COUNT(*) c, COALESCE(SUM(amount),0) a, COALESCE(SUM(owner_share),0) o FROM mirror_sales").get(), liab = db.prepare("SELECT COALESCE(SUM(balance),0) s FROM mirrors WHERE status <> 'deleted'").get().s;
        const hold = db.prepare("SELECT COALESCE(SUM(amount),0) s FROM mirror_withdrawals WHERE status = 'pending'").get().s;
        return E({ text: `📈 <b>Отчёт по зеркалам</b>\n\nПродаж: ${t.c} · оборот ${usd(t.a)}\n\n<b>Доход платформы</b>\nБазовые цены: ${usd(g("base"))}\nКомиссии: ${usd(g("commission"))}\nСоздание зеркал: ${usd(g("create_fee"))}\n<b>Итого: ${usd(g("base") + g("commission") + g("create_fee"))}</b>\n\nНачислено владельцам: ${usd(t.o)}\nОбязательства (балансы): ${usd(liab)} + в заявках ${usd(hold)}`, kb: Markup.inlineKeyboard([[mdm("🔙 Зеркала", "madm:home")]]) });
    }
    return ans();
});
async function mirrorAdminText(ctx, session, text) {
    const step = session.step; session.step = "main";
    if (!isAdmin(ctx.from.id)) return;
    if (step === "madm_comm") {
        const m = getMirror(session.madmId); if (!m) return;
        if (text === "-") db.prepare("UPDATE mirrors SET commission_pct = NULL WHERE id = ?").run(m.id);
        else { const v = Number(text.replace(",", ".")); if (!(v >= 0 && v <= 100)) { session.step = step; return ctx.reply("⚠️ 0–100 или «-»"); } db.prepare("UPDATE mirrors SET commission_pct = ? WHERE id = ?").run(v, m.id); }
        const p = madmCard(m.id); return ctx.reply(p.text, { parse_mode: "HTML", ...p.kb });
    }
    if (step === "madm_val") {
        const k = session.madmKey;
        if (k === "allow") { if (!/^\d{4,15}$/.test(text)) { session.step = step; return ctx.reply("⚠️ Нужен числовой ID"); } const a = MC.allowed(); if (!a.includes(text)) a.push(text); setConf("mirror_allowed", JSON.stringify(a)); }
        else if (k === "blacklist") setConf("mirror_blacklist", text.slice(0, 1000));
        else { const v = Number(text.replace(",", ".")); if (!(v >= 0)) { session.step = step; return ctx.reply("⚠️ Нужно число ≥ 0"); } setConf(k, v); }
        const p = madmSettings(); return ctx.reply("✅ Сохранено.\n\n" + p.text, { parse_mode: "HTML", ...p.kb });
    }
}
// ==== MIRRORS END ====

// ==================== ЗАПУСК И ОСТАНОВКА ====================
// Ошибки puppeteer («Target closed» после убийства браузера) не должны валить весь процесс
process.on("unhandledRejection", (e) => console.error("[unhandledRejection]", e && e.message || e));
process.on("uncaughtException", (e) => console.error("[uncaughtException]", e && e.message || e));
bot.launch(() => console.log("🚀 Miracle Bot v4 запущен"));
console.log(`[Engine] Baileys · память ${Math.round(memLimitMB())} МБ (свободно ${Math.round(freeMB())}) · параллельных раундов: ${MAX_PARALLEL}`);
startProxyEngine();
restoreSessions().catch((e) => console.error("[Restore]", e.message));
startAllMirrors().catch((e) => console.error("[Mirror] старт:", e.message));   // все активные зеркала поднимаются из БД
setTimeout(() => { try { mirrorRepriceAll(); } catch { /* ignore */ } }, 5000);

async function shutdown(sig) {
    console.log(`\n${sig}: остановка...`);
    bot.stop(sig);
    stopAllMirrors();
    await Promise.all([...sessions.keys()].map((k) => destroySession(k)));
    db.close();
    process.exit(0);
}
process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
