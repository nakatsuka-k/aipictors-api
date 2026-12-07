// 生成のリクエスト数の曜日×時間（JST）の分布: Analytics Engine の時ごと・国別の件数 → 1 日あたりの平均（全体・日本・海外）
import assert from "node:assert/strict"

const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const { summarizeGenerationHeatmap, summarizeQueueLoad } = await import(`${API}/lib/generation-heatmap.ts`)

// 2026-11-30（月）00:00 JST = 2026-11-29 15:00 UTC から 14 日
const fromSeconds = Date.parse("2026-11-29T15:00:00Z") / 1000
const toSeconds = fromSeconds + 14 * 86400

const rows = [
  // 月曜 12 時 JST（03:00 UTC）が 2 週とも
  { h: "2026-11-30 03:00:00", country: "JP", n: 10 },
  { h: "2026-11-30 03:00:00", country: "KR", n: 2 },
  { h: "2026-12-07 03:00:00", country: "JP", n: 30 },
  { h: "2026-12-07 03:00:00", country: "", n: 4 },
  // 日曜 23 時 JST = 土曜 14:00 UTC ではなく 日曜 14:00 UTC
  { h: "2026-12-06 14:00:00", country: "us", n: 6 },
  // 0 件・壊れた行は無視
  { h: "2026-12-06 15:00:00", country: "JP", n: 0 },
  { h: "bad", country: "JP", n: 5 },
]

const result = summarizeGenerationHeatmap(rows, { fromSeconds, toSeconds })
assert.equal(result.from, "2026-11-30")
assert.equal(result.to, "2026-12-13")
assert.deepEqual(result.days, [2, 2, 2, 2, 2, 2, 2])
// 月曜 12 時: 全体 (10+2+30+4)/2、日本 (10+30)/2、海外 2/2（国が空の 4 件は全体だけ）
assert.equal(result.average.all[1][12], 23)
assert.equal(result.average.jp[1][12], 20)
assert.equal(result.average.overseas[1][12], 1)
// 日曜 23 時 JST: 小文字の国コードも大文字に
assert.equal(result.average.overseas[0][23], 3)
assert.equal(result.average.jp[0][23], 0)
assert.deepEqual(result.totals, { all: 52, jp: 40, overseas: 8, unknown: 4 })
assert.deepEqual(result.countries, [
  { code: "JP", n: 40 },
  { code: "US", n: 6 },
  { code: "KR", n: 2 },
])

// データが期間の途中から始まるときは、その日から曜日の日数を数える（11/27 より前は記録が無い）
const late = summarizeGenerationHeatmap([{ h: "2026-12-07 03:00:00", country: "JP", n: 9 }], { fromSeconds, toSeconds })
assert.equal(late.from, "2026-12-07")
assert.deepEqual(late.days, [1, 1, 1, 1, 1, 1, 1])
assert.equal(late.average.jp[1][12], 9)

// 今日の途中まで（月曜 12:00 JST に終わる）なら、月曜 12 時以降は前の週の分だけで割る
const partial = summarizeGenerationHeatmap(rows, { fromSeconds, toSeconds: Date.parse("2026-12-07T03:00:00Z") / 1000 })
assert.equal(partial.average.all[1][11], 0)
assert.equal(partial.average.all[1][12], 12)
assert.equal(partial.average.jp[1][12], 10)

// 行が無いとき
const empty = summarizeGenerationHeatmap([], { fromSeconds, toSeconds })
assert.equal(empty.totals.all, 0)
assert.equal(empty.average.all[3][3], 0)

// 待ちの件数: 曜日×時間の平均（無料 = 全体 − 有料）、記録の無い時は null
const queue = summarizeQueueLoad([
  { wd: 2, h: 22, waiting: 7.25, paid: 1.5, oldest: 301.4, peak: 15, gpus: 3.25, samples: 12 },
  { wd: 2, h: 21, waiting: 2, paid: 0, oldest: 30, peak: 3, gpus: null, samples: 12 },
  { wd: 9, h: 1, waiting: 1, paid: 0, oldest: 0, peak: 1, samples: 3 },
])
assert.equal(queue.waiting[2][22], 7.3)
assert.equal(queue.paid[2][22], 1.5)
assert.equal(queue.free[2][22], 5.8)
assert.equal(queue.oldestSec[2][22], 301)
assert.equal(queue.peak[2][22], 15)
assert.equal(queue.gpus[2][22], 3.3)
// 台数を記録する前の時は null
assert.equal(queue.gpus[2][21], null)
assert.equal(queue.waiting[2][20], null)
assert.equal(queue.samples, 24)

console.log("generation-heatmap ok")
