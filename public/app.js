/* 开源雷达 前端：零依赖 */
const $ = (s) => document.querySelector(s);
// localStorage 在某些环境下会直接抛（Safari 无痕 / 被策略禁用），而这三处都在
// 模块初始化阶段同步执行，抛了就是整页失效。读写一律走这两个包装。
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
// 只放行 http(s)：仓库的 homepage / README 里的链接都来自外部，
// javascript: 与 data: 会变成可点击的 XSS。白名单之外一律返回空串（不渲染链接）。
const safeUrl = (u) => {
  const s = String(u ?? "").trim();
  return /^https?:\/\//i.test(s) ? s : "";
};
// topics 在库里是字面量字符串，损坏或非数组时 JSON.parse 会抛错，
// 一抛就把整块面板/整个版本列表打空。统一走这个安全解析。
const parseTopics = (v) => {
  try {
    const a = JSON.parse(v || "[]");
    return Array.isArray(a) ? a : [];
  } catch {
    return [];
  }
};
const fmt = (n) => {
  n = Number(n || 0);
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + "k";
  return String(n);
};
const ago = (iso) => {
  if (!iso) return "—";
  const d = new Date(iso).getTime();
  if (Number.isNaN(d)) return iso.slice(0, 10);
  const s = (Date.now() - d) / 1000;
  if (s < 3600) return Math.max(1, Math.round(s / 60)) + " 分钟前";
  if (s < 86400) return Math.round(s / 3600) + " 小时前";
  if (s < 86400 * 30) return Math.round(s / 86400) + " 天前";
  if (s < 86400 * 365) return Math.round(s / 86400 / 30) + " 个月前";
  return Math.round(s / 86400 / 365) + " 年前";
};

const state = {
  scope: "all",
  view: "repos",
  // 列表过滤器（待读 / 停滞 / 已放弃）。和 view 分开：view 决定「显示哪块面板」，
  // filter 决定「同一块列表里筛什么」。早先混用导致 data-view="toread" 走到
  // showView 里找不到对应面板，整页 hidden 全白。
  filter: "",
  q: "",
  tags: [],
  lang: "",
  sort: "stars",
  items: [],
  allTags: [],
  status: null,
  batchMode: false,
  selected: new Set(),
  // 标签 / 语言是否展开。默认折叠——标签会随同步越攒越多，
  // 全铺开会把同步按钮和用户信息挤出侧栏。选择记在 localStorage。
  openTags: lsGet("radar-open-tags") === "1",
  openLangs: lsGet("radar-open-langs") === "1",
};

/* 标签 / 语言的小折叠。判据不是「条数超过几个」，而是「实际高度超过三行」——
   中英文标签宽度差一倍，按条数截会让中文早早截断、英文迟迟不截。
   只有真的溢出时才显示按钮，不溢出的区块不留一条空按钮。 */
const CLAMP_MAX = 96;   // 约三行 chip（高 26 + 间距 5）
function applyClamp(listSel, btnSel, open, label) {
  const list = $(listSel);
  const btn = $(btnSel);
  if (!list || !btn) return;
  const need = list.scrollHeight > CLAMP_MAX + 8;
  list.classList.toggle("clamped", need && !open);
  btn.hidden = !need;
  if (!need) return;
  const total = list.querySelectorAll(".chip").length;
  btn.classList.toggle("open", open);
  btn.textContent = open ? `收起${label}` : `展开全部 ${total} 个${label}`;
  // 别报「还有 N 个没显示」：折叠是靠 max-height 裁的，DOM 里没有 hidden 标记，
  // 数不出被裁掉几个，硬算只会给个错数字。
  btn.title = open ? `折叠${label}` : `共 ${total} 个${label}，点开看全`;
}
// 折叠时把选中的那个提到最前，否则用户以为筛选没生效。
// 标签和语言都走这里：后端按热度/inclusion 排序，选中的多半排在很后面。
function activeFirst(rows, key, selected, open) {
  if (open) return rows;
  const set = new Set(Array.isArray(selected) ? selected : selected ? [selected] : []);
  if (!set.size) return rows;
  return [...rows.filter((r) => set.has(r[key])), ...rows.filter((r) => !set.has(r[key]))];
}

// 设置页的跳转条：按现存 .set-sec 的 data-nav 生成。只有一节时整条不显示，
// 免得一个「AI 接入」孤零零挂在顶上像个假导航。后续加设置项时只写 section，这里自动跟上。
function buildSetNav() {
  const nav = $("#setNav");
  if (!nav) return;
  const secs = [...document.querySelectorAll("#viewSettings .set-sec")];
  nav.hidden = secs.length < 2;
  if (secs.length < 2) return;
  for (const s of secs) {
    const id = s.id;
    const label = s.dataset.nav || s.querySelector(".set-h3")?.textContent || id;
    const b = nav.querySelector(`[data-go="${id}"]`);
    if (b) { b.textContent = label; continue; }
    const btn = document.createElement("button");
    btn.className = "set-navbtn";
    btn.dataset.go = id;
    btn.textContent = label;
    nav.appendChild(btn);
  }
}

/* ---------------- 侧栏渲染 */
function renderSide() {
  const st = state.status || {};
  $("#whoami").textContent = st.login ? `@${st.login} · ${st.token || ""}` : "本地 · 未同步";
  // 全部 = 后端按同一套 WHERE 数出来的，别在这自己加：
  // 原来写 starred+fork，既掺进了 discover 收编的库，也没扣掉 hidden，
  // 侧栏 226、点进去 294 就是这么来的。
  $("#nAll").textContent = st.counts?.all ?? 0;
  $("#nStar").textContent = st.counts?.starred || 0;
  $("#nFork").textContent = st.counts?.fork || 0;
  $("#nHide").textContent = st.counts?.hidden || 0;
  $("#nDisc").textContent = st.counts?.discover || 0;
  $("#nDetached").textContent = st.counts?.detached || 0;
  // 待办与体检的四个计数：后端一次算好，前端只负责摆，别各算一套
  const c = st.counts || {};
  for (const [sel, num] of [["#nToread", "#fToread"], ["#nStale", "#fStale"], ["#nDropped", "#fDropped"]]) {
    const n = c[num.slice(2).toLowerCase()] || 0;
    if ($(sel)) $(sel).textContent = n;
    // 0 条的入口点进去只有一句空话，更像「坏了」而不是「还没有」：
    // 置灰 + 禁用，让数字先说话。真点开了也能看到下面的空态文案。
    const btn = $(num);
    if (btn) {
      // 零条置灰，但不能禁用「当前正在生效」的那个：在待读队列里把最后一条移出后，
      // counts.toread 变 0、按钮被禁用，而 state.filter 还是 toread —— 用户就被
      // 锁死在这个空视图里，连取消筛选的按钮都点不动了。
      // 计数为 0 时禁用，会把「进入这个视图的唯一入口」也堵死：用户第一次想看
      // 待读队列（此时必然是 0 条）就点不动，而点进去本来是为了看到空态文案。
      // 只置灰表示「这里是空的」，不禁用——按钮仍是入口，点开有解释。
      btn.classList.toggle("is-empty", n === 0);
      if (n === 0) btn.setAttribute("title", "这里还没有条目");
      else btn.removeAttribute("title");
    }
  }
  const tags = st.tags || [];
  state.allTags = tags;
  $("#tagCount").textContent = tags.length ? `${tags.length}` : "";
  const tagRows = activeFirst(tags.filter((t) => t.n > 0), "name", state.tags, state.openTags);
  $("#tagList").innerHTML = tagRows
    .map((t) => {
      const child = t.parent ? " chip-sub" : "";
      const title = t.parent ? ` title="属于「${esc(t.parent)}」"` : "";
      const on = state.tags.includes(t.name) ? " active" : "";
      const tone = t.color ? ` data-tone="${esc(t.color)}"` : "";
      return `<button class="chip${child}${on}" data-tag="${esc(t.name)}"${title}${tone}>${esc(t.name)}<b>${t.n}</b></button>`;
    })
    .join("") || `<span class="minihint">同步后自动归类</span>`;
  // 语言不再在渲染时截掉尾巴：先全摆出来，由下方 applyClamp 决定露多少。
  const langRows = activeFirst(st.langs || [], "language", state.lang, state.openLangs);
  $("#langList").innerHTML = langRows
    .map((l) => `<button class="chip ${state.lang === l.language ? "active" : ""}" data-lang="${esc(l.language)}">${esc(l.language)}<b>${l.n}</b></button>`)
    .join("");
  applyClamp("#tagList", "#tagMore", state.openTags, "标签");
  applyClamp("#langList", "#langMore", state.openLangs, "语言");
  const dl = $("#batchTagOptions");
  if (dl) dl.innerHTML = tags.map((t) => `<option value="${esc(t.name)}"></option>`).join("");
  updateSyncUI();
  syncSideScroll();
}

/* ---------------- 同步态：顶部进度条 + 按钮转圈 + 进度文字
   单独抽出来是因为重试倒计时必须每秒自己走；而 renderSide 会重建标签/语言列表，
   每秒调一次既闪又抢焦点。这里只碰 gbar / syncBtn / syncHint 三个节点。 */
