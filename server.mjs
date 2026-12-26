#!/usr/bin/env bun
/**
 * 开源雷达 · GitHub 收藏本地看板
 * 零第三方依赖，只用 Bun 内置 (Bun.serve / fetch / node:fs)。
 *
 * 启动：  ~/.bun/bin/bun server.mjs            # 默认 127.0.0.1:8788
 * 可选环境变量：
 *   PORT=8788
 *   HOST=127.0.0.1
 *   DATA_DIR=./data
 *   RADAR_DB=/data/radar.db
 *   SESSION_SECRET=...        # 可选；不设则由 db 里自动生成并持久化
 *
 * 鉴权：首次访问进入登录页，必须填写有效 GitHub token 才能进入。
 *   token 校验通过后写入 SQLite（AES-GCM 加密，密钥派生自 SESSION_SECRET），
 *   并以 HttpOnly Cookie 维持会话。环境变量 GITHUB_TOKEN 存在时作为兜底。
 *   数据目录下若无有效 token，接口一律 401。
 */
import { Database } from "bun:sqlite";
import { readFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { join, dirname, extname, normalize as pnorm } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import { ruleDigest } from "./lib/rules.mjs";
import { readRate, mergeRate, rateFor, rateText } from "./lib/ratelimit.mjs";
import {
  pickKeyFiles, buildMessages, validateAiConfig, resolveBaseUrl, normalizeModels,
  matchProvider, AI_PRESETS, DEFAULT_EXTRA_PROMPT, explainConnError,
  buildEnrichMessages, parseEnrichResult,
} from "./lib/ai.mjs";
import {
  parseProxyUrl, configureProxy, outboundFetch, proxyStatus, testProxy,
} from "./lib/proxy.mjs";
// 查询参数统一收敛：NaN / 越界都回落到默认，不让脏输入进 SQL 或纯函数
function clampNum(v, fallback, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, Math.trunc(n)));
}

import { stagnation, cleanupCandidates, forkLag, forkLagText, similarTo } from "./lib/insight.mjs";
import { DISCOVER_DEFAULTS, DISCOVER_NOTE, buildDiscoverQuery } from "./lib/discover.mjs";
import {
  TRENDING_LANGUAGES, SINCE_META, normalizeSince, normalizeTrendingLang,
  trendingLangPath, parseTrendingHtml, buildTrendingFallbackQuery,
} from "./lib/trending.mjs";
import {
  clampInterval, msUntilNext, humanInterval,
  DEFAULT_INTERVAL_MIN, MIN_INTERVAL_MIN, MAX_INTERVAL_MIN,
  autoSyncRuntime as libAutoSyncRuntime,
} from "./lib/schedule.mjs";

const ROOT = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8788);
const HOST = process.env.HOST || "127.0.0.1";
// RADAR_DB 可指定完整 db 文件路径（测试用），DATA_DIR 可指定目录，默认 ./data/radar.db
const DATA_DIR = process.env.RADAR_DB ? dirname(process.env.RADAR_DB) : (process.env.DATA_DIR || join(ROOT, "data"));
const DB_FILE = process.env.RADAR_DB || join(DATA_DIR, "radar.db");
const PUBLIC_DIR = join(ROOT, "public");
const ENV_TOKEN = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "").trim();
// 可用 RADAR_GH 指向 mock 服务做端到端测试，默认官方 API
const GH = process.env.RADAR_GH || "https://api.github.com";

if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });

