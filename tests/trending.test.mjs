import { test, expect, describe } from "bun:test";
import {
  normalizeSince,
  normalizeTrendingLang,
  trendingLangPath,
  parseTrendingHtml,
  buildTrendingFallbackQuery,
} from "../lib/trending.mjs";

const SAMPLE_HTML = `
<section>
  <article class="Box-row">
    <div class="float-right">
      <a data-hydro-click="{&quot;payload&quot;:{&quot;repository_id&quot;:123456789}}">Star</a>
    </div>
    <h2 class="h3 lh-condensed">
      <a href="/vercel/ai">vercel / ai</a>
    </h2>
    <p class="col-9 color-fg-muted my-1 pr-4">
      Build AI-powered apps with TypeScript &amp; React &lt;fast&gt;.
    </p>
    <div class="f6 color-fg-muted mt-2">
      <span itemprop="programmingLanguage">TypeScript</span>
      <a href="/vercel/ai/stargazers">18,450</a>
      <a href="/vercel/ai/forks">2,910</a>
      <span class="d-inline-block float-sm-right">2,340 stars this week</span>
    </div>
  </article>
  <article class="Box-row">
    <h2 class="h3 lh-condensed">
      <a href="/owner-one/no-lang-repo">owner-one / no-lang-repo</a>
    </h2>
    <p class="col-9 color-fg-muted my-1 pr-4">
      Minimal repo without language or description tags.
    </p>
    <div class="f6 color-fg-muted mt-2">
      <a href="/owner-one/no-lang-repo/stargazers">99</a>
      <span>45 stars this month</span>
    </div>
  </article>
  <article class="Box-row">
    <h2 class="h3 lh-condensed">
      <a href="/bad/spam">bad / spam</a>
    </h2>
    <p class="col-9">博彩平台推广</p>
  </article>
</section>
`;

describe("trending helpers", () => {
  test("normalizeSince defaults to weekly for invalid input", () => {
    expect(normalizeSince("daily")).toBe("daily");
    expect(normalizeSince("WEEKLY")).toBe("weekly");
    expect(normalizeSince("monthly")).toBe("monthly");
    expect(normalizeSince("yearly")).toBe("weekly");
    expect(normalizeSince("")).toBe("weekly");
  });

  test("normalizeTrendingLang and path encoding", () => {
    expect(normalizeTrendingLang("")).toBe("");
    expect(normalizeTrendingLang("ALL")).toBe("");
    expect(normalizeTrendingLang("C++")).toBe("c++");
    expect(trendingLangPath("c++")).toBe("/c%2B%2B");
    expect(trendingLangPath("jupyter notebook")).toBe("/jupyter-notebook");
    expect(normalizeTrendingLang("../../etc/passwd")).toBe("");
  });

  test("parseTrendingHtml extracts rank, id, entities, stars, forks, period_stars and filters spam", () => {
    const items = parseTrendingHtml(SAMPLE_HTML, "weekly");
    expect(items.length).toBe(2);
    expect(items[0]).toMatchObject({
      rank: 1,
      id: 123456789,
      full_name: "vercel/ai",
      owner: "vercel",
      name: "ai",
      html_url: "https://github.com/vercel/ai",
      description: "Build AI-powered apps with TypeScript & React <fast>.",
      language: "TypeScript",
      stars: 18450,
      forks: 2910,
      period_stars: 2340,
      since: "weekly",
    });
    expect(items[1]).toMatchObject({
      rank: 2,
      id: null,
      full_name: "owner-one/no-lang-repo",
      language: "",
      stars: 99,
      forks: 0,
      period_stars: 45,
    });
  });

  test("buildTrendingFallbackQuery uses expected day windows and language filter", () => {
    const nowMs = Date.parse("2026-12-26T00:00:00Z");
    const w = buildTrendingFallbackQuery({ since: "weekly", language: "rust", nowMs });
    expect(w.query).toBe('created:>=2026-12-12 language:"rust"');
    expect(w.sort).toBe("stars");
    const m = buildTrendingFallbackQuery({ since: "monthly", language: "", nowMs });
    expect(m.query).toBe("created:>=2026-11-26");
  });
});