let syncTicker = null;
function updateSyncUI() {
  const st = state.status || {};
  const sync = st.sync || {};
  const running = !!sync.running;
  const total = Number(sync.total);
  const done = Number(sync.done);
  // total 未知时（还没翻到第一页）不能算百分比，走 indeterminate 动画
  const known = Number.isFinite(total) && total > 0 && Number.isFinite(done);
  const pct = known ? Math.max(0, Math.min(100, (done / total) * 100)) : 0;
  const left = running && sync.retry_at ? Math.max(0, Math.round((sync.retry_at - Date.now()) / 1000)) : 0;
  const quota = running && left > 0;

  const bar = $("#gbar");
  if (bar) {
    bar.hidden = !running;
    bar.classList.toggle("quota", quota);
    bar.classList.toggle("indet", running && !quota && !known);
    const fill = bar.firstElementChild;
    if (fill && running && !quota && known) fill.style.width = pct.toFixed(1) + "%";
  }

  const btn = $("#syncBtn");
  if (btn) {
    btn.disabled = running;
    btn.classList.toggle("busy", running && !quota);
    btn.classList.toggle("quota", quota);
    // 填充条：总量已知走真实百分比，未知走扫光
    btn.classList.toggle("ifill", running && !quota && !known);
    if (known && !quota) btn.style.setProperty("--sync-pct", pct.toFixed(1) + "%");
  }
  const label = $("#syncLabel");
  // 按钮上直接带百分比：只靠一条填充条容易被读成「按钮里还有一层按钮」，
  // 配上数字之后 37% 和填充宽度的对应关系一眼就成立。
  if (label) {
    label.textContent = running
      ? (quota ? "等待重试" : known ? `同步中 ${Math.round(pct)}%` : "同步中…")
      : "同步 GitHub";
  }

  const hint = $("#syncHint");
  if (hint) {
    hint.classList.toggle("busy", running && !quota);
    hint.classList.toggle("quota", quota);
    if (quota) hint.textContent = `配额用尽，约 ${left}s 后自动重试`;
    else if (running) {
      const phase = sync.phase || "同步中";
      hint.textContent = known ? `${phase} ${done}/${total} · ${Math.round(pct)}%` : phase;
    } else if (sync.error) hint.textContent = `上次同步失败：${sync.error}`;
    else hint.textContent = st.stars_synced_at ? `上次同步 ${ago(st.stars_synced_at)}` : "还没同步过";
  }

  // 只有 retry_at 的倒计时需要靠定时器，其余状态变化都由 SSE 帧驱动
  if (running && !syncTicker) syncTicker = setInterval(updateSyncUI, 1000);
  else if (!running && syncTicker) { clearInterval(syncTicker); syncTicker = null; }
}

/* 同步收尾：进度条补满再淡出，给一个「跑完了」的闭合信号 */
function flashGbar(err) {
  const bar = $("#gbar");
  if (!bar) return;
  bar.hidden = false;
  bar.classList.remove("indet");
  bar.classList.toggle("quota", !!err);
  bar.classList.add("done");
  setTimeout(() => {
    bar.classList.remove("done", "quota");
    if (!(state.status && state.status.sync && state.status.sync.running)) bar.hidden = true;
  }, 900);
}

/* ---------------- 卡片 */
function cardHTML(r, ctx = "repo") {
  const tags = r.tags || r.tag_names?.split("|") || [];
  const digest = r.digest || "";
  const [head] = digest.split("\n");
  const hidden = r.hidden ? " · 已隐藏" : "";
  const isSel = state.batchMode && state.selected.has(r.id);
  const href = safeUrl(r.html_url) || "#";
  return `<article class="card${state.batchMode ? " batch-mode" : ""}${isSel ? " selected" : ""}" data-id="${esc(r.id)}" data-ctx="${ctx}">
    ${state.batchMode ? `<span class="batch-check" aria-hidden="true">${isSel ? "✓" : ""}</span>` : ""}
    <div class="name">
      <a href="${esc(href)}" target="_blank" rel="noreferrer" title="${esc(r.full_name)}" data-stop>${esc(r.name || r.full_name.split("/")[1])}</a>
      <span class="owner">${esc(r.owner || r.full_name.split("/")[0])}</span>
      ${r.source === "fork" || r.fork ? '<span class="badge fork">fork</span>' : ""}
      ${r.archived || r.arch ? '<span class="badge arch">归档</span>' : ""}
      ${hidden ? '<span class="badge arch">隐藏</span>' : ""}
      ${r.toread ? '<span class="badge todo">待读</span>' : ""}
      ${r.dropped ? '<span class="badge arch">已放弃</span>' : ""}
      ${r.detached ? '<span class="badge arch" title="同步时上游已无此仓库（取消 star / 仓库被删）">已取消</span>' : ""}
      ${r.fork_behind > 0 ? `<span class="badge warn" title="上游有 ${r.fork_behind} 个提交没合进来">落后 ${r.fork_behind}</span>` : ""}
    </div>
    ${head ? `<div class="digest">${esc(head)}</div>`
           : `<div class="desc">${esc(r.description || "（无描述）")}</div>`}
    ${r.note ? `<div class="note" title="我的备注">✎ ${esc(r.note)}</div>` : ""}
    ${tags.length ? `<div class="rowtags">${tags.map((t) => `<button class="chip" data-tag="${esc(t)}" data-stop>${esc(t)}</button>`).join("")}</div>` : ""}
    <div class="foot">
      <span class="meta">
        <span>★ ${fmt(r.stars)}</span>
        <span class="lang">${esc(r.language || "—")}</span>
        ${r.upstream ? `<span class="up">fork 自 ${esc(r.upstream)}</span>` : ""}
        <span>${ctx === "discover" ? "建于" : r.source === "fork" ? "fork 于" : "star 于"} ${ago(ctx === "discover" ? r.created_at : (r.starred_at || r.pushed_at))}</span>
        ${r.latest_tag ? `<span class="tagline">${esc(r.latest_tag)} · ${ago(r.latest_release_at)}</span>` : ""}
      </span>
      <span class="quick">
        <button class="act ${r.toread ? "on" : ""}" data-act="qtoread" title="${r.toread ? "移出待读" : "加入待读"}">${r.toread ? "✓待读" : "待读"}</button>
        <button class="act ${r.dropped ? "on" : ""}" data-act="qdrop" title="${r.dropped ? "取消放弃标记" : "标记放弃（不会取消 star）"}">${r.dropped ? "✓放弃" : "放弃"}</button>
        <button class="act ${r.hidden ? "on" : ""}" data-act="qhide" title="${r.hidden ? "恢复显示" : "隐藏（可随时在「已隐藏」恢复）"}">${r.hidden ? "取消隐藏" : "隐藏"}</button>
        <a class="act" href="${esc(r.html_url)}" target="_blank" rel="noreferrer" data-stop title="在 GitHub 打开">↗</a>
        <button class="act" data-act="open" title="详情">详情</button>
      </span>
    </div>
  </article>`;
}

// 空列表的原因有四种，混成一句「先去同步」会让人以为同步坏了——
// 明明库里 297 个仓库，点「待读队列」却说「没有匹配结果，去同步」。
function emptyText() {
  const n = state.status?.counts || {};
  if (state.filter === "toread") return "待读队列是空的。在仓库详情里点「加入待读」，这里就会有它。";
  if (n.detached === 0 && state.scope === "detached")
    return "没有已取消的仓库。你在 GitHub 上取消 star、或上游删了仓库，同步后它们会出现在这里。";
  if (state.filter === "dropped") return "还没有放弃过的仓库。详情里点「放弃」表示不再关注，它不会删掉 star。";
  if (state.filter === "stale") return "没有半年没推送的仓库，挺健康。";
  if (state.q) return `没有匹配「${state.q}」的仓库。换个关键词，或清空搜索。`;
  if (state.tags.length) return `标签「${state.tags.join(" + ")}」下还没有仓库。`;
  if (state.lang) return `没有用 ${state.lang} 写的仓库。`;
  if (n.all === 0) return "还没有仓库。先点左下角「同步 GitHub」。";
  return "没有匹配结果。";
}

