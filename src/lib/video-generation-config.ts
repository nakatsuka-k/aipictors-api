// 動画生成の設定。数字を変えるときはここだけ直す。
// 機能のスイッチは wrangler の var VIDEO_GENERATION_ENABLED（"1" で受け付ける。既定は空 = 止まっている）。
// 新しい依頼の作り手（"grok"。以前の "kreatorflow" の依頼は kreatorflow-video.ts が最後まで面倒を見る）
export const VIDEO_ENGINE = "grok"
// 作るのは外部の動画 API（xAI、lib/grok-video.ts）。画面ではモデル名を出さない。音つき。
// 原価（2026-12-04 実測、$1 = 155 円）: 標準 = 1.5-lite 720p 約 $0.032/秒（4.9 円）、高画質 = 1.5 の 1080p $0.252/秒（39 円）。
// プレミアムコインは 100 コイン 80 円（1 コイン 0.8 円）なので、標準 20 コイン/秒（16 円、約 3.3 倍）・
// 高画質 120 コイン/秒（96 円、約 2.5 倍）。ストアの手数料 30% を引いても黒字。

export type VideoQuality = "normal" | "pro"
export type VideoMode = "i2v" | "t2v"
export type VideoAspect = "16:9" | "3:2" | "4:3" | "1:1" | "3:4" | "2:3" | "9:16"

/** 選べる縦横（xAI の aspect_ratio が受けるもの） */
export const VIDEO_ASPECTS: readonly VideoAspect[] = ["16:9", "3:2", "4:3", "1:1", "3:4", "2:3", "9:16"]

export const isVideoAspect = (value: unknown): value is VideoAspect => VIDEO_ASPECTS.includes(value as VideoAspect)

/** 1 秒あたりのコイン（プレミアムコインだけで払う） */
export const VIDEO_COINS_PER_SEC: Record<VideoQuality, number> = { normal: 20, pro: 120 }

/** 選べる長さ（秒） */
export const VIDEO_DURATIONS = [5, 10, 15] as const
export const VIDEO_MAX_SEC: Record<VideoQuality, number> = { normal: 15, pro: 15 }

/** 出力の解像度と、画面に出す幅×高さ（目安） */
export const VIDEO_RESOLUTION: Record<VideoQuality, string> = { normal: "720p", pro: "1080p" }
export const VIDEO_SIZES: Record<VideoQuality, Record<VideoAspect, [number, number]>> = {
  normal: {
    "16:9": [1280, 720], "3:2": [1080, 720], "4:3": [960, 720], "1:1": [960, 960],
    "3:4": [720, 960], "2:3": [720, 1080], "9:16": [720, 1280],
  },
  pro: {
    "16:9": [1920, 1080], "3:2": [1620, 1080], "4:3": [1440, 1080], "1:1": [1440, 1440],
    "3:4": [1080, 1440], "2:3": [1080, 1620], "9:16": [1080, 1920],
  },
}

/**
 * プランごとの 1 日（JST 0 時区切り）の本数と、毎月の無料枠（本）。
 * 無料枠 1 本 = 標準画質・5 秒の 1 本分（長い・高画質の動画はコインで払う）。無料プランも、コインを買えば作れる。
 * 無料枠の原価は 1 本 約 25 円: ライト 3 本 ≒ 75 円（月 480 円の 16%）、スタンダード 10 本 ≒ 250 円（1,980 円の 13%）、プレミアム 25 本 ≒ 625 円（3,980 円の 16%）。
 */
export const VIDEO_PLAN_LIMITS: Record<string, { perDay: number; freePerMonth: number }> = {
  FREE: { perDay: 5, freePerMonth: 0 },
  LITE: { perDay: 10, freePerMonth: 3 },
  STANDARD: { perDay: 20, freePerMonth: 10 },
  PREMIUM: { perDay: 30, freePerMonth: 25 },
}

/** 無料枠で作れる条件 */
export const VIDEO_FREE_SLOT = { quality: "normal" as VideoQuality, maxSec: 5 }

/** 待っている・生成中の本数の上限（1 人） */
export const VIDEO_MAX_PENDING = 3

export const VIDEO_MAX_PROMPT_LENGTH = 2000

/** 外部 API に断られた（内容の審査）回数がこれを超えたら、その人は一定期間作れない */
export const VIDEO_BLOCK_STRIKES = { count: 3, windowDays: 7, suspendDays: 7 }

// "1" = 全員、"test" = VIDEO_GENERATION_TEST_USER_IDS（カンマ区切りの user id）だけ、それ以外 = 止まっている。
export const videoGenerationEnabled = (
  env: { VIDEO_GENERATION_ENABLED?: string; VIDEO_GENERATION_TEST_USER_IDS?: string },
  userId?: string | null,
) => {
  if (env.VIDEO_GENERATION_ENABLED === "1") return true
  if (env.VIDEO_GENERATION_ENABLED !== "test" || !userId) return false
  return (env.VIDEO_GENERATION_TEST_USER_IDS ?? "").split(",").map((v) => v.trim()).filter(Boolean).includes(String(userId))
}

export const videoCost = (quality: VideoQuality, durationSec: number) => VIDEO_COINS_PER_SEC[quality] * durationSec

export const isFreeSlotEligible = (quality: VideoQuality, durationSec: number) =>
  quality === VIDEO_FREE_SLOT.quality && durationSec <= VIDEO_FREE_SLOT.maxSec

/** 幅と高さ（古い画面は 704x400 などを送ってくる）から縦横を決める */
export const aspectFromSize = (width: number, height: number): VideoAspect =>
  width > height ? "16:9" : width < height ? "9:16" : "1:1"