/* ---------------------------------------------------------------- 数据库 */
// 启动即自检：打不开就明确报错退出，不要带着坏库跑（否则错误会在同步时才以
// 「配额用尽」之类的假象暴露出来）。目录被外部删掉时 WAL 也会锁死。
let db;
try {
  db = new Database(DB_FILE, { create: true });
  db.exec("PRAGMA journal_mode=WAL;");
  // 显式声明同步级别。WAL 模式下 SQLite 的默认值本来就是 NORMAL（实测
  // `PRAGMA journal_mode=WAL; PRAGMA synchronous` → 1），但这不是文档保证的
  // 组合，写出来才不会被将来换 pragma 顺序时悄悄改回 FULL。
  // NORMAL 在 WAL 下的代价是「断电可能丢最后若干事务」，对本项目可接受：
  // 数据全部可从 GitHub 重新同步。
  db.exec("PRAGMA synchronous=NORMAL;");
  // busy_timeout 默认是 0（实测 `PRAGMA busy_timeout` → 0），意味着另一进程
  // （备份脚本、sqlite3 CLI、群晖的自动快照）短暂持锁时，这里会直接抛
  // SQLITE_BUSY 而不是等一会儿。同步写库是长任务，必须容忍这种瞬时争用。
  db.exec("PRAGMA busy_timeout=5000;");
  db.query("SELECT 1").get();
} catch (e) {
  console.error(`[fatal] 数据库打不开：${DB_FILE}\n        ${e.message}`);
  console.error(`        检查目录是否存在、进程是否有写权限；若为测试实例先用 RADAR_DB 指向可写路径。`);
  process.exit(1);
}
db.exec(`
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT
);
CREATE TABLE IF NOT EXISTS repos (
  id            INTEGER PRIMARY KEY,          -- github repo id
  full_name     TEXT NOT NULL,
  owner         TEXT,
  name          TEXT,
  html_url      TEXT,
  description   TEXT,
  homepage      TEXT,
  language      TEXT,
  topics        TEXT,       -- JSON array
  stars         INTEGER DEFAULT 0,
  forks         INTEGER DEFAULT 0,
  issues        INTEGER DEFAULT 0,
  watchers      INTEGER DEFAULT 0,
  size_kb       INTEGER DEFAULT 0,
  license       TEXT,
  archived      INTEGER DEFAULT 0,
  is_fork       INTEGER DEFAULT 0,
  created_at    TEXT,
  pushed_at     TEXT,
  starred_at    TEXT,
  source        TEXT,       -- 'starred' | 'fork'
  upstream      TEXT,       -- fork 的上游 full_name
  readme        TEXT,       -- markdown，懒加载
  digest        TEXT,       -- 中文简介（规则或 AI 生成）
  digest_src    TEXT,       -- 'rule' | 'ai' | 'manual'
  fetched_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_repos_source ON repos(source);
CREATE INDEX IF NOT EXISTS idx_repos_stars  ON repos(stars DESC);
CREATE INDEX IF NOT EXISTS idx_repos_pushed ON repos(pushed_at DESC);
`);
// 轻量迁移：老库补列。SQLite 的 ADD COLUMN 不能带 NOT NULL 无默认值，全部给默认。
function addColumn(table, col, ddl) {
  const cols = db.query(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}
addColumn("repos", "upstream", "upstream TEXT");
addColumn("repos", "note", "note TEXT");                       // 手写备注，独立于 digest
addColumn("repos", "toread", "toread INTEGER DEFAULT 0");      // 待读队列
addColumn("repos", "opened_at", "opened_at TEXT");             // 首次打开详情的时间
addColumn("repos", "open_count", "open_count INTEGER DEFAULT 0"); // 打开次数，清理建议要用
addColumn("repos", "dropped", "dropped INTEGER DEFAULT 0");    // 放弃标记（与 hidden 不同，不动 star）
addColumn("repos", "dropped_at", "dropped_at TEXT");
addColumn("repos", "fork_behind", "fork_behind INTEGER");      // fork 落后上游 commit 数，null=未比对
addColumn("repos", "fork_ahead", "fork_ahead INTEGER");
addColumn("repos", "fork_checked_at", "fork_checked_at TEXT");
addColumn("repos", "branch", "branch TEXT");
addColumn("repos", "last_seen_at", "last_seen_at TEXT");   // 本轮同步里最后一次被上游列到的时间
addColumn("repos", "detached", "detached INTEGER DEFAULT 0"); // 上游已无此 star/fork（远端取消或仓库删了）
addColumn("repos", "detached_at", "detached_at TEXT");     // 首次发现它消失的时间
db.exec(`CREATE INDEX IF NOT EXISTS idx_repos_dropped ON repos(dropped);`);
addColumn("repos", "ai_summary", "ai_summary TEXT");
addColumn("repos", "is_starred", "is_starred INTEGER DEFAULT 0");
addColumn("repos", "is_own", "is_own INTEGER DEFAULT 0");
addColumn("repos", "is_private", "is_private INTEGER DEFAULT 0");
addColumn("repos", "default_branch", "default_branch TEXT");
db.exec(`CREATE INDEX IF NOT EXISTS idx_repos_flags ON repos(is_starred, is_own, is_fork, detached);`);
db.exec(`
CREATE TABLE IF NOT EXISTS trending_cache (
  cache_key TEXT PRIMARY KEY,
  since TEXT NOT NULL,
  language TEXT NOT NULL,
  source TEXT NOT NULL,
  payload TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tags (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  name   TEXT UNIQUE NOT NULL,
  color  TEXT,
  kind   TEXT DEFAULT 'manual',   -- manual | auto | ai
  sort   INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS repo_tags (
  repo_id INTEGER NOT NULL,
  tag_id  INTEGER NOT NULL,
  source  TEXT DEFAULT 'manual',  -- manual | auto | ai
  PRIMARY KEY (repo_id, tag_id)
);
CREATE INDEX IF NOT EXISTS idx_repo_tags_tag ON repo_tags(tag_id);
CREATE INDEX IF NOT EXISTS idx_repos_detached_dropped ON repos(detached, dropped, source);
CREATE TABLE IF NOT EXISTS hidden (
  repo_id INTEGER PRIMARY KEY,
  at      TEXT
);
CREATE TABLE IF NOT EXISTS releases (
  repo_id     INTEGER NOT NULL,
  tag         TEXT,
  name        TEXT,
  published_at TEXT,
  url         TEXT,
  checked_at  TEXT,
  body        TEXT,
  PRIMARY KEY (repo_id)
);
CREATE TABLE IF NOT EXISTS events (
  id    INTEGER PRIMARY KEY AUTOINCREMENT,
  at    TEXT,
  level TEXT,
  msg   TEXT
);
`);
addColumn("releases", "body", "body TEXT");
// 一次性幂等回填：老库 source='starred' / 'fork' / 'own' → 多身份位
if (!db.query("SELECT v FROM meta WHERE k='migrated_v3_flags'").get()?.v) {
  db.transaction(() => {
    db.exec(`UPDATE repos SET is_starred=1 WHERE source='starred' AND COALESCE(detached,0)=0 AND COALESCE(is_starred,0)=0;`);
    db.exec(`UPDATE repos SET is_own=1, is_fork=1 WHERE source='fork' AND COALESCE(detached,0)=0;`);
    db.exec(`UPDATE repos SET is_own=1 WHERE source='own' AND COALESCE(detached,0)=0;`);
    db.exec(`UPDATE repos SET default_branch=branch WHERE (default_branch IS NULL OR default_branch='') AND branch IS NOT NULL AND branch!='';`);
    db.query("INSERT OR REPLACE INTO meta (k, v) VALUES ('migrated_v3_flags', ?)").run(new Date().toISOString());
  })();
}
// 标签两级分组：parent 为空表示顶层。必须在建表之后调用，否则 PRAGMA 查不到表，
// addColumn 会以为列不存在而去 ALTER 一张不存在的表（或被 IF NOT EXISTS 静默吞掉）。
addColumn("tags", "parent", "parent TEXT");
db.exec(`CREATE INDEX IF NOT EXISTS idx_tags_parent ON tags(parent);`);

const now = () => new Date().toISOString();
// events 表只在 log() 里按条数节流清理：broadcast() 一轮同步会被调 20~30 次，
// 原来每次都跑一条 DELETE FROM events，等于每同步几十个仓库就白写一次事务。
// 这里改为每插入 100 条才清一次，效果相同（表规模封顶在 ~2100 行），写入少两个数量级。
let eventsSincePrune = 0;
function log(level, msg) {
  try {
    db.query("INSERT INTO events (at, level, msg) VALUES (?,?,?)").run(now(), level, String(msg).slice(0, 2000));
    if (++eventsSincePrune >= 100) {
      eventsSincePrune = 0;
      db.query("DELETE FROM events WHERE id <= (SELECT MAX(id)-2000 FROM events)").run();
    }
  } catch {}
  console.log(`[${level}] ${msg}`);
}
const getMeta = (k, d = null) => {
  const r = db.query("SELECT v FROM meta WHERE k=?").get(k);
  return r ? r.v : d;
};
const LOGIN = () => process.env.RADAR_LOGIN || getMeta("login") || "";
const setMeta = (k, v) =>
  db.query("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, String(v));

/* ------------------------------------------------------------ 出口代理存储 */
const PROXY_ENV = () =>
  (process.env.RADAR_PROXY || "").trim() || (process.env.HTTPS_PROXY || process.env.HTTP_PROXY || "").trim();
const proxyFromEnv = () => !!PROXY_ENV();

// 代理串带凭证，与 ai_key 同样走 AES-GCM 存 auth 表；空值代表直连
function proxyUrlStored() {
  const row = db.query("SELECT v FROM auth WHERE k='proxy_url'").get();
  return row ? decToken(row.v) : "";
}
function saveProxyUrl(raw) {
  const v = String(raw || "").trim();
  if (!v) return db.query("DELETE FROM auth WHERE k='proxy_url'").run();
  db.query("INSERT INTO auth (k,v) VALUES ('proxy_url',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(encToken(v));
}
// 给前端的状态：只回显打码后的地址，绝不把凭证送回浏览器
function proxyView() {
  const st = proxyStatus();
  const fromEnv = proxyFromEnv();
  return {
    url: st.url,
    display: st.display,
    scheme: st.scheme,
    enabled: st.enabled,
    bridge_port: st.bridge_port,
    from_env: fromEnv,
    // 容器里的 127.0.0.1 指向容器自身，前端据此提示「要填宿主地址」
    in_docker: IN_DOCKER,
  };
}

/* ---------------------------------------------------------------- 鉴权 */
// 会话密钥：优先环境变量；否则首次启动生成并持久化到 db（data 卷里，容器重建不失效）
const SECRET = (process.env.SESSION_SECRET || "").trim();

// token 加密：AES-256-GCM，密钥由 SESSION_SECRET（或自动生成的库内密钥）派生。
// 库内密钥存在 auth 表 k='secret'，不是 meta 表——曾写成 getMeta("auth_secret")，
// 读不到就静默退化成固定字符串 "radar:null"，等于没加密。
const authSecret = () => db.query("SELECT v FROM auth WHERE k='secret'").get()?.v || "";
function deriveKey() {
  const base = SECRET || authSecret();
  if (!base) {
    console.error("[fatal] 缺少加密密钥（SESSION_SECRET 与 auth.secret 均为空），拒绝启动");
    process.exit(1);
  }
  return createHash("sha256").update("radar:" + base).digest();
}
function encToken(plain) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", deriveKey(), iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return b64u(Buffer.concat([iv, c.getAuthTag(), enc]));
}
function decToken(blob) {
  return decTokenWith(blob, deriveKey());
}
function decTokenWith(blob, key) {
  try {
    const raw = unb64u(blob);
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const enc = raw.subarray(28);
    const d = createDecipheriv("aes-256-gcm", key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(enc), d.final()]).toString("utf8");
  } catch {
    return "";
  }
}

initAuthTables();
const SESSION_COOKIE = "radar_sid";
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 30;   // 30 天

function b64u(buf) {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unb64u(str) {
  return Buffer.from(String(str).replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

// 会话表
function initAuthTables() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS auth (
      k TEXT PRIMARY KEY,
      v TEXT
    );
    CREATE TABLE IF NOT EXISTS sessions (
      sid     TEXT PRIMARY KEY,
      login   TEXT,
      at      INTEGER,
      exp     INTEGER
    );
  `);
  // 自动生成并持久化密钥（仅当没设 SESSION_SECRET）
  const has = db.query("SELECT v FROM auth WHERE k='secret'").get();
  if (!has) db.query("INSERT INTO auth (k,v) VALUES ('secret',?)").run(randomBytes(32).toString("hex"));
  migrateLegacyToken();
}

// 密钥来源曾写错（读 meta 表读不到），旧密文实际用固定密钥 "radar:null" 加密。
// 修好来源后旧密文解不开，这里做一次性迁移：旧密钥解密 → 新密钥重加密。
function migrateLegacyToken() {
  const row = db.query("SELECT v FROM auth WHERE k='token'").get();
  if (!row) return;
  if (decTokenWith(row.v, deriveKey())) return;   // 新密钥能解，无需迁移
  const legacyBase = "null";
  const legacyKey = createHash("sha256").update("radar:" + legacyBase).digest();
  const plain = decTokenWith(row.v, legacyKey);
  if (!plain) {
    log("warn", "已存 token 无法用新旧任一密钥解密，需重新登录");
    db.query("DELETE FROM auth WHERE k='token'").run();
    return;
  }
  db.query("UPDATE auth SET v=? WHERE k='token'").run(encToken(plain));
  log("info", "已用新密钥重新加密已存 token");
}

let runtimeToken = "";     // 解密后的 token，进程内存里常驻
function loadStoredToken() {
  const row = db.query("SELECT v FROM auth WHERE k='token'").get();
  if (!row) return "";
  return decToken(row.v);
}
function storeToken(token, login) {
  db.query("INSERT INTO auth (k,v) VALUES ('token',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
    .run(encToken(token));
  if (login) db.query("INSERT INTO auth (k,v) VALUES ('login',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(login);
}
function maskProxyUrl(raw) {
  return String(raw || "").replace(/\/\/([^/@]+)@/, "//***@");
}

// 当前生效 token：环境变量 > 登录时保存的
function currentToken() {
  return ENV_TOKEN || runtimeToken || "";
}

/* ---------------------------------------------------------------- AI 配置
   key 存在 auth 表（与 GitHub token 同一套 AES-256-GCM），meta 表只存不含密钥的字段。
   读取时 key 永远只回 "已配置/未配置"，绝不落到 HTTP 响应里。            */
// 是否跑在容器里（Docker 会在根目录建 /.dockerenv）。用来判断用户填 127.0.0.1
// 时该不该提示换成 host.docker.internal —— 容器内回环地址是容器自己，
// 访问不到宿主上的 Ollama / one-api / magpie 之类服务。
const IN_DOCKER = existsSync("/.dockerenv");

const AI_DEFAULTS = {
  enabled: false,
  base_url: "https://api.deepseek.com/v1",
  model: "deepseek-chat",
  max_tokens: 2000,
  temperature: 0.2,
  // 默认就带一套「GitHub 项目分析专家」的方法论，用户不必自己想怎么问。
  // 存的是默认值本身而不是空串：否则设置页显示空文本框，用户以为没配置。
  extra_prompt: DEFAULT_EXTRA_PROMPT,
};
function getAiConfig() {
  const cfg = { ...AI_DEFAULTS };
  for (const k of Object.keys(AI_DEFAULTS)) {
    const v = getMeta(`ai_${k}`);
    if (v === null || v === undefined) continue;
    if (typeof AI_DEFAULTS[k] === "number") cfg[k] = Number(v);
    else if (typeof AI_DEFAULTS[k] === "boolean") cfg[k] = v === "true" || v === "1";
    else cfg[k] = v;
  }
  cfg.has_key = !!db.query("SELECT v FROM auth WHERE k='ai_key'").get();
  return cfg;
}
function setAiKey(plain) {
  const s = String(plain || "").trim();
  if (!s) return db.query("DELETE FROM auth WHERE k='ai_key'").run();
  db.query("INSERT INTO auth (k,v) VALUES ('ai_key',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(encToken(s));
}
function aiKey() {
  const row = db.query("SELECT v FROM auth WHERE k='ai_key'").get();
  return row ? decToken(row.v) : "";
}

// 单仓对话上下文缓存：同一个仓库同一份 README 不必每次重拉文件树。
// 只放进程内存，重启即失效（README 会变，长期缓存反而会答错）。
const aiCtxCache = new Map();   // repo_id -> { readme, tree, files, at }
const AI_CTX_TTL_MS = 10 * 60 * 1000;
// 每条缓存持有整份 README（≤200KB）+ 全量文件树 + 最多 6 个关键文件全文。
// 没有上限时，一晚问过几十个仓库就是几十 MB 常驻，且过期条目只有被再次访问才覆盖、
// 从不删除。这里同时限条数与总字符数，按写入顺序淘汰最旧的。
const AI_CTX_MAX = 12;
const AI_CTX_MAX_CHARS = 6 * 1024 * 1024;
function aiCtxSize(ctx) {
  let n = (ctx.readme || "").length;
  for (const v of Object.values(ctx.files || {})) n += (v || "").length;
  return n + (ctx.tree?.length || 0) * 40;
}
function aiCtxPut(id, ctx) {
  // 先清过期项，再按序淘汰，最后保证本次一定写入
  const nowMs = Date.now();
  for (const [k, v] of aiCtxCache) if (nowMs - v.at >= AI_CTX_TTL_MS) aiCtxCache.delete(k);
  aiCtxCache.delete(id);
  aiCtxCache.set(id, ctx);
  let total = 0;
  for (const v of aiCtxCache.values()) total += aiCtxSize(v);
  while (aiCtxCache.size > AI_CTX_MAX || (total > AI_CTX_MAX_CHARS && aiCtxCache.size > 1)) {
    const oldest = aiCtxCache.keys().next().value;
    if (oldest === id) break;
    total -= aiCtxSize(aiCtxCache.get(oldest));
    aiCtxCache.delete(oldest);
  }
}

async function aiRepoContext(row, { wantTree = true } = {}) {
  const hit = aiCtxCache.get(row.id);
  if (hit && Date.now() - hit.at < AI_CTX_TTL_MS) return hit;
  const readme = await fetchReadme(row).catch(() => "");
  let tree = [];
  let files = {};
  if (wantTree && currentToken()) {
    try {
      const repo = await gh(`/repos/${row.full_name}`);
      const branch = repo?.default_branch || "main";
      const t = await gh(`/repos/${row.full_name}/git/trees/${branch}?recursive=1`);
      tree = (t?.tree || []).filter((x) => x.type === "blob").map((x) => x.path);
      for (const f of pickKeyFiles(tree, 6)) {
        const encPath = f.split("/").map(encodeURIComponent).join("/");
        const blob = await gh(`/repos/${row.full_name}/contents/${encPath}?ref=${encodeURIComponent(branch)}`, { accept: "application/vnd.github.raw", raw: true });
        if (typeof blob === "string") files[f] = blob.length > 60000 ? blob.slice(0, 60000) + "\n…（已截断）" : blob;
      }
    } catch (e) {
      log("warn", `拉取 ${row.full_name} 结构失败：${e.message}`);
    }
  }
  const ctx = { readme, tree, files, at: Date.now() };
  aiCtxPut(row.id, ctx);
  return ctx;
}

// URL 里可能带 key（https://x/v1?key=sk-...）或 userinfo，落日志前剥掉
function safeUrlForLog(u) {
  try { const x = new URL(String(u)); return x.origin + x.pathname; } catch { return "(invalid)"; }
}
// 上游错误体 / 配置值里可能出现的凭据，落库与下发前一律打码
function redactSecrets(s) {
  return String(s ?? "").replace(/(sk-|Bearer\s+|gh[pousr]_|github_pat_|api[_-]?key["'=:\s]*)[A-Za-z0-9_\-]{8,}/gi, "$1***");
}

// OpenAI 兼容的 chat/completions，一套配置覆盖 DeepSeek / 通义 / Kimi / Ollama / oneAPI
async function aiChat(messages, cfg) {
  const key = aiKey();
  if (!key) throw new Error("未配置 AI API Key（在「AI 设置」里填）");
  const url = `${resolveBaseUrl(cfg.base_url)}/chat/completions`;
  let res;
  try {
    res = await outboundFetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model: cfg.model,
        messages,
        max_tokens: Number(cfg.max_tokens) || 2000,
        // ?? 对 NaN 不生效（NaN ?? 0.2 仍是 NaN，JSON.stringify 后成 null），
        // 温度被写脏时上游会收到 "temperature": null。用 isFinite 收口到 0..2。
        temperature: (() => { const t = Number(cfg.temperature); return Number.isFinite(t) ? Math.min(2, Math.max(0, t)) : 0.2; })(),
        stream: false,
      }),
      signal: AbortSignal.timeout(120000),
    });
  } catch (e) {
    // Bun 的 fetch 连不上时只给一句英文 "Unable to connect. Is the computer able to access the url?"，
    // 用户完全看不出是「容器里的 127.0.0.1 是容器自己」。
    throw new Error(explainConnError(e, cfg.base_url, { inDocker: IN_DOCKER }));
  }
  const text = await res.text();
  if (!res.ok) {
    // 中转站常把真实原因塞在 body 里，别只报状态码
    // 错误体是上游给的，可能回显我们发出的 Authorization（中转站常见 sk-...abcd）。
    // 这条消息会 log 进 events 表并随 recent_events 下发前端，必须先脱敏再往下传。
    let msg = redactSecrets(text.slice(0, 400));
    try { const j = JSON.parse(text); msg = redactSecrets(String(j.error?.message || j.message || msg)); } catch {}
    throw new Error(`AI 接口 ${res.status}：${msg}`);
  }
  let data;
  try { data = JSON.parse(text); } catch { throw new Error("AI 接口返回的不是 JSON"); }
  const choice = data?.choices?.[0] || {};
  const content = choice.message?.content;
  const reasoning = choice.message?.reasoning_content;
  if (!content) {
    // 推理模型（deepseek-v4 / o 系列 / QwQ 等）先输出 reasoning_content 再给 content。
    // max_tokens 太小的话 token 全花在思考上，content 就是 null —— 直接报「返回空内容」
    // 会让人以为是地址或 key 错了。实测 magpie 的 group/smart-split 在 max_tokens=20 时
    // 必然踩这条，2000 时正常返回。
    if (reasoning) {
      throw new Error(
        `AI 只输出了思考过程、没有正文（当前上限 ${Number(cfg.max_tokens) || 2000} tokens）。` +
        `推理模型要先花 token 思考，把这个值调大（建议 2000 以上）再试。`
      );
    }
    if (choice.finish_reason === "length") {
      throw new Error(`AI 输出被截断（max_tokens=${Number(cfg.max_tokens) || 2000}），调大后重试。`);
    }
    throw new Error("AI 返回空内容");
  }
  return { content, usage: data.usage || null, model: data.model || cfg.model };
}

function parseCookies(req) {
  const h = req.headers.get("cookie") || "";
  const out = {};
  for (const part of h.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const raw = part.slice(i + 1).trim();
    // decodeURIComponent 遇到畸形百分号（%zz、%E4）会抛 URIError。这个函数在鉴权门
    // 之前被调用、整体不在 try 里，一个坏 cookie 就能让全站 500。坏值按原文保留。
    try { out[k] = decodeURIComponent(raw); } catch { out[k] = raw; }
  }
  return out;
}
function newSession(login) {
  // 会话只增不删：sessionInfo 只在「这个 sid 又被访问到且已过期」时才删，
  // 再也没人带着它访问的过期 sid 会永久留在表里，TTL 形同虚设。
  // 顺手把同一用户此前登录留下的旧 sid 清掉——否则每次登录都多一条有效会话。
  db.query("DELETE FROM sessions WHERE exp < ? OR login = ?").run(Date.now(), login);
  const sid = randomBytes(24).toString("hex");
  const at = Date.now();
  db.query("INSERT INTO sessions (sid,login,at,exp) VALUES (?,?,?,?)").run(sid, login, at, at + SESSION_TTL_MS);
  return sid;
}
function sidFromReq(req) {
  return parseCookies(req)[SESSION_COOKIE] || "";
}
function sessionInfo(req) {
  const sid = sidFromReq(req);
  if (!sid) return null;
  const row = db.query("SELECT * FROM sessions WHERE sid=?").get(sid);
  if (!row) return null;
  // 必须防 NaN：exp 缺失时 Number(null)=0 尚可，但脏数据会算出 NaN，
  // 而 NaN < Date.now() 恒为 false —— 过期会话反而永远有效。
  const exp = Number(row.exp);
  if (!Number.isFinite(exp) || exp < Date.now()) {
    db.query("DELETE FROM sessions WHERE sid=?").run(sid);
    return null;
  }
  return row;
}
// 启动时把库里加密保存的 token 解出来常驻内存
runtimeToken = loadStoredToken();

// 顺手清掉过期会话。sessionInfo 只在「某个 sid 又被带着访问且已过期」时才删它，
// 再没人用的过期 sid 会永久留在表里，TTL 形同虚设。
db.query("DELETE FROM sessions WHERE exp < ?").run(Date.now());


/* ---------------------------------------------------------------- GitHub 客户端 */
// 配额按资源分桶（core 5000/h、search 30/min …）。曾经是一个全局变量存「最后一次响应的头」，
// 于是搜索后跑一次同步，界面就在「搜索配额」处显示 core 的 5000——见 lib/ratelimit.mjs 注释。
let rates = {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function gh(path, { retry = 3, accept, raw = false, maxWaitMs = 15 * 60 * 1000 } = {}) {
  const url = path.startsWith("http") ? path : GH + path;
  for (let attempt = 0; attempt <= retry; attempt++) {
    const headers = {
      "User-Agent": "open-source-radar/1.0",
      Accept: accept || "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    const tk = currentToken();
    if (tk) headers.Authorization = `Bearer ${tk}`;
    let res;
    try {
      // 没有超时会一直挂到 undici 的 300s 默认值，前端只看到 "fetch failed"。
      // GitHub 单次响应极少超过 15s，超时就当网络错误重试。
      res = await outboundFetch(url, { headers, signal: AbortSignal.timeout(15000) });
    } catch (e) {
      const why = e.name === "TimeoutError" ? "15s 超时" : e.message;
      if (attempt === retry) throw new Error(`网络错误 ${url}: ${why}（已重试 ${retry} 次）`);
      await sleep(800 * (attempt + 1));
      continue;
    }
    const rl = (n) => res.headers.get(`x-ratelimit-${n}`);
    rates = mergeRate(rates, readRate(res.headers));
    if (res.status === 304) return { notModified: true };
    if (res.ok) {
      const remaining = Number(rl("remaining") ?? 1);
      const isSearch = url.includes("/search/");
      // 用 search 桶自己的 reset，不能拿全局值——core 的 reset 在一小时后，
      // 拿它算等待会让「搜索配额仅剩 1」时白等一小时。
      const searchBucket = rateFor(rates, "search");
      // 配额将尽时要在「下次请求」前等，而不是扔掉这次已经成功拿到的响应再重发：
      // 搜索结果是分页的，重发会得到不同 offset 的内容，丢页比等待更糟。
      const wantRaw = raw || accept === "application/vnd.github.raw";
      const data = wantRaw ? await res.text() : await res.json();
      if (remaining <= 2 && searchBucket?.reset && isSearch) {
        const wait = Math.max(0, searchBucket.reset - Date.now());
        if (wait > 0 && wait < 15 * 60 * 1000) {
          log("warn", `搜索配额仅剩 ${remaining}，本次结果已保留，等待 ${Math.round(wait / 1000)}s 后再请求`);
          await sleep(wait + 300);
        }
      }
      return data;
    }
    if (res.status === 403 || res.status === 429) {
      // 403 不都是限流：GitHub 会用同一个状态码表示
      //   · 仓库被 TOS 封禁（"Repository access blocked" + reason:"tos"）
      //   · 无权限 / token 缺 scope（"Resource not accessible by integration"）
      //   · 二级限流（"You have exceeded a secondary rate limit"）
      // 只有最后一种值得等待重试。把永久拒绝当成限流会白等 3×900s 并把
      // 界面谎报成「配额用尽」——2022 被封的 littlepawn/GLaDOS-CheckIn 就踩过。
      const bodyText = await res.text().catch(() => "");
      const rlRemain = Number(res.headers.get("x-ratelimit-remaining") ?? -1);
      const isSecondary = /secondary rate limit|abuse detection/i.test(bodyText);
      const isRateLimited = res.status === 429 || isSecondary || rlRemain === 0;
      if (!isRateLimited) {
        const blocked = /repository access blocked/i.test(bodyText);
        const reason = (bodyText.match(/"reason"\s*:\s*"([^"]+)"/) || [])[1];
        const kind = blocked ? `仓库被 GitHub 封禁${reason ? `（reason: ${reason}）` : ""}` : `拒绝访问（可能是 token 无权限）`;
        log("warn", `${kind}：${url}`);
        return { forbidden: true, status: res.status, message: `${kind}：${bodyText.slice(0, 160)}` };
      }
      // 限流等待用「当前请求所属资源」的 reset，取不到再退到 core，最后退到 60s。
      const bucket = rateFor(rates, res.headers.get("x-ratelimit-resource") || "core") || rateFor(rates, "core");
      const wait = bucket?.reset ? Math.max(1000, bucket.reset - Date.now()) : 60000;
      const retryAfter = Number(res.headers.get("retry-after") || 0) * 1000;
      const delay = retryAfter || Math.min(wait + 500, 15 * 60 * 1000);
      if (attempt === retry) {
        throw new Error(`GitHub 限速 ${res.status} ${url} ${bodyText.slice(0, 200)}`);
      }
      // 请求路径（搜索、收编）等不了 15 分钟：超上限就当场报错，让前端提示用户稍后再试。
      if (delay > maxWaitMs) {
        throw new Error(`GitHub ${res.status} 限速，需等约 ${Math.ceil(delay / 60000)} 分钟后重试`);
      }
      if (!currentToken() && attempt === 0) {
        const mins = Math.max(1, Math.ceil((delay + 1000) / 60000));
        throw new Error(
          `GitHub ${res.status} 限速（匿名 60 次/小时，已用尽，约 ${mins} 分钟后恢复）。` +
          `建议配 GITHUB_TOKEN=ghp_xxx 后重启，配额变 5000 次/小时。原始返回：${bodyText.slice(0, 120)}`
        );
      }
      log("warn", `GitHub ${res.status} 限速 ${url}，等待 ${Math.round(delay / 1000)}s 重试 (${attempt + 1}/${retry})`);
      syncState.phase = `触发限流，等待 ${Math.round(delay / 1000)}s 后重试（${attempt + 1}/${retry}）`;
      syncState.retry_at = Date.now() + delay;
      broadcast({ type: "progress", ...syncState });
      await sleep(delay);
      syncState.retry_at = null;
      continue;
    }
    if (res.status === 404) return { notFound: true };
    const body = await res.text().catch(() => "");
    if (attempt === retry) throw new Error(`GitHub ${res.status} ${url} ${body.slice(0, 200)}`);
    await sleep(500 * (attempt + 1));
  }
  throw new Error(`GitHub 请求失败 ${url}`);
}

async function paged(path, onPage, { maxPages = 50, perPage = 100, accept } = {}) {
  let page = 1;
  let total = 0;
  while (page <= maxPages) {
    const sep = path.includes("?") ? "&" : "?";
    const data = await gh(`${path}${sep}per_page=${perPage}&page=${page}`, { accept });
    if (data.notFound) throw new Error(`路径不存在：${path}`);
    if (!Array.isArray(data)) throw new Error(`非预期返回：${path}`);
    if (data.length === 0) break;
    // star+json 返回 {starred_at, repo}；repo 为 null 表示该仓库已删除/转私有/无权限。
    // 绝不能把包装对象当 repo 写入（会撞 repos.full_name NOT NULL 并中断整轮同步）。
    let skipped = 0;
    const items = [];
    for (const x of data) {
      if (!x) { skipped++; continue; }
      const repo = x.repo !== undefined ? x.repo : x;
      if (!repo || !repo.full_name || !repo.id) { skipped++; continue; }
      items.push(x.repo !== undefined ? { ...repo, starred_at: x.starred_at || null } : repo);
    }
    if (skipped) log("warn", `第 ${page} 页有 ${skipped} 条无有效仓库（已删除/转私有），已跳过`);
    total += items.length;
    await onPage(items, page);
    setMeta("last_progress", JSON.stringify({ path, page, total, at: now() }));
    if (data.length < perPage) break;
    page++;
    await sleep(120);
  }
  return total;
}

/* ---------------------------------------------------------------- 中文简介规则引擎 */
// 规则表与 ruleDigest 抽到 lib/rules.mjs（纯函数，可被 bun test 直接 import）。
// 三份规则表的同步约束见 AGENTS.md。现在唯一权威是 lib/rules.mjs：
//   - public/rules.js 由 scripts/gen-rules.mjs 从它生成（前端预览用同一份）
//   - scripts/rules.json 同样由该脚本产出（import_mcp_cache.py 读它）
//   - tests/rules-sync.test.mjs 断言三处没有漂移，改规则忘同步会直接红。
// 这里曾经还留着一份 fmt（没有调用点，且缺 1e6→M 分档与 Number.isFinite 兜底），
// 删掉：需要格式化星数就 import { fmt } from "./lib/rules.mjs"。

/* ---------------------------------------------------------------- 入库 */
// 注意：branch 用 COALESCE(NULLIF(...)) —— 同步这趟可能没带 default_branch
// （部分接口裁剪过字段），空值不能把上次记下的分支冲掉，否则 fork 对比会退回猜 "main"。
const upsertRepo = db.prepare(`
INSERT INTO repos (id, full_name, owner, name, html_url, description, homepage, language, topics,
  stars, forks, issues, watchers, size_kb, license, archived, is_fork, is_private, created_at, pushed_at,
  starred_at, source, branch, default_branch, fetched_at, last_seen_at)
VALUES ($id,$full_name,$owner,$name,$html_url,$description,$homepage,$language,$topics,
  $stars,$forks,$issues,$watchers,$size_kb,$license,$archived,$is_fork,$is_private,$created_at,$pushed_at,
  $starred_at,$source,$branch,$branch,$fetched_at,$last_seen_at)
ON CONFLICT(id) DO UPDATE SET
  full_name=excluded.full_name, owner=excluded.owner, name=excluded.name,
  html_url=excluded.html_url, description=excluded.description, homepage=excluded.homepage,
  language=excluded.language, topics=excluded.topics, stars=excluded.stars, forks=excluded.forks,
  issues=excluded.issues, watchers=excluded.watchers, size_kb=excluded.size_kb,
  license=excluded.license, archived=excluded.archived, is_fork=excluded.is_fork,
  is_private=excluded.is_private,
  created_at=excluded.created_at, pushed_at=excluded.pushed_at,
  starred_at=COALESCE(excluded.starred_at, repos.starred_at),
  -- 若仓库已有 own/fork 身份且本次只是同步 starred，保留原 source；仅在原本是 discover 时升级
  source=CASE
    WHEN excluded.source IN ('own','fork') THEN excluded.source
    WHEN excluded.source='starred' AND repos.source IN ('own','fork') THEN repos.source
    ELSE excluded.source
  END,
  fetched_at=excluded.fetched_at, last_seen_at=excluded.last_seen_at,
  branch=COALESCE(NULLIF(excluded.branch,''), repos.branch),
  default_branch=COALESCE(NULLIF(excluded.default_branch,''), repos.default_branch),
  detached=CASE WHEN excluded.source IN ('starred','own','fork') THEN 0 ELSE repos.detached END,
  detached_at=CASE WHEN excluded.source IN ('starred','own','fork') THEN NULL ELSE repos.detached_at END
`);

const tagByName = (name, kind = "auto") => {
  let t = db.query("SELECT * FROM tags WHERE name=?").get(name);
  if (!t) {
    db.query("INSERT INTO tags (name, kind) VALUES (?, ?)").run(name, kind === "manual" ? "manual" : kind === "ai" ? "ai" : "auto");
    t = db.query("SELECT * FROM tags WHERE name=?").get(name);
  }
  return t;
};
const addRepoTag = db.prepare(
  "INSERT OR IGNORE INTO repo_tags (repo_id, tag_id, source) VALUES (?,?,?)"
);

function normalize(r, source, starredAt) {
  return {
    id: r.id,
    full_name: r.full_name,
    owner: r.owner?.login || String(r.full_name).split("/")[0] || "",
    name: r.name,
    html_url: r.html_url,
    description: r.description || "",
    homepage: r.homepage || "",
    language: r.language || "",
    topics: JSON.stringify(r.topics || []),
    stars: r.stargazers_count || 0,
    forks: r.forks_count || 0,
    issues: r.open_issues_count || 0,
    watchers: r.subscribers_count || r.watchers_count || 0,
    size_kb: r.size || 0,
    license: r.license?.spdx_id || r.license?.key || "",
    archived: r.archived ? 1 : 0,
    is_fork: r.fork ? 1 : 0,
    is_private: r.private ? 1 : 0,
    created_at: r.created_at || "",
    pushed_at: r.pushed_at || "",
    starred_at: starredAt || null,
    source,
    // 默认分支：fork 对比的 compare 两端都要写 owner:branch，缺它就比不了。
    branch: r.default_branch || "",
    fetched_at: now(),
    last_seen_at: now(),
  };
}

function saveRepo(raw, source, starredAt) {
  // 兜底：full_name/id 缺失的条目（已删除、转私有、接口异常）不写库
  if (!raw || !raw.id || !raw.full_name) return null;
  const row = normalize(raw, source, starredAt);
  // bun:sqlite 命名参数：占位符 $x 对应的绑定键必须也带 $ 前缀（普通键绑不上 → NOT NULL 报错）
  const bound = {};
  for (const [k, v] of Object.entries(row)) bound[`$${k}`] = v;
  upsertRepo.run(bound);
  if (source === "starred") {
    db.query("UPDATE repos SET is_starred=1, detached=0, detached_at=NULL WHERE id=?").run(row.id);
  } else if (source === "fork") {
    db.query("UPDATE repos SET is_own=1, is_fork=1, detached=0, detached_at=NULL WHERE id=?").run(row.id);
  } else if (source === "own") {
    db.query("UPDATE repos SET is_own=1, is_fork=0, detached=0, detached_at=NULL WHERE id=?").run(row.id);
  }
  return row;
}

function applyAutoTags(row) {
  const raw = { ...row, topics: JSON.parse(row.topics || "[]") };
  const { digest, tags } = ruleDigest(raw);
  const existing = db.query("SELECT digest_src FROM repos WHERE id=?").get(row.id);
  // 只覆盖 rule 来源（或还没生成过）的简介。AI 生成的内容不能被规则文本替换后
  // 还挂着 digest_src='ai' 的标签——那等于谎报来源，用户的 AI 摘要也会莫名消失。
  // 新收编的行 digest_src 是 NULL（upsertRepo 不写这一列），必须和"根本没这行"一样处理，
  // 否则发现页收编进来的仓库永远没有自动简介（实测 openclaw digest=null）。
  if (!existing || !existing.digest_src || existing.digest_src === "rule") {
    db.query("UPDATE repos SET digest=?, digest_src='rule' WHERE id=?").run(digest, row.id);
  }
  return tags;
}

/* ---------------------------------------------------------------- 同步：stars + forks */
/* bun:sqlite 是同步 API：一个 for 循环里连续 run() 期间，整个进程的事件循环被占死，
 * 包括 HTTP 服务（Bun.serve 的 fetch 回调）与 SSE 推送。
 *
 * 逐条隐式提交的放大效应：每条仓库约 5 条 SQL（upsert + SELECT digest_src +
 * UPDATE digest + 2×INSERT tag），一页 100 条 = 500 次隐式事务 = 500 次 fsync。
 * 本机 APFS 实测 fsync 4.2ms，500 条合计 33ms；NAS 机械盘实测量级 10~20ms，
 * 一页就要 5~10s。Dockerfile 里 HEALTHCHECK 的 --timeout 是 5s，于是同步期间
 * 健康检查直接超时 → 容器被判 unhealthy 并重启（群晖上的实际现象）。
 *
 * 因此写库按块提交：块内一个事务（fsync 降到每块 1 次），块间 await Bun.sleep(0)
 * 让出事件循环，健康检查与页面请求都能插进来。
 * 实测（500 条，模拟慢盘 synchronous=FULL）：逐条 335ms / 阻塞 330ms
 * → 分块事务 10ms / 阻塞 3ms。
 *
 * 块大小取 50：够把 fsync 摊薄，又不会让单个事务持锁太久或在内存里堆太多行。 */
const WRITE_CHUNK = 50;

/** 把 items 按 WRITE_CHUNK 切块，每块在一个事务里跑 fn，块间让出事件循环。
 *  事务内单条语句失败只回滚该条（实测：同事务里已成功的语句仍会提交），
 *  所以 fn 里的 try/catch 语义与原来逐条提交时一致。 */
async function writeChunked(items, fn) {
  for (let i = 0; i < items.length; i += WRITE_CHUNK) {
    const chunk = items.slice(i, i + WRITE_CHUNK);
    db.transaction(() => {
      for (const item of chunk) fn(item);
    })();
    // 让出：不给这一拍，Bun.serve 的请求要等整轮同步结束才被处理
    await Bun.sleep(0);
  }
}

let syncState = { running: false, kind: null, total: 0, done: 0, started_at: null, error: null, phase: "" };

/* 自动同步调度。用 setTimeout 链而不是 setInterval：
   间隔可随时改，setInterval 改了得重开，且同步耗时长于间隔时会堆叠。
   每次跑完按「上次成功时间 + 间隔」重算下一次，错过就立刻补——见 lib/schedule.mjs。 */
let autoSyncTimer = null;
function autoSyncConfig() {
  return {
    enabled: getMeta("auto_sync_enabled") !== "false",       // 默认开
    interval: clampInterval(getMeta("auto_sync_interval") || DEFAULT_INTERVAL_MIN),
  };
}
/* 自动同步的「运行时」信息：算法在 lib/schedule.mjs 里（有单测），
   这里只负责把 meta 表的值喂进去。 */
function autoSyncRuntime(interval) {
  return {
    default_interval: DEFAULT_INTERVAL_MIN,
    min_interval: MIN_INTERVAL_MIN,
    max_interval: MAX_INTERVAL_MIN,
    ...libAutoSyncRuntime({
      ok: getMeta("last_sync_ok"),
      attempt: getMeta("last_sync_attempt"),
      error: getMeta("last_sync_error"),
      interval,
    }),
  };
}
/* 自动同步的前置条件：必须有人登录着（或有 ENV_TOKEN 的无头部署）。
   以前不看登录态，容器一启动就按「上次成功 + 间隔」立刻触发一次，
   于是日志里出现「自动同步触发 → 同步失败：未配置 GITHUB_TOKEN」——
   没人登录时去跑同步既没用又刷错误日志。 */
let lastAutoSkip = "";
function autoSyncSkipReason() {
  if (!currentToken()) return "未登录（没有可用 token）";
  // ENV_TOKEN 部署是无头的，本来就没有会话表记录，不能按会话判
  if (ENV_TOKEN) return "";
  const live = db.query("SELECT 1 AS x FROM sessions WHERE exp > ? LIMIT 1").get(Date.now());
  return live ? "" : "当前没有登录会话";
}

function scheduleAutoSync() {
  if (autoSyncTimer) { clearTimeout(autoSyncTimer); autoSyncTimer = null; }
  const { enabled, interval } = autoSyncConfig();
  if (!enabled) { lastAutoSkip = ""; return; }
  const skip = autoSyncSkipReason();
  if (skip) {
    // 只在原因变化时打一条，别每轮都刷同一句
    if (lastAutoSkip !== skip) log("info", `自动同步待命：${skip}，登录后自动开始`);
    lastAutoSkip = skip;
    return;
  }
  lastAutoSkip = "";
  // 定基准时间：成功过就用成功时间；一次没成功过（或上次是失败）就看上次尝试时间。
  // 都把失败算进基准，才不会出现「失败 → last_sync_ok 还是空 → 立刻重试」的忙循环。
  const { next_run_at } = autoSyncRuntime(interval);
  const wait = (next_run_at ?? Date.now()) - Date.now();
  // 至少 5s，避免「立刻要跑」时把定时器打成忙循环
  autoSyncTimer = setTimeout(async () => {
    autoSyncTimer = null;
    if (syncState.running) { scheduleAutoSync(); return; }   // 手动同步正跑着，等下一轮
    // 定时器排队期间用户可能登出了，落地前再确认一次，避免白跑一趟并写错误日志
    if (autoSyncSkipReason()) { scheduleAutoSync(); return; }
    log("info", `自动同步触发（间隔 ${humanInterval(interval)}）`);
    await runSync("all");
    scheduleAutoSync();
  }, Math.max(5000, wait));
  if (autoSyncTimer.unref) autoSyncTimer.unref();            // 别拦住进程退出
}

const listeners = new Set();
function broadcast(obj) {
  for (const fn of listeners) {
    // 吞掉单个监听器的异常，别让一个坏流打断整轮广播
    try { fn(obj); } catch {}
  }
}
db.query("DELETE FROM events WHERE id <= (SELECT MAX(id)-2000 FROM events)").run();

class StopPaging extends Error {}

async function syncStarred({ incremental = true } = {}) {
  const seen = new Set();
  syncState.phase = "拉取 starred";
  // 匿名环境 /user/* 会 401；实测匿名可读 /users/:login/starred，且支持 star+json 取 starred_at
  let endpoint = "/user/starred";
  let accept = "application/vnd.github.star+json";
  if (!currentToken()) {
    const login = LOGIN();
    if (!login) throw new Error("未配置 GITHUB_TOKEN，且不知道要读谁的收藏：请设 RADAR_LOGIN=你的用户名，或配 token");
    endpoint = `/users/${login}/starred`;
    log("info", `未配置 token，匿名读取 ${login} 的公开收藏（60 次/小时，只能拿到最近的）`);
  }
  const lastNewest = getMeta("stars_last_newest") || "";
  let count = 0;
  let newest = null;
  let pageOldest = null;
  let stop = false;
  await paged(endpoint, async (items) => {
    pageOldest = null;
    // 写库按块提交 + 块间让出事件循环，否则整页 100 条（约 500 次隐式事务）
    // 会把 HTTP 服务一起卡住，慢盘上足以让 HEALTHCHECK 的 5s 超时（见 writeChunked）。
    await writeChunked(items, (r) => {
      try {
        if (r.starred_at) {
          if (newest === null || r.starred_at > newest) newest = r.starred_at;
          if (pageOldest === null || r.starred_at < pageOldest) pageOldest = r.starred_at;
        }
        const row = saveRepo(r, "starred", r.starred_at || null);
        if (!row) { syncState.skipped = (syncState.skipped || 0) + 1; return; }
        seen.add(row.id);
        const tags = applyAutoTags(row);
        for (const t of tags) addRepoTag.run(row.id, tagByName(t).id, "auto");
        count++;
        syncState.done = count;
        if (count % 20 === 0) broadcast({ type: "progress", ...syncState });
      } catch (e) {
        syncState.skipped = (syncState.skipped || 0) + 1;
        log("warn", `跳过 ${r?.full_name || r?.id || "未知条目"}：${e.message}`);
      }
    });
    broadcast({ type: "progress", ...syncState, total: count });
    // GitHub /user/starred 按 starred_at 倒序返回：本页最老条目 <= 上次记录的 newest 时，后面全已见过
    if (incremental && lastNewest && pageOldest && pageOldest <= lastNewest && count > 100) {
      stop = true;
      throw new StopPaging();
    }
  }, { maxPages: 500, accept }).catch((e) => {
    if (!(e instanceof StopPaging)) throw e;
  });
  if (newest) setMeta("stars_last_newest", newest);
  if (stop) log("info", `增量同步：已追平上次同步边界（${String(lastNewest).slice(0, 10)}），停止翻页`);
  // full=false 表示这趟没翻到底（增量提前刹车）。判「谁消失了」必须在翻到底的前提下做，
  // 否则后面那些根本没扫到的仓库会被当成「上游没了」，整库误标。
  return { count, seen, full: !stop, since: stop ? lastNewest : null };
}
async function syncOwnedRepos() {
  const seen = new Set();
  syncState.phase = "拉取自建与 Fork";
  let login = LOGIN();
  let endpoint;
  if (currentToken()) {
    const me = await gh("/user");
    if (!me || me.notFound || me.forbidden || !me.login) throw new Error("无法读取 /user，token 是否有效或权限不足？");
    login = me.login;
    endpoint = "/user/repos?affiliation=owner&per_page=100&sort=updated";
  } else {
    if (!login) throw new Error("未配置 GITHUB_TOKEN，且不知道要读谁的仓库");
    endpoint = `/users/${login}/repos?type=owner&per_page=100&sort=updated`;
  }
  const first = await gh(endpoint);
  if (!Array.isArray(first)) throw new Error("读取自己的仓库失败");
  let allRepos = first.slice();
  let page = 2;
  let full = first.length < 100;
  while (!full) {
    if (page > 20) { log("warn", "自有仓库超过 20 页，本次没翻完，跳过「已取消」判定"); break; }
    const more = await gh(`${endpoint}&page=${page}`);
    if (!Array.isArray(more) || more.length === 0) { full = true; break; }
    allRepos = allRepos.concat(more);
    if (more.length < 100) { full = true; break; }
    page++;
  }
  // 拆成两阶段：先分块写库，再按需补 fork 的上游信息
  let ownCount = 0;
  let forkCount = 0;
  const needUpstream = [];
  await writeChunked(allRepos, (r) => {
    let row;
    const kind = r.fork ? "fork" : "own";
    try {
      row = saveRepo(r, kind, null);
    } catch (e) {
      log("warn", `跳过仓库 ${r?.full_name || "未知"}：${e.message}`);
      return;
    }
    if (!row) return;
    seen.add(row.id);
    const tags = applyAutoTags(row);
    for (const t of tags) addRepoTag.run(row.id, tagByName(t).id, "auto");
    if (r.fork) {
      forkCount++;
      const known = db.query("SELECT upstream FROM repos WHERE id=?").get(row.id);
      if (!known?.upstream) needUpstream.push(row);
    } else {
      ownCount++;
    }
    syncState.done = ownCount + forkCount;
    if ((ownCount + forkCount) % 10 === 0) broadcast({ type: "progress", ...syncState });
  });
  for (const row of needUpstream) {
    const detail = await gh(`/repos/${row.full_name}`);
    if (detail?.forbidden) {
      log("warn", `跳过 fork ${row.full_name} 上游查询：${detail.message}`);
    } else {
      const up = detail?.parent?.full_name || detail?.source?.full_name || null;
      if (up) db.query("UPDATE repos SET upstream=? WHERE id=?").run(up, row.id);
    }
  }
  return { count: forkCount, ownCount, forkCount, login, seen, full };
}

/**
 * 同步收尾：把「库里有、但这一轮上游没列到」的对应身份位解绑。
 * 只有当一个仓库既不是 starred 也不是 own/fork 时，才标记为 detached=1。
 */
function markDetached(kind, seen, full, since) {
  if (!full && !since) { log("info", `${kind}：本次未翻到底，跳过「已取消」判定`); return 0; }
  if (!seen || seen.size === 0) return 0;
  const ts = now();
  let goneIds = [];
  if (kind === "starred") {
    let sql = "SELECT id, is_own FROM repos WHERE COALESCE(is_starred,0)=1 AND COALESCE(detached,0)=0";
    const args = [];
    if (!full && since) {
      sql += " AND starred_at IS NOT NULL AND starred_at >= ?";
      args.push(since);
    }
    const rows = db.query(sql).all(...args);
    const gone = rows.filter((r) => !seen.has(r.id));
    if (!gone.length) return 0;
    const clearStar = db.prepare("UPDATE repos SET is_starred=0 WHERE id=?");
    const detach = db.prepare("UPDATE repos SET is_starred=0, detached=1, detached_at=? WHERE id=?");
    db.transaction(() => {
      for (const r of gone) {
        if (r.is_own) clearStar.run(r.id);
        else detach.run(ts, r.id);
      }
    })();
    goneIds = gone.map((r) => r.id);
  } else {
    const rows = db.query("SELECT id, is_starred FROM repos WHERE COALESCE(is_own,0)=1 AND COALESCE(detached,0)=0").all();
    const gone = rows.filter((r) => !seen.has(r.id));
    if (!gone.length) return 0;
    const clearOwn = db.prepare("UPDATE repos SET is_own=0 WHERE id=?");
    const detach = db.prepare("UPDATE repos SET is_own=0, detached=1, detached_at=? WHERE id=?");
    db.transaction(() => {
      for (const r of gone) {
        if (r.is_starred) clearOwn.run(r.id);
        else detach.run(ts, r.id);
      }
    })();
    goneIds = gone.map((r) => r.id);
  }
  log("info", `${kind}：上游已无 ${goneIds.length} 个，已更新身份/解绑${full ? "" : `（增量区间 ${String(since).slice(0, 10)} 起）`}`);
  return goneIds.length;
}

async function runSync(kind = "all") {
  if (syncState.running) return syncState;
  syncState = { running: true, kind, total: 0, done: 0, started_at: now(), error: null, phase: "启动" };
  broadcast({ type: "progress", ...syncState });
  let stars = 0, forks = 0, owns = 0;
  let t0 = Date.now();
  try {
    let detached = 0;
    if (kind === "all" || kind === "starred") {
      const r = await syncStarred();
      stars = r.count;
      setMeta("stars_synced_at", now());
      if (!LOGIN()) setMeta("login", process.env.RADAR_LOGIN || "");
      detached += markDetached("starred", r.seen, r.full, r.since);
    }
    if (kind === "all" || kind === "owned" || kind === "fork" || kind === "own") {
      const r = await syncOwnedRepos();
      forks = r.forkCount;
      owns = r.ownCount;
      setMeta("forks_synced_at", now());
      setMeta("own_synced_at", now());
      if (r.login) setMeta("login", r.login);
      detached += markDetached("owned", r.seen, r.full);
    }
    syncState.detached = detached;
    setMeta("last_sync_ok", now());
    setMeta("last_sync_error", "");
    log("info", `同步完成：star ${stars}，fork ${forks}，自建 ${owns}，耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  } catch (e) {
    syncState.error = e.message;
    // 失败也要盖时间戳：否则 last_sync_ok 一直停在很久以前，
    // msUntilNext 每次都返回 0，定时器退化成「每 5 秒重试一次」死循环打 GitHub。
    setMeta("last_sync_attempt", now());
    setMeta("last_sync_error", e.message.slice(0, 300));
    log("error", `同步失败：${e.message}`);
  } finally {
    syncState = { ...syncState, running: false, phase: "结束" };
    broadcast({ type: "done", ...syncState });
    scheduleAutoSync();
  }
  return syncState;
}

/* ---------------------------------------------------------------- README 懒加载 */
async function fetchReadme(row) {
  const cached = db.query("SELECT readme FROM repos WHERE id=?").get(row.id);
  if (cached?.readme) return cached.readme;
  const headers = {
    "User-Agent": "open-source-radar/1.0",
    Accept: "application/vnd.github.raw",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const tk = currentToken();
    if (tk) headers.Authorization = `Bearer ${tk}`;
  let res;
  try {
    res = await outboundFetch(`${GH}/repos/${row.full_name}/readme`, {
      headers,
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    const why = e.name === "TimeoutError" ? "15s 超时" : e.message;
    throw new Error(`连不上 GitHub（${why}），稍后重试`);
  }
  if (res.status === 404) return "";
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const hint = /access blocked/i.test(body) ? "仓库被 GitHub 封禁" : `HTTP ${res.status}`;
    throw new Error(`README 获取失败：${hint}`);
  }
  const text = (await res.text()).slice(0, 200000);
  db.query("UPDATE repos SET readme=? WHERE id=?").run(text, row.id);
  return text;
}

/* ---------------------------------------------------------------- 临时仓库收编 */
// 发现页的仓库不在本地库：点开时按 GitHub id 拉详情入库（source=discover），
// 抽屉的简介/标签/README/隐藏等操作才有落点。404/403（TOS 封禁等）返回 null。
async function adoptRepo(id) {
  // 收编是用户点开详情页触发的请求路径：限流等不了 15 分钟
  const ghRepo = await gh(`/repositories/${id}`, { maxWaitMs: 20_000 }).catch(() => null);
  if (!ghRepo || !ghRepo.id || !ghRepo.full_name) return null;
  const row = saveRepo(ghRepo, "discover", null);
  if (!row) return null;
  const tags = applyAutoTags(row);
  for (const t of tags) {
    const tag = tagByName(t);
    addRepoTag.run(row.id, tag.id, "auto");
  }
  return db.query("SELECT * FROM repos WHERE id=?").get(row.id);
}

const CN_BLOCK = /(色情|博彩|赌博|代刷|刷单|外挂辅助售卖)/;

async function discover({ sort = "stars", q = "", stars, days, per_page = 30, page = 1 } = {}) {
  const { query, sortField } = buildDiscoverQuery({ sort, q, stars, days });
  const data = await gh(`/search/repositories?q=${encodeURIComponent(query)}&sort=${sortField}&order=desc&per_page=${per_page}&page=${page}`, { maxWaitMs: 20_000 });
  if (data.notFound) return { items: [], total: 0, query };
  const localByName = new Map();
  for (const r of db.query("SELECT id, full_name, is_starred, detached FROM repos").all()) {
    localByName.set(String(r.full_name || "").toLowerCase(), r);
  }
  const items = (data.items || []).filter((r) => {
    const hay = `${r.full_name} ${r.description || ""} ${(r.topics || []).join(" ")}`;
    return !CN_BLOCK.test(hay);
  });
  return {
    total: data.total_count || 0,
    query,
    rate: rateFor(rates, "search"),
    items: items.map((r) => {
      const local = localByName.get(String(r.full_name || "").toLowerCase());
      const rd = ruleDigest(r);
      return {
        id: r.id,
        full_name: r.full_name,
        html_url: r.html_url,
        description: r.description,
        language: r.language,
        stars: r.stargazers_count,
        forks: r.forks_count,
        topics: r.topics || [],
        pushed_at: r.pushed_at,
        created_at: r.created_at,
        license: r.license?.spdx_id || "",
        homepage: r.homepage || "",
        is_starred: !!local && !!local.is_starred && !local.detached,
        tags: rd.tags,
      };
    }),
  };
}

async function adoptRepoByName(fullName) {
  const fn = String(fullName || "").trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(fn)) return null;
  const exist = db.query("SELECT * FROM repos WHERE LOWER(full_name)=LOWER(?)").get(fn);
  if (exist) return exist;
  const ghRepo = await gh(`/repos/${fn}`, { maxWaitMs: 20_000 }).catch(() => null);
  if (!ghRepo || !ghRepo.id || !ghRepo.full_name) return null;
  const row = saveRepo(ghRepo, "discover", null);
  if (!row) return null;
  const tags = applyAutoTags(row);
  for (const t of tags) {
    const tag = tagByName(t);
    addRepoTag.run(row.id, tag.id, "auto");
  }
  return db.query("SELECT * FROM repos WHERE id=?").get(row.id);
}

/* ---------------------------------------------------------------- GitHub 热门趋势（日/周/月） */
const TRENDING_TTL_MS = 2 * 60 * 60 * 1000;

async function fetchTrending({ since = "weekly", language = "", force = false } = {}) {
  const period = normalizeSince(since);
  const lang = normalizeTrendingLang(language);
  const cacheKey = `${period}:${lang || "all"}`;

  let cached = db.query("SELECT * FROM trending_cache WHERE cache_key=?").get(cacheKey);
  const fresh = cached && (Date.now() - Date.parse(cached.fetched_at || "")) < TRENDING_TTL_MS;
  let source = cached?.source || "github_trending";
  let fetched_at = cached?.fetched_at || now();
  let rawItems = null;
  let fallbackReason = "";

  if (!force && fresh) {
    try { rawItems = JSON.parse(cached.payload || "[]"); } catch { rawItems = null; }
  }

  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    // 主通道：直抓 GitHub Trending HTML（带浏览器 UA，走统一 outboundFetch 代理）
    try {
      const url = `https://github.com/trending${trendingLangPath(lang)}?since=${period}`;
      const res = await outboundFetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
        },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const html = await res.text();
      const parsed = parseTrendingHtml(html, period);
      if (!parsed.length) throw new Error("页面结构无匹配条目");
      rawItems = parsed;
      source = "github_trending";
      fetched_at = now();
    } catch (e) {
      fallbackReason = e.message || "直连 Trending 失败";
      log("warn", `GitHub Trending 抓取降级（${cacheKey}）：${fallbackReason}`);
      // 兜底通道：GitHub Search API
      const fb = buildTrendingFallbackQuery({ since: period, language: lang });
      const data = await gh(`/search/repositories?q=${encodeURIComponent(fb.query)}&sort=stars&order=desc&per_page=25`, { maxWaitMs: 20_000 }).catch(() => null);
      if (data?.items?.length) {
        rawItems = data.items
          .filter((r) => !CN_BLOCK.test(`${r.full_name} ${r.description || ""} ${(r.topics || []).join(" ")}`))
          .map((r, idx) => ({
            rank: idx + 1,
            id: r.id,
            full_name: r.full_name,
            owner: r.owner?.login || String(r.full_name).split("/")[0] || "",
            name: r.name,
            html_url: r.html_url,
            description: r.description || "",
            language: r.language || "",
            stars: r.stargazers_count || 0,
            forks: r.forks_count || 0,
            period_stars: 0,
            since: period,
            topics: r.topics || [],
            created_at: r.created_at,
          }));
        source = "search_fallback";
        fetched_at = now();
      } else if (cached) {
        // 若兜底也失败但有旧缓存，先展示旧缓存避免白屏
        try { rawItems = JSON.parse(cached.payload || "[]"); } catch { rawItems = []; }
        source = cached.source || "github_trending";
        fetched_at = cached.fetched_at;
      } else {
        throw new Error(`获取热门榜失败：${fallbackReason}`);
      }
    }
    if (Array.isArray(rawItems) && rawItems.length > 0 && !(!force && fresh)) {
      db.query(`INSERT OR REPLACE INTO trending_cache (cache_key, since, language, source, payload, fetched_at)
        VALUES (?,?,?,?,?,?)`).run(cacheKey, period, lang, source, JSON.stringify(rawItems), fetched_at);
    }
  }

  // 与本地库状态对齐：标出已 Star / 已入库 / 本地 id / AI 或手工简介
  const localByName = new Map();
  for (const r of db.query("SELECT id, full_name, is_starred, is_own, is_fork, detached, digest, digest_src, source FROM repos").all()) {
    localByName.set(String(r.full_name || "").toLowerCase(), r);
  }
  const items = rawItems.map((it) => {
    const local = localByName.get(String(it.full_name || "").toLowerCase());
    const rd = ruleDigest({ ...it, topics: it.topics || [] });
    return {
      ...it,
      in_library: !!local && (!!local.is_starred || !!local.is_own) && !local.detached,
      is_starred: !!local && !!local.is_starred && !local.detached,
      local_id: local?.id || it.id || null,
      digest: local && (local.digest_src === "ai" || local.digest_src === "manual") ? local.digest : "",
      digest_src: local?.digest_src || "",
      tags: rd.tags,
    };
  });
  return {
    since: period,
    since_label: SINCE_META[period].label,
    language: lang,
    languages: TRENDING_LANGUAGES,
    source,
    cached: !force && fresh,
    fallback_reason: fallbackReason,
    fetched_at,
    count: items.length,
    items,
  };
}

/* ---------------------------------------------------------------- 新版本检查 */
async function checkReleases(limit = 25) {
  const rows = db
    .query(
      `SELECT id, full_name, pushed_at FROM repos
        WHERE (COALESCE(is_starred,0)=1 OR COALESCE(is_own,0)=1) AND archived=0 AND COALESCE(detached,0)=0
        ORDER BY pushed_at DESC LIMIT ?`
    )
    .all(limit);
  let changed = 0;
  for (const r of rows) {
    try {
      const d = await gh(`/repos/${r.full_name}/releases/latest`);
      if (!d || d.notFound || d.forbidden) continue;
      const prev = db.query("SELECT tag FROM releases WHERE repo_id=?").get(r.id);
      const item = {
        tag: d.tag_name,
        name: d.name || d.tag_name,
        published_at: d.published_at,
        url: d.html_url,
        body: String(d.body || "").trim().slice(0, 400),
      };
      if (!prev) {
        db.query("INSERT INTO releases (repo_id,tag,name,published_at,url,checked_at,body) VALUES (?,?,?,?,?,?,?)")
          .run(r.id, item.tag, item.name, item.published_at, item.url, now(), item.body);
        changed++;
      } else if (prev.tag !== item.tag) {
        db.query("UPDATE releases SET tag=?,name=?,published_at=?,url=?,checked_at=?,body=? WHERE repo_id=?")
          .run(item.tag, item.name, item.published_at, item.url, now(), item.body, r.id);
        changed++;
      } else {
        db.query("UPDATE releases SET checked_at=?, body=COALESCE(NULLIF(?,''), body) WHERE repo_id=?").run(now(), item.body, r.id);
      }
      await sleep(100);
    } catch (e) {
      log("warn", `release 检查失败 ${r.full_name}: ${e.message}`);
    }
  }
  setMeta("releases_checked_at", now());
  return { checked: rows.length, changed };
}

/* ---------------------------------------------------------------- HTTP 层 */
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
};
// 未登录也要能取到的页面资源：登录页自身 + 它引用的 css/js + 主题预览页。
// 新增 public/ 下的页面资源时，记得加进这里，否则未登录访问会被 302 回 /login。
const PAGE_ALIAS = { "/login": "login.html" };