/* ---------------- 列表 */
let listSeq = 0;
async function loadRepos() {
  const mySeq = ++listSeq;
  const q = new URLSearchParams({ q: state.q, source: state.scope, tags: state.tags.join(","), lang: state.lang, sort: state.sort });
  if (state.scope === "hidden") q.set("source", "hidden");
  if (state.scope === "discover") q.set("source", "discover");
  if (state.scope === "detached") q.set("source", "detached");
  if (state.filter) q.set("view", state.filter);
  $("#crumb").innerHTML = "加载中…";
  let d;
  try {
    d = await api("/api/repos?" + q.toString());
  } catch (e) {
    if (mySeq !== listSeq) return;
    $("#cards").innerHTML = "";
    const box = $("#empty");
    box.hidden = false;
    box.textContent = "加载失败：" + e.message + "（服务端可能正在重启，稍后刷新）";
    return;
  }
  if (mySeq !== listSeq) return;
  state.items = d.items || [];
  $("#cards").innerHTML = state.items.map((r) => cardHTML(r)).join("");
  const empty = $("#empty");
  empty.hidden = state.items.length > 0;
  if (!empty.hidden) empty.textContent = emptyText();
  const bits = [`<b>${state.items.length}</b> 个仓库`];
  const SCOPE_LABEL = {
    starred: "我 Star 的",
    fork: "我的 Fork",
    hidden: "已隐藏",
    discover: "发现过的",
    detached: "已取消（上游已无，同步后仍找得到）",
  };
  if (SCOPE_LABEL[state.scope]) bits.push(`<b>${SCOPE_LABEL[state.scope]}</b>`);
  const FILTER_LABEL = { toread: "待读队列", stale: "停滞超半年", dropped: "已放弃" };
  if (state.filter) bits.push(`视图 <b>${FILTER_LABEL[state.filter] || state.filter}</b>`);
  if (state.tags.length) bits.push(`标签 ${state.tags.map((t) => `<b>${esc(t)}</b>`).join(" + ")}`);
  if (state.lang) bits.push(`语言 <b>${esc(state.lang)}</b>`);
  if (state.q) bits.push(`关键词 <b>${esc(state.q)}</b>`);
  if (state.status?.releases_checked_at) bits.push(`版本检查 ${ago(state.status.releases_checked_at)}`);
  $("#crumb").innerHTML = bits.join(" · ");
  updateBatchUI();
}

/* 发现 / 新版本 / 清理三个加载器各自的请求序号（晚到的旧响应作废） */
let discoverSeq = 0;

/* ---------------- 抽屉 */
let drawerSeq = 0;
async function openRepo(id) {
  // 必须在 await 之前取号：晚到的响应不能覆盖后点的仓库，更不能把已关闭的抽屉重新弹开。
  // 早先这里在渲染完之后才 ++drawerSeq，等于只保护了 README 那一段——
  // 「点 B 出来 A」「关掉又自己弹回来」两个 bug 都是这么来的。
  const mySeq = ++drawerSeq;
  let r;
  try {
    r = await api(`/api/repo/${id}`);
  } catch (e) {
    // 抽屉打开失败（仓库被删/转私有/网络错误）之前是静默 promise rejection，用户点了没反应
    if (mySeq !== drawerSeq) return;
    toast("打不开该仓库：" + e.message);
    return;
  }
  if (mySeq !== drawerSeq) return;   // 期间又点了别的仓库，这次的结果作废
  const tags = (r.tags || []).map((t) => t.name);
  const allTags = state.allTags.map((t) => t.name);
  const topics = parseTopics(r.topics);
  const aiOff = !!state.status && !state.status.ai_enabled;
  const repoHref = safeUrl(r.html_url) || "#";
  $("#drawerContent").innerHTML = `
    <div class="dtop">
    <h2><a href="${esc(repoHref)}" target="_blank" rel="noreferrer">${esc(r.full_name)}</a></h2>
    <div class="meta">⭐ ${fmt(r.stars)} · ⑂ ${fmt(r.forks)} · ${esc(r.language || "—")} · ${esc(r.license || "无协议")}
      · 最后推送 ${ago(r.pushed_at)}${r.archived ? " · 已归档" : ""}${r.upstream ? ` · fork 自 <a href="https://github.com/${esc(r.upstream)}" target="_blank" rel="noreferrer">${esc(r.upstream)}</a>` : ""}${safeUrl(r.homepage) ? ` · <a href="${esc(safeUrl(r.homepage))}" target="_blank" rel="noreferrer">主页</a>` : ""}</div>
    ${statusLine(r)}
    </div>
    <div class="dtabs" role="tablist">
      <button class="dtab" type="button" role="tab" data-dtab="overview">概览</button>
      <button class="dtab" type="button" role="tab" data-dtab="readme">README</button>
      <button class="dtab" type="button" role="tab" data-dtab="ai">问 AI</button>
    </div>
    <section class="dpage" data-dpage="overview" role="tabpanel">
    <div class="sec">
      <label>我的中文简介（保存后不会被自动规则覆盖）</label>
      <textarea id="digEdit">${esc(r.digest || "")}</textarea>
      <div class="btnrow">
        <button class="primary" id="digSave">保存简介</button>
        <button class="ghost" id="digRule">用规则重算</button>
        <button class="ghost" id="digAi"${aiOff ? ' disabled title="请先在「设置 → AI 接入」启用 AI"' : ""}>✦ AI 生成简介与标签</button>
      </div>
    </div>
    <div class="sec">
      <label>标签（点选切换，输入新标签回车创建）</label>
      <div class="rowtags" id="tagEditor">
        ${[...new Set([...tags, ...allTags])].map((t) => `<button class="chip ${tags.includes(t) ? "active" : ""}" data-id2="${r.id}" data-tag2="${esc(t)}">${esc(t)}</button>`).join("")}
      </div>
      <input id="newTag" placeholder="新标签，回车创建" autocomplete="off" />
    </div>
    <div class="sec">
      <label>Topics</label>
      <div class="rowtags">${topics.map((t) => `<span class="chip">${esc(t)}</span>`).join("") || '<span class="minihint">无</span>'}</div>
    </div>
    <div class="sec">
      <label>我的备注（这个库我当时想拿它做什么）</label>
      <textarea id="noteEdit" rows="3" placeholder="例如：打算接进看山工具的同步链路；先观望 2.0">${esc(r.note || "")}</textarea>
      <div class="btnrow"><button class="primary" id="noteSave">保存备注</button>
        <span class="minihint">备注会显示在卡片上，搜索也能搜到</span></div>
    </div>
    ${similarBlock(r)}
    </section>
    <section class="dpage" data-dpage="readme" hidden>
      <div class="readme" id="readmeBox">加载中…</div>
    </section>
    <section class="dpage" data-dpage="ai" hidden>
      ${aiBlock(r)}
    </section>
    <!-- 操作条吸底：三段页里都能直接改状态，不必先切回概览 -->
    <div class="dact">
      <button class="ghost" id="toreadBtn">${r.toread ? "移出待读" : "加入待读"}</button>
      <button class="ghost" id="dropBtn">${r.dropped ? "取消放弃标记" : "标记放弃"}</button>
      <button class="ghost" id="hideBtn">${r.hidden ? "恢复显示" : "隐藏该项目"}</button>
      <button class="ghost" id="starBtn">${r.source === "fork" ? "打开 Fork 源" : "去 GitHub 取消/加 Star"}</button>
    </div>`;
  if (mySeq === drawerSeq) $("#drawer").hidden = false;

  // 用 onclick 赋值而不是 addEventListener：#drawerContent 是常驻节点，
  // 每次开抽屉只换 innerHTML，监听器会一层层叠上去。
  $("#drawerContent").onclick = (e) => {
    const b = e.target.closest(".dtab");
    if (!b) return;
    setDrawerTab(b.dataset.dtab);
  };
  // 上次停在哪页就回哪页：连读几个仓库的 README 时不用每次重新点。
  // 但 AI 没启用时即便上次停在「问 AI」也回概览，否则打开抽屉先看到一段"去配置"的提示。
  // 只在「确认 AI 未启用」时才强制回概览；status 还没回来时按启用处理，
  // 否则首屏抢着开抽屉会把用户上次停的「问 AI」白白清掉。
  const wantTab = lastDrawerTab();
  const aiOff = !!state.status && !state.status.ai_enabled;
  setDrawerTab(wantTab === "ai" && aiOff ? "overview" : wantTab);

  $("#digSave").onclick = async () => {
    try {
      await api("/api/repo/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: r.id, digest: $("#digEdit").value }),
      });
      toast("简介已保存");
      await refresh();
    } catch (e) { toast("保存失败：" + e.message, true); }
  };
  $("#digRule").onclick = async () => {
    const guess = rulePreview(r, topics);
    $("#digEdit").value = guess;
  };
  $("#digAi").onclick = async () => {
    const btn = $("#digAi");
    btn.disabled = true;
    btn.textContent = "AI 生成中…";
    try {
      const d = await api("/api/ai/enrich", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: r.id, apply: true }),
      });
      toast(`已生成简介${d.tags?.length ? `与标签：${d.tags.join("、")}` : ""}`);
      await openRepo(r.id);
      await refresh(false);
    } catch (e) {
      toast("AI 生成失败：" + e.message, true);
      btn.disabled = false;
      btn.textContent = "✦ AI 生成简介与标签";
    }
  };
  $("#tagEditor").onclick = async (e) => {
    const b = e.target.closest("[data-tag2]");
    if (!b) return;
    const name = b.dataset.tag2;
    const on = b.classList.contains("active");
    try {
      await api("/api/repo/tag", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ repo_id: r.id, name, action: on ? "remove" : "add" }),
      });
      b.classList.toggle("active");
      await refresh(false);
    } catch (err) { toast("改标签失败：" + err.message, true); }
  };
  $("#newTag").onkeydown = async (e) => {
    if (e.key !== "Enter") return;
    const name = e.target.value.trim();
    if (!name) return;
    try {
      await api("/api/repo/tag", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ repo_id: r.id, name, action: "add" }),
      });
      openRepo(r.id);
      await refresh(false);
    } catch (err) { toast("加标签失败：" + err.message, true); }
  };
  $("#hideBtn").onclick = async () => {
    // 卡片上的「隐藏」按钮有二次确认（用户明确要求过），抽屉里这个却没有，
    // 同一个破坏性操作两条路径行为不一致。恢复显示不需要拦。
    if (!r.hidden) {
      const ok = confirm(`${r.name || r.full_name}\n\n隐藏后从列表消失，但不会取消 star；在侧栏「已隐藏」里能恢复。\n\n确定隐藏吗？`);
      if (!ok) return;
    }
    try {
      await api("/api/hide", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: r.id, hidden: !r.hidden }),
      });
      closeDrawer();
      toast(r.hidden ? "已恢复显示" : "已隐藏");
      await refresh();
    } catch (err) { toast("操作失败：" + err.message, true); }
  };
  $("#starBtn").onclick = () => window.open(r.html_url, "_blank", "noreferrer");

  $("#noteSave").onclick = async () => {
    const note = $("#noteEdit").value.trim();
    try {
      await api("/api/repo/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: r.id, note }),
      });
      toast("备注已保存");
      await refresh(false);
    } catch (e) { toast("保存备注失败：" + e.message, true); }
  };

  // 待读 / 放弃：只改标记，抽屉内容就地更新，不重开（重开会把 README 重拉一遍）
  const flag = async (patch) => {
    try {
      const d = await api("/api/repo/flag", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: r.id, ...patch }),
      });
      Object.assign(r, d);
      $("#toreadBtn").textContent = r.toread ? "移出待读" : "加入待读";
      $("#dropBtn").textContent = r.dropped ? "取消放弃标记" : "标记放弃";
      await refresh(false);
    } catch (e) { toast("操作失败：" + e.message, true); }
  };
  $("#toreadBtn").onclick = () => flag({ toread: !r.toread });
  $("#dropBtn").onclick = () => flag({ dropped: !r.dropped });

  const ask = async () => {
    const q = $("#aiQ").value.trim();
    if (!q) return;
    const box = $("#aiChat");
    $("#aiQ").value = "";
    aiState.history.push({ role: "user", content: q });
    box.insertAdjacentHTML("beforeend", `<div class="msg user">${esc(q)}</div><div class="msg assistant pending">思考中…</div>`);
    $("#aiChatHint").textContent = "已把 README 与关键文件交给模型，首次通常 5-20 秒";
    $("#aiAsk").disabled = true;
    try {
      const d = await api("/api/ai/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: r.id, question: q, history: aiState.history.slice(0, -1) }),
      });
      // 期间用户可能已经切到别的仓库：aiState 是单例，切走时 history 已被清空，
      // 这时把 A 的答案 push 进去会污染 B 的上下文（B 下次提问会带上 A 的问答），
      // 而且下面 $("#aiChatHint") / $("#aiAsk") 查到的是 B 面板的节点。直接作废。
      if (aiState.repoId !== r.id) return;
      aiState.history.push({ role: "assistant", content: d.answer });
      box.querySelector(".pending")?.remove();
      box.insertAdjacentHTML("beforeend", `<div class="msg assistant">${RadarMD.markdown(d.answer)}</div>`);
      $("#aiChatHint").textContent = d.usage ? `本次 ${d.usage.total_tokens} tokens · ${d.model}` : "";
      box.scrollTop = box.scrollHeight;
    } catch (e) {
      if (aiState.repoId !== r.id) return;
      if (aiState.history.length && aiState.history[aiState.history.length - 1].role === "user") {
        aiState.history.pop();
      }
      box.querySelector(".pending")?.remove();
      box.insertAdjacentHTML("beforeend", `<div class="msg err">失败：${esc(e.message)}</div>`);
      $("#aiChatHint").textContent = "";
    } finally {
      // 已切仓库时不要碰当前面板的按钮：那可能是 B 正在等待中的「发送」
      if (aiState.repoId === r.id) $("#aiAsk").disabled = false;
    }
  };
  const askBtn = $("#aiAsk");
  if (askBtn) askBtn.onclick = ask;
  const aiQ = $("#aiQ");
  // 回车必须看按钮状态：请求在飞时 #aiAsk 是 disabled 的，但输入框照样能敲回车，
  // 不看 disabled 就会并发发第二次 /api/ai/chat，history 里留下两条连续 user 消息。
  if (aiQ) aiQ.onkeydown = (e) => {
    if (e.key !== "Enter" || e.shiftKey) return;
    e.preventDefault();
    if (askBtn && !askBtn.disabled) ask();
  };

  // README
  try {
    const md = await api(`/api/repo/${id}/readme`);
    // 期间用户可能已切到别的仓库或关掉抽屉，迟到的响应不能覆盖当前面板
    if (mySeq !== drawerSeq || $("#drawer").hidden) return;
    $("#readmeBox").innerHTML = md.markdown ? miniMarkdown(md.markdown, r.full_name) : "（该仓库没有 README，或已超出 200KB 截断）";
  } catch (e) {
    if (mySeq !== drawerSeq || $("#drawer").hidden) return;
    // 只写 textContent 会被下一次开抽屉时的「加载中…」模板顶掉，
    // 同一个仓库第二次打开错误就消失了（表现为时好时坏）。把原因也留在
    // 面板的 data-err 上，重开时能优先复用。
    $("#readmeBox").textContent = "README 读取失败：" + e.message;
    const pg = document.querySelector('.dpage[data-dpage="readme"]');
    if (pg) pg.dataset.err = e.message;
  }
}

