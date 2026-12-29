import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const grsDirArg = process.argv[2];
if (!grsDirArg) {
  console.error("Usage: node generate-stats.mjs <path-to-github-readme-stats>");
  process.exit(1);
}

const grsDir = path.resolve(grsDirArg);
const username = process.env.GITHUB_USERNAME || "binarrii";
const outDir = path.resolve(process.env.OUT_DIR || "profile");
const theme = process.env.THEME || undefined;
const token = process.env.GH_STATS_TOKEN || process.env.PAT_1 || process.env.GITHUB_TOKEN || "";

// MUST be set before importing github-readme-stats because retryer.js counts PAT_* at import time.
if (token && !process.env.PAT_1) {
  process.env.PAT_1 = token;
}

const importGrs = (relPath) => import(pathToFileURL(path.join(grsDir, relPath)).href);

const [{ renderStatsCard }, { renderTopLanguages }, { fetchStats }, { fetchTopLanguages }, { calculateRank }] =
  await Promise.all([
    importGrs("src/cards/stats.js"),
    importGrs("src/cards/top-languages.js"),
    importGrs("src/fetchers/stats.js"),
    importGrs("src/fetchers/top-languages.js"),
    importGrs("src/calculateRank.js"),
  ]);

const languageColors = JSON.parse(
  await fs.readFile(path.join(grsDir, "src/common/languageColors.json"), "utf8"),
);

async function ghGetJson(url, accept = "application/vnd.github+json") {
  const headers = {
    Accept: accept,
    "User-Agent": "github-readme-stats-action",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(url, { headers });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`GitHub REST ${res.status} for ${url}: ${body.slice(0, 200)}`);
  }
  return res.json();
}

async function listOwnedRepos(login) {
  const repos = [];
  for (let page = 1; page <= 10; page++) {
    const batch = await ghGetJson(
      `https://api.github.com/users/${encodeURIComponent(login)}/repos?type=owner&per_page=100&page=${page}`,
    );
    if (!Array.isArray(batch) || batch.length === 0) break;
    for (const r of batch) {
      if (r.owner?.login?.toLowerCase() === login.toLowerCase()) {
        repos.push(r);
      }
    }
    if (batch.length < 100) break;
  }
  return repos;
}

async function fetchStatsViaRest(login) {
  const oneYearAgo = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const [user, repos, commitsRes, prsRes, issuesRes, reviewsRes, recentCommitsRes, recentIssuesRes] =
    await Promise.all([
      ghGetJson(`https://api.github.com/users/${encodeURIComponent(login)}`),
      listOwnedRepos(login),
      ghGetJson(
        `https://api.github.com/search/commits?q=${encodeURIComponent(`author:${login}`)}&per_page=1`,
      ),
      ghGetJson(
        `https://api.github.com/search/issues?q=${encodeURIComponent(`author:${login} type:pr`)}&per_page=1`,
      ),
      ghGetJson(
        `https://api.github.com/search/issues?q=${encodeURIComponent(`author:${login} type:issue`)}&per_page=1`,
      ),
      ghGetJson(
        `https://api.github.com/search/issues?q=${encodeURIComponent(`reviewed-by:${login} -author:${login} type:pr`)}&per_page=1`,
      ).catch(() => ({ total_count: 0 })),
      ghGetJson(
        `https://api.github.com/search/commits?q=${encodeURIComponent(`author:${login} committer-date:>=${oneYearAgo}`)}&per_page=100`,
      ).catch(() => ({ items: [] })),
      ghGetJson(
        `https://api.github.com/search/issues?q=${encodeURIComponent(`author:${login} created:>=${oneYearAgo}`)}&per_page=100`,
      ).catch(() => ({ items: [] })),
    ]);

  const totalStars = repos.reduce((sum, r) => sum + (r.stargazers_count || 0), 0);
  const totalCommits = commitsRes.total_count ?? 0;
  const totalPRs = prsRes.total_count ?? 0;
  const totalIssues = issuesRes.total_count ?? 0;
  const totalReviews = reviewsRes.total_count ?? 0;

  const contributedSet = new Set();
  const lowerPrefix = `${login.toLowerCase()}/`;
  for (const item of recentCommitsRes.items || []) {
    const full = item.repository?.full_name;
    if (full && !full.toLowerCase().startsWith(lowerPrefix)) {
      contributedSet.add(full.toLowerCase());
    }
  }
  for (const item of recentIssuesRes.items || []) {
    const repoUrl = item.repository_url || "";
    const match = repoUrl.match(/\/repos\/([^/]+\/[^/]+)$/);
    if (match && !match[1].toLowerCase().startsWith(lowerPrefix)) {
      contributedSet.add(match[1].toLowerCase());
    }
  }

  const stats = {
    name: user.name || user.login || login,
    totalPRs,
    totalPRsMerged: 0,
    mergedPRsPercentage: 0,
    totalReviews,
    totalCommits,
    totalIssues,
    totalStars,
    totalDiscussionsStarted: 0,
    totalDiscussionsAnswered: 0,
    contributedTo: contributedSet.size,
    rank: calculateRank({
      all_commits: true,
      commits: totalCommits,
      prs: totalPRs,
      reviews: totalReviews,
      issues: totalIssues,
      repos: repos.length,
      stars: totalStars,
      followers: user.followers || 0,
    }),
  };
  return stats;
}