const ASSET_FILES = new Set([
  "login.html", "login.js",
  "app.css", "app.js", "md.js", "rules.js", "ai.js", "proxy.js",
  // 图标与站点清单：登录页也要能取到，否则未登录时是破图标
  "favicon.ico", "favicon-16.png", "favicon-32.png",
  "apple-touch-icon.png", "icon-192.png", "icon-512.png",
  "icon.svg", "logo.svg", "logo-mark-dark.svg", "logo-mark-light.svg", "manifest.webmanifest",
]);

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8" } });

function serveStatic(pathname) {
  const safe = pnorm(pathname).replace(/^(\.\.[/\\])+/, "");
  // /login → login.html（不能落到 index.html）

  const rel = PAGE_ALIAS[safe] || (safe === "/" ? "index.html" : safe);
  let p = join(PUBLIC_DIR, rel);
  if (!p.startsWith(PUBLIC_DIR)) return new Response("forbidden", { status: 403 });
  if (existsSync(p) && statSync(p).isDirectory()) p = join(p, "index.html");
  if (!existsSync(p)) {
    p = join(PUBLIC_DIR, "index.html");
    if (!existsSync(p)) return new Response("not found", { status: 404 });
  }
  // 安全响应头：页面大量用 innerHTML 渲染 GitHub 来源的字符串（描述、topics、README），
  // 一处转义漏掉就是存储型 XSS。
  // 注意：style-src/script-src 都是 'self'，内联 <script>、<style>、style="…" 属性
  // 会被整条丢弃且不报错（attribute 保留、CSSOM 为空），页面表现为「样式全丢、按钮无效」。
  // 所有页面资源必须外链到 public/ 下的 .js/.css，新增静态资源记得加进下面的放行名单。
  return new Response(readFileSync(p), {
    headers: {
      "content-type": MIME[extname(p)] || "application/octet-stream",
      "cache-control": "no-cache",
      "content-security-policy":
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https: data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
      "x-frame-options": "DENY",
    },
  });
}