/* 抽屉里那行「这库现在什么状态」：打开过几次、多久没动、fork 落后多少。
   数据来自 /api/repo/:id 的 open_count / stagnation / fork_lag，前端只做展示不做判断，
   免得和 lib/insight.mjs 的判据跑偏成第二套。 */
function statusLine(r) {
  const bits = [];
  if (r.open_count) bits.push(`打开 ${r.open_count} 次`);
  // 必须判 stale：stagnation() 无论如何都返回对象，只看「有没有对象」会把
  // 昨天刚推送的仓库也标成停滞。文案用 reason，那是后端算好的可读结论。
  if (r.stagnation?.stale) bits.push(`<span class="warn">⏸ ${esc(r.stagnation.reason || "停滞")}</span>`);
  if (r.fork_lag) {
    if (r.fork_lag.behind > 0) bits.push(`<span class="warn">上游领先 ${r.fork_lag.behind} 个提交</span>`);
    else if (r.fork_lag.ahead > 0) bits.push(`本地领先上游 ${r.fork_lag.ahead} 个提交`);
  }
  if (r.ai_summary) bits.push("已有 AI 结论");
  return bits.length ? `<div class="statusline">${bits.join(" · ")}</div>` : "";
}

function similarBlock(r) {
  const list = r.similar || [];
  if (!list.length) return "";
  return `<div class="sec">
    <label>收藏里还有这些（按语言 / topics / 标签重叠加权）</label>
    <div class="rowtags">${list.map((x) =>
      `<button class="chip" data-open="${esc(x.id)}" title="${esc(x.full_name)}">${esc(x.full_name.split("/")[1])} · ${Math.round(x.score * 100)}%</button>`).join("")}</div>
  </div>`;
}

function aiBlock(r) {
  if (!(state.status?.ai_enabled)) {
    // 未配置时给一块居中的空态说明：原先只有一行居中细字贴在顶部，
    // 下面大片空白，看着像页面没加载完。
    return `<div class="sec ai-empty">
      <div class="ai-empty-box">
        <div class="ai-empty-icon">✦</div>
        <div class="ai-empty-title">还没配置 AI</div>
        <div class="ai-empty-body">配好 Base URL / 模型 / Key 后，这里能直接问这个仓库的细节——README、目录树与关键文件会自动随问题带给模型。</div>
        <button class="primary" data-view="settings" data-anchor="set-ai">去配置 AI</button>
      </div>
    </div>`;
  }
  // 一次对话的多轮历史留在 DOM 里，换仓库就重置（key 是 repo id）
  if (aiState.repoId !== r.id) { aiState.repoId = r.id; aiState.history = []; }
  return `<div class="sec">
    <label>问 AI（已带上 README、目录与关键文件）</label>
    <div class="aichat" id="aiChat">${aiState.history.map((m) =>
      `<div class="msg ${m.role}">${m.role === "user" ? esc(m.content) : RadarMD.markdown(m.content)}</div>`).join("")}</div>
    <div class="btnrow">
      <input id="aiQ" placeholder="例如：生产环境敢用吗，坑在哪？（回车发送）" autocomplete="off" />
      <button class="primary" id="aiAsk">发送</button>
    </div>
    <div class="minihint" id="aiChatHint"></div>
  </div>`;
}

const aiState = { repoId: null, history: [] };

/* 抽屉分段：概览 / README / 问 AI。
   三者互斥显示，切页不重新渲染（README 与对话历史都留在 DOM 里），
   所以来回切不会重拉 README、也不会丢对话。 */
