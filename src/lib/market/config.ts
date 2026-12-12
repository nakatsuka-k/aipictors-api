// @ts-nocheck
// マーケット（market.aipictors.com）の数字と設定。数字を変えるときはフロントの app/lib/market/market-config.ts と規約（/market/terms）も直す
import { CREATOR_PAYOUT_FEE_YEN, CREATOR_PAYOUT_MIN_YEN, CREATOR_REWARD_HOLD_DAYS, CREATOR_REWARD_RATE_MILLIYEN, DEFAULT_WITHHOLDING_PPM } from "../creator-payouts/config"

/** マーケットの規約の版（変えたら出品者に同意し直してもらう） */
export const MARKET_TERMS_VERSION = "2026-12-12"

export const MARKET_CATEGORIES = ["ILLUSTRATION", "MANGA", "PHOTO", "VIDEO", "WALLPAPER", "OTHER"]
export const MARKET_RATINGS = ["G", "R15", "R18", "R18G"]
export const ADULT_RATINGS = ["R18", "R18G"]

export const MARKET_MIN_COINS = 10
export const MARKET_MAX_COINS = 50000
export const MARKET_TITLE_MAX = 80
export const MARKET_DESCRIPTION_MAX = 5000
export const MARKET_TAGS_MAX = 10
export const MARKET_TAG_MAX = 30
export const MARKET_SAMPLES_MAX = 20

/** 1 ファイルの上限（Worker が 1 回に受け取れる大きさ 100MB より少し小さく） */
export const MARKET_FILE_MAX_BYTES = 95 * 1024 * 1024
export const MARKET_FILES_MAX = 500
export const MARKET_PRODUCT_MAX_BYTES = 4 * 1024 * 1024 * 1024
export const MARKET_FILE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "application/zip",
  "application/x-zip-compressed",
  "application/pdf",
  "video/mp4",
  "video/webm",
]

/** 報酬（有料コイン 1 枚あたり、ミリ円）・保留はクリエイター報酬と同じ */
export const MARKET_RATE_MILLIYEN = CREATOR_REWARD_RATE_MILLIYEN
export const MARKET_HOLD_DAYS = CREATOR_REWARD_HOLD_DAYS

/** 手動の振込（R18）: 最低額・手数料・源泉は Stripe の振込と同じ */
export const MANUAL_PAYOUT_MIN_YEN = CREATOR_PAYOUT_MIN_YEN
export const MANUAL_PAYOUT_FEE_YEN = CREATOR_PAYOUT_FEE_YEN
export const MANUAL_PAYOUT_WITHHOLDING_PPM = DEFAULT_WITHHOLDING_PPM

export const DAY = 86400

export const getMarketConfig = (env = {}) => ({
  enabled: env.MARKET_ENABLED !== "0" && env.MARKET_ENABLED !== "",
  // 運営の手数料（100 万分率）。有料リクエストと同じ 10%
  feePpm: Number.isFinite(Number(env.MARKET_FEE_PPM)) && env.MARKET_FEE_PPM !== undefined ? Number(env.MARKET_FEE_PPM) : 100000,
  manualPayoutEnabled: Boolean(env.MARKET_BANK_KEY),
})

/**
 * 売上の分け方（購入 1 件）。price = 使ったプレミアムコイン、paid = そのうち有料分
 * - 手数料（切り上げ）を引いた残りのうち、有料の割合の分を報酬（eligible のとき）、残りをプレミアムコインで出品者に
 */
export const calcMarketSettlement = ({ priceCoins, paidCoins, feePpm, eligible }) => {
  const price = Math.max(0, Math.floor(Number(priceCoins) || 0))
  const paid = Math.min(price, Math.max(0, Math.floor(Number(paidCoins) || 0)))
  if (price <= 0) return { feeCoins: 0, netCoins: 0, earnedCoins: 0, settlePremiumCoins: 0 }
  const feeCoins = Math.min(price, Math.ceil((price * feePpm) / 1000000))
  const netCoins = price - feeCoins
  const earnedCoins = eligible ? Math.min(netCoins, Math.floor((paid * netCoins) / price)) : 0
  return { feeCoins, netCoins, earnedCoins, settlePremiumCoins: netCoins - earnedCoins }
}

/** 手動の振込の金額（源泉は個人だけ、円未満切り捨て） */
export const calcManualPayout = ({ grossYen, taxKind }) => {
  const withholdingYen = taxKind === "INDIVIDUAL" ? Math.floor((grossYen * MANUAL_PAYOUT_WITHHOLDING_PPM) / 1000000) : 0
  const feeYen = MANUAL_PAYOUT_FEE_YEN
  return { grossYen, withholdingYen, feeYen, netYen: grossYen - withholdingYen - feeYen }
}

export const isAdultRating = (rating) => ADULT_RATINGS.includes(rating)

export const parseJsonArray = (value) => {
  try {
    const parsed = JSON.parse(value ?? "[]")
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === "string") : []
  } catch {
    return []
  }
}

/** 表紙・サンプルはサイトの画像の置き場だけ（有料リクエストと同じ判定） */
export { cleanImageUrls, isAllowedImageUrl } from "../coin-requests/config"

export const clampInt = (value, min, max, fallback) => {
  const n = Math.floor(Number(value))
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

export const normalizeTag = (tag) =>
  String(tag ?? "")
    .normalize("NFKC")
    .replace(/^#+/, "")
    .replace(/[\s　]+/g, "")
    .slice(0, MARKET_TAG_MAX)