// note 与 digest 语义不同：digest 是「这是什么」，note 是「我为什么留它」。
// 两个都允许手改；只有 digest 会带 digest_src='manual'，note 不参与来源判定。
const UPDATABLE = new Set(["digest", "homepage", "note"]);

// WHERE 构造拆出来，让「列表」和「侧栏计数」用同一套判据。
// 之前侧栏的 4 个库计数直接 GROUP BY source 数，既没排除 source='discover'，
// 也没管 archived —— 「全部 294」和实际列表条数对不上就是这么来的。
function repoWhere({ q = "", source = "", tag = "", tags = "", lang = "", scope = "all", view = "", visibility = "" }) {
  const where = [];
  const args = [];
  const wantHidden = scope === "hidden" || source === "hidden";
  const wantDetached = scope === "detached" || source === "detached";
  const effectiveScope = scope && scope !== "all" ? scope : (source || "all");
  where.push(wantHidden ? "h.repo_id IS NOT NULL" : "h.repo_id IS NULL");
  if (!wantHidden) {
    where.push(wantDetached ? "COALESCE(r.detached,0) = 1" : "COALESCE(r.detached,0) = 0");
  }
  if (effectiveScope === "starred") {
    where.push("COALESCE(r.is_starred,0) = 1");
  } else if (effectiveScope === "fork") {
    where.push("COALESCE(r.is_own,0) = 1 AND COALESCE(r.is_fork,0) = 1");
  } else if (effectiveScope === "own") {
    where.push("COALESCE(r.is_own,0) = 1 AND COALESCE(r.is_fork,0) = 0");
  } else if (effectiveScope === "discover") {
    where.push("r.source = 'discover'");
  } else if (!wantHidden && !wantDetached) {
    where.push("(COALESCE(r.is_starred,0) = 1 OR COALESCE(r.is_own,0) = 1)");
  }
  if (visibility === "public") where.push("COALESCE(r.is_private,0) = 0");
  else if (visibility === "private") where.push("COALESCE(r.is_private,0) = 1");
  else if (visibility === "archived") where.push("COALESCE(r.archived,0) = 1");
  if (view === "toread") {
    const i = where.findIndex((w) => w.includes("r.detached"));
    if (i >= 0) where.splice(i, 1);
    where.push("r.toread = 1 AND COALESCE(r.dropped,0) = 0");
  } else if (view === "dropped") {
    const i = where.findIndex((w) => w.includes("r.detached"));
    if (i >= 0) where.splice(i, 1);
    where.push("COALESCE(r.dropped,0) = 1");
  } else if (view === "stale") {
    where.push("COALESCE(r.dropped,0) = 0 AND (r.archived = 1 OR (r.pushed_at IS NOT NULL AND r.pushed_at != '' AND r.pushed_at < ?))");
    args.push(new Date(Date.now() - 180 * 86400000).toISOString());
  } else if (!wantHidden && !wantDetached) {
    where.push("COALESCE(r.dropped,0) = 0");
  }
  if (lang) { where.push("r.language = ?"); args.push(lang); }
  const tagList = [...new Set([
    ...String(tags || "").split(",").map((s) => s.trim()).filter(Boolean),
    ...(tag ? [String(tag).trim()] : []),
  ])];
  for (const tg of tagList) {
    where.push(`EXISTS (SELECT 1 FROM repo_tags rt JOIN tags t ON t.id=rt.tag_id
      WHERE rt.repo_id=r.id AND (t.name=? OR t.parent=?))`);
    args.push(tg, tg);
  }
  if (q.trim()) {
    const escaped = q.trim().replace(/[\\%_]/g, (c) => "\\" + c);
    where.push("(r.full_name LIKE ? ESCAPE '\\' OR r.description LIKE ? ESCAPE '\\' OR r.digest LIKE ? ESCAPE '\\' OR r.topics LIKE ? ESCAPE '\\' OR r.note LIKE ? ESCAPE '\\')");
    const like = `%${escaped}%`;
    args.push(like, like, like, like, like);
  }
  return { where, args };
}