const DRAWER_TAB_KEY = "radar.drawerTab";
function lastDrawerTab() {
  // 必须走 lsGet：直接读 localStorage 在无痕/禁用存储下会抛 SecurityError，
  // 而这个函数在 openRepo 的 await 之后、没有第二层 catch，一抛整个抽屉就停在「加载中…」。
  const v = lsGet(DRAWER_TAB_KEY);
  return v === "readme" || v === "ai" ? v : "overview";
}
function setDrawerTab(name) {
  const root = $("#drawerContent");
  if (!root) return;
  const tab = name === "readme" || name === "ai" ? name : "overview";
  for (const b of root.querySelectorAll(".dtab")) {
    const on = b.dataset.dtab === tab;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", on ? "true" : "false");
  }
  for (const p of root.querySelectorAll(".dpage")) p.hidden = p.dataset.dpage !== tab;
  // 每页各自滚动：不重置的话，从 README 底部切过来会停在半空，
  // 从概览切到 README 又会从中段开始——每次切页都从顶看起。
  // 注意滚的是当前 .dpage（抽屉外壳不滚），所以不能再用 .drawerbody。
  for (const p of root.querySelectorAll(".dpage")) if (!p.hidden) p.scrollTop = 0;
  try { localStorage.setItem(DRAWER_TAB_KEY, tab); } catch { /* 隐私模式写不了，不影响本次 */ }
  // 切到 AI 页直接给光标，省一次点击
  if (tab === "ai") setTimeout(() => $("#aiQ")?.focus(), 30);
}

// 「用规则重算」的预览必须与服务端落库的结果一致，所以不再在本地维护第二份规则表：
// 规则由 scripts/gen-rules.mjs 从 lib/rules.mjs 生成到 public/rules.js（window.RadarRules）。
// 早先这里手抄了一份 29 条，缺「知识管理」、把 malware 归成「逆向 / 安全研究」，
// 用户在抽屉里点重算看到的和保存后服务端的完全对不上。
function rulePreview(r, topics) {
  if (globalThis.RadarRules?.rulePreview) return RadarRules.rulePreview(r, topics);
  // rules.js 没加载（本地直接开 index.html 等场景）时退回一句人话，别给空白
  const d = (r.description || "").slice(0, 110);
  return `${d || "暂无描述。"}\n${r.language || "未知语言"} · ⭐ ${fmt(r.stars)} · 最后推送 ${(r.pushed_at || "").slice(0, 10)}`;
}

/* 极简 markdown 渲染器。
   旧实现先把整篇文档 HTML 转义、再试图替换 <img>，转义已经把 < 变成 &lt;，
   于是 README 里的 HTML（<div align="center">、<p>、<a href>、<strong>）
   全部原样显示成文本——GitHub 上的 README 几乎都带 HTML，等于全废。
   现在改为：钉住 fenced code → 保护行内 code → 逐行块级解析（标题/列表/引用/表格/HTML 块）
   → 行内解析（图片/链接/加粗/斜体/删除线）→ 白名单放行安全的 HTML 标签。 */

// README 渲染器已抽到 /md.js（UMD，浏览器与 bun test 共用同一份实现）。
// 这里只留一层兜底外壳：万一副本被拦截（CSP/离线），退化成转义后的纯文本，
// 而不是把整块 README 打空白。
function miniMarkdown(md, base) {
  if (globalThis.RadarMD && typeof RadarMD.markdown === "function") return RadarMD.markdown(md, base);
  return `<pre>${esc(String(md || "")).slice(0, 200000)}</pre>`;
}

// 自定义查询框非空时，上面的 Star/天数输入框完全不参与查询构建，
// 但输入框仍原样显示，用户会以为「Star>2000 + 近365天」在生效。
// 所以把真实生效条件分开写清楚。
//
// 阈值本身不写死：开机向 /api/discover/defaults 取一次（见 loadDiscoverDefaults）。
// 分榜默认值不同是有道理的——总 Star 榜门槛该高，最近活跃榜看的是近期还被推，
// 200 星就够有意义。
let DISCOVER_DEFAULTS = { stars: { stars: 2000, days: 365 }, updated: { stars: 200, days: 90 } };
// 默认值只认「后端首次成功应答」或「后端明确不可用」两种终局，其余情况都算未定。
// 早先是 boolean 标志：接口失败时标志留在 false，于是每次 loadDiscover 都重新请求，
// 而请求回来后又无条件 applyDiscoverDefaults(true) 把用户刚输入的 30 冲回 365——
// 用户看到的就是「输入 30，移开又变大」。
// pending  Promise 缓存：「正在取」也算已定，避免并发请求重复打后端。
let discoverDefaultsPromise = null;
// 按字段分别记「用户是否亲手改过」：只改了天数，换榜时 Star 门槛仍该跟着榜单默认走，
// 而用户改过的天数必须原样保留。整块共用一个标志做不到这件事。
const discoverTouched = { stars: false, days: false };

function discoverSortKey() {
  return $("#dSort").value === "updated" ? "updated" : "stars";
}

// mode：
//   "reset" —— 用户点「恢复默认」，无条件覆盖并清掉改动痕迹；
//   "auto"  —— 首屏填充与换榜单：只补空位和用户没碰过的字段。
function applyDiscoverDefaults(mode) {
  if (mode === "reset") { discoverTouched.stars = false; discoverTouched.days = false; }
  const explicit = mode === "reset";
  const def = DISCOVER_DEFAULTS[discoverSortKey()] || DISCOVER_DEFAULTS.stars;
  for (const [sel, key, val] of [["#dStars", "stars", def.stars], ["#dDays", "days", def.days]]) {
    const el = $(sel);
    // 自动填充只补「空位」或「用户没碰过的字段」；用户填过的一律不动。
    if (explicit || !discoverTouched[key] || !el.value) el.value = val;
  }
}

function noteDiscoverManualInput(key) {
  if (key && key in discoverTouched) discoverTouched[key] = true;
}

async function loadDiscoverDefaults() {
  // 已经取过（成功或失败）就直接用内存里的值，不再打后端。
  if (discoverDefaultsPromise) return discoverDefaultsPromise;
  discoverDefaultsPromise = (async () => {
    try {
      const d = await api("/api/discover/defaults");
      if (d?.defaults) DISCOVER_DEFAULTS = d.defaults;
      if (d?.note) $("#dReset").title = d.note + "（恢复默认阈值）";
    } catch {
      // 拿不到就退回代码里这份兜底值；标志已置位，不再重复请求、也不再回填。
    }
    // 只补空位；用户已输入的数值一律不动。
    applyDiscoverDefaults("auto");
  })();
  return discoverDefaultsPromise;
}

// 搜索配额：GitHub 的 search 桶是 30 次/分钟（配 token）或 10 次/分钟（匿名）。
// expired 表示 reset 已过、余量已回满——不能再把旧数字当真（实测页面曾长期停在
// 「剩余 23」，而那时窗口早已翻篇）。
function rateLabel(r) {
  if (!r || r.remaining == null) return "";
  if (r.expired) return " · 搜索配额已重置";
  return r.limit != null ? ` · 搜索配额 ${r.remaining}/${r.limit}` : ` · 搜索配额剩余 ${r.remaining}`;
}

function discoverConditionNote() {
  if ($("#dQ").value.trim()) return "自定义语法（上面的 Star / 天数不参与）";
  const s = discoverSortKey();
  const stars = $("#dStars").value || 0;
  const days = $("#dDays").value || 0;
  return `${s === "stars" ? "总 Star 榜" : "最近活跃"} · Star > ${stars} · 近 ${days} 天新建`;
}

async function loadDiscover() {
  await loadDiscoverDefaults();
  const q = new URLSearchParams({
    sort: discoverSortKey(),
    stars: $("#dStars").value.trim(),
    days: $("#dDays").value.trim(),
    q: $("#dQ").value.trim(),
  });
  // 连改两次阈值会并发两个请求，谁先回谁先渲染——晚到的旧查询结果会盖掉新结果，
  // 而输入框里写的是新条件。和 loadRepos 一样用序号守卫。
  const mySeq = ++discoverSeq;
  $("#dResult").innerHTML = `<div class="empty">搜索中…</div>`;
  try {
    const d = await api("/api/discover?" + q);
    if (mySeq !== discoverSeq) return;
    if (!d.items?.length) {
      $("#dResult").innerHTML = `<div class="empty">没结果。可能触发了 GitHub 搜索配额（未配 token 时 10 次/分钟），等一分钟再试。</div>`;
      return;
    }
    $("#dResult").innerHTML =
      `<div class="crumb spanall">查询条件 <b>${esc(d.query)}</b> · 条件来源 <b>${esc(discoverConditionNote())}</b> · 命中 <b>${fmt(d.total)}</b> 个仓库${rateLabel(d.rate)}</div>` +
      d.items.map((r) => cardHTML({ ...r, source: "starred" }, "discover")).join("");
  } catch (e) {
    if (mySeq !== discoverSeq) return;
    $("#dResult").innerHTML = `<div class="empty">失败：${esc(e.message)}</div>`;
  }
}

