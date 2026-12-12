// @ts-nocheck
// R18 / R18G の売上の報酬（manual_earnings）を、Stripe を通さず運営が手で銀行振込する。
// 出品者が「振込の申請」をすると、保留が明けた報酬をまとめて申請に入れる（1 人 1 件まで）。運営が振り込んだら「振込済み」にする
// 口座などは AES-GCM で暗号化して保存する（鍵は wrangler の secret MARKET_BANK_KEY。無いときは申請を受け付けない）
import { guard, guardCleanup, isGuardFailure } from "../db-d1"
import { MANUAL_PAYOUT_MIN_YEN, calcManualPayout } from "./config"

const toBase64 = (bytes) => btoa(String.fromCharCode(...bytes))
const fromBase64 = (value) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0))

const loadKey = async (env) => {
  if (!env.MARKET_BANK_KEY) throw new Error("MARKET_BANK_KEY is not configured")
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.MARKET_BANK_KEY))
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"])
}

export const encryptBank = async (env, value) => {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await loadKey(env), new TextEncoder().encode(JSON.stringify(value)))
  return `${toBase64(iv)}.${toBase64(new Uint8Array(encrypted))}`
}

export const decryptBank = async (env, value) => {
  try {
    const [iv, data] = String(value).split(".")
    const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromBase64(iv) }, await loadKey(env), fromBase64(data))
    return JSON.parse(new TextDecoder().decode(decrypted))
  } catch {
    return null
  }
}

const str = (v, max) => String(v ?? "").trim().slice(0, max)

/** 申請の入力（口座・名義・本人の情報）を確かめて整える */
export const cleanBankInput = (input) => {
  const bank = {
    legalName: str(input.legalName, 60),
    legalNameKana: str(input.legalNameKana, 60),
    birthDate: str(input.birthDate, 10),
    postalCode: str(input.postalCode, 8),
    address: str(input.address, 200),
    phone: str(input.phone, 20),
    bankName: str(input.bankName, 40),
    bankCode: str(input.bankCode, 4),
    branchName: str(input.branchName, 40),
    branchCode: str(input.branchCode, 3),
    accountType: input.accountType === "CHECKING" ? "CHECKING" : "SAVINGS",
    accountNumber: String(input.accountNumber ?? "").replace(/\D/g, "").slice(0, 8),
    accountHolderKana: str(input.accountHolderKana, 60),
  }
  const taxKind = input.taxKind === "CORPORATION" ? "CORPORATION" : "INDIVIDUAL"
  if (!bank.legalName || !bank.address || !bank.bankName || !bank.branchName || !bank.accountHolderKana) return { ok: false, code: "MISSING_FIELDS" }
  if (!/^\d{6,8}$/.test(bank.accountNumber)) return { ok: false, code: "INVALID_ACCOUNT_NUMBER" }
  if (taxKind === "INDIVIDUAL") {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(bank.birthDate)
    if (!m) return { ok: false, code: "INVALID_BIRTH_DATE" }
    const birth = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
    const age18 = Date.UTC(Number(m[1]) + 18, Number(m[2]) - 1, Number(m[3]))
    if (!Number.isFinite(birth) || age18 > Date.now()) return { ok: false, code: "UNDER_18" }
  }
  return { ok: true, bank, taxKind }
}

const toNum = (v) => Number(v ?? 0)