function repoList({ q = "", source = "", tag = "", tags = "", lang = "", sort = "stars", scope = "all", view = "", visibility = "", limit = 5000 }) {
  limit = Math.min(2000, Math.max(1, Math.trunc(Number(limit)) || 500));
  const { where, args } = repoWhere({ q, source, tag, tags, lang, scope, view, visibility });
  const orderMap = {
    stars: "r.stars DESC",
    pushed: "r.pushed_at DESC",
    starred: "COALESCE(NULLIF(r.starred_at,''), r.pushed_at) DESC",
    name: "r.full_name ASC",
    forked: "r.forks DESC",
  };
  const order = orderMap[sort] || orderMap.stars;
  const LIST_COLS = `r.id, r.full_name, r.owner, r.name, r.html_url, r.description, r.homepage,
    r.language, r.topics, r.stars, r.forks, r.issues, r.watchers, r.size_kb, r.license,
    r.archived, r.is_fork, r.is_starred, r.is_own, r.is_private, r.branch, r.default_branch,
    r.created_at, r.pushed_at, r.starred_at, r.source, r.upstream,
    r.digest, r.digest_src, r.fetched_at, r.note, r.toread, r.opened_at, r.open_count,
    r.dropped, r.fork_behind, r.fork_ahead, r.fork_checked_at, r.last_seen_at,
    r.detached, r.detached_at`;
  const sql = `
    SELECT ${LIST_COLS}, h.repo_id AS hidden,
      rel.tag AS latest_tag,
      rel.published_at AS latest_release_at,
      (SELECT GROUP_CONCAT(t.name, '|') FROM repo_tags rt JOIN tags t ON t.id=rt.tag_id WHERE rt.repo_id=r.id) AS tag_names
    FROM repos r
    LEFT JOIN hidden h ON h.repo_id = r.id
    LEFT JOIN releases rel ON rel.repo_id = r.id
    ${where.length ? "WHERE " + where.join(" AND ") : ""}
    ORDER BY ${order} LIMIT ${Number(limit)}`;
  const rows = db.query(sql).all(...args).map((r) => ({ ...r, tags: r.tag_names ? r.tag_names.split("|") : [] }));
  return rows;
}