/* ---------------- 新版本 */
let releasesSeq = 0;
async function loadReleases(check) {
  const mySeq = ++releasesSeq;
  if (check) {
    $("#relGo").disabled = true;
    $("#relHint").textContent = "检查中（每个项目一次 API 调用）…";
    try {
      const r = await api("/api/releases/check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ limit: 25 }),
      });
      if (mySeq !== releasesSeq) return;
      $("#relHint").textContent = `检查 ${r.checked} 个，发现 ${r.changed} 个新版本`;
    } catch (e) {
      if (mySeq !== releasesSeq) return;
      $("#relHint").textContent = "失败：" + e.message;
    }
    $("#relGo").disabled = false;
  }
  let list;
  try {
    list = await api("/api/releases");
  } catch (e) {
    if (mySeq !== releasesSeq) return;
    $("#relHint").textContent = "列表读取失败：" + e.message;
    return;
  }
  if (mySeq !== releasesSeq) return;
  $("#relList").innerHTML = list.length
    ? list.map((r) => {
        const href = safeUrl(r.html_url) || "#";
        const relHref = safeUrl(r.url) || "#";
        return `<article class="card" data-id="${esc(r.id)}" data-ctx="repo">
          <div class="name"><a href="${esc(href)}" target="_blank" rel="noreferrer" data-stop>${esc(r.full_name)}</a>
            <span class="badge">${esc(r.tag || "")}</span></div>
          <div class="desc">${esc(r.name || "")}</div>
          <div class="digest">发布于 ${ago(r.published_at)}<span class="stat">★ ${fmt(r.stars)}</span></div>
          <div class="foot"><a href="${esc(relHref)}" target="_blank" rel="noreferrer" class="link">打开 Release</a><span class="sp"></span>
          <button class="act" data-act="open">详情</button></div>
        </article>`;
      }).join("")
    : `<div class="empty">还没有记录。点上面的按钮检查一次。</div>`;
}

/* ---------------- 停滞 / 清理建议 / AI 设置 */
// 停滞视图走的是主列表（#viewRepos），只是多一个 filter。
// 早先它自己 showView("repos") 又把 state.scope 写成 "stale"——scope 是 source 参数，
// 之后一搜索就变成 source=stale，查询直接空。
async function loadStale() {
  state.filter = "stale";
  state.scope = "all";
  state.view = "repos";
  showView("repos");
  await loadRepos();
  if (!$("#staleHint").textContent) {
    $("#staleHint").textContent = "点右侧按钮可逐个数一下 fork 落后上游多少提交";
  }
}

let cleanupSeq = 0;
async function loadCleanup(run) {
  const mySeq = ++cleanupSeq;
  const hint = $("#cleanupHint");
  if (!run && !$("#cleanupList").children.length) run = true;
  if (run) {
    hint.textContent = "正在算…";
    $("#cleanupGo").disabled = true;
  }
  try {
    const d = await api("/api/cleanup");
    if (mySeq !== cleanupSeq) return;
    hint.textContent = `共 ${d.total} 个库，${d.count} 个进入候选`;
    $("#cleanupList").innerHTML = d.items.length
      ? d.items.map((c) => {
          const href = safeUrl(c.html_url) || "#";
          return `<article class="card" data-id="${esc(c.id)}" data-ctx="repo">
          <div class="name"><a href="${esc(href)}" target="_blank" rel="noreferrer" data-stop>${esc(c.full_name || c.id)}</a>
            ${c.archived ? '<span class="badge arch">归档</span>' : ""}
            <span class="badge warn">${(c.signals || []).length} 条信号</span></div>
          ${c.digest ? `<div class="digest">${esc(c.digest.split("\n")[0])}</div>` : ""}
          <ul class="signals">${(c.signals || []).map((x) => `<li>${esc(x)}</li>`).join("")}</ul>
          <div class="foot"><span>★ ${fmt(c.stars)}</span><span class="lang">${esc(c.language || "—")}</span>
            <span>最后推送 ${ago(c.pushed_at)}</span><span class="sp"></span>
            <button class="act" data-act="open">详情</button></div>
        </article>`;
        }).join("")
      : `<div class="empty">这 ${d.total} 个库里没有同时命中两条信号的，暂时没什么可清的。</div>`;
  } catch (e) {
    if (mySeq !== cleanupSeq) return;
    hint.textContent =
      e.message && e.message.includes("unknown endpoint")
        ? "服务端还没这个接口，重启一下服务（./start.sh）再进这页"
        : "算不出来，稍后重试";
    hint.title = e.message || "";
  } finally {
    if (mySeq === cleanupSeq) $("#cleanupGo").disabled = false;
  }
}

/* ---------------- 通用 */
let toastTimer;
function toast(msg, err) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "toast" + (err ? " err" : "");
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2600);
}

async function refresh(reloadList = true) {
  state.status = await api("/api/status");
  renderSide();
  if (reloadList && state.view === "repos") await loadRepos();
}

/* 事件绑定 */
document.addEventListener("click", async (e) => {
  // 设置页内的跳转条：滚到对应小节，不改变 state
  const setGo = e.target.closest("[data-go]");
  if (setGo) {
    document.getElementById(setGo.dataset.go)?.scrollIntoView({ block: "start", behavior: "smooth" });
    return;
  }
  const navScope = e.target.closest("[data-scope]");
  const navView = e.target.closest("[data-view]");
  const navFilter = e.target.closest("[data-filter]");
  const tagBtn = e.target.closest("[data-tag]");
  const langBtn = e.target.closest("[data-lang]");
  const card = e.target.closest(".card");
  const openBtn = e.target.closest("[data-act='open']");

  // data-tag 有两处来源，行为一致（都是筛选该标签）：
  //   ① 侧栏 #tagList 的 chip（这是筛选的主入口）
  //   ② 卡片 .rowtags 里的 chip（在列表里顺手筛同类，很实用，保留）
  // 而 data-stop 还挂在卡片「仓库名链接」和「↗」上 —— 那些是导航，不是标签，
  // 一律放行给后面的 openBtn / card 分支去打开详情，不能被当成筛选吞掉。
  const tagChip = tagBtn && e.target.closest("#tagList, .rowtags") ? tagBtn : null;
  if (tagChip) {
    const tg = tagChip.dataset.tag;
    const idx = state.tags.indexOf(tg);
    if (idx >= 0) state.tags.splice(idx, 1);
    else state.tags.push(tg);
    state.view = "repos";
    showView("repos");
    await refresh();
    return;
  }
  if (langBtn) {
    state.lang = state.lang === langBtn.dataset.lang ? "" : langBtn.dataset.lang;
    state.view = "repos";
    showView("repos");
    await refresh();
    return;
  }
  // 相似仓库 chip：直接换抽屉内容
  const simBtn = e.target.closest("[data-open]");
  if (simBtn) {
    $("#drawer").hidden = true;
    await openRepo(Number(simBtn.dataset.open));
    return;
  }
  // 待读 / 停滞 / 已放弃：同一块主列表换个服务端 view 参数。
  // 再点一次同一个就取消过滤，回到全部。
  if (navFilter) {
    const f = navFilter.dataset.filter;
    state.filter = state.filter === f ? "" : f;
    state.scope = "all";
    state.view = "repos";
    showView("repos");
    document.querySelectorAll("[data-filter]").forEach((b) =>
      b.classList.toggle("active", b.dataset.filter === state.filter));
    document.querySelectorAll("[data-scope]").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll("[data-view]").forEach((b) => b.classList.remove("active"));
    await refresh();
    return;
  }
  if (navScope) {
    state.scope = navScope.dataset.scope;
    state.tags = [];
    state.filter = "";        // 换分区时清掉待读/停滞过滤，否则列表会莫名少一半
    state.view = "repos";
    showView("repos");
    document.querySelectorAll("[data-scope]").forEach((b) => b.classList.toggle("active", b === navScope));
    document.querySelectorAll("[data-view]").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll("[data-filter]").forEach((b) => b.classList.remove("active"));
    await refresh();
    return;
  }
  if (navView) {
    state.view = navView.dataset.view;
    state.filter = "";
    closeDrawer();
    document.querySelectorAll("[data-filter]").forEach((b) => b.classList.remove("active"));
    showView(state.view);
    // 侧栏高亮跟着走：设置入口在侧栏底部（#setBtn），不在 nav 里，
    // 所以按 data-view 值匹配，而不是按元素是否在 nav 内。
    document.querySelectorAll("[data-view]").forEach((b) => b.classList.toggle("active", b.dataset.view === state.view));
    document.querySelectorAll("[data-scope]").forEach((b) => b.classList.remove("active"));
    if (state.view === "discover") await loadDiscover();
    if (state.view === "releases") await loadReleases(false);
    if (state.view === "cleanup") await loadCleanup(false);
    if (state.view === "settings") {
      if (window.RadarAI) await RadarAI.reload();
      if (window.RadarAI?.reloadSync) await RadarAI.reloadSync();
      if (window.RadarProxy) await RadarProxy.reload();
      buildSetNav();
      // 带 data-anchor 的入口（比如抽屉里「去填 Base URL」）要滚到对应小节，
      // 否则用户点了跳到设置页顶部，还得自己往下找。
      const anchor = navView.dataset.anchor;
      if (anchor) {
        const sec = document.getElementById(anchor);
        if (sec) setTimeout(() => sec.scrollIntoView({ block: "start", behavior: "smooth" }), 60);
      }
    }
    return;
  }
  // 卡片快捷动作：待读/放弃/隐藏不进抽屉就地改。放弃与隐藏是"类删除"操作，
  // 必须二次确认（可撤销，但用户手滑点到的第一反应是"坏了"）。
  const quick = e.target.closest("[data-act='qtoread'],[data-act='qdrop'],[data-act='qhide']");
  if (quick) {
    e.preventDefault();
    const c = quick.closest(".card");
    const id = Number(c?.dataset.id);
    const row = state.items.find((x) => x.id === id);
    if (!row) {
      // 发现页的卡片渲染进 #dResult，根本不在 state.items 里。早先这里直接 return，
      // 用户点了「待读 / 隐藏」毫无反应——静默失败比报错更让人以为坏了。
      // 这些标记要落在本地库里，而发现页的仓库可能还没收编，先给一句人话。
      toast("这个仓库还没收编到本地，先在「详情」里打开一次");
      return;
    }
    const act = quick.dataset.act;
    const confirmMsg =
      act === "qdrop" && !row.dropped
        ? "放弃只是不再提醒，不会取消 star；可在「已放弃」里一键恢复。\n\n确定标记放弃吗？"
        : act === "qhide" && !row.hidden
          ? "隐藏后从列表消失，但不会取消 star；在侧栏「已隐藏」里能恢复。\n\n确定隐藏吗？"
          : "";
    if (confirmMsg && !confirm(`${row.name || row.full_name}\n\n${confirmMsg}`)) return;
    try {
      if (act === "qhide") {
        await api("/api/hide", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, hidden: !row.hidden }) });
        row.hidden = !row.hidden;
        toast(row.hidden ? "已隐藏，可在「已隐藏」里恢复" : "已恢复显示");
      } else {
        const patch = act === "qtoread" ? { toread: !row.toread } : { dropped: !row.dropped };
        const d = await api("/api/repo/flag", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, ...patch }) });
        Object.assign(row, d);
        toast(act === "qtoread" ? (row.toread ? "已加入待读" : "已移出待读") : (row.dropped ? "已标记放弃" : "已取消放弃"));
      }
      // 必须 await：不 await 时 refresh 内部的 rejection 落不进这个 catch，
      // 「操作失败」永远不会提示，控制台只有一条 Uncaught (in promise)。
      await refresh();
    } catch (err) { toast("操作失败：" + err.message, true); }
    return;
  }
  if (openBtn) {
    const id = openBtn.closest(".card")?.dataset.id;
    if (id) openRepo(Number(id));
    return;
  }
  if (card && !e.target.closest("a") && !e.target.closest("[data-act]") && !e.target.closest(".chip")) {
    if (window.getSelection()?.toString()) return;
    const id = Number(card.dataset.id);
    if (state.batchMode && card.dataset.ctx === "repo") {
      if (state.selected.has(id)) state.selected.delete(id);
      else state.selected.add(id);
      card.classList.toggle("selected", state.selected.has(id));
      const ck = card.querySelector(".batch-check");
      if (ck) ck.textContent = state.selected.has(id) ? "✓" : "";
      updateBatchUI();
      return;
    }
    openRepo(id);
  }
});

