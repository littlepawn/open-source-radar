/* 开源雷达 v3 前端：零依赖、纯 SVG 图标、严格遵守 CSP */
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

const lsGet = (k, d = null) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };

const api = async (p, opt) => {
  const r = await fetch(p, opt);
  const t = await r.text();
  let d;
  try { d = JSON.parse(t); } catch { d = t; }
  if (r.status === 401 && d && d.needs_login) {
    location.href = "/login";
    throw new Error("未登录");
  }
  if (!r.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
  return d;
};

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const safeUrl = (u) => {
  const s = String(u ?? "").trim();
  return /^https?:\/\//i.test(s) ? s : "";
};
const parseTopics = (v) => {
  try {
    const a = JSON.parse(v || "[]");
    return Array.isArray(a) ? a : [];
  } catch { return []; }
};
const fmt = (n) => {
  n = Number(n || 0);
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + "k";
  return String(n);
};
const ago = (iso) => {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const s = (Date.now() - d.getTime()) / 1000;
  if (s < 60) return "刚刚";
  if (s < 3600) return Math.floor(s / 60) + " 分钟前";
  if (s < 86400) return Math.floor(s / 3600) + " 小时前";
  if (s < 86400 * 30) return Math.floor(s / 86400) + " 天前";
  if (s < 86400 * 365) return Math.floor(s / 86400 / 30) + " 个月前";
  return Math.floor(s / 86400 / 365) + " 年前";
};

/* SVG 图标表（纯描边 Lucide 风格） */
const ICO = {
  star: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>',
  starFill: '<svg class="ico ico-fill" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>',
  fork: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><circle cx="18" cy="6" r="3"/><path d="M18 9v1a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V9M12 12v3"/></svg>',
  bookmark: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>',
  bookmarkFill: '<svg class="ico ico-fill" viewBox="0 0 24 24" aria-hidden="true"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>',
  ext: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>',
  flame: '<svg class="ico ico-sm" viewBox="0 0 24 24" aria-hidden="true"><path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z"/></svg>',
  sync: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>',
  eye: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>',
  lock: '<svg class="ico ico-sm" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
};

const TAG_LIMIT = 14;
const LANG_LIMIT = 10;
const DRAWER_TAB_KEY = "radar-drawer-tab";
const LAYOUT_KEY = "radar-layout";

const state = {
  view: "repos",        // repos | trending | releases | cleanup | settings
  scope: "all",         // all | starred | fork | own
  filter: "",           // "" | toread
  visibility: "",       // "" | public | private | archived
  sort: "stars",
  q: "",
  tags: [],
  lang: "",
  layout: lsGet(LAYOUT_KEY, "grid") === "list" ? "list" : "grid",
  openTags: false,
  openLangs: false,
  allTags: [],
  status: null,
  repos: [],
  trendingSince: "weekly",
  trendingLang: "",
  trendingMode: "board", // board | search
  trendingItems: [],
  cleanupTab: "cleanup", // cleanup | stale | hidden | detached
  batchMode: false,
  selected: new Set(),
};

const aiState = { repoId: null, history: [] };
let drawerSeq = 0;
let lastRepoListSeq = 0;
let trendingSeq = 0;
let cleanupSeq = 0;
let discoverTouched = { stars: false, days: false };
let discoverDefaults = { stars: { stars: 2000, days: 365 }, updated: { stars: 200, days: 90 } };

/* 主题初始化 */
(function initTheme() {
  const th = lsGet("radar-theme", "dark");
  applyTheme(th === "light" ? "light" : "dark");
})();
function applyTheme(th) {
  const root = document.documentElement;
  root.classList.add("no-trans");
  root.dataset.theme = th;
  const mc = document.querySelector('meta[name="theme-color"]');
  if (mc) mc.content = th === "light" ? "#F4F6FA" : "#090B10";
  lsSet("radar-theme", th);
  requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove("no-trans")));
}

/* 布局视图切换 */
function applyLayout(mode) {
  state.layout = mode === "list" ? "list" : "grid";
  lsSet(LAYOUT_KEY, state.layout);
  $("#layoutGrid")?.classList.toggle("active", state.layout === "grid");
  $("#layoutList")?.classList.toggle("active", state.layout === "list");
  $("#cards")?.classList.toggle("is-list", state.layout === "list");
}

/* Toast */
let toastTimer;
function toast(msg, err = false) {
  const el = $("#toast");
  if (!el) return;
  el.textContent = msg;
  el.className = "toast" + (err ? " err" : "");
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3400);
}

/* 视图切换 */
function showView(name) {
  state.view = name;
  $("#viewRepos").hidden = name !== "repos";
  $("#viewTrending").hidden = name !== "trending";
  $("#viewReleases").hidden = name !== "releases";
  $("#viewCleanup").hidden = name !== "cleanup";
  $("#viewSettings").hidden = name !== "settings";
  if (name !== "repos" && state.batchMode) exitBatch();

  $$("[data-scope]").forEach((b) => b.classList.toggle("active", name === "repos" && !state.filter && b.dataset.scope === state.scope));
  $$("[data-filter]").forEach((b) => b.classList.toggle("active", name === "repos" && b.dataset.filter === state.filter));
  $$("[data-view]").forEach((b) => b.classList.toggle("active", b.dataset.view === name));
  closeMobileSide();
}

function closeMobileSide() {
  $("#sidebar")?.classList.remove("open");
  const bd = $("#sideBackdrop");
  if (bd) bd.hidden = true;
}

/* 侧栏渲染 */
function activeFirst(rows, key, selected, open) {
  const set = new Set(Array.isArray(selected) ? selected : selected ? [selected] : []);
  if (open) return rows;
  const limit = key === "name" ? TAG_LIMIT : LANG_LIMIT;
  const picked = rows.filter((r) => set.has(r[key]));
  const rest = rows.filter((r) => !set.has(r[key]));
  return [...picked, ...rest].slice(0, limit);
}

function renderSide() {
  const st = state.status || {};
  const c = st.counts || {};
  $("#whoami").textContent = st.login ? `@${st.login}` : "本地 · 未同步";
  $("#nAll").textContent = c.all ?? 0;
  $("#nStar").textContent = c.starred ?? 0;
  $("#nFork").textContent = c.fork ?? 0;
  $("#nOwn").textContent = c.own ?? 0;
  $("#nToread").textContent = c.toread ?? 0;
  $("#nCleanup").textContent = c.cleanup ?? 0;
  $("#fToread")?.classList.toggle("is-empty", !(c.toread > 0));

  const tags = st.tags || [];
  state.allTags = tags;
  $("#tagCount").textContent = tags.length ? `(${tags.length})` : "";
  const visibleTags = tags.filter((t) => t.n > 0);
  const tagRows = activeFirst(visibleTags, "name", state.tags, state.openTags);
  $("#tagList").innerHTML = tagRows.map((t) => {
    const on = state.tags.includes(t.name) ? " active" : "";
    const sub = t.parent ? " chip-sub" : "";
    const tone = t.color ? ` data-tone="${esc(t.color)}"` : "";
    return `<button type="button" class="chip${on}${sub}" data-tag="${esc(t.name)}"${tone}>${esc(t.name)} <em>${t.n}</em></button>`;
  }).join("") || `<span class="minihint">暂无标签</span>`;
  const tagMore = $("#tagMore");
  if (tagMore) {
    tagMore.hidden = visibleTags.length <= TAG_LIMIT;
    tagMore.textContent = state.openTags ? "收起" : `展开全部（${visibleTags.length}）`;
  }

  const langs = st.langs || [];
  const langRows = activeFirst(langs, "language", state.lang, state.openLangs);
  $("#langList").innerHTML = langRows.map((l) => {
    const on = state.lang === l.language ? " active" : "";
    return `<button type="button" class="chip${on}" data-lang="${esc(l.language)}"><span class="lang-dot" data-lang="${esc(l.language)}"></span>${esc(l.language)} <em>${l.n}</em></button>`;
  }).join("");
  const langMore = $("#langMore");
  if (langMore) {
    langMore.hidden = langs.length <= LANG_LIMIT;
    langMore.textContent = state.openLangs ? "收起" : `展开全部（${langs.length}）`;
  }

  updateSyncUI();
}

