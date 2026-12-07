// @ts-nocheck -- 周りのファイルに合わせて型は付けていない
// 生成のリクエスト数の曜日×時間（JST）の分布。分析ページ（/admin/analytics）の「生成のリクエストの分布」
// 生成の記録（genlog）には国も IP も無いので、操作の記録（Analytics Engine aipictors_events）の generate_success を数える。
// generate_success は生成画面で依頼が受け付けられた 1 回ごと（枚数ではない）。データセンターからの通信（blob13 = dc）は除く。
// 生は 90 日で消える（記録は 2026-11-27 から）
import { EVENT_DATASET, eventsToken, queryEvents } from "./event-log";

var HOUR = 3600;
var JST = 9 * HOUR;
var CACHE_SECONDS = 1800;

/** UTC の時の始まり（"YYYY-MM-DD HH:MM:SS"）→ JST の曜日（日曜 0）・時・日付 */
var jstParts = (text) => {
  const t = Date.parse(`${String(text).replace(" ", "T")}Z`) / 1000 + JST;
  const d = new Date(t * 1000);
  return { wd: d.getUTCDay(), h: d.getUTCHours(), day: d.toISOString().slice(0, 10) };
};

var emptyGrid = () => Array.from({ length: 7 }, () => Array.from({ length: 24 }, () => 0));

/**
 * 時ごとの国別の件数（{ h, country, n }）→ 曜日×時間の 1 日あたりの平均（全体・日本・海外）と国別の合計。
 * 平均は「その曜日のその時が期間に何回あったか」で割る（データの最初の時から、終わった時まで。始まったばかりの曜日・今日の途中も平均になる）
 */
export var summarizeGenerationHeatmap = (rows, { fromSeconds, toSeconds }) => {
  const sums = { all: emptyGrid(), jp: emptyGrid(), overseas: emptyGrid() };
  const countries = new Map();
  let first = null;
  for (const row of rows) {
    const n = Number(row.n) || 0;
    if (n <= 0) continue;
    const at = Date.parse(`${String(row.h).replace(" ", "T")}Z`) / 1000;
    if (!Number.isFinite(at) || at < fromSeconds || at >= toSeconds) continue;
    first = first === null ? at : Math.min(first, at);
    const { wd, h } = jstParts(row.h);
    const country = String(row.country || "").toUpperCase() || "??";
    sums.all[wd][h] += n;
    // 国が分からない（空）は海外に入れず全体だけに数える
    if (country === "JP") sums.jp[wd][h] += n;
    else if (country !== "??") sums.overseas[wd][h] += n;
    countries.set(country, (countries.get(country) ?? 0) + n);
  }
  // 曜日×時間ごとに、期間（データの最初の時〜終わった時）にその時が何回あったか。今日のまだ来ていない時は数えない
  const start = Math.max(fromSeconds, first ?? toSeconds);
  const hours = emptyGrid();
  for (let t = Math.floor(start / HOUR) * HOUR; t < toSeconds; t += HOUR) {
    const d = new Date((t + JST) * 1000);
    hours[d.getUTCDay()][d.getUTCHours()] += 1;
  }
  const days = hours.map((counts) => Math.max(...counts));
  const startDay = Math.floor((start + JST) / 86400);
  const endDay = Math.floor((toSeconds - 1 + JST) / 86400);
  const average = (grid) =>
    grid.map((row, wd) => row.map((n, h) => (hours[wd][h] > 0 ? Math.round((n / hours[wd][h]) * 10) / 10 : 0)));
  const total = (grid) => grid.reduce((a, hours) => a + hours.reduce((b, n) => b + n, 0), 0);
  return {
    from: new Date((startDay * 86400) * 1000).toISOString().slice(0, 10),
    to: new Date((endDay * 86400) * 1000).toISOString().slice(0, 10),
    days,
    average: { all: average(sums.all), jp: average(sums.jp), overseas: average(sums.overseas) },
    totals: { all: total(sums.all), jp: total(sums.jp), overseas: total(sums.overseas), unknown: countries.get("??") ?? 0 },
    countries: [...countries.entries()]
      .filter(([code]) => code !== "??")
      .sort((a, b) => b[1] - a[1])
      .slice(0, 15)
      .map(([code, n]) => ({ code, n })),
  };
};

/** 直近 days 日（今日の今の時より前の、終わった時まで）の分布。30 分キャッシュ */
export var getGenerationHeatmap = async (env, { days, nowSeconds }) => {
  const span = Math.min(Math.max(Math.floor(Number(days) || 28), 1), 90);
  const toSeconds = Math.floor(nowSeconds / HOUR) * HOUR;
  const fromSeconds = toSeconds - span * 86400;
  const cache = typeof caches !== "undefined" ? caches.default : null;
  const cacheKey = new Request(`https://aipictors-api.internal/analytics/generation-heatmap?days=${span}&to=${toSeconds}`);
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit.json();
  }
  const token = eventsToken(env);
  if (!token) throw new Error("no token for analytics engine (CF_EVENTS_TOKEN)");
  const time = (s) => new Date(s * 1000).toISOString().slice(0, 19).replace("T", " ");
  const text = await queryEvents(
    token,
    `SELECT toStartOfInterval(timestamp, INTERVAL '1' HOUR) AS h, blob12 AS country, SUM(_sample_interval) AS n
    FROM ${EVENT_DATASET}
    WHERE blob1 = 'generate_success' AND blob13 != 'dc'
      AND timestamp >= toDateTime('${time(fromSeconds)}') AND timestamp < toDateTime('${time(toSeconds)}')
    GROUP BY h, country
    FORMAT JSONEachRow`
  );
  const rows = text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
  const result = { span, ...summarizeGenerationHeatmap(rows, { fromSeconds, toSeconds }) };
  if (cache) {
    await cache.put(
      cacheKey,
      new Response(JSON.stringify(result), { headers: { "content-type": "application/json", "cache-control": `max-age=${CACHE_SECONDS}` } })
    );
  }
  return result;
};