function showView(v) {
  const map = {
    repos: "#viewRepos", discover: "#viewDiscover", releases: "#viewReleases",
    cleanup: "#viewCleanup", settings: "#viewSettings",
  };
  for (const [k, sel] of Object.entries(map)) {
    const el = $(sel);
    if (el) el.hidden = k !== v;
  }
  // 顶部搜索/排序作用于主列表，别的页面（发现/新版本/清理/设置）各有自己的
  // 操作条，留着这排控件只会让人以为是本页的筛选器——用户反馈「意义不明」
  // 一半来自这里。
  const top = document.querySelector(".topbar");
  if (top) top.hidden = v !== "repos";
  // 停滞不是独立面板，它就是主列表 + 一条工具行
  const bar = $("#staleBar");
  if (bar) bar.hidden = state.filter !== "stale";
}

let qTimer;
$("#q").addEventListener("input", (e) => {
  clearTimeout(qTimer);
  qTimer = setTimeout(async () => {
    state.q = e.target.value;
    await loadRepos();
  }, 220);
});
$("#sort").addEventListener("change", async (e) => {
  state.sort = e.target.value;
  await loadRepos();
});
$("#resetFilters").addEventListener("click", async () => {
  state.q = ""; state.tags = []; state.lang = ""; state.scope = "all"; state.filter = "";
  $("#q").value = "";
  document.querySelectorAll("[data-scope]").forEach((b) => b.classList.toggle("active", b.dataset.scope === "all"));
  document.querySelectorAll("[data-filter]").forEach((b) => b.classList.remove("active"));
  document.querySelectorAll("[data-view]").forEach((b) => b.classList.remove("active"));
  showView("repos");
  state.view = "repos";
  await refresh();
});
$("#dGo").addEventListener("click", loadDiscover);
// 换榜单只换「默认值」本身，不动用户亲手填的数字：
// 之前这里传 "user" 会强制回填，用户手输 45 天一切榜就被冲成 90，属于同类重置问题。
// 要让阈值跟着榜单走，点「恢复默认」。
$("#dSort").addEventListener("change", () => {
  // 用户还没碰过阈值时，换榜就顺手填上该榜默认值（首次使用体验）
  applyDiscoverDefaults("auto");
  loadDiscover();
});
// 数字框改完回车即搜，和点「搜索」等价；不监听 input，免得打一半就发请求。
// 记一笔「用户动过手」，之后迟到的默认值不再回填。
for (const [id, key] of [["#dStars", "stars"], ["#dDays", "days"]]) {
  $(id).addEventListener("input", () => noteDiscoverManualInput(key));
  // number 框上按 Enter 会同时触发 keydown 和 change，不拦就是一次回车发两次
  // /api/discover——没配 token 时搜索配额只有 10 次/分钟，白扔一次很亏。
  // 做法：keydown 里吃掉回车并失焦，让 change 成为唯一的触发点。
  $(id).addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); $(id).blur(); }
  });
  $(id).addEventListener("change", loadDiscover);
}
$("#dReset").addEventListener("click", () => {
  applyDiscoverDefaults("reset");
  loadDiscover();
});
$("#relGo").addEventListener("click", () => loadReleases(true));
$("#cleanupGo").addEventListener("click", () => loadCleanup(true));
$("#staleForkGo").addEventListener("click", async () => {
  const hint = $("#staleHint");
  hint.textContent = "对比中（每个 fork 一次 compare 调用）…";
  $("#staleForkGo").disabled = true;
  try {
    const d = await api("/api/fork/compare", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ limit: 50 }) });
    const ok = d.items.filter((x) => !x.error);
    const behind = ok.filter((x) => x.behind > 0);
    hint.textContent = `比了 ${ok.length} 个，${behind.length} 个落后上游` +
      (d.items.length > ok.length ? `（${d.items.length - ok.length} 个失败）` : "");
    await loadStale();
  } catch (e) {
    hint.textContent = "失败：" + e.message;
  } finally {
    $("#staleForkGo").disabled = false;
  }
});
$("#expBtn").addEventListener("click", () => window.open("/api/export", "_blank"));
$("#tagMore").addEventListener("click", () => {
  state.openTags = !state.openTags;
  lsSet("radar-open-tags", state.openTags ? "1" : "0");
  // 重新渲染而不是只切 class：折叠时要把选中的标签提到最前，纯 class 做不到
  renderSide();
});
$("#langMore").addEventListener("click", () => {
  state.openLangs = !state.openLangs;
  lsSet("radar-open-langs", state.openLangs ? "1" : "0");
  renderSide();
});
$("#newTagBtn").addEventListener("click", async () => {
  const name = prompt("新建标签名（之后可在详情里把它挂到任意仓库）");
  if (!name || !name.trim()) return;
  try {
    await api("/api/tags", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: name.trim() }) });
    toast("标签已创建");
    await refresh(false);
  } catch (e) { toast("创建失败：" + e.message, true); }
});
/* 关闭抽屉一律走这里，必须递增 drawerSeq：
   否则关闭瞬间还在飞的 openRepo / README 请求回来后 mySeq === drawerSeq 仍成立，
   会把这个已关闭的抽屉连着刚到的内容重新弹开（点 ✕ / 点遮罩 / 按 Esc 三处都是这样）。 */
function closeDrawer() {
  drawerSeq++;
  $("#drawer").hidden = true;
}
$("#drawerClose").addEventListener("click", closeDrawer);
$("#drawer").addEventListener("click", (e) => {
  if (e.target.id === "drawer") closeDrawer();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (!$("#tagModal").hidden) { $("#tagModal").hidden = true; return; }
    closeDrawer();
  }
  if (e.key === "/" && !e.metaKey && !e.ctrlKey && $("#drawer").hidden && $("#tagModal").hidden) {
    const tag = document.activeElement?.tagName;
    if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") {
      const target = state.view === "repos" ? $("#q") : state.view === "discover" ? $("#dQ") : null;
      if (target) { e.preventDefault(); target.focus(); }
    }
  }
});
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  const mc = document.querySelector('meta[name="theme-color"]');
  if (mc) mc.content = t === "light" ? "#f4f5f7" : "#131417";
}
$("#themeBtn").addEventListener("click", () => {
  const cur = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  applyTheme(cur);
  lsSet("radar-theme", cur);
});
applyTheme(lsGet("radar-theme") || "dark");