/** 本人の手動振込のまとめ */
export const getManualPayoutSummary = async ({ db, userId, now }) => {
  const uid = String(userId)
  const [totals, requests, earnings] = await Promise.all([
    db.query(
      `SELECT status, CASE WHEN status = 'HELD' AND available_at > $2 THEN 1 ELSE 0 END AS holding, COALESCE(SUM(amount_milliyen), 0) AS amount, COUNT(*) AS n
         FROM manual_earnings WHERE user_id = $1 GROUP BY 1, 2`,
      [uid, now],
    ),
    db.query(
      `SELECT id, status, tax_kind, gross_yen, withholding_yen, fee_yen, net_yen, earnings_count, note, paid_at, created_at
         FROM manual_payout_requests WHERE user_id = $1 ORDER BY id DESC LIMIT 24`,
      [uid],
    ),
    db.query(
      `SELECT id, kind, product_id, coins, amount_milliyen, status, available_at, created_at FROM manual_earnings WHERE user_id = $1 ORDER BY id DESC LIMIT 50`,
      [uid],
    ),
  ])
  const sum = (pred) => Math.floor(totals.filter(pred).reduce((s, r) => s + toNum(r.amount), 0) / 1000)
  const availableYen = sum((r) => r.status === "HELD" && Number(r.holding) === 0)
  return {
    minYen: MANUAL_PAYOUT_MIN_YEN,
    availableYen,
    holdingYen: sum((r) => r.status === "HELD" && Number(r.holding) === 1),
    requestedYen: sum((r) => r.status === "REQUESTED"),
    paidYen: sum((r) => r.status === "PAID"),
    canRequest: availableYen >= MANUAL_PAYOUT_MIN_YEN && !requests.some((r) => r.status === "REQUESTED"),
    requests: requests.map((r) => ({
      id: String(r.id),
      status: r.status,
      taxKind: r.tax_kind,
      grossYen: toNum(r.gross_yen),
      withholdingYen: toNum(r.withholding_yen),
      feeYen: toNum(r.fee_yen),
      netYen: toNum(r.net_yen),
      earningsCount: toNum(r.earnings_count),
      note: r.note ?? null,
      paidAt: r.paid_at ? toNum(r.paid_at) : null,
      createdAt: toNum(r.created_at),
    })),
    earnings: earnings.map((r) => ({
      id: String(r.id),
      kind: r.kind,
      productId: r.product_id ? String(r.product_id) : null,
      coins: toNum(r.coins),
      amountYen: toNum(r.amount_milliyen) / 1000,
      status: r.status,
      availableAt: toNum(r.available_at),
      createdAt: toNum(r.created_at),
    })),
  }
}

