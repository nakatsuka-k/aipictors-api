// 動画生成（Wan2.2 TI2V-5B、有料プラン限定）の設定。数字を変えるときはここだけ直す。
// 機能のスイッチは wrangler の var VIDEO_GENERATION_ENABLED（"1" で受け付ける。既定は空 = 止まっている）。
// コインは「GPU 秒 × 約 1.7」（画像 1 枚 10 コイン ≈ 6 GPU 秒を仮定した暫定値）。

export type VideoQuality = "normal" | "pro"
export type VideoMode = "i2v" | "t2v"

/** コイン（画質 → 秒数 → コイン） */
export const VIDEO_COSTS: Record<VideoQuality, Record<5 | 10, number>> = {
  // 画像 10 コイン ≒ 17 GPU 秒（genlog 直近 3000 件のビジー区間から）。動画の GPU 秒は 3090 実測（標準 55/110、高画質 120/240）× A4500 の余裕 1.3 を 0.58 コイン/秒で換算
  normal: { 5: 40, 10: 80 },
  pro: { 5: 90, 10: 180 },
}

/** プランごとの 1 日（JST 0 時区切り）の本数・高画質の可否・最大秒数。無料・未契約は使えない（ここに無い） */
export const VIDEO_PLAN_LIMITS: Record<string, { perDay: number; pro: boolean; maxSec: 5 | 10 }> = {
  LITE: { perDay: 3, pro: false, maxSec: 5 },
  STANDARD: { perDay: 10, pro: true, maxSec: 10 },
  PREMIUM: { perDay: 20, pro: true, maxSec: 10 },
}

/** 待っている・生成中の本数の上限（1 人） */
export const VIDEO_MAX_PENDING = 3

/** 画質ごとの幅×高さ（16 の倍数。契約どおり）。横 / 縦 / 正方 */
export const VIDEO_SIZES: Record<VideoQuality, Array<[number, number]>> = {
  normal: [[704, 400], [400, 704], [544, 544]],
  pro: [[832, 480], [480, 832], [640, 640]],
}

export const VIDEO_DURATIONS = [5, 10] as const

export const VIDEO_MAX_PROMPT_LENGTH = 2000

// "1" = 全員、"test" = VIDEO_GENERATION_TEST_USER_IDS（カンマ区切りの user id）だけ、それ以外 = 止まっている。
export const videoGenerationEnabled = (
  env: { VIDEO_GENERATION_ENABLED?: string; VIDEO_GENERATION_TEST_USER_IDS?: string },
  userId?: string | null,
) => {
  if (env.VIDEO_GENERATION_ENABLED === "1") return true
  if (env.VIDEO_GENERATION_ENABLED !== "test" || !userId) return false
  return (env.VIDEO_GENERATION_TEST_USER_IDS ?? "").split(",").map((v) => v.trim()).filter(Boolean).includes(String(userId))
}

export const videoCost = (quality: VideoQuality, durationSec: 5 | 10) => VIDEO_COSTS[quality][durationSec]
