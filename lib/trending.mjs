/* GitHub Trending（日 / 周 / 月热门榜）纯函数解析与 Search API 兜底模块。
   零第三方依赖，可被 bun test 直接导入单测。 */

export const VALID_SINCE = ["daily", "weekly", "monthly"];

export const SINCE_META = {
  daily: { label: "今日", suffix: "今日", fallbackDays: 7 },
  weekly: { label: "本周", suffix: "本周", fallbackDays: 14 },
  monthly: { label: "本月", suffix: "本月", fallbackDays: 30 },
};

export const TRENDING_LANGUAGES = [
  { value: "", label: "全部语言" },
  { value: "typescript", label: "TypeScript" },
  { value: "javascript", label: "JavaScript" },
  { value: "python", label: "Python" },
  { value: "go", label: "Go" },
  { value: "rust", label: "Rust" },
  { value: "java", label: "Java" },
  { value: "c++", label: "C++" },
  { value: "c", label: "C" },
  { value: "swift", label: "Swift" },
  { value: "shell", label: "Shell" },
  { value: "kotlin", label: "Kotlin" },
  { value: "php", label: "PHP" },
  { value: "vue", label: "Vue" },
  { value: "html", label: "HTML" },
  { value: "css", label: "CSS" },
];

const CN_BLOCK = /(色情|博彩|赌博|代刷|刷单|外挂辅助售卖)/;

export function normalizeSince(s) {
  const v = String(s || "").trim().toLowerCase();
  return VALID_SINCE.includes(v) ? v : "weekly";
}

export function normalizeTrendingLang(lang) {
  const raw = String(lang || "").trim().toLowerCase();
  if (!raw || raw === "all") return "";
  // 只允许常见语言名字符，避免把任意路径拼进 github.com/trending/...
  if (!/^[a-z0-9+#._ -]{1,32}$/i.test(raw)) return "";
  return raw;
}

export function trendingLangPath(lang) {
  const norm = normalizeTrendingLang(lang);
  if (!norm) return "";
  return "/" + encodeURIComponent(norm.replace(/\s+/g, "-"));
}

export function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function stripTags(html) {
  return decodeHtmlEntities(String(html || "").replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function parseIntLoose(raw) {
  const digits = String(raw || "").replace(/[^\d]/g, "");
  const n = parseInt(digits, 10);
  return Number.isFinite(n) ? n : 0;
}

/**
 * 解析 https://github.com/trending/{lang}?since={since} 的 HTML。
 * 返回结构化的热门仓库列表，跳过垃圾黑名单条目。
 */
export function parseTrendingHtml(html, since = "weekly") {
  const period = normalizeSince(since);
  const src = String(html || "");
  const articles = src.match(/<article\b[^>]*class="[^"]*\bBox-row\b[^"]*"[^>]*>[\s\S]*?<\/article>/gi) || [];
  const items = [];
  let rank = 0;

  for (const art of articles) {
    // 仓库名：优先从 <h2 ...><a href="/owner/repo"> 提取
    const h2 = art.match(/<h2\b[^>]*>([\s\S]*?)<\/h2>/i)?.[1] || "";
    const hrefMatch = h2.match(/href="\/([^"/\s?]+)\/([^"/\s?#]+)"/i);
    if (!hrefMatch) continue;
    const owner = decodeHtmlEntities(hrefMatch[1]).trim();
    const name = decodeHtmlEntities(hrefMatch[2]).trim();
    const full_name = `${owner}/${name}`;
    if (!owner || !name || owner === "sponsors" || owner === "features") continue;

    // GitHub 仓库 ID（存在于 data-hydro-click 的 JSON 属性里）
    const idMatch = art.match(/(?:&quot;|")(?:record_id|repository_id)(?:&quot;|")\s*:\s*(\d+)/i);
    const id = idMatch ? Number(idMatch[1]) : null;

    // 描述
    const descMatch = art.match(/<p\b[^>]*class="[^"]*\bcol-9\b[^"]*"[^>]*>([\s\S]*?)<\/p>/i)
      || art.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i);
    const description = descMatch ? stripTags(descMatch[1]) : "";

    if (CN_BLOCK.test(`${full_name} ${description}`)) continue;

    // 语言
    const langMatch = art.match(/itemprop="programmingLanguage"[^>]*>([\s\S]*?)<\/span>/i);
    const language = langMatch ? stripTags(langMatch[1]) : "";

    // 总 Star / Fork
    const starsMatch = art.match(/href="\/[^"]+\/stargazers"[^>]*>([\s\S]*?)<\/a>/i);
    const forksMatch = art.match(/href="\/[^"]+\/forks"[^>]*>([\s\S]*?)<\/a>/i);
    const stars = starsMatch ? parseIntLoose(stripTags(starsMatch[1])) : 0;
    const forks = forksMatch ? parseIntLoose(stripTags(forksMatch[1])) : 0;

    // 周期新增 Star
    const periodMatch = art.match(/([\d,]+)\s+stars?\s+(?:today|this\s+week|this\s+month)/i);
    const period_stars = periodMatch ? parseIntLoose(periodMatch[1]) : 0;

    rank += 1;
    items.push({
      rank,
      id: Number.isInteger(id) && id > 0 ? id : null,
      full_name,
      owner,
      name,
      html_url: `https://github.com/${full_name}`,
      description,
      language,
      stars,
      forks,
      period_stars,
      since: period,
      topics: [],
    });
  }
  return items;
}

/**
 * 直抓 GitHub Trending 失败时，用 GitHub Search API 构造等价热门查询作为兜底。
 */
export function buildTrendingFallbackQuery({ since = "weekly", language = "", nowMs = Date.now() } = {}) {
  const period = normalizeSince(since);
  const days = SINCE_META[period].fallbackDays;
  const date = new Date(nowMs - days * 86400000).toISOString().slice(0, 10);
  const parts = [`created:>=${date}`];
  const lang = normalizeTrendingLang(language);
  if (lang) parts.push(`language:"${lang}"`);
  return {
    query: parts.join(" "),
    sort: "stars",
    since: period,
    language: lang,
  };
}