const server = Bun.serve({
  port: PORT,
  hostname: HOST,
  idleTimeout: 120,
  async fetch(req) {
    const u = new URL(req.url);
    const p = u.pathname;

    /* ---- 登录态接口（无需鉴权） ---- */
    if (p === "/api/auth/state") {
      const s = sessionInfo(req);
      return json({
        authed: !!s,
        login: s?.login || getMeta("login") || "",
        has_token: !!currentToken(),
        token_source: ENV_TOKEN ? "env" : runtimeToken ? "login" : "none",
        needs_login: !s,
      });
    }

    if (p === "/api/auth/login" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      const token = String(b.token || "").trim();
      // 服务器配了 GITHUB_TOKEN 时允许空 token 登录：用环境变量里的 token
      // 过一次 /user 验证就发会话。ENV_TOKEN 不再自动免鉴权（那是个越权口子），
      // 但保留「打开登录页点一下就进」的体验。
      const loginToken = token || ENV_TOKEN;
      if (!loginToken) return json({ error: "请填写 GitHub Personal Access Token" }, 400);
      if (!/^(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{40,})$/.test(loginToken))
        return json({ error: "token 格式不对，应以 ghp_ / gho_ / ghu_ / ghs_ / github_pat_ 开头" }, 400);
      // 真调一次 GitHub 验证
      let who;
      try {
        const res = await outboundFetch(`${GH}/user`, {
          headers: {
            Authorization: `Bearer ${loginToken}`,
            Accept: "application/vnd.github+json",
            "User-Agent": "open-source-radar/1.0",
            "X-GitHub-Api-Version": "2022-11-28",
          },
          // 登录页等着这一次校验出结果，没有超时会让登录按钮一直转
          signal: AbortSignal.timeout(15000),
        });
        if (res.status === 401) return json({ error: "token 无效或已过期（GitHub 返回 401）" }, 401);
        if (!res.ok) return json({ error: `GitHub 校验失败 HTTP ${res.status}` }, 502);
        who = await res.json();
      } catch (e) {
        return json({ error: `连不上 GitHub：${e.message}` }, 502);
      }
      // 只有显式传了新 token 时才落库，借助 ENV_TOKEN 一键登录不覆盖已有存储
      if (token) {
        storeToken(token, who.login);
        runtimeToken = token;
      }
      setMeta("login", who.login);
      const sid = newSession(who.login);
      log("info", `登录成功：${who.login}`);
      // 登录前自动同步一直待命（见 autoSyncSkipReason），这里补排一次，不必等重启
      scheduleAutoSync();
      return new Response(JSON.stringify({
        ok: true, login: who.login, name: who.name || who.login, avatar: who.avatar_url,
      }), {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "set-cookie": `${SESSION_COOKIE}=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}`,
        },
      });
    }

    if (p === "/api/auth/logout" && req.method === "POST") {
      const sid = sidFromReq(req);
      if (sid) db.query("DELETE FROM sessions WHERE sid=?").run(sid);
      // 登出即停自动同步（还留着别的设备会话就继续跑）
      scheduleAutoSync();
      return new Response(JSON.stringify({ ok: true }), {
        headers: {
          "content-type": "application/json; charset=utf-8",
          "set-cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
        },
      });
    }

    /* ---- 静态资源：登录页放行，其余在无会话时重定向 ---- */
    if ((req.method === "GET" || req.method === "HEAD") && !p.startsWith("/api/")) {
      const isLoginPage = p === "/login" || p === "/login.html";
      // 放行登录页自身及其所需资源。login.js/themes.* 是外链化后新增的，
      // 漏一个就会 302 回 /login，页面静默失去交互（曾整页无样式无脚本）。
      // 用「按 alias 解析后的文件名」判断，避免 /themes 这种短路径漏网
      // （它 alias 到 themes.html，但路径本身不以 .html 结尾，正则匹配不到 → 302）。
      const isAsset = ASSET_FILES.has(PAGE_ALIAS[p] || p.replace(/^\//, ""));
      if (!isLoginPage && !isAsset) {
        // 未登录直接跳登录页（首屏拦截）
        // ENV_TOKEN 只是配额来源，不再当登录态：配了它就整站免鉴权，
        // 等于把私人收藏库开给所有能访问到这个端口的人。
        if (!sessionInfo(req)) {
          return new Response(null, { status: 302, headers: { location: "/login" } });
        }
      }
      return serveStatic(p);
    }

    /* ---- 其余 API 一律要求登录 ---- */
    if (p.startsWith("/api/") && !p.startsWith("/api/auth/")) {
      if (!sessionInfo(req)) return json({ error: "未登录", needs_login: true }, 401);
    }

    /* ---- SSE 进度 ---- */
    if (p === "/api/events") {
      if (!sessionInfo(req)) return json({ error: "未登录", needs_login: true }, 401);
      let closed = false;
      const stream = new ReadableStream({
        start(ctrl) {
          const enc = new TextEncoder();
          // enqueue 失败就把这条流判死：否则 20s 一次的 ping 会继续往已断的流里写，
          // 一直抛到 abort 到达才停（不会真泄漏，但中间这段时间在无声重试）。
          // ping/清理都靠下面的 req.signal abort，但 abort 不保证立刻到达（客户端拔网线
          // 时可能几十秒才触发）。enqueue 抛错就当场停掉定时器并摘掉监听，别让它空转。
          let ping = null;
          const stop = () => {
            closed = true;
            if (ping) { clearInterval(ping); ping = null; }
            listeners.delete(send);
          };
          const send = (o) => {
            if (closed) return;
            // 无背压的 SSE：客户端停住不读时 desiredSize 会一直为负，
            // 广播事件在内存里无限堆积。丢事件是安全的（都是可再拉的状态），
            // 连 ping 都发不出去时说明连接已死，交给 abort 清理。
            try {
              if (ctrl.desiredSize !== null && ctrl.desiredSize <= 0) return;
              ctrl.enqueue(enc.encode(`data: ${JSON.stringify(o)}\n\n`));
            } catch { stop(); }
          };
          send({ type: "hello", ...syncState });
          listeners.add(send);
          ping = setInterval(() => send({ type: "ping", at: now() }), 20000);
          req.signal.addEventListener("abort", () => {
            stop();
            try { ctrl.close(); } catch {}
          });
        },
      });
      return new Response(stream, {
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        },
      });
    }

    try {
      /* ---- 状态 ---- */
      if (p === "/api/status") {
        // 视图计数：待读 / 已放弃 / 停滞。前端侧栏要显示数字，后端一次给全。
        // 判据与 repoList 的 view 过滤、lib/insight.mjs 的 stagnation 保持一致。
        //
        // 「全部」这个数字曾经是 starred+fork 直接相加，结果 297 个库里
        // 侧栏写 226、列表给 294：discover 那几条没排除、hidden 那条也没扣。
        // 现在四个库计数全部走同一套 repoWhere，和点进去的列表同源。
        // 合并为单次聚合查询，与 repoWhere 判据 100% 同源
        const staleCutoff = new Date(Date.now() - 180 * 86400000).toISOString();
        const vc = db.query(`
          SELECT
            COALESCE(SUM(CASE WHEN h.repo_id IS NULL AND COALESCE(r.detached,0)=0 AND (COALESCE(r.is_starred,0)=1 OR COALESCE(r.is_own,0)=1) AND COALESCE(r.dropped,0)=0 THEN 1 ELSE 0 END), 0) AS all_n,
            COALESCE(SUM(CASE WHEN h.repo_id IS NULL AND COALESCE(r.detached,0)=0 AND COALESCE(r.is_starred,0)=1 AND COALESCE(r.dropped,0)=0 THEN 1 ELSE 0 END), 0) AS starred_n,
            COALESCE(SUM(CASE WHEN h.repo_id IS NULL AND COALESCE(r.detached,0)=0 AND COALESCE(r.is_own,0)=1 AND COALESCE(r.is_fork,0)=1 AND COALESCE(r.dropped,0)=0 THEN 1 ELSE 0 END), 0) AS fork_n,
            COALESCE(SUM(CASE WHEN h.repo_id IS NULL AND COALESCE(r.detached,0)=0 AND COALESCE(r.is_own,0)=1 AND COALESCE(r.is_fork,0)=0 AND COALESCE(r.dropped,0)=0 THEN 1 ELSE 0 END), 0) AS own_n,
            COALESCE(SUM(CASE WHEN h.repo_id IS NULL AND COALESCE(r.detached,0)=0 AND COALESCE(r.is_own,0)=1 AND COALESCE(r.is_fork,0)=1 AND COALESCE(r.dropped,0)=0 AND COALESCE(r.fork_behind,0)>0 THEN 1 ELSE 0 END), 0) AS fork_behind_n,
            COALESCE(SUM(CASE WHEN h.repo_id IS NULL AND COALESCE(r.detached,0)=0 AND r.source='discover' AND COALESCE(r.dropped,0)=0 THEN 1 ELSE 0 END), 0) AS discover_n,
            COALESCE(SUM(CASE WHEN h.repo_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS hidden_n,
            COALESCE(SUM(CASE WHEN h.repo_id IS NULL AND COALESCE(r.detached,0)=1 THEN 1 ELSE 0 END), 0) AS detached_n,
            COALESCE(SUM(CASE WHEN h.repo_id IS NULL AND (COALESCE(r.is_starred,0)=1 OR COALESCE(r.is_own,0)=1) AND COALESCE(r.toread,0)=1 AND COALESCE(r.dropped,0)=0 THEN 1 ELSE 0 END), 0) AS toread_n,
            COALESCE(SUM(CASE WHEN h.repo_id IS NULL AND (COALESCE(r.is_starred,0)=1 OR COALESCE(r.is_own,0)=1) AND COALESCE(r.dropped,0)=1 THEN 1 ELSE 0 END), 0) AS dropped_n,
            COALESCE(SUM(CASE WHEN h.repo_id IS NULL AND COALESCE(r.detached,0)=0 AND (COALESCE(r.is_starred,0)=1 OR COALESCE(r.is_own,0)=1) AND COALESCE(r.dropped,0)=0 AND (r.archived=1 OR (r.pushed_at IS NOT NULL AND r.pushed_at!='' AND r.pushed_at < ?)) THEN 1 ELSE 0 END), 0) AS stale_n
          FROM repos r LEFT JOIN hidden h ON h.repo_id = r.id
        `).get(staleCutoff);
        const cleanupRows = db.query(`SELECT id, pushed_at, archived, open_count, opened_at, starred_at, dropped FROM repos r
          WHERE COALESCE(r.detached,0)=0 AND (COALESCE(r.is_starred,0)=1 OR COALESCE(r.is_own,0)=1)
            AND r.id NOT IN (SELECT repo_id FROM hidden)`).all();
        const cleanupN = cleanupCandidates(cleanupRows, Date.now(), { idleDays: 365, neverOpenedDays: 180 }).length;
        const viewCount = {
          all: vc.all_n, starred: vc.starred_n, fork: vc.fork_n, own: vc.own_n,
          fork_behind: vc.fork_behind_n, discover: vc.discover_n,
          hidden: vc.hidden_n, detached: vc.detached_n, toread: vc.toread_n,
          dropped: vc.dropped_n, stale: vc.stale_n, cleanup: cleanupN,
        };
        const tagMeta = db.query("SELECT id, name, kind, color, parent FROM tags ORDER BY COALESCE(parent,''), name").all();
        const tagRepos = new Map();
        const addTagRepo = (name, rid) => {
          if (!name) return;
          let s = tagRepos.get(name);
          if (!s) { s = new Set(); tagRepos.set(name, s); }
          s.add(rid);
        };
        for (const rt of db.query(`
          SELECT rt.repo_id, t.name, t.parent
          FROM repo_tags rt
          JOIN tags t ON t.id = rt.tag_id
          JOIN repos r ON r.id = rt.repo_id
          LEFT JOIN hidden h ON h.repo_id = r.id
          WHERE h.repo_id IS NULL AND COALESCE(r.detached,0)=0 AND (COALESCE(r.is_starred,0)=1 OR COALESCE(r.is_own,0)=1) AND COALESCE(r.dropped,0)=0
        `).all()) {
          addTagRepo(rt.name, rt.repo_id);
          if (rt.parent) addTagRepo(rt.parent, rt.repo_id);
        }
        const tags = tagMeta.map((t) => ({ ...t, n: tagRepos.get(t.name)?.size || 0 }))
          .sort((a, b) => (a.parent || "").localeCompare(b.parent || "") || b.n - a.n || a.name.localeCompare(b.name));
        const langs = db.query(`
          SELECT language, COUNT(*) n FROM repos r
          WHERE language != '' AND COALESCE(dropped,0) = 0 AND (COALESCE(is_starred,0)=1 OR COALESCE(is_own,0)=1)
            AND COALESCE(detached,0) = 0 AND id NOT IN (SELECT repo_id FROM hidden)
          GROUP BY language ORDER BY n DESC LIMIT 40`).all();
        return json({
          login: getMeta("login"),
          authed: !!sessionInfo(req),
          token_source: ENV_TOKEN ? "env" : runtimeToken ? "login" : "none",
          token: currentToken() ? "已配置" : "未配置（匿名 60 次/小时）",
          rate: rateFor(rates, "core"),
          rates: Object.fromEntries(Object.keys(rates).map((k) => [k, rateFor(rates, k)])),
          rate_text: rateText(rateFor(rates, "core")),
          counts: viewCount,
          stars_synced_at: getMeta("stars_synced_at"),
          forks_synced_at: getMeta("forks_synced_at"),
          own_synced_at: getMeta("own_synced_at"),
          releases_checked_at: getMeta("releases_checked_at"),
          sync: syncState,
          ai_enabled: getAiConfig().enabled,
          ai_model: getAiConfig().model,
          tags,
          langs,
          recent_events: db.query("SELECT * FROM events ORDER BY id DESC LIMIT 20").all(),
        });
      }

      /* ---- 列表 ---- */
      if (p === "/api/repos") {
        const rows = repoList(Object.fromEntries(u.searchParams));
        return json({ count: rows.length, items: rows });
      }

      /* ---- 按 full_name 打开或收编单仓（供 Trending 等无 ID 场景使用） ---- */
      if (p === "/api/repo/by-name") {
        const fn = String(u.searchParams.get("full_name") || "").trim();
        const row = await adoptRepoByName(fn);
        if (!row) return json({ error: "找不到该仓库或无法访问" }, 404);
        return json({ id: row.id, full_name: row.full_name });
      }

      /* ---- 自建仓库元数据回写 GitHub ---- */
      const mRepoGh = p.match(/^\/api\/repo\/(\d+)\/github$/);
      if (mRepoGh && req.method === "PATCH") {
        const tk = currentToken();
        if (!tk) return json({ error: "未配置 GitHub token，无法回写仓库信息" }, 401);
        const id = Number(mRepoGh[1]);
        const row = db.query("SELECT * FROM repos WHERE id=?").get(id);
        if (!row) return json({ error: "not found" }, 404);
        if (!row.is_own) return json({ error: "仅支持编辑你自己的仓库（is_own=1）" }, 403);
        const b = await req.json().catch(() => ({}));
        const patch = {};
        if (b.description !== undefined) patch.description = String(b.description || "").slice(0, 350);
        if (b.homepage !== undefined) patch.homepage = String(b.homepage || "").trim().slice(0, 250);
        const ghHeaders = {
          Authorization: `Bearer ${tk}`,
          "User-Agent": "open-source-radar",
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "X-GitHub-Api-Version": "2022-11-28",
        };
        if (Object.keys(patch).length > 0) {
          const r = await outboundFetch(`${GH}/repos/${row.full_name}`, {
            method: "PATCH", headers: ghHeaders, body: JSON.stringify(patch), signal: AbortSignal.timeout(20000),
          });
          if (!r.ok) {
            const msg = await r.text().catch(() => "");
            return json({ error: `GitHub 更新失败（HTTP ${r.status}）：${msg.slice(0, 160)}` }, r.status === 403 ? 403 : 502);
          }
          const updated = await r.json().catch(() => ({}));
          db.query("UPDATE repos SET description=?, homepage=? WHERE id=?")
            .run(updated.description ?? patch.description ?? row.description, updated.homepage ?? patch.homepage ?? row.homepage, id);
        }
        if (Array.isArray(b.topics)) {
          const cleanTopics = [...new Set(b.topics.map((x) => String(x || "").trim().toLowerCase()).filter(Boolean))].slice(0, 20);
          const tr = await outboundFetch(`${GH}/repos/${row.full_name}/topics`, {
            method: "PUT", headers: ghHeaders, body: JSON.stringify({ names: cleanTopics }), signal: AbortSignal.timeout(20000),
          });
          if (!tr.ok) {
            const msg = await tr.text().catch(() => "");
            return json({ error: `Topics 更新失败（HTTP ${tr.status}）：${msg.slice(0, 160)}` }, 502);
          }
          db.query("UPDATE repos SET topics=? WHERE id=?").run(JSON.stringify(cleanTopics), id);
        }
        log("info", `已回写 GitHub 仓库元数据：${row.full_name}`);
        return json({ ok: true, repo: db.query("SELECT * FROM repos WHERE id=?").get(id) });
      }

      /* ---- Fork 一键同步上游（merge-upstream） ---- */
      if (p === "/api/fork/sync" && req.method === "POST") {
        const tk = currentToken();
        if (!tk) return json({ error: "未配置 GitHub token，无法同步上游" }, 401);
        const b = await req.json().catch(() => ({}));
        const id = Number(b.id);
        if (!Number.isInteger(id) || id <= 0) return json({ error: "bad id" }, 400);
        const row = db.query("SELECT * FROM repos WHERE id=?").get(id);
        if (!row) return json({ error: "not found" }, 404);
        if (!row.is_fork || !row.is_own) return json({ error: "该仓库不是你的 Fork" }, 400);
        const branch = String(b.branch || row.default_branch || row.branch || "main").trim();
        const res = await outboundFetch(`${GH}/repos/${row.full_name}/merge-upstream`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${tk}`,
            "User-Agent": "open-source-radar",
            Accept: "application/vnd.github+json",
            "Content-Type": "application/json",
            "X-GitHub-Api-Version": "2022-11-28",
          },
          body: JSON.stringify({ branch }),
          signal: AbortSignal.timeout(20000),
        }).catch((e) => ({ ok: false, status: 0, _err: e.message }));
        if (res._err) return json({ error: `连不上 GitHub：${res._err}` }, 502);
        const body = await res.json().catch(() => ({}));
        if (res.status === 409) return json({ error: "与上游存在合并冲突，请在 GitHub 页面手动解决" }, 409);
        if (res.status === 403) return json({ error: "权限不足：请确保 Token 具备 repo / public_repo 写权限" }, 403);
        if (!res.ok) return json({ error: body.message || `同步失败（HTTP ${res.status}）` }, 502);
        db.query("UPDATE repos SET fork_behind=0, fork_checked_at=?, pushed_at=? WHERE id=?").run(now(), now(), id);
        log("info", `Fork 已同步上游：${row.full_name} (${branch})`);
        return json({ ok: true, message: body.message || "已与上游同步", merge_type: body.merge_type || "" });
      }

      /* ---- 单仓 ---- */
      const mRepo = p.match(/^\/api\/repo\/(\d+)$/);
      if (mRepo) {
        const id = Number(mRepo[1]);
        let row = db.query("SELECT * FROM repos WHERE id=?").get(id);
        if (!row) {
          row = await adoptRepo(id);
          if (!row) return json({ error: "not found" }, 404);
        }
        // 记一次打开：清理建议要靠 open_count 判断「收藏了却从没看过」。
        // 只累加，不做去重——同一天反复看也是「关注过」的证据。
        db.query("UPDATE repos SET open_count=COALESCE(open_count,0)+1, opened_at=COALESCE(opened_at,?) WHERE id=?")
          .run(now(), id);
        const tags = db.query(
          "SELECT t.name, t.kind FROM repo_tags rt JOIN tags t ON t.id=rt.tag_id WHERE rt.repo_id=?", ).all(id);
        // 相似仓库：同库内算加权 Jaccard，纯粹为「还可能有这些」的推荐位。
        // 标签一次查全再按 repo_id 分组——早先每个仓库单独查一次，228 个库就是
        // 228 条 SQL，抽屉每次打开都全表扫一遍。
        // 相似推荐只从「还在我库里、我没主动藏起来」的仓库里挑：
        // 上游已取消(detached)的不该再被推荐回来，已隐藏的是用户主动不想看的。
        // discover 保留——那是发现页看过的别人的仓库，作为「还可能有这些」是有价值的。
        const all = db.query(`SELECT id, full_name, owner, language, topics, description, stars FROM repos r
          WHERE COALESCE(r.detached,0)=0 AND r.id NOT IN (SELECT repo_id FROM hidden)`).all();
        const tagByRepo = new Map();
        for (const t of db.query("SELECT rt.repo_id, t.name FROM repo_tags rt JOIN tags t ON t.id=rt.tag_id").all()) {
          if (!tagByRepo.has(t.repo_id)) tagByRepo.set(t.repo_id, []);
          tagByRepo.get(t.repo_id).push(t.name);
        }
        const sims = similarTo({ ...row, tags: tags.map((t) => t.name) },
          all.map((x) => ({ ...x, tags: tagByRepo.get(x.id) || [] })), 5);
        return json({
          ...row,
          open_count: (row.open_count || 0) + 1,
          tags,
          stagnation: stagnation(row),
          // ahead 可能是 null（上游 compare 只回了 behind_by）——null 是「不知道」，
          // 不是 0。用 || 会把它变成「领先 0」，等于编了个结论。
          fork_lag: row.fork_behind != null ? { behind: row.fork_behind, ahead: row.fork_ahead ?? null } : null,
          similar: sims,
        });
      }

      /* ---- 仓库标记：待读 / 放弃 / 备注 ---- */
      if (p === "/api/repo/flag" && req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        const id = Number(b.id);
        if (!id) return json({ error: "bad id" }, 400);
        const exists = db.query("SELECT id FROM repos WHERE id=?").get(id);
        if (!exists) return json({ error: "not found" }, 404);
        if (b.toread !== undefined) db.query("UPDATE repos SET toread=? WHERE id=?").run(b.toread ? 1 : 0, id);
        if (b.dropped !== undefined) {
          db.query("UPDATE repos SET dropped=?, dropped_at=? WHERE id=?")
            .run(b.dropped ? 1 : 0, b.dropped ? now() : null, id);
        }
        const row = db.query("SELECT id, toread, dropped, dropped_at, note FROM repos WHERE id=?").get(id);
        return json({ ok: true, ...row });
      }

      /* ---- fork 落后对比（真打 GitHub compare 接口）---- */
      if (p === "/api/fork/compare" && req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        // 同样要防 NaN：LIMIT ? 绑到非整数会抛 datatype mismatch。
        // Math.trunc 不能少，1.5 也会抛。
        const limit = Math.min(50, Math.max(1, Math.trunc(Number(b.limit)) || 50));
        // 只比没比过的，或用户显式要求重算的
        const rows = b.force
          // 每个 fork 都要打一次 compare，别浪费在已经取消/隐藏的仓库上
          ? db.query("SELECT * FROM repos WHERE is_fork=1 AND COALESCE(detached,0)=0 AND id NOT IN (SELECT repo_id FROM hidden) LIMIT ?").all(limit)
          : db.query("SELECT * FROM repos WHERE is_fork=1 AND COALESCE(detached,0)=0 AND fork_checked_at IS NULL AND id NOT IN (SELECT repo_id FROM hidden) LIMIT ?").all(limit);
        const out = [];
        for (const r of rows) {
          // upstream 形如 owner/repo；归一化时已存好。缺就得先补一次详情，否则没法比。
          let upstream = r.upstream || "";
          let branch = r.branch || "";
          let upBranch = "";
          try {
            if (!upstream || !branch) {
              const me = await gh(`/repos/${r.full_name}`);
              upstream = upstream || me?.parent?.full_name || "";
              branch = branch || me?.default_branch || "main";
              upBranch = me?.parent?.default_branch || "";
            }
            if (!upstream) { out.push({ id: r.id, full_name: r.full_name, error: "拿不到上游仓库" }); continue; }
            const upName = upstream.split("/")[1];
            const baseBranch = upBranch || branch;
            // compare 的两端必须同属一个 fork 网络，所以两端都写成 owner:branch。
            // base=上游、head=我的 fork：返回的 behind_by 就是「上游有我没合进来的提交数」。
            let cmp = await gh(
              `/repos/${r.full_name}/compare/${encodeURIComponent(upstream.split("/")[0])}:${encodeURIComponent(baseBranch)}...${encodeURIComponent(r.owner)}:${encodeURIComponent(branch)}`
            );
            if (cmp?.notFound && !upBranch) {
              const upInfo = await gh(`/repos/${upstream}`).catch(() => null);
              const alt = upInfo?.default_branch;
              if (alt && alt !== baseBranch) {
                cmp = await gh(
                  `/repos/${r.full_name}/compare/${encodeURIComponent(upstream.split("/")[0])}:${encodeURIComponent(alt)}...${encodeURIComponent(r.owner)}:${encodeURIComponent(branch)}`
                );
              }
            }
            const lag = forkLag(cmp);
            db.query("UPDATE repos SET fork_behind=?, fork_ahead=?, fork_checked_at=?, branch=COALESCE(NULLIF(branch,''),?), upstream=COALESCE(NULLIF(upstream,''),?) WHERE id=?")
              .run(lag.behind ?? null, lag.ahead ?? null, now(), branch, upstream, r.id);
            out.push({ id: r.id, full_name: r.full_name, upstream: `${upstream.split("/")[0]}/${upName}`, ...lag, text: forkLagText(lag) });
          } catch (e) {
            out.push({ id: r.id, full_name: r.full_name, error: e.message });
          }
        }
        if (out.some((x) => !x.error)) log("info", `fork 对比完成 ${out.filter((x) => !x.error).length}/${out.length}`);
        return json({ ok: true, checked: out.length, items: out });
      }

      /* ---- 智能清理建议：只出清单，绝不自动取消 star ---- */
      if (p === "/api/cleanup") {
        // 只在「还在我的库里」的范围内给建议：
        // 上游已取消(detached)、发现页收编(discover)、已隐藏 都不该出现在清理清单里——
        // 它们要么已经不在我的收藏里，要么本来就是别人的仓库。
        const rows = db.query(`SELECT * FROM repos r
          WHERE COALESCE(r.detached,0)=0 AND (COALESCE(r.is_starred,0)=1 OR COALESCE(r.is_own,0)=1)
            AND r.id NOT IN (SELECT repo_id FROM hidden)`).all();
        const cand = cleanupCandidates(rows, Date.now(), {
          // 直接 Number("abc") 是 NaN，会让判定全为 false 或全为 true，
          // 页面呈现出「一条不剩 / 全都建议删」两种假象。非法值一律回落默认。
          idleDays: clampNum(u.searchParams.get("idleDays"), 365, 1, 3650),
          neverOpenedDays: clampNum(u.searchParams.get("neverOpenedDays"), 180, 1, 3650),
        });
        // 补上给人看的字段，前端不再二次计算
        const byId = new Map(rows.map((r) => [r.id, r]));
        return json({
          count: cand.length,
          items: cand.map((c) => ({
            ...c,
            full_name: byId.get(c.id)?.full_name || c.full_name,
            html_url: byId.get(c.id)?.html_url,
            stars: byId.get(c.id)?.stars,
            pushed_at: byId.get(c.id)?.pushed_at,
            language: byId.get(c.id)?.language,
            digest: byId.get(c.id)?.digest,
            description: byId.get(c.id)?.description,
            archived: byId.get(c.id)?.archived,
          })),
          total: rows.length,
        });
      }

      /* ---- AI 设置 ---- */
      if (p === "/api/ai/config") {
        // default_extra_prompt 一起下发：「恢复默认」按钮要用它填回文本框，
        // 这段长文案只该有一份定义（lib/ai.mjs），不能前后端各写一遍。
        if (req.method === "GET") {
          const cfg = getAiConfig();
          const prov = matchProvider(cfg.base_url);
          return json({
            ...cfg,
            presets: AI_PRESETS,
            // 容器里 127.0.0.1 指的是容器自己，填宿主机上的 Ollama / one-api / magpie
            // 会一直报 "Unable to connect"。前端据此提示该换 host.docker.internal。
            in_docker: IN_DOCKER,
            provider: prov.id,
            provider_kind: prov.kind,
            provider_label: prov.label,
            default_extra_prompt: DEFAULT_EXTRA_PROMPT,
          });
        }
        if (req.method === "POST") {
          const b = await req.json().catch(() => ({}));
          const rawMax = b.max_tokens;
          const rawTemp = b.temperature;
          const cfg = {
            enabled: !!b.enabled,
            base_url: String(b.base_url || "").trim(),
            model: String(b.model || "").trim(),
            max_tokens: rawMax === undefined || rawMax === null || rawMax === "" ? 2000 : Number(rawMax),
            temperature: rawTemp === undefined || rawTemp === null || rawTemp === "" ? 0.2 : Number(rawTemp),
            extra_prompt: String(b.extra_prompt || ""),
          };
          if (cfg.enabled || cfg.base_url || cfg.model) {
            const errs = validateAiConfig(cfg);
            if (errs.length) return json({ error: errs.join("；"), errors: errs }, 400);
          }
          for (const [k, v] of Object.entries(cfg)) setMeta(`ai_${k}`, v);
          // key 单独走：不传就不动，传空串才清除。这样前端只改 base_url 时不会把 key 抹掉。
          if (b.api_key !== undefined) setAiKey(b.api_key);
          // base_url 原样落日志会泄密：中转站常见写法是 https://x/v1?key=sk-...。
          // 只留 origin+pathname，query 与 userinfo 一律剥掉。
          log("info", `AI 配置已更新（${safeUrlForLog(cfg.base_url)} / ${cfg.model}）`);
          return json({ ok: true, ...getAiConfig() });
        }
      }
      /* 拉上游模型列表。对齐 Open WebUI 的「协议优先」实践（docs.openwebui.com
         getting-started/connect-a-provider）：/models 能列出就拉，列不到就提示
         手填，不让「验证失败」变成「配不了」。 */
      if (p === "/api/ai/models" && req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        const cfg = getAiConfig();
        // 允许用表单里还没保存的 base_url/key 直接试，省得先存一次
        const baseUrlRaw = String(b.base_url || cfg.base_url || "").trim();
        if (!baseUrlRaw) return json({ error: "先填 Base URL" }, 400);
        // 保存的 key 只能发给保存的那个地址。表单里换了个 base_url 又没填 key
        // 时拿 aiKey() 兜底，等于把存的 key 发给任意主机（一台恶意端点就能收走）。
        let key = String(b.api_key || "").trim();
        if (!key) {
          const savedBase = resolveBaseUrl(String(cfg.base_url || "").trim());
          if (!savedBase || resolveBaseUrl(baseUrlRaw) !== savedBase) {
            return json({ error: "换了地址验证时必须填 API Key（不会把保存的 key 发到别的地址）" }, 400);
          }
          key = aiKey();
        }
        // 有的服务商 /models 走非标准路径（如 Anthropic 的 native 端点没有 /v1/models），
        // 用归一化后的地址尝试，拿不到再按「验证失败但 chat 仍可用」如实回
        const baseUrl = resolveBaseUrl(baseUrlRaw);
        try {
          const res = await outboundFetch(`${baseUrl}/models`, {
            headers: { authorization: `Bearer ${key}` },
            signal: AbortSignal.timeout(15000),
          });
          const text = await res.text();
          if (!res.ok) {
            let msg = text.slice(0, 300);
            try { const j = JSON.parse(text); msg = j.error?.message || j.message || msg; } catch {}
            // 上游 401 时经常把 key 原样回显在错误体里（"Incorrect API key sk-abc…"），
            // 直接透传等于把凭据写进前端响应和日志。脱敏后再回。
            msg = redactSecrets(String(msg));
            // Open WebUI 的结论：/models 验证失败不代表 chat 不通，如实告知并建议手填
            return json({ error: `上游 ${res.status}：${msg}`, models_ok: false }, 502);
          }
          const data = JSON.parse(text);
          const ids = normalizeModels(data);
          if (!ids.length) return json({ error: "上游没返回任何模型", raw: redactSecrets(text.slice(0, 300)) }, 502);
          return json({ ok: true, models: ids });
        } catch (e) {
          return json({ error: e.name === "TimeoutError" ? "上游 15 秒没响应" : explainConnError(e, baseUrlRaw, { inDocker: IN_DOCKER }) }, 502);
        }
      }
      if (p === "/api/ai/test" && req.method === "POST") {
        const cfg = getAiConfig();
        if (!cfg.base_url || !cfg.model) return json({ error: "先填 base_url 与 model" }, 400);
        try {
          // 不能压到 20：推理模型光思考就吃光 token，content 变 null，
          // 用户看到「AI 返回空内容」会以为地址填错。给足 1024。
          const r = await aiChat([{ role: "user", content: "只回复两个字：可用" }], { ...cfg, max_tokens: 1024 });
          return json({ ok: true, reply: r.content.slice(0, 200), model: r.model });
        } catch (e) {
          return json({ error: e.message }, 502);
        }
      }
      /* ---- 单仓 AI 对话 ---- */
      if (p === "/api/ai/chat" && req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        const id = Number(b.id);
        const question = String(b.question || "").trim();
        if (!id) return json({ error: "bad id" }, 400);
        if (!question) return json({ error: "问题为空" }, 400);
        const cfg = getAiConfig();
        if (!cfg.enabled) return json({ error: "AI 未启用（在「AI 设置」里勾选启用）" }, 400);
        const row = db.query("SELECT * FROM repos WHERE id=?").get(id);
        if (!row) return json({ error: "not found" }, 404);
        const ctx = await aiRepoContext(row);
        const repoTags = db.query("SELECT t.name FROM repo_tags rt JOIN tags t ON t.id=rt.tag_id WHERE rt.repo_id=?").all(id).map((t) => t.name);
        const history = Array.isArray(b.history)
          ? b.history.filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
              .slice(-8).map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }))
          : [];
        const messages = buildMessages({ ...row, tags: repoTags }, history, question, { ...ctx, extraPrompt: cfg.extra_prompt });
        try {
          const r = await aiChat(messages, cfg);
          // 把回答存成 ai_summary：卡片上就能看到「AI 怎么看这库」，不用重开对话
          db.query("UPDATE repos SET ai_summary=? WHERE id=? AND (ai_summary IS NULL OR ai_summary='')")
            .run(r.content.slice(0, 1200), id);
          log("info", `AI 对话 ${row.full_name}（${question.slice(0, 30)}）→ ${r.usage?.total_tokens || "?"} tokens`);
          return json({ ok: true, answer: r.content, usage: r.usage, model: r.model });
        } catch (e) {
          log("error", `AI 对话失败 ${row.full_name}：${e.message}`);
          return json({ error: e.message }, 502);
        }
      }

      /* ---- AI 一键生成中文简介 & 推荐标签 ---- */
      if (p === "/api/ai/enrich" && req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        const id = Number(b.id);
        if (!id) return json({ error: "bad id" }, 400);
        const cfg = getAiConfig();
        if (!cfg.enabled) return json({ error: "AI 未启用（在「设置 → AI 接入」里勾选启用）" }, 400);
        const row = db.query("SELECT * FROM repos WHERE id=?").get(id);
        if (!row) return json({ error: "not found" }, 404);
        const ctx = await aiRepoContext(row, { wantTree: true });
        const allTags = db.query("SELECT name FROM tags ORDER BY name").all().map((t) => t.name);
        const messages = buildEnrichMessages(row, allTags, ctx);
        try {
          const r = await aiChat(messages, cfg);
          const parsed = parseEnrichResult(r.content);
          if (b.apply !== false) {
            db.transaction(() => {
              db.query("UPDATE repos SET digest=?, digest_src='ai' WHERE id=?").run(parsed.digest, id);
              for (const tName of parsed.tags) {
                const tRow = tagByName(tName, "ai");
                db.query("INSERT OR IGNORE INTO repo_tags (repo_id, tag_id, source) VALUES (?,?,'ai')").run(id, tRow.id);
              }
            })();
          }
          log("info", `AI 生成简介与标签 ${row.full_name} → ${parsed.tags.join(", ") || "无标签"}`);
          return json({ ok: true, digest: parsed.digest, tags: parsed.tags, usage: r.usage, model: r.model });
        } catch (e) {
          log("error", `AI 生成简介失败 ${row.full_name}：${e.message}`);
          return json({ error: e.message }, 502);
        }
      }

      /* ---- 批量操作：多选待读 / 放弃 / 隐藏 / 打标 ---- */
      if (p === "/api/repos/batch" && req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        const ids = Array.isArray(b.ids)
          ? [...new Set(b.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 200)
          : [];
        const action = String(b.action || "").trim();
        const VALID = new Set(["toread", "untoread", "drop", "undrop", "hide", "unhide", "tag", "untag"]);
        if (!ids.length) return json({ error: "请先选择至少一个仓库" }, 400);
        if (!VALID.has(action)) return json({ error: "不支持的批量操作" }, 400);
        const tagName = String(b.tag || "").trim();
        if ((action === "tag" || action === "untag") && !tagName) return json({ error: "请填写标签名" }, 400);

        let affected = 0;
        db.transaction(() => {
          if (action === "toread" || action === "untoread") {
            const stmt = db.prepare("UPDATE repos SET toread=? WHERE id=?");
            const v = action === "toread" ? 1 : 0;
            for (const id of ids) affected += stmt.run(v, id).changes;
          } else if (action === "drop" || action === "undrop") {
            const stmt = db.prepare("UPDATE repos SET dropped=?, dropped_at=? WHERE id=?");
            const v = action === "drop" ? 1 : 0;
            const ts = v ? now() : null;
            for (const id of ids) affected += stmt.run(v, ts, id).changes;
          } else if (action === "hide") {
            const stmt = db.prepare("INSERT OR IGNORE INTO hidden (repo_id, at) VALUES (?, ?)");
            const ts = now();
            for (const id of ids) affected += stmt.run(id, ts).changes;
          } else if (action === "unhide") {
            const stmt = db.prepare("DELETE FROM hidden WHERE repo_id=?");
            for (const id of ids) affected += stmt.run(id).changes;
          } else if (action === "tag") {
            const tRow = tagByName(tagName, "manual");
            const stmt = db.prepare("INSERT OR IGNORE INTO repo_tags (repo_id, tag_id, source) VALUES (?,?,'manual')");
            for (const id of ids) affected += stmt.run(id, tRow.id).changes;
          } else if (action === "untag") {
            const tRow = db.query("SELECT id FROM tags WHERE name=?").get(tagName);
            if (tRow) {
              const stmt = db.prepare("DELETE FROM repo_tags WHERE repo_id=? AND tag_id=?");
              for (const id of ids) affected += stmt.run(id, tRow.id).changes;
            }
          }
        })();
        return json({ ok: true, affected });
      }

      const mReadme = p.match(/^\/api\/repo\/(\d+)\/readme$/);
      if (mReadme) {
        let row = db.query("SELECT * FROM repos WHERE id=?").get(Number(mReadme[1]));
        if (!row) {
          row = await adoptRepo(Number(mReadme[1]));
          if (!row) return json({ error: "not found" }, 404);
        }
        const md = await fetchReadme(row);
        return json({ id: row.id, markdown: md });
      }

      /* ---- 更新简介 / 备注 ---- */
      if (p === "/api/repo/update" && req.method === "POST") {
        const body = await req.json().catch(() => ({}));
        if (typeof body.id !== "number") return json({ error: "bad id" }, 400);
        const sets = [], args = [];
        for (const k of Object.keys(body)) {
          if (UPDATABLE.has(k)) { sets.push(`${k}=?`); args.push(String(body[k] ?? "")); }
        }
        if (!sets.length) return json({ error: "无可更新字段" }, 400);
        // 只有真的改了 digest 才把来源标成 manual。改 note 顺带把 digest 标成 manual，
        // 会让下一次规则重算不再更新简介（等于悄悄冻结了自动简介）。
        if (sets.some((s) => s.startsWith("digest="))) sets.push("digest_src='manual'");
        args.push(body.id);
        db.query(`UPDATE repos SET ${sets.join(",")} WHERE id=?`).run(...args);
        return json({ ok: true });
      }

      /* ---- 标签 CRUD ---- */
      if (p === "/api/tags" && req.method === "GET")
        // 排序：先按父标签名（空的排最前），再按父标签自身 sort，子标签跟随父标签聚在一起
        return json(db.query(`
          SELECT t.* FROM tags t
          LEFT JOIN tags p ON p.name = t.parent
          ORDER BY COALESCE(t.parent,''), COALESCE(p.sort, t.sort), t.sort, t.name`).all());
      if (p === "/api/tags" && req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        const name = String(b.name || "").trim();
        if (!name) return json({ error: "标签名为空" }, 400);
        const exist = db.query("SELECT * FROM tags WHERE name=?").get(name);
        if (exist) return json(exist);
        // parent：带父标签名就挂到它下面（两级分组），父标签不存在时静默忽略，
        // 否则一个拼错的父名会让整个创建请求失败，用户看不出原因。
        let parent = String(b.parent || "").trim() || null;
        if (parent && !db.query("SELECT id FROM tags WHERE name=?").get(parent)) parent = null;
        if (parent === name) parent = null;
        db.query("INSERT INTO tags (name, color, kind, parent) VALUES (?,?,?,?)")
          .run(name, b.color || null, b.kind || "manual", parent);
        return json(db.query("SELECT * FROM tags WHERE name=?").get(name));
      }
      const mTag = p.match(/^\/api\/tags\/(\d+)$/);
      if (mTag) {
        const id = Number(mTag[1]);
        if (req.method === "DELETE") {
          // 删父标签必须先把子标签的 parent 摘掉，否则子标签指向不存在的父级，
          // 侧栏分组里它们会整组消失（分组按 parent 名匹配）。
          const gone = db.query("SELECT name FROM tags WHERE id=?").get(id);
          db.query("DELETE FROM repo_tags WHERE tag_id=?").run(id);
          db.query("DELETE FROM tags WHERE id=?").run(id);
          if (gone?.name) db.query("UPDATE tags SET parent=NULL WHERE parent=?").run(gone.name);
          return json({ ok: true });
        }
        if (req.method === "PATCH") {
          const b = await req.json().catch(() => ({}));
          const cur = db.query("SELECT name, parent FROM tags WHERE id=?").get(id);
          if (!cur) return json({ error: "not found" }, 404);
          let nextName = cur.name;
          // 改名必须级联子标签：parent 存的是名字，不一起改的话子标签会瞬间变成孤儿。
          if (b.name !== undefined) {
            const nn = String(b.name).trim();
            if (!nn) return json({ error: "标签名不能为空" }, 400);
            if (nn !== cur.name) {
              const dup = db.query("SELECT id FROM tags WHERE name=?").get(nn);
              if (dup) return json({ error: `标签「${nn}」已存在` }, 409);
              db.query("UPDATE tags SET name=? WHERE id=?").run(nn, id);
              db.query("UPDATE tags SET parent=? WHERE parent=?").run(nn, cur.name);
              nextName = nn;
            }
          }
          if (b.color !== undefined) {
            const color = String(b.color || "").trim() || null;
            db.query("UPDATE tags SET color=? WHERE id=?").run(color, id);
          }
          if (b.parent !== undefined) {
            const parent = String(b.parent || "").trim() || null;
            if (parent) {
              if (parent === nextName) return json({ error: "不能把标签设成自己的父分组" }, 400);
              const pRow = db.query("SELECT name, parent FROM tags WHERE name=?").get(parent);
              if (!pRow) return json({ error: `父分组「${parent}」不存在` }, 400);
              // 沿 parent 链向上检查，禁止形成环（A -> B -> A）
              const seen = new Set([nextName]);
              let ptr = pRow;
              while (ptr) {
                if (seen.has(ptr.name)) return json({ error: "父分组不能形成循环嵌套" }, 400);
                seen.add(ptr.name);
                ptr = ptr.parent ? db.query("SELECT name, parent FROM tags WHERE name=?").get(ptr.parent) : null;
              }
            }
            db.query("UPDATE tags SET parent=? WHERE id=?").run(parent, id);
          }
          return json({ ok: true });
        }
      }
      if (p === "/api/repo/tag" && req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        const repoId = Number(b.repo_id);
        if (!Number.isInteger(repoId) || repoId <= 0) return json({ error: "bad repo_id" }, 400);
        let tagId = Number(b.tag_id || 0);
        if (!tagId) {
          const name = String(b.name || "").trim();
          if (!name) return json({ error: "缺 tag_id 或 name" }, 400);
          tagId = tagByName(name).id;
        }
        if (b.action === "remove") {
          db.query("DELETE FROM repo_tags WHERE repo_id=? AND tag_id=?").run(repoId, tagId);
        } else {
          addRepoTag.run(repoId, tagId, "manual");
        }
        return json({ ok: true, tag_id: tagId });
      }

      /* ---- 收藏 / 取消收藏（真写 GitHub，支持从 Trending 直接按 full_name Star） ---- */
      if (p === "/api/star" && req.method === "POST") {
        const tkStar = currentToken();
        if (!tkStar) return json({ error: "未登录或未配置 token，无法写回 GitHub" }, 401);
        const b = await req.json().catch(() => ({}));
        const wantStar = b.starred !== false;
        let row = b.id ? db.query("SELECT * FROM repos WHERE id=?").get(Number(b.id)) : null;
        let targetFullName = row?.full_name || String(b.full_name || "").trim();
        if (!row && targetFullName) {
          row = db.query("SELECT * FROM repos WHERE LOWER(full_name)=LOWER(?)").get(targetFullName);
        }
        if (!targetFullName || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(targetFullName)) {
          return json({ error: "缺少有效的仓库名或 id" }, 400);
        }
        const url = `${GH}/user/starred/${targetFullName}`;
        const res = await outboundFetch(url, {
          method: wantStar ? "PUT" : "DELETE",
          headers: {
            Authorization: `Bearer ${tkStar}`,
            "User-Agent": "open-source-radar",
            Accept: "application/vnd.github+json",
            "Content-Length": "0",
          },
          signal: AbortSignal.timeout(20000),
        }).catch((e) => ({ ok: false, status: 0, _err: e.message }));
        log(res.ok ? "info" : "error", `${wantStar ? "star" : "取消 star"} ${targetFullName} → ${res.status}`);
        if (res._err) return json({ ok: false, status: 0, error: `连不上 GitHub：${res._err}` }, 502);
        if (!res.ok) return json({ ok: false, status: res.status, error: `GitHub 返回 HTTP ${res.status}` }, res.status === 403 ? 403 : 502);

        if (wantStar) {
          if (!row) {
            const detail = await gh(`/repos/${targetFullName}`, { maxWaitMs: 15000 }).catch(() => null);
            if (detail && detail.id && detail.full_name) {
              const saved = saveRepo(detail, "starred", now());
              if (saved) {
                const tags = applyAutoTags(saved);
                for (const t of tags) addRepoTag.run(saved.id, tagByName(t).id, "auto");
                row = db.query("SELECT * FROM repos WHERE id=?").get(saved.id);
              }
            }
          } else {
            db.query("UPDATE repos SET is_starred=1, detached=0, detached_at=NULL, starred_at=COALESCE(starred_at, ?) WHERE id=?").run(now(), row.id);
            row = db.query("SELECT * FROM repos WHERE id=?").get(row.id);
          }
        } else if (row) {
          if (row.is_own) {
            db.query("UPDATE repos SET is_starred=0 WHERE id=?").run(row.id);
          } else {
            db.query("UPDATE repos SET is_starred=0, detached=1, detached_at=? WHERE id=?").run(now(), row.id);
          }
          row = db.query("SELECT * FROM repos WHERE id=?").get(row.id);
        }
        return json({ ok: true, status: res.status, id: row?.id || null, full_name: targetFullName, is_starred: wantStar });
      }

      /* ---- 隐藏 / 恢复 ---- */
      if (p === "/api/hide" && req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        const id = Number(b.id);
        // hidden.repo_id 是 INTEGER PRIMARY KEY（rowid 别名）。传脏值时 Number() 得 NaN，
        // SQLite 把 NaN 当成「未提供值」并自动分配 rowid —— 实测连发两次就凭空把
        // id=1、id=2 两个真实仓库隐藏掉。必须像 /api/repo/flag 一样先校验。
        if (!Number.isInteger(id) || id <= 0) return json({ error: "bad id" }, 400);
        if (b.hidden === false) db.query("DELETE FROM hidden WHERE repo_id=?").run(id);
        else db.query("INSERT OR IGNORE INTO hidden (repo_id, at) VALUES (?,?)").run(id, now());
        return json({ ok: true });
      }

      /* ---- 同步 ---- */
      if (p === "/api/sync" && req.method === "POST") {
        if (syncState.running) return json({ ok: true, ...syncState });
        const b = await req.json().catch(() => ({}));
        runSync(b.kind || "all");
        return json({ ok: true, started: true });
      }

      /* ---- 自动同步设置 ---- */
      if (p === "/api/settings/autosync") {
        if (req.method === "GET") {
          const { enabled, interval } = autoSyncConfig();
          return json({ enabled, interval, ...autoSyncRuntime(interval) });
        }
        if (req.method === "POST") {
          const b = await req.json().catch(() => ({}));
          if (b.enabled !== undefined) setMeta("auto_sync_enabled", b.enabled ? "true" : "false");
          if (b.interval !== undefined) {
            const raw = Number(b.interval);
            if (!Number.isFinite(raw) || raw <= 0) return json({ error: "间隔必须是正数（分钟）" }, 400);
            // 越界不报错而是收敛，并如实回填——用户填 5 分钟要看到「已按 15 分钟执行」
            setMeta("auto_sync_interval", clampInterval(raw));
          }
          log("info", `自动同步设置已更新（${autoSyncConfig().enabled ? "开" : "关"} / ${humanInterval(autoSyncConfig().interval)}）`);
          scheduleAutoSync();     // 改完立刻重排，不用重启
          const { enabled, interval } = autoSyncConfig();
          return json({
            ok: true, enabled, interval,
            ...autoSyncRuntime(interval),
            next_run_at: enabled ? autoSyncRuntime(interval).next_run_at : null,
          });
        }
      }

      /* ---- GitHub 热门趋势（日 / 周 / 月） ---- */
      if (p === "/api/trending") {
        const qp = Object.fromEntries(u.searchParams);
        const out = await fetchTrending({
          since: qp.since || "weekly",
          language: qp.language || "",
          force: qp.force === "1" || qp.force === "true",
        });
        return json(out);
      }

      /* ---- 发现热门（自定义搜索） ---- */
      // 默认阈值下发：前端开机取一次，之后用户输入什么就传什么。
      // 放在鉴权门内（和 /api/discover 同级），避免匿名探测。
      if (p === "/api/discover/defaults") {
        return json({ defaults: DISCOVER_DEFAULTS, note: DISCOVER_NOTE });
      }
      if (p === "/api/discover") {
        const qp = Object.fromEntries(u.searchParams);
        const out = await discover({
          sort: qp.sort || "stars",
          q: qp.q || "",
          // stars 不传时交给 discover 按榜单取默认，所以这里不要填 0
          stars: qp.stars === undefined || qp.stars === "" ? undefined : clampNum(qp.stars, 2000, 0, 5_000_000),
          days: qp.days === undefined || qp.days === "" ? undefined : clampNum(qp.days, 365, 1, 3650),
          // ?per_page=abc → Math.min(50, NaN) = NaN，会被原样拼进 GitHub 请求。
          page: clampNum(qp.page, 1, 1, 100),
          per_page: clampNum(qp.per_page, 30, 1, 50),
        });
        return json(out);
      }

      /* ---- 检查新版本 ---- */
      if (p === "/api/releases/check" && req.method === "POST") {
        const b = await req.json().catch(() => ({}));
        // bun:sqlite 给 LIMIT ? 绑 NaN 会抛 datatype mismatch → 500。
        // 实测 null / undefined / 1.5 同样抛，只有整数安全，所以在入口收口。
        const lim = Math.min(100, Math.max(1, Math.trunc(Number(b.limit)) || 25));
        const r = await checkReleases(lim);
        return json({ ok: true, ...r });
      }

      /* ---- 列出有 release 的项目 ---- */
      if (p === "/api/releases")
        return json(db.query(`
          SELECT r.id, r.full_name, r.html_url, r.stars, r.language, r.topics, r.is_own, r.is_fork,
            rel.tag, rel.name, rel.published_at, rel.url, rel.body
          FROM releases rel JOIN repos r ON r.id=rel.repo_id
          ORDER BY rel.published_at DESC`).all());

      /* ---- 导出（JSON 完整备份 / Awesome Markdown） ---- */
      if (p === "/api/export") {
        const fmtType = String(u.searchParams.get("format") || "json").toLowerCase();
        if (fmtType === "markdown" || fmtType === "md") {
          const rows = repoList({ scope: "all", sort: "stars", limit: 2000 });
          const groups = new Map();
          for (const r of rows) {
            const group = (r.tags && r.tags[0]) || "未分类";
            if (!groups.has(group)) groups.set(group, []);
            groups.get(group).push(r);
          }
          const lines = [
            `# 我的开源雷达清单`,
            ``,
            `> 导出于 ${now().slice(0, 10)} · 共 ${rows.length} 个仓库`,
            ``,
          ];
          const sortedGroups = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);
          for (const [g, list] of sortedGroups) {
            lines.push(`## ${g} (${list.length})`, ``);
            for (const r of list) {
              const desc = (r.digest_src === "ai" || r.digest_src === "manual") && r.digest
                ? r.digest.split("\n")[0]
                : (r.description || "暂无描述");
              const lang = r.language ? ` · \`${r.language}\`` : "";
              const note = r.note ? ` — 备注：${r.note.replace(/\s+/g, " ")}` : "";
              lines.push(`- [${r.full_name}](${r.html_url}) (★ ${r.stars}${lang}): ${desc.replace(/\s+/g, " ")}${note}`);
            }
            lines.push(``);
          }
          return new Response(lines.join("\n"), {
            headers: {
              "content-type": "text/markdown; charset=utf-8",
              "content-disposition": `attachment; filename="awesome-radar-${now().slice(0, 10)}.md"`,
            },
          });
        }
        const data = {
          exported_at: now(),
          tags: db.query("SELECT * FROM tags").all(),
          repos: db.query("SELECT * FROM repos").all().map((r) => ({ ...r, readme: undefined })),
          repo_tags: db.query("SELECT * FROM repo_tags").all(),
          hidden: db.query("SELECT * FROM hidden").all(),
          // AI 配置、自动同步设置、同步游标全在 meta 里。早先没导出它，
          // 「导出备份」恢复后 AI 要重配、自动同步要重开，等于备份少了一半。
          // ai_key 实际存 auth 表（LIKE 'ai_api_key%' 永远匹配不到，历史遗留的防御）；
          // proxy_url 在带凭证时整串在 auth 表加密，meta 里是无凭证段，可直接导。
          // 有凭证时 meta.proxy_url 也可能是完整串（老数据），统一剥掉 userinfo。
          meta: db.query("SELECT k, v FROM meta WHERE k NOT LIKE 'ai_api_key%'").all()
            .reduce((o, r) => {
              if (r.k === "proxy_url" && /\/\/[^@/]+@/.test(r.v)) {
                o[r.k] = maskProxyUrl(r.v);
              } else if (r.k === "ai_base_url" && r.v) {
                o[r.k] = safeUrlForLog(r.v);
              } else {
                o[r.k] = r.v;
              }
              return o;
            }, {}),
        };
        return new Response(JSON.stringify(data, null, 1), {
          headers: {
            "content-type": "application/json; charset=utf-8",
            "content-disposition": `attachment; filename="radar-backup-${new Date().toISOString().slice(0, 10)}.json"`,
          },
        });
      }

      /* ---- 导入 JSON 备份 ---- */
      if (p === "/api/import" && req.method === "POST") {
        const rawText = await req.text();
        if (rawText.length > 10 * 1024 * 1024) return json({ error: "备份文件超过 10MB 上限" }, 413);
        let data;
        try { data = JSON.parse(rawText); } catch { return json({ error: "备份文件不是合法 JSON" }, 400); }
        if (!data || typeof data !== "object") return json({ error: "备份内容格式无效" }, 400);

        const tagIdMap = new Map();
        let restoredTags = 0;
        let restoredRepos = 0;
        let restoredHidden = 0;
        db.transaction(() => {
          if (Array.isArray(data.tags)) {
            for (const t of data.tags) {
              const name = String(t?.name || "").trim();
              if (!name) continue;
              const exist = db.query("SELECT id FROM tags WHERE name=?").get(name);
              if (exist) {
                tagIdMap.set(t.id, exist.id);
              } else {
                db.query("INSERT INTO tags (name, color, kind, sort, parent) VALUES (?,?,?,?,?)")
                  .run(name, t.color || null, t.kind || "manual", Number(t.sort) || 0, t.parent || null);
                tagIdMap.set(t.id, db.query("SELECT id FROM tags WHERE name=?").get(name).id);
                restoredTags++;
              }
            }
          }
          if (Array.isArray(data.repos)) {
            const updRepo = db.prepare(`UPDATE repos SET
              note=COALESCE(NULLIF(?,''), note),
              toread=CASE WHEN ?=1 THEN 1 ELSE toread END,
              dropped=CASE WHEN ?=1 THEN 1 ELSE dropped END,
              digest=CASE WHEN ? IN ('manual','ai') AND ?!='' THEN ? ELSE digest END,
              digest_src=CASE WHEN ? IN ('manual','ai') AND ?!='' THEN ? ELSE digest_src END
              WHERE id=?`);
            for (const r of data.repos) {
              if (!r?.id) continue;
              const src = r.digest_src || "";
              const dig = String(r.digest || "");
              const res = updRepo.run(String(r.note || ""), r.toread ? 1 : 0, r.dropped ? 1 : 0, src, dig, dig, src, dig, dig, Number(r.id));
              if (res.changes > 0) restoredRepos++;
            }
          }
          if (Array.isArray(data.repo_tags)) {
            const insRt = db.prepare("INSERT OR IGNORE INTO repo_tags (repo_id, tag_id, source) VALUES (?,?,?)");
            for (const rt of data.repo_tags) {
              const mappedTag = tagIdMap.get(rt?.tag_id);
              if (!rt?.repo_id || !mappedTag) continue;
              const exists = db.query("SELECT id FROM repos WHERE id=?").get(Number(rt.repo_id));
              if (exists) insRt.run(Number(rt.repo_id), mappedTag, rt.source || "manual");
            }
          }
          if (Array.isArray(data.hidden)) {
            const insH = db.prepare("INSERT OR IGNORE INTO hidden (repo_id, at) VALUES (?,?)");
            for (const h of data.hidden) {
              if (!h?.repo_id) continue;
              const res = insH.run(Number(h.repo_id), h.at || now());
              if (res.changes > 0) restoredHidden++;
            }
          }
        })();
        log("info", `导入备份完成：标签 +${restoredTags}，更新仓库 ${restoredRepos}，隐藏 +${restoredHidden}`);
        return json({ ok: true, restored: { tags: restoredTags, repos: restoredRepos, hidden: restoredHidden } });
      }

      /* ---------------- 出站代理设置
         代理地址里可能带账号密码，所以存 auth 表并加密（与 ai_key 同一套），
         绝不明文进 meta——meta 会被 /api/export 导出。 */
      if (p === "/api/proxy" && req.method === "GET") {
        return json(proxyView());
      }
      if (p === "/api/proxy" && req.method === "POST") {
        let body = {};
        try { body = await req.json(); } catch { return json({ error: "请求体不是合法 JSON" }, 400); }
        const raw = String(body?.url ?? "").trim();
        let cfg = null;
        if (raw) {
          try {
            cfg = parseProxyUrl(raw);
          } catch (e) {
            return json({ error: e.message }, 400);
          }
        }
        if (proxyFromEnv()) {
          return json({ error: "当前实例的代理由环境变量 RADAR_PROXY 指定，页面上改不了" }, 409);
        }
        // 先试通再保存：存一个连不上的代理会把同步和 AI 一起弄坏，且现象和「GitHub 挂了」一样难分辨
        if (cfg) {
          try {
            await testProxy(cfg, 12000);
          } catch (e) {
            return json({ error: `代理连不上，未保存：${e.message}` }, 400);
          }
        }
        await configureProxy(cfg);
        saveProxyUrl(raw);
        log("info", cfg ? `出口代理已切换：${cfg.display}` : "出口代理已清空，恢复直连");
        return json(proxyView());
      }
      if (p === "/api/proxy/test" && req.method === "POST") {
        let body = {};
        try { body = await req.json(); } catch { return json({ error: "请求体不是合法 JSON" }, 400); }
        const raw = String(body?.url ?? "").trim();
        let cfg = null;
        if (raw) {
          try { cfg = parseProxyUrl(raw); } catch (e) { return json({ error: e.message }, 400); }
        }
        try {
          const r = await testProxy(cfg, 12000);
          return json({ ...r, url: cfg ? cfg.display : "直连" });
        } catch (e) {
          return json({ ok: false, url: cfg ? cfg.display : "直连", error: e.message });
        }
      }
      return json({ error: "unknown endpoint" }, 404);
    } catch (e) {
      log("error", `${p} → ${e.message}`);
      return json({ error: e.message }, 500);
    }
  },
});

