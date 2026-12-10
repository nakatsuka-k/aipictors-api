import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { getDailyReceivedSupports } from "./ranking"

const createDb = () => {
  const sqlite = new Database(":memory:")
  sqlite.exec(`
    CREATE TABLE coin_support_transfers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sender_user_id TEXT NOT NULL,
      recipient_user_id TEXT NOT NULL,
      coin_type TEXT NOT NULL,
      coin_amount INTEGER NOT NULL,
      pt_amount INTEGER NOT NULL,
      week_start_date TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      source TEXT,
      is_anonymous INTEGER DEFAULT 0 NOT NULL
    );
    CREATE INDEX idx_coin_support_transfers_recipient_week
      ON coin_support_transfers (recipient_user_id, week_start_date DESC, id DESC);
  `)
  const toPositional = (sql: string) => sql.replace(/\$\d+/g, "?")
  return {
    sqlite,
    db: {
      query: async (sql: string, params: unknown[] = []) =>
        sqlite.query(toPositional(sql)).all(...(params as never[])),
      queryOne: async (sql: string, params: unknown[] = []) =>
        sqlite.query(toPositional(sql)).get(...(params as never[])) ?? null,
    },
  }
}

const ts = (iso: string) => Math.floor(Date.parse(iso) / 1000)

describe("getDailyReceivedSupports", () => {
  test("JST日別に集計し、1回の推し（:FREE/:PREMIUM やコメント2行）を1回として数える", async () => {
    const { sqlite, db } = createDb()
    const insert = sqlite.query(
      `INSERT INTO coin_support_transfers
        (sender_user_id, recipient_user_id, coin_type, coin_amount, pt_amount, week_start_date, created_at, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )

    // 2026-11-26 JST (fromDay=2026-11-27 より前 → 除外される)
    insert.run("2", "10", "FREE", 10, 10, "2026-11-23", ts("2026-11-26T14:59:59Z"), "work-comment:1:2:1")
    // 2026-11-27 00:00:00 JST (UTC 11-26 15:00:00) → 含まれる（コメント推しでFREE+PREMIUM 2行、同じsource）
    insert.run("2", "10", "FREE", 20, 20, "2026-11-23", ts("2026-11-26T15:00:00Z"), "work-comment:2:2:2")
    insert.run("2", "10", "PREMIUM", 5, 50, "2026-11-23", ts("2026-11-26T15:00:00Z"), "work-comment:2:2:2")
    // 2026-12-05 JST: 新しい推しボタン（:FREE と :PREMIUM で 2 行 → 1 回として数える）
    insert.run("3", "10", "FREE", 30, 30, "2026-11-30", ts("2026-12-05T03:00:00Z"), "profile-support:10:3:100:FREE")
    insert.run("3", "10", "PREMIUM", 10, 100, "2026-11-30", ts("2026-12-05T03:00:00Z"), "profile-support:10:3:100:PREMIUM")
    // 2026-12-05 JST: 別ユーザーからの推し
    insert.run("4", "10", "FREE", 15, 15, "2026-11-30", ts("2026-12-05T05:00:00Z"), "profile-support:10:4:200:FREE")
    // 別ユーザー宛 → 除外
    insert.run("2", "99", "FREE", 500, 500, "2026-11-30", ts("2026-12-05T05:00:00Z"), "profile-support:99:2:300:FREE")

    const result = await getDailyReceivedSupports({
      db,
      userId: "10",
      fromDay: "2026-11-27",
    })

    expect(result).toEqual({
      items: [
        { day: "2026-11-27", count: 1, coinAmount: 25, ptAmount: 70 },
        { day: "2026-12-05", count: 2, coinAmount: 55, ptAmount: 145 },
      ],
    })
  })

  test("不正な fromDay はエラーにする", async () => {
    const { db } = createDb()
    await expect(
      getDailyReceivedSupports({ db, userId: "10", fromDay: "2026/12/01" }),
    ).rejects.toThrow("Invalid fromDay")
  })
})