function updateSyncUI() {
  const st = state.status || {};
  const running = !!st.sync?.running;
  const btn = $("#syncBtn");
  const label = $("#syncLabel");
  const hint = $("#syncHint");
  const gbar = $("#gbar");
  if (btn) {
    btn.classList.toggle("is-running", running);
    btn.disabled = running;
  }
  if (label) {
    if (running) {
      const done = st.sync.done || 0;
      label.textContent = `${st.sync.phase || "同步中"}${done ? ` · ${done}` : ""}`;
    } else {
      label.textContent = "同步 GitHub";
    }
  }
  if (gbar) gbar.hidden = !running;
  if (hint) {
    const last = st.stars_synced_at || st.own_synced_at || st.forks_synced_at;
    hint.textContent = running ? "正在同步，请勿关闭服务…" : (last ? `上次同步 ${ago(last)}` : "尚未同步");
  }
}

function flashGbar(err) {
  const bar = $("#gbar");
  if (!bar) return;
  bar.hidden = false;
  bar.classList.toggle("quota", !!err);
  bar.classList.add("done");
  setTimeout(() => {
    bar.classList.remove("done", "quota");
    if (!state.status?.sync?.running) bar.hidden = true;
  }, 900);
}

/* 设置页跳转条（按 .set-sec 动态生成） */
function buildSetNav() {
  const nav = $("#setNav");
  if (!nav) return;
  const secs = $$("#viewSettings .set-sec");
  nav.hidden = secs.length < 2;
  if (secs.length < 2) return;
  nav.innerHTML = secs.map((s) =>
    `<button type="button" class="set-navbtn" data-go="${esc(s.id)}">${esc(s.dataset.nav || s.id)}</button>`
  ).join("");
  nav.querySelectorAll("[data-go]").forEach((b) => {
    b.onclick = () => document.getElementById(b.dataset.go)?.scrollIntoView({ behavior: "smooth", block: "start" });
  });
}

/* 卡片模板：优先真实描述，仅当 AI / 手工编辑过才显示中文简介 */
function displayDesc(r) {
  if ((r.digest_src === "ai" || r.digest_src === "manual") && r.digest) {
    return { text: r.digest.split("\n")[0], isAi: r.digest_src === "ai" };
  }
  return { text: r.description || "暂无描述", isAi: false };
}