// 出站代理：环境变量 RADAR_PROXY 优先（容器部署时用 compose 传更省事），
// 其次读库里的设置（设置页可改，立即生效，不用重启）。
{
  const envProxy = (process.env.RADAR_PROXY || "").trim() || (process.env.HTTPS_PROXY || process.env.HTTP_PROXY || "").trim();
  const raw = envProxy || proxyUrlStored();
  if (raw) {
    try {
      await configureProxy(parseProxyUrl(raw));
      const st = proxyStatus();
      log("info", `出口代理：${st.display}${envProxy ? "（来自环境变量）" : ""}`);
    } catch (e) {
      // 配错了不能拖垮启动：GitHub 直连也还能用，先带病跑，页面上能看到原因
      log("error", `出口代理配置无效（${maskProxyUrl(raw)}）：${e.message}，本次按直连启动`);
      await configureProxy(null).catch(() => {});
    }
  } else {
    log("info", "出口代理：未配置（直连）");
  }
}

log("info", `开源雷达启动 http://${HOST}:${PORT}  token=${currentToken() ? "yes" : "no"}`);
{
  const { enabled, interval } = autoSyncConfig();
  log("info", enabled
    ? `自动同步：开，每 ${humanInterval(interval)}（上次成功 ${getMeta("last_sync_ok") || "从未"}）`
    : "自动同步：关");
  scheduleAutoSync();
}

// 优雅退出：Docker 里 bun 是 PID 1，不处理 SIGTERM 会被 10 秒后 SIGKILL，
// WAL 文件残留、下次启动要重放恢复。这里关 SSE、停监听、checkpoint 后退出。
let shuttingDown = false;
function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  log("info", `收到 ${sig}，正在关闭`);
  for (const send of listeners) {
    try { send({ type: "done", error: "服务正在关闭", running: false }); } catch {}
  }
  listeners.clear();
  try { server.stop(true); } catch {}
  try { db.exec("PRAGMA wal_checkpoint(TRUNCATE);"); } catch {}
  try { db.close(); } catch {}
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
