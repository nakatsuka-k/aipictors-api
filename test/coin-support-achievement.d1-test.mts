// 実績に数える推しの回数: 今の推しボタン（app/profile）とコメントの推しをすべて数える・同じ相手は JST の 1 日に 1 回・
// 無料コイン 10 以上か有料コイン 1 以上だけ・:FREE/:PREMIUM に分かれた 1 回の推しは 1 回・受け取る側も同じ
import assert from "node:assert/strict"
import { createTestD1 } from "./d1.mts"

const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const { app } = await import(`${API}/app.ts`)

const d1 = await createTestD1()
const db = d1.db
const env: Record<string, unknown> = { DB: d1.DB, GENLOG: d1.GENLOG, INTERNAL_API_TOKEN: "internal" }

// JST の日時 → unix 秒
const jst = (text: string) => Math.floor(Date.parse(`${text}+09:00`) / 1000)
const insert = async (sender: string, recipient: string, coinType: "FREE" | "PREMIUM", amount: number, at: string, source: string | null) => {
  await db.execute(
    `INSERT INTO coin_support_transfers(sender_user_id, recipient_user_id, coin_type, coin_amount, pt_amount, is_anonymous, source, week_start_date, created_at)
     VALUES ($1, $2, $3, $4, $5, 0, $6, '2026-11-30', $7)`,
    [sender, recipient, coinType, amount, amount, source, jst(at)],
  )
}
const counts = async (userId: string) => {
  const res = await app.fetch(
    new Request(`http://api.test/internal/coins/support/achievement-counts/${userId}`, { headers: { authorization: "Bearer internal" } }),
    env,
    { waitUntil: () => {}, passThroughOnException: () => {} },
  )
  assert.equal(res.status, 200)
  return ((await res.json()) as any).data as { supportsSent: number; supportsReceived: number }
}

try {
  // 51 → 61: 今の推しボタン（app-support）。同じ日に 2 回は 1 回
  await insert("51", "61", "FREE", 10, "2026-12-04T00:30:00", "app-support:a1:FREE")
  await insert("51", "61", "FREE", 50, "2026-12-04T23:59:00", "app-support:a2:FREE")
  // JST で日が変われば別（UTC では同じ日）
  await insert("51", "61", "PREMIUM", 1, "2026-12-05T08:00:00", "profile-support:p1:PREMIUM")
  // 別の相手は別（コメントの推し）
  await insert("51", "62", "FREE", 20, "2026-12-04T10:00:00", "work-comment:1:51:1")
  // 無料コイン 9 だけは数えない
  await insert("51", "63", "FREE", 9, "2026-12-04T10:00:00", "app-support:a3:FREE")
  // 1 回の推しが無料 5 + 有料 1 に分かれていても、合わせて 1 回（有料 1 以上なので数える）
  await insert("51", "64", "FREE", 5, "2026-12-04T10:00:00", "profile-support:p2:FREE")
  await insert("51", "64", "PREMIUM", 1, "2026-12-04T10:00:00", "profile-support:p2:PREMIUM")
  // 無料 5 + 5 の 2 回（別の推し）はそれぞれ 10 未満なので数えない
  await insert("51", "65", "FREE", 5, "2026-12-04T10:00:00", "app-support:a4:FREE")
  await insert("51", "65", "FREE", 5, "2026-12-04T11:00:00", "app-support:a5:FREE")
  // 受け取る側: 61 は 51（2 日）と 52 から
  await insert("52", "61", "PREMIUM", 2, "2026-12-04T12:00:00", null)

  assert.deepEqual(await counts("51"), { supportsSent: 4, supportsReceived: 0 })
  assert.deepEqual(await counts("61"), { supportsSent: 0, supportsReceived: 3 })
  assert.deepEqual(await counts("999"), { supportsSent: 0, supportsReceived: 0 })
  console.log("ok coin-support-achievement")
} finally {
  await d1.dispose?.()
}