async function fetchTopLanguagesViaRest(login) {
  const repos = (await listOwnedRepos(login)).filter((r) => !r.fork);
  const totals = new Map();
  const concurrency = 6;
  for (let i = 0; i < repos.length; i += concurrency) {
    const slice = repos.slice(i, i + concurrency);
    const results = await Promise.all(
      slice.map((r) => ghGetJson(r.languages_url).catch(() => ({}))),
    );
    for (const langMap of results) {
      for (const [lang, bytes] of Object.entries(langMap)) {
        if (!bytes || typeof bytes !== "number") continue;
        const prev = totals.get(lang) || {
          name: lang,
          color: languageColors[lang] || "#858585",
          size: 0,
          count: 0,
        };
        prev.size += bytes;
        prev.count += 1;
        totals.set(lang, prev);
      }
    }
  }

  return Object.fromEntries(
    [...totals.entries()].sort((a, b) => b[1].size - a[1].size),
  );
}

let stats;
try {
  stats = await fetchStats(username, true);
} catch (err) {
  console.warn(`GraphQL fetchStats failed (${err.message}); falling back to GitHub REST API.`);
  stats = await fetchStatsViaRest(username);
}

let topLangs;
try {
  topLangs = await fetchTopLanguages(username);
  if (!topLangs || Object.keys(topLangs).length === 0) {
    throw new Error("Empty top languages response");
  }
} catch (err) {
  console.warn(`GraphQL fetchTopLanguages failed (${err.message}); falling back to GitHub REST API.`);
  topLangs = await fetchTopLanguagesViaRest(username);
}

const statsSvg = renderStatsCard(stats, {
  show_icons: true,
  include_all_commits: true,
  ...(theme ? { theme } : {}),
});

const topLangsSvg = renderTopLanguages(topLangs, {
  layout: "compact",
  ...(theme ? { theme } : {}),
});

for (const [label, svg] of [
  ["stats.svg", statsSvg],
  ["top-langs.svg", topLangsSvg],
]) {
  const trimmed = String(svg || "").trim();
  if (!trimmed.startsWith("<svg") || !trimmed.endsWith("</svg>") || trimmed.includes('data-testid="message"')) {
    throw new Error(`Rendered ${label} failed SVG validation.`);
  }
}

await fs.mkdir(outDir, { recursive: true });
await fs.writeFile(path.join(outDir, "stats.svg"), statsSvg, "utf8");
await fs.writeFile(path.join(outDir, "top-langs.svg"), topLangsSvg, "utf8");
console.log(`Generated ${path.join(outDir, "stats.svg")} and ${path.join(outDir, "top-langs.svg")} for ${username}.`);