/* ---- 批量选择与操作 ---- */
function updateBatchUI() {
  const bar = $("#batchBar");
  const btn = $("#batchToggle");
  if (btn) btn.classList.toggle("active", state.batchMode);
  if (bar) bar.hidden = !state.batchMode || state.view !== "repos";
  const cnt = $("#batchCount");
  if (cnt) cnt.textContent = `已选 ${state.selected.size} 项`;
}
function toggleBatchMode(on) {
  state.batchMode = on !== undefined ? on : !state.batchMode;
  if (!state.batchMode) state.selected.clear();
  $("#cards").innerHTML = state.items.map((r) => cardHTML(r)).join("");
  updateBatchUI();
}
$("#batchToggle")?.addEventListener("click", () => toggleBatchMode());
$("#batchExit")?.addEventListener("click", () => toggleBatchMode(false));
$("#batchAll")?.addEventListener("click", () => {
  for (const r of state.items) state.selected.add(r.id);
  toggleBatchMode(true);
});
$("#batchNone")?.addEventListener("click", () => {
  state.selected.clear();
  toggleBatchMode(true);
});
$("#batchBar")?.addEventListener("click", async (e) => {
  const actBtn = e.target.closest("[data-batch]");
  if (!actBtn) return;
  const action = actBtn.dataset.batch;
  const ids = [...state.selected];
  if (!ids.length) { toast("请先勾选仓库", true); return; }
  const tag = action === "tag" ? ($("#batchTagInput")?.value || "").trim() : "";
  if (action === "tag" && !tag) { toast("请输入或选择标签名", true); return; }
  try {
    const d = await api("/api/repos/batch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids, action, tag }),
    });
    toast(`批量操作完成（影响 ${d.affected} 条）`);
    if (action === "tag" && $("#batchTagInput")) $("#batchTagInput").value = "";
    state.selected.clear();
    await refresh();
  } catch (err) { toast("批量操作失败：" + err.message, true); }
});

/* ---- 标签管理弹窗 ---- */
const TONE_OPTIONS = [
  ["", "默认色"], ["blue", "蓝"], ["green", "绿"], ["amber", "琥珀"],
  ["red", "红"], ["purple", "紫"], ["cyan", "青"],
];
function renderTagModal() {
  const list = $("#tagModalList");
  if (!list) return;
  const tags = state.allTags || [];
  if (!tags.length) {
    list.innerHTML = `<div class="empty">还没有标签</div>`;
    return;
  }
  list.innerHTML = tags.map((t) => {
    const parentOpts = [`<option value="">无父分组（顶层）</option>`].concat(
      tags.filter((p) => p.name !== t.name && p.parent !== t.name)
        .map((p) => `<option value="${esc(p.name)}"${t.parent === p.name ? " selected" : ""}>${esc(p.name)}</option>`)
    ).join("");
    const toneOpts = TONE_OPTIONS.map(([v, lbl]) => `<option value="${v}"${(t.color || "") === v ? " selected" : ""}>${lbl}</option>`).join("");
    return `<div class="tag-manage-row" data-tid="${t.id}">
      <input type="text" class="tm-name" value="${esc(t.name)}" />
      <select class="tm-parent" aria-label="父分组">${parentOpts}</select>
      <select class="tm-tone" aria-label="配色">${toneOpts}</select>
      <span class="tm-cnt">${t.n} 仓</span>
      <span>
        <button type="button" class="ghost tm-save">保存</button>
        <button type="button" class="ghost tm-del">删除</button>
      </span>
    </div>`;
  }).join("");
}
$("#manageTagsBtn")?.addEventListener("click", () => {
  renderTagModal();
  $("#tagModal").hidden = false;
});
$("#tagModalX")?.addEventListener("click", () => { $("#tagModal").hidden = true; });
$("#tagModal")?.addEventListener("click", (e) => {
  if (e.target.id === "tagModal") $("#tagModal").hidden = true;
});
$("#tagModalList")?.addEventListener("click", async (e) => {
  const row = e.target.closest(".tag-manage-row");
  if (!row) return;
  const id = Number(row.dataset.tid);
  if (e.target.closest(".tm-save")) {
    const name = row.querySelector(".tm-name")?.value.trim();
    const parent = row.querySelector(".tm-parent")?.value || "";
    const color = row.querySelector(".tm-tone")?.value || "";
    try {
      await api(`/api/tags/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, parent, color }),
      });
      toast("标签已更新");
      await refresh(false);
      renderTagModal();
    } catch (err) { toast("保存失败：" + err.message, true); }
  } else if (e.target.closest(".tm-del")) {
    const name = row.querySelector(".tm-name")?.value.trim() || "该标签";
    if (!confirm(`确定删除标签「${name}」吗？\n不会删除仓库本身，子标签会自动升为顶层。`)) return;
    try {
      await api(`/api/tags/${id}`, { method: "DELETE" });
      state.tags = state.tags.filter((x) => x !== name);
      toast("标签已删除");
      await refresh();
      renderTagModal();
    } catch (err) { toast("删除失败：" + err.message, true); }
  }
});

/* 同步 + SSE 进度 */
$("#syncBtn").addEventListener("click", async () => {
  try {
    await api("/api/sync", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "all" }) });
    toast("同步已开始，进度见左下角");
  } catch (e) {
    toast("启动同步失败：" + e.message, true);
  }
});
let esRetry = 0;
let esCurrent = null;
function listenEvents() {
  // 防错误风暴：连续失败时指数退避（5s→10s→20s→40s，封顶 60s），
  // 连不上就别再打 CPU。成功收到消息后重置计数。
  if (esCurrent) { try { esCurrent.close(); } catch {} esCurrent = null; }
  const es = new EventSource("/api/events");
  esCurrent = es;
  es.onopen = () => { esRetry = 0; };
  es.onmessage = (ev) => {
    esRetry = 0;
    // 回调里抛异常不会触发 onerror（那是连接层的），所以裸 JSON.parse 一旦吃到
    // 畸形/截断的帧，既不重连也不报错，只是进度永远停在那儿，看着像同步挂了。
    let d;
    try { d = JSON.parse(ev.data); } catch { return; }
    if (d.type === "progress" || d.type === "done" || d.type === "hello") {
      if (state.status) {
        state.status.sync = d;
        updateSyncUI();
      }
      if (d.type === "done") {
        flashGbar(d.error);
        if (d.error) toast("同步失败：" + d.error, true);
        else toast("同步完成");
        // 事件回调里不能 await；显式吞掉 rejection，避免同步成功的提示已经弹出后
        // 还留一条 Uncaught (in promise)。
        refresh().catch(() => {});
      }
    }
  };
  es.onerror = () => {
    es.close();
    esCurrent = null;
    esRetry++;
    const delay = Math.min(5000 * Math.pow(2, esRetry - 1), 60000);
    setTimeout(listenEvents, delay);
  };
}

/* ---- 登录态：侧栏显示当前用户 + 退出 ---- */
async function loadUser() {
  try {
    const st = await api("/api/auth/state");
    const box = $("#userbox");
    if (!box) return;
    if (st.authed) {
      box.hidden = false;
      $("#userLogin").textContent = st.login || "已登录";
      const av = $("#userAvatar");
      av.src = st.login ? `https://github.com/${st.login}.png?size=40` : "";
      av.hidden = !st.login;
    } else {
      box.hidden = true;
    }
  } catch {}
}
const logoutBtn = $("#logoutBtn");
if (logoutBtn) {
  logoutBtn.onclick = async () => {
    await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
    location.href = "/login";
  };
}

// 侧栏滚动区的边界状态：滚到顶/底时摘掉那一侧的渐隐，否则两端总是灰蒙蒙一片。
// ResizeObserver 覆盖「同步后标签变多」「窗口缩放导致换行变化」这类改高度的情况。
function syncSideScroll() {
  const sb = document.querySelector(".sidebody");
  if (!sb) return;
  const atTop = sb.scrollTop <= 1;
  const atBottom = sb.scrollTop + sb.clientHeight >= sb.scrollHeight - 1;
  sb.classList.toggle("at-top", atTop);
  sb.classList.toggle("at-bottom", atBottom);
}
function watchSideScroll() {
  const sb = document.querySelector(".sidebody");
  if (!sb) return;
  sb.addEventListener("scroll", syncSideScroll, { passive: true });
  if (typeof ResizeObserver === "function") new ResizeObserver(syncSideScroll).observe(sb);
  syncSideScroll();
}

(async () => {
  try {
    await refresh();
    await loadUser();
  } catch (e) {
    if (e.message !== "未登录") toast("初始化失败：" + e.message, true);
    return;
  }
  listenEvents();
  watchSideScroll();
  // 窗口缩放会改变 chip 的换行数，「要不要折叠」得重算。
  // 防抖 150ms：拖窗口时 resize 会连发几十次，每次都读 scrollHeight 会卡。
  let rzTimer = 0;
  addEventListener("resize", () => {
    clearTimeout(rzTimer);
    rzTimer = setTimeout(() => {
      applyClamp("#tagList", "#tagMore", state.openTags, "标签");
      applyClamp("#langList", "#langMore", state.openLangs, "语言");
    }, 150);
  });
})();