/** 振込の申請: 保留が明けた報酬を全部まとめる。最低額未満・申請中があるときは受け付けない */
export const requestManualPayout = async ({ db, env, now, userId, input }) => {
  if (!env.MARKET_BANK_KEY) return { ok: false, code: "MANUAL_PAYOUT_DISABLED" }
  const seller = await db.queryOne(`SELECT status, adult_declared_at FROM market_sellers WHERE user_id = $1`, [String(userId)])
  if (!seller || seller.status !== "ACTIVE") return { ok: false, code: "SUSPENDED" }
  const cleaned = cleanBankInput(input ?? {})
  if (!cleaned.ok) return cleaned
  const sum = await db.queryOne(
    `SELECT COALESCE(SUM(amount_milliyen), 0) AS amount, COUNT(*) AS n FROM manual_earnings WHERE user_id = $1 AND status = 'HELD' AND available_at <= $2`,
    [String(userId), now],
  )
  const grossYen = Math.floor(toNum(sum?.amount) / 1000)
  if (grossYen < MANUAL_PAYOUT_MIN_YEN) return { ok: false, code: "BELOW_MINIMUM" }
  const amounts = calcManualPayout({ grossYen, taxKind: cleaned.taxKind })
  const encrypted = await encryptBank(env, { ...cleaned.bank, taxKind: cleaned.taxKind })
  const params = [String(userId), cleaned.taxKind, amounts.grossYen, amounts.withholdingYen, amounts.feeYen, amounts.netYen, toNum(sum?.n), encrypted, now, toNum(sum?.amount)]
  try {
    const results = await db.batch([
      {
        text: `INSERT INTO manual_payout_requests(user_id, status, tax_kind, gross_yen, withholding_yen, fee_yen, net_yen, earnings_count, bank_encrypted, created_at, updated_at)
               VALUES ($1, 'REQUESTED', $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
        params,
      },
      {
        text: `UPDATE manual_earnings SET status = 'REQUESTED', request_id = (SELECT id FROM manual_payout_requests WHERE user_id = $1 AND status = 'REQUESTED'), updated_at = $9
                WHERE user_id = $1 AND status = 'HELD' AND available_at <= $9`,
        params,
      },
      // 読んだあとに報酬が変わっていたら（取り消しなど）やり直してもらう
      { ...guard(`(SELECT COALESCE(SUM(amount_milliyen), 0) FROM manual_earnings WHERE request_id = (SELECT id FROM manual_payout_requests WHERE user_id = $1 AND status = 'REQUESTED')) = CAST($10 AS INTEGER)`), params },
      { text: `SELECT id FROM manual_payout_requests WHERE user_id = $1 AND status = 'REQUESTED'`, params },
      guardCleanup,
    ])
    return { ok: true, requestId: String(results[3].rows[0]?.id), ...amounts }
  } catch (error) {
    if (isGuardFailure(error)) return { ok: false, code: "CHANGED_RETRY" }
    if (String(error?.message ?? error).includes("UNIQUE")) return { ok: false, code: "ALREADY_REQUESTED" }
    throw error
  }
}

/** 運営: 申請の一覧（口座は運営の画面にだけ出す） */
export const listManualPayoutRequests = async ({ db, env, status = "REQUESTED", limit = 50 }) => {
  const rows = await db.query(
    `SELECT * FROM manual_payout_requests WHERE ($1 = 'ALL' OR status = $1) ORDER BY id DESC LIMIT $2`,
    [["REQUESTED", "PAID", "REJECTED", "ALL"].includes(status) ? status : "REQUESTED", Math.max(1, Math.min(200, Number(limit) || 50))],
  )
  return Promise.all(
    rows.map(async (r) => ({
      id: String(r.id),
      userId: String(r.user_id),
      status: r.status,
      taxKind: r.tax_kind,
      grossYen: toNum(r.gross_yen),
      withholdingYen: toNum(r.withholding_yen),
      feeYen: toNum(r.fee_yen),
      netYen: toNum(r.net_yen),
      earningsCount: toNum(r.earnings_count),
      note: r.note ?? null,
      bank: await decryptBank(env, r.bank_encrypted),
      handledByUserId: r.handled_by_user_id ?? null,
      paidAt: r.paid_at ? toNum(r.paid_at) : null,
      createdAt: toNum(r.created_at),
    })),
  )
}

/** 運営: 振込済みにする / 差し戻す（報酬を保留明けに戻す） */
export const settleManualPayoutRequest = async ({ db, now, requestId, action, actorUserId, note }) => {
  const id = Number(requestId)
  const params = [id, now, String(actorUserId ?? ""), note ? String(note).slice(0, 500) : null]
  const statements =
    action === "paid"
      ? [
          { text: `UPDATE manual_payout_requests SET status = 'PAID', paid_at = $2, handled_by_user_id = $3, note = COALESCE($4, note), updated_at = $2 WHERE id = $1 AND status = 'REQUESTED'`, params },
          guard("changes() = 1"),
          { text: `UPDATE manual_earnings SET status = 'PAID', updated_at = $2 WHERE request_id = $1 AND status = 'REQUESTED'`, params },
          guardCleanup,
        ]
      : action === "reject"
        ? [
            { text: `UPDATE manual_payout_requests SET status = 'REJECTED', handled_by_user_id = $3, note = COALESCE($4, note), updated_at = $2 WHERE id = $1 AND status = 'REQUESTED'`, params },
            guard("changes() = 1"),
            { text: `UPDATE manual_earnings SET status = 'HELD', request_id = NULL, updated_at = $2 WHERE request_id = $1 AND status = 'REQUESTED'`, params },
            guardCleanup,
          ]
        : null
  if (!statements) return { ok: false, code: "INVALID_ACTION" }
  try {
    await db.batch(statements)
    return { ok: true }
  } catch (error) {
    if (isGuardFailure(error)) return { ok: false, code: "INVALID_STATE" }
    throw error
  }
}

/**
 * コイン購入の返金・チャージバック: その購入者が購入後に買ったマーケットの R18 商品の報酬を取り消す。
 * 保留中は REVERSED、申請中・振込済みは次回から差し引くマイナスの行（CLAWBACK）
 */
export const reverseManualEarningsForSenderRefund = async ({ db, senderUserId, since, maxCoins, reason, now }) => {
  let remaining = Math.max(0, Math.floor(maxCoins ?? Number.MAX_SAFE_INTEGER))
  const rows = await db.query(
    `SELECT id, user_id, coins, rate_milliyen, status, product_id, source FROM manual_earnings
      WHERE sender_user_id = $1 AND kind = 'MARKET' AND created_at >= $2 AND status IN ('HELD', 'REQUESTED', 'PAID') ORDER BY id DESC`,
    [String(senderUserId), Math.floor(since ?? 0)],
  )
  let reversedCoins = 0
  for (const row of rows) {
    if (remaining <= 0) break
    const coins = Math.min(remaining, toNum(row.coins))
    remaining -= coins
    if (row.status === "HELD" && coins === toNum(row.coins)) {
      await db.execute(`UPDATE manual_earnings SET status = 'REVERSED', reversed_reason = $2, reversed_at = $3, updated_at = $3 WHERE id = $1 AND status = 'HELD'`, [toNum(row.id), reason, now])
    } else {
      await db.execute(
        `INSERT INTO manual_earnings(user_id, kind, source, sender_user_id, product_id, coins, rate_milliyen, amount_milliyen, status, available_at, created_at, updated_at)
         VALUES ($1, 'CLAWBACK', $2, $3, $4, $5, $6, $7, 'HELD', $8, $8, $8)`,
        [String(row.user_id), `clawback:${row.id}:${reason}`, String(senderUserId), row.product_id ?? null, -coins, toNum(row.rate_milliyen), -coins * toNum(row.rate_milliyen), now],
      )
    }
    reversedCoins += coins
  }
  return { reversedCoins }
}
