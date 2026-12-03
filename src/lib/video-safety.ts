// 動画生成の内容の確認（全年齢だけ）。外部 API に送る前に止めて、相手の審査で断られる（アカウントが止まる）のを防ぐ。
// - プロンプト: 性的な語・脱がせる指示を弾く（作成時にすぐ判定）。
// - 画像（画像から作るとき）: image-tagger（作品の年齢区分の自動判定と同じもの）で G 以外は断る。判定は裏で行い、
//   通るまで外部 API には送らない（コインは作成時に引き、断ったら返す）。

const SEXUAL_PATTERNS: RegExp[] = [
  /エロ|えっち|エッチ|ｴﾛ|ｴｯﾁ|r-?18|nsfw|hentai|porn|lewd|xxx/i,
  /裸|はだか|ヌード|nude|naked|topless|bottomless|全裸|半裸/i,
  /脱が|脱い|脱ぐ|脱衣|undress|strip(?!e)|take off (her|his|their) (clothes|shirt|skirt|bra|panties)/i,
  /おっぱい|乳首|乳房|巨乳|爆乳|nipple|breasts? (out|exposed)|boobs?/i,
  /性器|陰部|ちんこ|ちんぽ|まんこ|penis|vagina|pussy|genital/i,
  /セックス|性交|挿入|射精|精液|中出し|フェラ|手コキ|オナニー|自慰|喘|sex(?!y)|intercourse|cum\b|orgasm|masturbat|blowjob/i,
  /パンチラ|パンツ見|スカートめくり|下着を見せ|upskirt|panty ?shot/i,
  /レイプ|強姦|痴漢|rape|molest/i,
]

/** 性的な内容なら理由（どの語に当たったかは返さない） */
export const findSexualPrompt = (text: string) => {
  const normalized = (text ?? "").normalize("NFKC")
  return SEXUAL_PATTERNS.some((re) => re.test(normalized))
}

/** image-tagger の結果から、動画にしてよいか（G で、際どさのスコアも低いものだけ） */
export const judgeVideoImage = (image: { level?: string; error?: string; scores?: Record<string, number> } | null | undefined) => {
  if (!image || image.error) return { ok: false, reason: "IMAGE_CHECK_FAILED" }
  const s = image.scores ?? {}
  if (image.level && image.level !== "G") return { ok: false, reason: `LEVEL_${image.level}` }
  if ((s.explicit ?? 0) >= 0.3 || (s.questionable ?? 0) >= 0.45 || (s.nipples ?? 0) >= 0.5 || (s.genital ?? 0) >= 0.4 || (s.underwear ?? 0) >= 0.6) {
    return { ok: false, reason: "SUGGESTIVE" }
  }
  return { ok: true, reason: null }
}

/** 画像の置き場: Aipictors の画像（生成・投稿・アップロード）だけ受け付ける */
const ALLOWED_IMAGE_HOSTS = /(^|\.)aipictors\.com$|(^|\.)aipictors\.net$|^aipictors-[a-z0-9-]+\.r2\.dev$/
export const isAllowedImageHost = (url: string) => {
  try {
    return ALLOWED_IMAGE_HOSTS.test(new URL(url).hostname)
  } catch {
    return false
  }
}