function cardHTML(r, ctx = "repo") {
  const tags = Array.isArray(r.tags) ? r.tags : (r.tag_names ? r.tag_names.split("|").filter(Boolean) : []);
  const shownTags = tags.slice(0, 4);
  const extraTags = tags.length - shownTags.length;
  const d = displayDesc(r);
  const href = safeUrl(r.html_url) || "#";
  const isSel = state.batchMode && state.selected.has(r.id);
  const nameText = r.name || String(r.full_name || "").split("/")[1] || r.full_name;
  const ownerText = r.owner || String(r.full_name || "").split("/")[0] || "";

  let cta = "";
  if (ctx === "trending" || ctx === "discover") {
    const starred = !!r.is_starred;
    cta = `<button type="button" class="card-cta${starred ? " starred" : ""}" data-act="qstar" data-fullname="${esc(r.full_name)}" data-starred="${starred ? "1" : "0"}" data-stop>${starred ? ICO.starFill : ICO.star}<span>${starred ? "已 Star" : "Star"}</span></button>`;
  } else if (r.is_fork && r.is_own && r.fork_behind > 0) {
    cta = `<button type="button" class="card-cta sync-up" data-act="qsyncfork" data-stop title="同步上游 ${esc(r.upstream || "")}">${ICO.sync}<span>同步上游</span></button>`;
  } else if (ctx === "hidden") {
    cta = `<button type="button" class="card-cta" data-act="qunhide" data-stop>恢复显示</button>`;
  } else if (ctx === "detached") {
    cta = `<button type="button" class="card-cta" data-act="qstar" data-fullname="${esc(r.full_name)}" data-starred="0" data-stop>${ICO.star}<span>重新 Star</span></button>`;
  }

  return `<article class="card${state.batchMode && ctx === "repo" ? " batch-mode" : ""}${isSel ? " selected" : ""}" data-id="${esc(r.id ?? "")}" data-fullname="${esc(r.full_name)}" data-ctx="${esc(ctx)}">
    ${state.batchMode && ctx === "repo" ? `<span class="batch-check" aria-hidden="true">${isSel ? "✓" : ""}</span>` : ""}
    <div class="card-top">
      <div class="card-title">
        ${ctx === "trending" ? `<span class="badge rank${r.rank <= 3 ? " top" : ""}">#${esc(r.rank)}</span>` : ""}
        <a class="repo-link" href="${esc(href)}" target="_blank" rel="noreferrer" data-stop title="${esc(r.full_name)}">${esc(nameText)}</a>
        <span class="repo-owner">${esc(ownerText)}</span>
        ${r.is_private ? `<span class="badge priv">${ICO.lock}私有</span>` : ""}
        ${r.is_own && !r.is_fork && ctx !== "trending" ? '<span class="badge own">自建</span>' : ""}
        ${r.is_fork && ctx !== "trending" ? '<span class="badge fork">Fork</span>' : ""}
        ${r.archived ? '<span class="badge arch">归档</span>' : ""}
        ${r.toread ? '<span class="badge todo">待读</span>' : ""}
        ${r.fork_behind > 0 ? `<span class="badge warn" title="落后上游 ${r.fork_behind} 个提交">落后 ${r.fork_behind}</span>` : ""}
        ${d.isAi ? '<span class="badge ai">AI</span>' : ""}
      </div>
      <div class="card-quick">
        ${ctx === "trending" && r.period_stars > 0 ? `<span class="badge hot" title="本周期新增 Star">${ICO.flame}+${fmt(r.period_stars)}</span>` : ""}
        ${ctx === "repo" ? `<button type="button" class="qbtn${r.toread ? " on" : ""}" data-act="qtoread" data-stop title="${r.toread ? "移出待读" : "加入待读"}">${r.toread ? ICO.bookmarkFill : ICO.bookmark}</button>` : ""}
        <a class="qbtn" href="${esc(href)}" target="_blank" rel="noreferrer" data-stop title="在 GitHub 打开">${ICO.ext}</a>
      </div>
    </div>
    <div class="card-desc">${esc(d.text)}</div>
    ${r.note ? `<div class="card-note">备注：${esc(r.note)}</div>` : ""}
    ${shownTags.length ? `<div class="rowtags">${shownTags.map((t) => `<button type="button" class="tag-mini" data-tag="${esc(t)}" data-stop>${esc(t)}</button>`).join("")}${extraTags > 0 ? `<span class="tag-mini">+${extraTags}</span>` : ""}</div>` : ""}
    <div class="card-foot">
      <div class="meta-row">
        ${r.language ? `<span class="meta-item"><span class="lang-dot" data-lang="${esc(r.language)}"></span>${esc(r.language)}</span>` : ""}
        <span class="meta-item meta-star">${ICO.starFill}${fmt(r.stars)}</span>
        ${r.forks > 0 ? `<span class="meta-item">${ICO.fork}${fmt(r.forks)}</span>` : ""}
        ${r.upstream ? `<span class="meta-item meta-up" title="fork 自 ${esc(r.upstream)}">${esc(r.upstream)}</span>` : ""}
        ${ctx === "repo" ? `<span class="meta-item">${ago(r.pushed_at)}</span>` : ""}
      </div>
      ${cta}
    </div>
  </article>`;
}

/* 加载主列表 */
async function loadRepos() {
  const mySeq = ++lastRepoListSeq;
  const qs = new URLSearchParams();
  qs.set("scope", state.scope);
  if (state.filter) qs.set("view", state.filter);
  if (state.visibility && state.scope === "own") qs.set("visibility", state.visibility);
  if (state.q.trim()) qs.set("q", state.q.trim());
  if (state.tags.length) qs.set("tags", state.tags.join(","));
  if (state.lang) qs.set("lang", state.lang);
  qs.set("sort", state.sort);

  $("#forkBar").hidden = !(state.scope === "fork" && !state.filter);
  $("#ownBar").hidden = !(state.scope === "own" && !state.filter);
  if (state.scope === "fork" && state.status?.counts) {
    const fc = state.status.counts;
    $("#forkSummary").textContent = `共 ${fc.fork ?? 0} 个 Fork${fc.fork_behind > 0 ? `，其中 ${fc.fork_behind} 个落后上游` : "，点击右侧检查上游提交差距"}。`;
  }

  try {
    const d = await api(`/api/repos?${qs.toString()}`);
    if (mySeq !== lastRepoListSeq) return;
    state.repos = d.items || [];
    renderCrumb(d.count);
    const box = $("#cards");
    const empty = $("#empty");
    box.classList.toggle("is-list", state.layout === "list");
    if (state.repos.length) {
      box.innerHTML = state.repos.map((r) => cardHTML(r, "repo")).join("");
      empty.hidden = true;
    } else {
      box.innerHTML = "";
      empty.hidden = false;
      empty.textContent = state.q || state.tags.length || state.lang || state.visibility
        ? "当前筛选条件下没有匹配的仓库，试试点击右上角「重置」。"
        : state.filter === "toread"
          ? "待读清单还是空的。点击任意仓库卡片右上角的书签图标即可加入。"
          : "这里还没有仓库，点击左下角「同步 GitHub」拉取你的 Star、Fork 与自建仓库。";
    }
    updateBatchBar();
  } catch (e) {
    toast("加载列表失败：" + e.message, true);
  }
}

function renderCrumb(count) {
  const scopeNames = { all: "全部仓库", starred: "我 Star 的", fork: "我的 Fork", own: "自建仓库" };
  const parts = [`<span>${state.filter === "toread" ? "待读清单" : (scopeNames[state.scope] || "全部仓库")}</span>`, `<b>${count}</b>`];
  for (const t of state.tags) {
    parts.push(`<button type="button" class="crumb-chip" data-untag="${esc(t)}">${esc(t)} ×</button>`);
  }
  if (state.lang) {
    parts.push(`<button type="button" class="crumb-chip" data-unlang="1">${esc(state.lang)} ×</button>`);
  }
  if (state.q.trim()) {
    parts.push(`<button type="button" class="crumb-chip" data-unq="1">关键词: ${esc(state.q.trim())} ×</button>`);
  }
  const el = $("#crumb");
  el.innerHTML = parts.join("");
  el.querySelectorAll("[data-untag]").forEach((b) => {
    b.onclick = () => { state.tags = state.tags.filter((x) => x !== b.dataset.untag); renderSide(); loadRepos(); };
  });
  el.querySelector("[data-unlang]")?.addEventListener("click", () => { state.lang = ""; renderSide(); loadRepos(); });
  el.querySelector("[data-unq]")?.addEventListener("click", () => { state.q = ""; $("#q").value = ""; loadRepos(); });
}

/* 热门趋势（日 / 周 / 月） */
async function loadTrending(force = false) {
  const mySeq = ++trendingSeq;
  const meta = $("#tMeta");
  const box = $("#tResult");
  if (meta) meta.textContent = "加载中…";
  try {
    const qs = new URLSearchParams({ since: state.trendingSince });
    if (state.trendingLang) qs.set("language", state.trendingLang);
    if (force) qs.set("force", "1");
    const d = await api(`/api/trending?${qs.toString()}`);
    if (mySeq !== trendingSeq) return;
    state.trendingItems = d.items || [];
    const srcText = d.source === "search_fallback"
      ? `Search API 兜底（${d.fallback_reason || "直连降级"}）`
      : `GitHub Trending`;
    meta.textContent = `${srcText} · ${d.since_label}榜 · ${d.count} 项 · ${d.cached ? "缓存于 " : "更新于 "}${ago(d.fetched_at)}`;
    box.innerHTML = state.trendingItems.length
      ? state.trendingItems.map((it) => cardHTML(it, "trending")).join("")
      : `<div class="empty">暂无符合条件的热门项目，换个语言或点击刷新重试。</div>`;
  } catch (e) {
    if (mySeq !== trendingSeq) return;
    meta.textContent = "加载失败";
    box.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
}

/* 高级搜索（原发现页） */
async function initDiscoverDefaults() {
  try {
    const d = await api("/api/discover/defaults");
    if (d?.defaults) discoverDefaults = d.defaults;
  } catch {}
  applyDiscoverDefaults("auto");
}
function applyDiscoverDefaults(mode = "auto") {
  const sort = $("#dSort").value || "stars";
  const def = discoverDefaults[sort] || discoverDefaults.stars;
  if (mode === "force" || !discoverTouched.stars) $("#dStars").value = def.stars;
  if (mode === "force" || !discoverTouched.days) $("#dDays").value = def.days;
}
async function loadDiscover() {
  const box = $("#dResult");
  box.innerHTML = `<div class="empty">搜索中…</div>`;
  try {
    const qs = new URLSearchParams({
      sort: $("#dSort").value || "stars",
      stars: $("#dStars").value || "",
      days: $("#dDays").value || "",
      q: $("#dQ").value.trim(),
    });
    const d = await api(`/api/discover?${qs.toString()}`);
    const items = d.items || [];
    box.innerHTML = items.length
      ? items.map((it) => cardHTML(it, "discover")).join("")
      : `<div class="empty">没有找到符合条件的仓库。</div>`;
  } catch (e) {
    box.innerHTML = `<div class="empty">搜索失败：${esc(e.message)}</div>`;
  }
}

/* 版本动态 */
async function loadReleases() {
  const box = $("#relList");
  try {
    const rows = await api("/api/releases");
    if (state.status?.releases_checked_at) {
      $("#relHint").textContent = `上次检查 ${ago(state.status.releases_checked_at)}`;
    }
    box.innerHTML = rows.length
      ? rows.map((r) => {
          const href = safeUrl(r.url || r.html_url) || "#";
          return `<article class="card" data-id="${esc(r.id)}" data-ctx="repo">
            <div class="card-top">
              <div class="card-title">
                <a class="repo-link" href="${esc(href)}" target="_blank" rel="noreferrer" data-stop>${esc(r.full_name)}</a>
                <span class="badge todo">${esc(r.tag)}</span>
              </div>
              <span class="minihint">${ago(r.published_at)}</span>
            </div>
            ${r.name && r.name !== r.tag ? `<div class="card-desc">${esc(r.name)}</div>` : ""}
            ${r.body ? `<div class="release-body">${esc(r.body)}</div>` : ""}
            <div class="card-foot">
              <div class="meta-row">
                ${r.language ? `<span class="meta-item"><span class="lang-dot" data-lang="${esc(r.language)}"></span>${esc(r.language)}</span>` : ""}
                <span class="meta-item meta-star">${ICO.starFill}${fmt(r.stars)}</span>
              </div>
              <a class="card-cta" href="${esc(href)}" target="_blank" rel="noreferrer" data-stop>查看变更</a>
            </div>
          </article>`;
        }).join("")
      : `<div class="empty">还没有版本记录。点击右上角「检查前 25 个更新」开始扫描。</div>`;
  } catch (e) {
    box.innerHTML = `<div class="empty">读取失败：${esc(e.message)}</div>`;
  }
}

/* 整理中心（cleanup / stale / hidden / detached） */
async function loadCleanupTab(tab = state.cleanupTab) {
  state.cleanupTab = tab;
  const mySeq = ++cleanupSeq;
  $$("[data-ctab]").forEach((b) => {
    const on = b.dataset.ctab === tab;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", on ? "true" : "false");
  });
  $("#cleanupGo").hidden = tab !== "cleanup";
  const hint = $("#cleanupHint");
  const box = $("#cleanupList");
  hint.textContent = "加载中…";

  try {
    if (tab === "cleanup") {
      const d = await api("/api/cleanup");
      if (mySeq !== cleanupSeq) return;
      hint.textContent = `共检查 ${d.total} 个仓库，${d.count} 个同时命中两条以上信号`;
      box.innerHTML = d.items.length
        ? d.items.map((c) => {
            const href = safeUrl(c.html_url) || "#";
            return `<article class="card" data-id="${esc(c.id)}" data-ctx="repo">
              <div class="card-top">
                <div class="card-title">
                  <a class="repo-link" href="${esc(href)}" target="_blank" rel="noreferrer" data-stop>${esc(c.full_name || c.id)}</a>
                  ${c.archived ? '<span class="badge arch">归档</span>' : ""}
                  <span class="badge warn">${(c.signals || []).length} 条信号</span>
                </div>
              </div>
              <ul class="signals">${(c.signals || []).map((s) => `<li>${esc(s)}</li>`).join("")}</ul>
              <div class="card-foot">
                <div class="meta-row">
                  ${c.language ? `<span class="meta-item"><span class="lang-dot" data-lang="${esc(c.language)}"></span>${esc(c.language)}</span>` : ""}
                  <span class="meta-item meta-star">${ICO.starFill}${fmt(c.stars)}</span>
                  <span class="meta-item">最后推送 ${ago(c.pushed_at)}</span>
                </div>
                <button type="button" class="card-cta" data-act="qhide" data-stop>隐藏</button>
              </div>
            </article>`;
          }).join("")
        : `<div class="empty">目前没有同时命中两条以上清理信号的仓库。</div>`;
    } else {
      const qs = tab === "stale" ? "view=stale" : `scope=${tab}`;
      const d = await api(`/api/repos?${qs}`);
      if (mySeq !== cleanupSeq) return;
      const labels = { stale: "超过 180 天未推送或已归档", hidden: "你主动隐藏的仓库", detached: "上游已取消 Star 或已删除的仓库" };
      hint.textContent = `${labels[tab]} · 共 ${d.count} 项`;
      box.innerHTML = d.items.length
        ? d.items.map((r) => cardHTML(r, tab)).join("")
        : `<div class="empty">这里目前是空的。</div>`;
    }
  } catch (e) {
    if (mySeq !== cleanupSeq) return;
    hint.textContent = "加载失败";
    box.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
}

/* 详情抽屉（支持 id 或 full_name） */
async function openRepo(id, fullName = "") {
  const mySeq = ++drawerSeq;
  $("#drawer").hidden = false;
  $("#drawerContent").innerHTML = `<div class="dhead"><h2>加载中…</h2></div>`;
  try {
    let targetId = Number(id);
    if ((!targetId || Number.isNaN(targetId)) && fullName) {
      const res = await api(`/api/repo/by-name?full_name=${encodeURIComponent(fullName)}`);
      targetId = res.id;
    }
    const r = await api(`/api/repo/${targetId}`);
    if (mySeq !== drawerSeq || $("#drawer").hidden) return;
    renderDrawer(r, mySeq);
  } catch (e) {
    if (mySeq !== drawerSeq) return;
    $("#drawerContent").innerHTML = `<div class="dhead"><h2>打开失败</h2><p class="minihint">${esc(e.message)}</p></div>`;
  }
}

function savedDrawerTab() {
  const v = lsGet(DRAWER_TAB_KEY);
  return v === "readme" || v === "ai" ? v : "overview";
}

function setDrawerTab(name) {
  const root = $("#drawerContent");
  if (!root) return;
  const tab = name === "readme" || name === "ai" ? name : "overview";
  root.querySelectorAll(".dtab").forEach((b) => {
    const on = b.dataset.dtab === tab;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", on ? "true" : "false");
  });
  root.querySelectorAll(".dpage").forEach((p) => { p.hidden = p.dataset.dpage !== tab; });
  lsSet(DRAWER_TAB_KEY, tab);
  if (tab === "ai") setTimeout(() => $("#aiQ")?.focus(), 40);
}

async function renderDrawer(r, mySeq) {
  const href = safeUrl(r.html_url) || "#";
  const tags = (r.tags || []).map((t) => t.name);
  const topics = parseTopics(r.topics);
  const isOwn = !!r.is_own;
  const isFork = !!r.is_fork;
  const isStar = !!r.is_starred;
  const bits = [];
  if (r.open_count) bits.push(`打开 ${r.open_count} 次`);
  if (r.stagnation?.stale) bits.push(`<span class="warn">停滞：${esc(r.stagnation.reason || "久未更新")}</span>`);
  if (r.fork_lag?.behind > 0) bits.push(`<span class="warn">落后上游 ${r.fork_lag.behind} 个提交</span>`);
  else if (r.fork_lag?.ahead > 0) bits.push(`领先上游 ${r.fork_lag.ahead} 个提交`);

  const ownEditor = isOwn ? `<div class="sec">
    <label>编辑 GitHub 仓库元数据（会真实回写 GitHub）</label>
    <input id="ghDesc" type="text" placeholder="Repository Description" value="${esc(r.description || "")}" />
    <input id="ghHome" type="url" placeholder="Homepage URL（可选）" value="${esc(r.homepage || "")}" />
    <input id="ghTopics" type="text" placeholder="Topics，逗号分隔，如 cli, ai, docker" value="${esc(topics.join(", "))}" />
    <div class="btnrow">
      <button type="button" id="ghSaveMeta" class="btn-primary">保存并回写 GitHub</button>
    </div>
  </div>` : "";

  const quickLinks = isOwn ? `<div class="quick-links">
    <a href="${esc(href)}/issues" target="_blank" rel="noreferrer">Issues</a>
    <a href="${esc(href)}/pulls" target="_blank" rel="noreferrer">PRs</a>
    <a href="${esc(href)}/actions" target="_blank" rel="noreferrer">Actions</a>
    <a href="${esc(href)}/releases" target="_blank" rel="noreferrer">Releases</a>
    <a href="${esc(href)}/settings" target="_blank" rel="noreferrer">Settings</a>
  </div>` : "";

  const aiHtml = state.status?.ai_enabled
    ? `<div class="sec">
        <label>问 AI（已携带 README 与关键文件）</label>
        <div class="aichat" id="aiChat">${(aiState.repoId === r.id ? aiState.history : []).map((m) =>
          `<div class="msg ${m.role}">${m.role === "user" ? esc(m.content) : RadarMD.markdown(m.content)}</div>`).join("")}</div>
        <textarea id="aiQ" rows="3" placeholder="输入问题，例如：这库适合生产环境吗？有什么坑？"></textarea>
        <div class="btnrow">
          <button type="button" id="aiAsk" class="btn-primary">发送提问</button>
          <span class="minihint" id="aiChatHint"></span>
        </div>
      </div>`
    : `<div class="ai-empty-box">
        <div class="ai-empty-title">尚未配置 AI 模型</div>
        <div class="ai-empty-body">在设置页填入 OpenAI 兼容接口的 Base URL / 模型 / API Key，即可一键生成中文简介或直接提问源码。</div>
        <button type="button" class="btn-primary" id="goAiSet">去配置 AI</button>
      </div>`;
  if (aiState.repoId !== r.id) { aiState.repoId = r.id; aiState.history = []; }

  $("#drawerContent").innerHTML = `
    <div class="dhead">
      <h2>
        <a href="${esc(href)}" target="_blank" rel="noreferrer">${esc(r.full_name)}</a>
        ${r.is_private ? `<span class="badge priv">私有</span>` : ""}
        ${isOwn && !isFork ? '<span class="badge own">自建</span>' : ""}
        ${isFork ? '<span class="badge fork">Fork</span>' : ""}
        ${r.archived ? '<span class="badge arch">归档</span>' : ""}
      </h2>
      <div class="dsub">
        ${r.language ? `<span class="meta-item"><span class="lang-dot" data-lang="${esc(r.language)}"></span>${esc(r.language)}</span>` : ""}
        <span class="meta-item meta-star">${ICO.starFill}${fmt(r.stars)}</span>
        <span class="meta-item">${ICO.fork}${fmt(r.forks)}</span>
        <span>推送于 ${ago(r.pushed_at)}</span>
        ${r.license ? `<span>${esc(r.license)}</span>` : ""}
        ${r.upstream ? `<span>上游：${esc(r.upstream)}</span>` : ""}
      </div>
      ${bits.length ? `<div class="statusline">${bits.join(" · ")}</div>` : ""}
      <div class="dactions">
        <button type="button" id="dStarBtn" class="btn-ghost mini">${isStar ? "取消 Star" : "Star 仓库"}</button>
        <button type="button" id="dToreadBtn" class="btn-ghost mini">${r.toread ? "移出待读" : "加入待读"}</button>
        ${isFork && isOwn ? `<button type="button" id="dSyncForkBtn" class="btn-ghost mini">同步上游</button>` : ""}
        <button type="button" id="dDropBtn" class="btn-ghost mini">${r.dropped ? "取消放弃" : "标记放弃"}</button>
        <button type="button" id="dHideBtn" class="btn-ghost mini">隐藏</button>
      </div>
      ${quickLinks}
    </div>
    <div class="dtabs" role="tablist">
      <button type="button" class="dtab" data-dtab="overview" role="tab">概览与整理</button>
      <button type="button" class="dtab" data-dtab="readme" role="tab">README</button>
      <button type="button" class="dtab" data-dtab="ai" role="tab">问 AI</button>
    </div>
    <div class="dpage" data-dpage="overview">
      <div class="sec">
        <label>仓库描述</label>
        <div class="card-desc">${esc(r.description || "（无描述）")}</div>
      </div>
      <div class="sec">
        <label>标签管理</label>
        <div class="rowtags" id="dTags">
          ${tags.map((t) => `<button type="button" class="chip active" data-rmtag="${esc(t)}" title="点击移除">${esc(t)} ×</button>`).join("") || `<span class="minihint">暂无标签</span>`}
        </div>
        <div class="btnrow">
          <input id="dNewTag" type="text" placeholder="添加标签名，回车确认" />
          <button type="button" id="dAddTagBtn" class="btn-ghost mini">添加</button>
        </div>
      </div>
      <div class="sec">
        <label>中文简介（手工修改后同步不覆盖）</label>
        <textarea id="dDigest" rows="2" placeholder="可选：写一句你自己的中文摘要">${esc(r.digest || "")}</textarea>
        <label>个人备注</label>
        <textarea id="dNote" rows="2" placeholder="记录用途、踩坑点或想参考的模块">${esc(r.note || "")}</textarea>
        <div class="btnrow">
          <button type="button" id="dSaveLocal" class="btn-primary">保存简介与备注</button>
          ${state.status?.ai_enabled ? `<button type="button" id="dAiEnrich" class="btn-ghost">AI 生成简介与标签</button>` : ""}
        </div>
      </div>
      ${ownEditor}
      ${(r.similar || []).length ? `<div class="sec">
        <label>库内相似仓库</label>
        <div class="rowtags">${r.similar.map((s) => `<button type="button" class="chip" data-open="${esc(s.id)}">${esc(s.full_name.split("/")[1])} · ${Math.round(s.score * 100)}%</button>`).join("")}</div>
      </div>` : ""}
    </div>
    <div class="dpage" data-dpage="readme" hidden>
      <div class="md" id="readmeBox">正在读取 README…</div>
    </div>
    <div class="dpage" data-dpage="ai" hidden>${aiHtml}</div>
  `;

  $$(".dtab").forEach((b) => { b.onclick = () => setDrawerTab(b.dataset.dtab); });
  setDrawerTab(savedDrawerTab());

  $("#dStarBtn").onclick = async () => {
    try {
      const next = !r.is_starred;
      const d = await api("/api/star", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: r.id, full_name: r.full_name, starred: next }),
      });
      r.is_starred = d.is_starred ? 1 : 0;
      $("#dStarBtn").textContent = r.is_starred ? "取消 Star" : "Star 仓库";
      toast(r.is_starred ? "已 Star" : "已取消 Star");
      refresh();
    } catch (e) { toast(e.message, true); }
  };
  $("#dToreadBtn").onclick = async () => {
    try {
      const d = await api("/api/repo/flag", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: r.id, toread: !r.toread }),
      });
      r.toread = d.toread;
      $("#dToreadBtn").textContent = r.toread ? "移出待读" : "加入待读";
      refresh();
    } catch (e) { toast(e.message, true); }
  };
  $("#dDropBtn").onclick = async () => {
    try {
      const d = await api("/api/repo/flag", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: r.id, dropped: !r.dropped }),
      });
      r.dropped = d.dropped;
      $("#dDropBtn").textContent = r.dropped ? "取消放弃" : "标记放弃";
      toast(r.dropped ? "已标记放弃（不会取消 Star）" : "已恢复");
      refresh();
    } catch (e) { toast(e.message, true); }
  };
  $("#dHideBtn").onclick = async () => {
    try {
      await api("/api/hide", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: r.id, hidden: true }),
      });
      toast("已隐藏，可在整理中心恢复");
      $("#drawer").hidden = true;
      refresh();
    } catch (e) { toast(e.message, true); }
  };
  $("#dSyncForkBtn")?.addEventListener("click", () => syncForkAction(r.id));

  $("#dSaveLocal").onclick = async () => {
    try {
      await api("/api/repo/update", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: r.id, digest: $("#dDigest").value, note: $("#dNote").value }),
      });
      toast("已保存简介与备注");
      refresh();
    } catch (e) { toast(e.message, true); }
  };
  $("#dAiEnrich")?.addEventListener("click", async () => {
    const btn = $("#dAiEnrich");
    btn.disabled = true; btn.textContent = "生成中…";
    try {
      const d = await api("/api/ai/enrich", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: r.id }),
      });
      $("#dDigest").value = d.digest || "";
      toast(`已生成：${(d.tags || []).join(" / ") || "完成"}`);
      openRepo(r.id);
      refresh();
    } catch (e) {
      toast("AI 生成失败：" + e.message, true);
      btn.disabled = false; btn.textContent = "AI 生成简介与标签";
    }
  });

  const addTagFn = async () => {
    const name = $("#dNewTag").value.trim();
    if (!name) return;
    try {
      await api("/api/repo/tag", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ repo_id: r.id, name, action: "add" }),
      });
      openRepo(r.id);
      refresh();
    } catch (e) { toast(e.message, true); }
  };
  $("#dAddTagBtn").onclick = addTagFn;
  $("#dNewTag").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); addTagFn(); } };
  $("#dTags").querySelectorAll("[data-rmtag]").forEach((b) => {
    b.onclick = async () => {
      try {
        await api("/api/repo/tag", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ repo_id: r.id, name: b.dataset.rmtag, action: "remove" }),
        });
        openRepo(r.id);
        refresh();
      } catch (e) { toast(e.message, true); }
    };
  });

  $("#ghSaveMeta")?.addEventListener("click", async () => {
    try {
      const topicsList = $("#ghTopics").value.split(",").map((x) => x.trim()).filter(Boolean);
      await api(`/api/repo/${r.id}/github`, {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify({ description: $("#ghDesc").value, homepage: $("#ghHome").value, topics: topicsList }),
      });
      toast("已回写 GitHub 仓库信息");
      refresh();
    } catch (e) { toast(e.message, true); }
  });

  $("#drawerContent").querySelectorAll("[data-open]").forEach((b) => {
    b.onclick = () => openRepo(Number(b.dataset.open));
  });
  $("#goAiSet")?.addEventListener("click", () => {
    $("#drawer").hidden = true;
    showView("settings");
    window.RadarAI?.reload?.();
    window.RadarAI?.reloadSync?.();
    window.RadarProxy?.reload?.();
  });
  $("#aiAsk")?.addEventListener("click", async () => {
    const q = $("#aiQ").value.trim();
    if (!q) return;
    $("#aiQ").value = "";
    aiState.history.push({ role: "user", content: q });
    const box = $("#aiChat");
    box.insertAdjacentHTML("beforeend", `<div class="msg user">${esc(q)}</div><div class="msg assistant pending">思考中…</div>`);
    $("#aiAsk").disabled = true;
    try {
      const d = await api("/api/ai/chat", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: r.id, question: q, history: aiState.history.slice(0, -1) }),
      });
      if (aiState.repoId !== r.id) return;
      aiState.history.push({ role: "assistant", content: d.answer });
      box.querySelector(".pending")?.remove();
      box.insertAdjacentHTML("beforeend", `<div class="msg assistant">${RadarMD.markdown(d.answer)}</div>`);
    } catch (e) {
      box.querySelector(".pending")?.remove();
      toast("AI 问答失败：" + e.message, true);
    } finally {
      if ($("#aiAsk")) $("#aiAsk").disabled = false;
    }
  });

  // 懒加载 README
  try {
    const md = await api(`/api/repo/${r.id}/readme`);
    if (mySeq !== drawerSeq || $("#drawer").hidden) return;
    $("#readmeBox").innerHTML = md.markdown ? RadarMD.markdown(md.markdown, r.full_name) : "（该仓库没有 README）";
  } catch (e) {
    if (mySeq !== drawerSeq || $("#drawer").hidden) return;
    $("#readmeBox").textContent = "README 读取失败：" + e.message;
  }
}

/* 通用动作 */
async function syncForkAction(id) {
  try {
    const d = await api("/api/fork/sync", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ id }),
    });
    toast(d.message || "已与上游同步");
    refresh();
  } catch (e) { toast(e.message, true); }
}

/* 弹窗工具（新建标签 / 管理标签 / 备份导入导出） */
function openModal(title, html) {
  $("#modalTitle").textContent = title;
  $("#modalBody").innerHTML = html;
  $("#modalMask").hidden = false;
}
function closeModal() { $("#modalMask").hidden = true; }

function openNewTagModal() {
  openModal("新建标签", `
    <div class="sec">
      <label>标签名</label>
      <input id="mTagName" type="text" placeholder="例如：自托管 / 效率工具" />
    </div>
    <div class="sec">
      <label>色调</label>
      <select id="mTagColor">
        <option value="">默认</option>
        <option value="blue">极光蓝</option>
        <option value="green">翠绿</option>
        <option value="amber">琥珀</option>
        <option value="purple">靛紫</option>
        <option value="rose">玫红</option>
      </select>
    </div>
    <div class="btnrow">
      <button type="button" id="mTagSave" class="btn-primary">创建标签</button>
    </div>
  `);
  $("#mTagName").focus();
  $("#mTagSave").onclick = async () => {
    const name = $("#mTagName").value.trim();
    if (!name) return toast("请输入标签名", true);
    try {
      await api("/api/tags", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, color: $("#mTagColor").value }),
      });
      closeModal();
      toast(`已创建标签「${name}」`);
      refresh();
    } catch (e) { toast(e.message, true); }
  };
}

function openManageTagsModal() {
  const tags = state.allTags || [];
  openModal("管理标签", tags.length
    ? tags.map((t) => `<div class="tag-mgr-row" data-tid="${esc(t.id)}">
        <input type="text" class="tm-name" value="${esc(t.name)}" />
        <select class="tm-color">
          <option value=""${!t.color ? " selected" : ""}>默认色</option>
          <option value="blue"${t.color === "blue" ? " selected" : ""}>蓝</option>
          <option value="green"${t.color === "green" ? " selected" : ""}>绿</option>
          <option value="amber"${t.color === "amber" ? " selected" : ""}>琥珀</option>
          <option value="purple"${t.color === "purple" ? " selected" : ""}>紫</option>
          <option value="rose"${t.color === "rose" ? " selected" : ""}>玫红</option>
        </select>
        <button type="button" class="btn-ghost mini tm-save">保存</button>
        <button type="button" class="btn-ghost mini danger tm-del">删除</button>
      </div>`).join("")
    : `<div class="minihint">还没有标签</div>`);

  $("#modalBody").querySelectorAll(".tag-mgr-row").forEach((row) => {
    const tid = row.dataset.tid;
    row.querySelector(".tm-save").onclick = async () => {
      try {
        await api(`/api/tags/${tid}`, {
          method: "PATCH", headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: row.querySelector(".tm-name").value.trim(), color: row.querySelector(".tm-color").value }),
        });
        toast("已更新标签");
        refresh();
      } catch (e) { toast(e.message, true); }
    };
    row.querySelector(".tm-del").onclick = async () => {
      try {
        await api(`/api/tags/${tid}`, { method: "DELETE" });
        row.remove();
        toast("已删除标签");
        refresh();
      } catch (e) { toast(e.message, true); }
    };
  });
}

function openBackupModal() {
  openModal("备份与导出", `
    <div class="backup-grid">
      <div class="backup-item">
        <div><b>导出 JSON 完整备份</b><small>包含所有标签、人工/AI 简介、备注、隐藏状态与设置</small></div>
        <a class="btn-primary" href="/api/export">下载 JSON</a>
      </div>
      <div class="backup-item">
        <div><b>导出 Awesome List (Markdown)</b><small>按标签自动分组，适合分享或归档到笔记库</small></div>
        <a class="btn-ghost" href="/api/export?format=markdown">下载 .md</a>
      </div>
      <div class="backup-item">
        <div><b>从 JSON 备份恢复</b><small>安全合并恢复标签、备注、待读标记与 AI/人工简介</small></div>
        <label class="btn-ghost">
          <span>选择文件</span>
          <input id="importFile" type="file" accept=".json,application/json" hidden />
        </label>
      </div>
    </div>
  `);
  $("#importFile").onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const d = await api("/api/import", {
        method: "POST", headers: { "content-type": "application/json" },
        body: text,
      });
      closeModal();
      toast(`已恢复：标签 +${d.restored.tags}，仓库 ${d.restored.repos}，隐藏 +${d.restored.hidden}`);
      refresh();
    } catch (err) { toast("导入失败：" + err.message, true); }
  };
}

/* 批量操作 */
function exitBatch() {
  state.batchMode = false;
  state.selected.clear();
  $("#batchBar").hidden = true;
  $("#batchToggle").classList.remove("active");
  loadRepos();
}
function updateBatchBar() {
  $("#batchBar").hidden = !state.batchMode;
  $("#batchCount").textContent = `已选 ${state.selected.size} 项`;
}
async function runBatch(action) {
  const ids = [...state.selected];
  if (!ids.length) return toast("请先勾选仓库", true);
  let tag = "";
  if (action === "tag") {
    tag = (prompt("输入要批量添加的标签名：") || "").trim();
    if (!tag) return;
  }
  try {
    const d = await api("/api/repos/batch", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids, action, tag }),
    });
    toast(`已处理 ${d.affected} 项`);
    exitBatch();
    refresh();
  } catch (e) { toast(e.message, true); }
}

/* 统一刷新 */
async function refresh(withList = true) {
  try {
    state.status = await api("/api/status");
    renderSide();
  } catch {}
  if (withList && state.view === "repos") await loadRepos();
}

/* SSE 实时同步进度 */
function connectSSE() {
  let es;
  try { es = new EventSource("/api/events"); } catch { return; }
  es.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === "progress" || msg.type === "hello") {
      if (state.status) state.status.sync = msg;
      updateSyncUI();
    } else if (msg.type === "done") {
      if (state.status) state.status.sync = msg;
      flashGbar(!!msg.error);
      if (msg.error) toast("同步失败：" + msg.error, true);
      else toast("同步完成");
      refresh();
    }
  };
}

/* 卡片与通用事件委托 */
document.addEventListener("click", async (e) => {
  const actBtn = e.target.closest("[data-act]");
  if (actBtn) {
    e.stopPropagation();
    const card = actBtn.closest(".card");
    const id = Number(card?.dataset.id || 0);
    const fullName = actBtn.dataset.fullname || card?.dataset.fullname || "";
    const act = actBtn.dataset.act;
    try {
      if (act === "qtoread" && id) {
        const cur = actBtn.classList.contains("on");
        await api("/api/repo/flag", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ id, toread: !cur }),
        });
        refresh();
      } else if (act === "qstar") {
        const isStarred = actBtn.dataset.starred === "1";
        const d = await api("/api/star", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: id || undefined, full_name: fullName, starred: !isStarred }),
        });
        actBtn.dataset.starred = d.is_starred ? "1" : "0";
        actBtn.classList.toggle("starred", !!d.is_starred);
        actBtn.innerHTML = `${d.is_starred ? ICO.starFill : ICO.star}<span>${d.is_starred ? "已 Star" : "Star"}</span>`;
        toast(d.is_starred ? `已 Star ${fullName}` : `已取消 Star ${fullName}`);
        refresh(false);
        if (state.view === "cleanup") loadCleanupTab();
      } else if (act === "qsyncfork" && id) {
        await syncForkAction(id);
      } else if (act === "qhide" && id) {
        await api("/api/hide", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ id, hidden: true }),
        });
        toast("已隐藏");
        refresh(false);
        if (state.view === "cleanup") loadCleanupTab();
      } else if (act === "qunhide" && id) {
        await api("/api/hide", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ id, hidden: false }),
        });
        toast("已恢复显示");
        refresh(false);
        loadCleanupTab();
      }
    } catch (err) { toast(err.message, true); }
    return;
  }

  const tagBtn = e.target.closest(".tag-mini[data-tag]");
  if (tagBtn) {
    e.stopPropagation();
    const t = tagBtn.dataset.tag;
    if (!state.tags.includes(t)) state.tags.push(t);
    state.filter = "";
    showView("repos");
    renderSide();
    loadRepos();
    return;
  }

  if (e.target.closest("[data-stop]")) return;

  const card = e.target.closest(".card[data-id], .card[data-fullname]");
  if (card) {
    const id = Number(card.dataset.id || 0);
    if (state.batchMode && card.dataset.ctx === "repo" && id) {
      if (state.selected.has(id)) state.selected.delete(id);
      else state.selected.add(id);
      card.classList.toggle("selected", state.selected.has(id));
      const ck = card.querySelector(".batch-check");
      if (ck) ck.textContent = state.selected.has(id) ? "✓" : "";
      updateBatchBar();
      return;
    }
    openRepo(id, card.dataset.fullname || "");
  }
});

/* 侧栏与顶部交互绑定 */
$$("[data-scope]").forEach((b) => {
  b.onclick = () => {
    state.scope = b.dataset.scope;
    state.filter = "";
    state.visibility = "";
    $$("[data-vis]").forEach((v) => v.classList.toggle("active", v.dataset.vis === ""));
    showView("repos");
    loadRepos();
  };
});
$$("[data-filter]").forEach((b) => {
  b.onclick = () => {
    state.filter = state.filter === b.dataset.filter ? "" : b.dataset.filter;
    state.scope = "all";
    showView("repos");
    loadRepos();
  };
});
$$("[data-view]").forEach((b) => {
  b.onclick = () => {
    const v = b.dataset.view;
    showView(v);
    if (v === "trending") {
      if (state.trendingMode === "board") loadTrending();
      else loadDiscover();
    } else if (v === "releases") loadReleases();
    else if (v === "cleanup") loadCleanupTab(state.cleanupTab);
    else if (v === "settings") {
      buildSetNav();
      window.RadarAI?.reload?.();
      window.RadarAI?.reloadSync?.();
      window.RadarProxy?.reload?.();
    }
  };
});

$("#tagList").onclick = (e) => {
  const b = e.target.closest("[data-tag]");
  if (!b) return;
  const name = b.dataset.tag;
  state.tags = state.tags.includes(name) ? state.tags.filter((x) => x !== name) : [...state.tags, name];
  state.filter = "";
  showView("repos");
  renderSide();
  loadRepos();
};
$("#langList").onclick = (e) => {
  const b = e.target.closest("[data-lang]");
  if (!b) return;
  state.lang = state.lang === b.dataset.lang ? "" : b.dataset.lang;
  state.filter = "";
  showView("repos");
  renderSide();
  loadRepos();
};
$("#tagMore").onclick = () => { state.openTags = !state.openTags; renderSide(); };
$("#langMore").onclick = () => { state.openLangs = !state.openLangs; renderSide(); };
$("#newTagBtn").onclick = openNewTagModal;
$("#manageTagsBtn").onclick = openManageTagsModal;
$("#backupBtn").onclick = openBackupModal;
$("#themeBtn").onclick = () => applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
$("#logoutBtn").onclick = async () => {
  await api("/api/auth/logout", { method: "POST" }).catch(() => {});
  location.href = "/login";
};
$("#syncBtn").onclick = async () => {
  try {
    await api("/api/sync", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "all" }) });
    toast("已启动后台同步");
    refresh(false);
  } catch (e) { toast("启动同步失败：" + e.message, true); }
};

/* 移动端菜单 */
$("#menuBtn").onclick = () => {
  $("#sidebar").classList.add("open");
  $("#sideBackdrop").hidden = false;
};
$("#sideBackdrop").onclick = closeMobileSide;

/* 搜索 / 排序 / 布局 / 重置 */
let qTimer;
$("#q").addEventListener("input", (e) => {
  clearTimeout(qTimer);
  qTimer = setTimeout(() => {
    state.q = e.target.value;
    if (state.view !== "repos") showView("repos");
    loadRepos();
  }, 200);
});
$("#sort").onchange = (e) => { state.sort = e.target.value; loadRepos(); };
$("#layoutGrid").onclick = () => applyLayout("grid");
$("#layoutList").onclick = () => applyLayout("list");
$("#resetFilters").onclick = () => {
  state.q = ""; state.tags = []; state.lang = ""; state.scope = "all"; state.filter = ""; state.visibility = "";
  $("#q").value = "";
  $$("[data-vis]").forEach((v) => v.classList.toggle("active", v.dataset.vis === ""));
  showView("repos");
  renderSide();
  loadRepos();
};

/* Fork & 自建工具条 */
$("#forkCheckBtn").onclick = async () => {
  const btn = $("#forkCheckBtn");
  btn.disabled = true;
  try {
    const d = await api("/api/fork/compare", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ force: true, limit: 50 }),
    });
    toast(`已检查 ${d.checked} 个 Fork`);
    refresh();
  } catch (e) { toast(e.message, true); }
  finally { btn.disabled = false; }
};
$$("[data-vis]").forEach((b) => {
  b.onclick = () => {
    state.visibility = b.dataset.vis;
    $$("[data-vis]").forEach((x) => x.classList.toggle("active", x === b));
    loadRepos();
  };
});

/* 热门趋势控件 */
$$("[data-tmode]").forEach((b) => {
  b.onclick = () => {
    state.trendingMode = b.dataset.tmode;
    $$("[data-tmode]").forEach((x) => {
      x.classList.toggle("active", x === b);
      x.setAttribute("aria-selected", x === b ? "true" : "false");
    });
    $("#trendBoardPane").hidden = state.trendingMode !== "board";
    $("#trendSearchPane").hidden = state.trendingMode !== "search";
    if (state.trendingMode === "board") loadTrending();
    else loadDiscover();
  };
});
$$("[data-since]").forEach((b) => {
  b.onclick = () => {
    state.trendingSince = b.dataset.since;
    $$("[data-since]").forEach((x) => x.classList.toggle("active", x === b));
    loadTrending();
  };
});
$("#tLang").onchange = (e) => { state.trendingLang = e.target.value; loadTrending(); };
$("#tRefresh").onclick = () => loadTrending(true);

$("#dGo").onclick = loadDiscover;
$("#dSort").onchange = () => { applyDiscoverDefaults("auto"); loadDiscover(); };
$("#dReset").onclick = () => { discoverTouched = { stars: false, days: false }; $("#dQ").value = ""; applyDiscoverDefaults("force"); loadDiscover(); };
["#dStars", "#dDays"].forEach((sel) => {
  $(sel).addEventListener("input", () => { discoverTouched[sel === "#dStars" ? "stars" : "days"] = true; });
  $(sel).addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); loadDiscover(); } });
});
$("#dQ").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); loadDiscover(); } });

/* 版本动态与整理中心 */
$("#relGo").onclick = async () => {
  const btn = $("#relGo");
  btn.disabled = true; btn.textContent = "检查中…";
  try {
    const d = await api("/api/releases/check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ limit: 25 }) });
    toast(`已检查 ${d.checked} 个，发现 ${d.changed} 个更新`);
    await refresh(false);
    await loadReleases();
  } catch (e) { toast(e.message, true); }
  finally { btn.disabled = false; btn.textContent = "检查前 25 个更新"; }
};
$$("[data-ctab]").forEach((b) => { b.onclick = () => loadCleanupTab(b.dataset.ctab); });
$("#cleanupGo").onclick = () => loadCleanupTab("cleanup");

/* 批量选择 */
$("#batchToggle").onclick = () => {
  if (state.view !== "repos") showView("repos");
  state.batchMode = !state.batchMode;
  if (!state.batchMode) state.selected.clear();
  $("#batchToggle").classList.toggle("active", state.batchMode);
  loadRepos();
};
$("#batchAll").onclick = () => {
  state.repos.forEach((r) => state.selected.add(r.id));
  loadRepos();
};
$("#batchNone").onclick = () => { state.selected.clear(); loadRepos(); };
$("#batchExit").onclick = exitBatch;
$$("[data-bact]").forEach((b) => { b.onclick = () => runBatch(b.dataset.bact); });

/* 抽屉与弹窗关闭 + 键盘快捷键 */
$("#drawerClose").onclick = () => { $("#drawer").hidden = true; };
$("#drawer").onclick = (e) => { if (e.target === $("#drawer")) $("#drawer").hidden = true; };
$("#modalClose").onclick = closeModal;
$("#modalMask").onclick = (e) => { if (e.target === $("#modalMask")) closeModal(); };
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (!$("#modalMask").hidden) closeModal();
    else if (!$("#drawer").hidden) $("#drawer").hidden = true;
    else if (state.batchMode) exitBatch();
  } else if (e.key === "/" && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || "")) {
    e.preventDefault();
    $("#q").focus();
  }
});

/* 启动 */
applyLayout(state.layout);
buildSetNav();
initDiscoverDefaults();
refresh();
connectSSE();
