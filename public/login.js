const $ = (s) => document.querySelector(s);
const toastEl = $("#toast");
function toast(msg, isErr) {
  toastEl.textContent = msg;
  toastEl.className = "toast" + (isErr ? " err" : "");
  toastEl.hidden = false;
  clearTimeout(window.__tt);
  window.__tt = setTimeout(() => (toastEl.hidden = true), 4000);
}

$("#toggleToken").onclick = () => {
  const i = $("#token");
  i.type = i.type === "password" ? "text" : "password";
};

$("#loginForm").onsubmit = async (e) => {
  e.preventDefault();
  const token = $("#token").value.trim();
  const btn = $("#submitBtn");
  const hint = $("#hint");
  if (!token) { hint.textContent = "token 不能为空"; hint.className = "auth-hint err"; return; }
  btn.disabled = true;
  btn.textContent = "正在验证…";
  hint.textContent = "";
  try {
    const r = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    btn.textContent = "验证通过，正在进入…";
    location.href = "/";
  } catch (err) {
    btn.disabled = false;
    btn.textContent = "验证并进入";
    hint.textContent = err.message;
    hint.className = "auth-hint err";
    toast(err.message, true);
  }
};

// 已登录就直接进去；服务器配了 GITHUB_TOKEN 时自动走一次空 token 登录
// （服务端会用环境变量 token 验证后发会话），保住「开箱即用」的体验。
fetch("/api/auth/state").then((r) => r.json()).then((d) => {
  if (d.authed) { location.href = "/"; return; }
  if (d.token_source === "env") {
    fetch("/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    }).then((r) => r.json()).then((res) => {
      if (res.ok) location.href = "/";
    }).catch(() => {});
  }
}).catch(() => {});
