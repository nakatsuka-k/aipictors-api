// 保護した生成履歴を protected_generation_results に入れる（migrations/genlog/0007 を当てたあとに 1 回）。
// image_generation_results は大きいので id の範囲ごとに少しずつ入れ、生成の書き込みを止めない。
// D1 が混んでいる（7429）ときは待って範囲を狭める。何度流しても同じ（INSERT OR IGNORE）
// 使い方: CLOUDFLARE_ACCOUNT_ID=... node scripts/backfill-protected-generation-results.mjs [開始 id=0] [範囲の幅=20000] [間隔 ms=1500]
import { execFileSync } from "node:child_process"

let from = Number(process.argv[2] ?? 0)
let step = Number(process.argv[3] ?? 20000)
const pause = Number(process.argv[4] ?? 1500)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const run = (sql) => {
  try {
    const out = execFileSync("npx", ["wrangler", "d1", "execute", "aipictors-genlog", "--remote", "--json", "--command", sql], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
    return JSON.parse(out)[0]
  } catch (error) {
    if (String(error.stdout ?? "").includes("7429")) return null
    throw error
  }
}
const max = run("SELECT id FROM image_generation_results ORDER BY id DESC LIMIT 1").results[0]?.id ?? 0
let written = 0
while (from <= max) {
  const res = run(`INSERT OR IGNORE INTO protected_generation_results (result_id, user_id) SELECT id, user_id FROM image_generation_results WHERE id > ${from} AND id <= ${from + step} AND is_protected = 1`)
  if (res === null) {
    step = Math.max(1000, Math.floor(step / 2))
    console.log(`busy at ${from}, step ${step}`)
    await sleep(15000)
    continue
  }
  written += res.meta?.changes ?? 0
  console.log(`${from}..${from + step} +${res.meta?.changes ?? 0} read ${res.meta?.rows_read} ${res.meta?.duration}ms`)
  from += step
  await sleep(pause)
}
const total = run("SELECT COUNT(*) AS c FROM protected_generation_results").results[0].c
console.log(JSON.stringify({ max, written, total }))
