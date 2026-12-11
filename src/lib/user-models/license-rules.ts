// みんなのモデル: 作者が説明欄に書いた利用のルール（商用・販売・収益化・クレジット・再配布など）を抜き出す。
// Civitai の許可の設定（allowCommercialUse など）と説明欄が違うことがあるので、説明欄の原文も利用条件の欄に出す。
// 取り込みのときは説明欄を 1000 文字で切るため、ルールが後ろにあると見えなくなっていた（例: Nova Anime XL の Rules）。
// 運営の法的な判断ではなく、作者の書いたことをそのまま見せるためのもの。
import { fetchWithTimeout } from "../fetch-timeout"

const MAX_RULES = 12
const MAX_LINE = 240

// ルールの段の見出し（この行のあとの数行をルールとして取る）
const HEADING =
  /^\s*[#*_\-\s]*(rules?|licen[cs]e|terms( of (use|service))?|usage (policy|rules|terms)|permissions?|restrictions?|利用規約|利用条件|ライセンス|規約|禁止事項|使用条件)\s*[:：]?\s*[#*_\s]*$/i

// 段の終わり（別の話題の見出し）
const OTHER_HEADING =
  /^\s*[#*_\-\s]*(recommend(ed)?( settings?)?|settings?|sampler|steps|cfg|prompts?|negative|trigger( words?)?|changelog|changes|update|version|how to use|tips|about|credits?|thanks|推奨|おすすめ|設定|使い方|更新履歴)\b/i

// 利用の決まりの話題（商用・販売・収益化・再配布・クレジット・マージ・ホスティング・共有・宣伝）
const RULE_TOPIC =
  /(commercial|monetiz|monetis|\bsell|\bsale|resell|resale|re-?upload|redistribut|repost|credit|attribution|\bmerg|derivative|\bhost|inference|\bshare|sharing|advertis|license|licence|商用|商業|営利|販売|転売|収益|再配布|再アップ|転載|クレジット|作者名|マージ|派生|共有|宣伝|ライセンス)/i

// 段の外で拾う話題（共有・マージ・ホスティングは紹介文にもよく出るので、段の外では数えない）
const STRONG_TOPIC =
  /(commercial|monetiz|monetis|\bsell|\bsale|resell|resale|re-?upload|redistribut|repost|attribution|商用|商業|営利|販売|転売|収益|再配布|再アップ|転載|クレジット)/i

// 許可・禁止・お願いの言い回し
const RULE_MODAL =
  /(\bnot\b|\bno\b|n't|cannot|prohibit|forbid|allowed|permitted|permission|must|only|welcome|free to|feel free|please|require|without|restriction|禁止|不可|許可|ＯＫ|OK|可能|できません|できます|ください|お願い|ご遠慮|控えて|自由|必要|限り)/i

const isRuleLine = (line: string, inSection: boolean) =>
  inSection ? RULE_TOPIC.test(line) || RULE_MODAL.test(line) : STRONG_TOPIC.test(line) && RULE_MODAL.test(line)

const clean = (line: string) =>
  line
    .replace(/^[\s・*\-–—•>#]+/, "")
    .replace(/\s+/g, " ")
    .trim()

/**
 * 説明欄（テキストにしたもの）から、作者の利用ルールの行を取り出す。無ければ空配列
 */
export const extractLicenseRules = (text: string | null | undefined): string[] => {
  const lines = (text ?? "").split("\n")
  const picked: string[] = []
  const add = (raw: string) => {
    const line = clean(raw)
    // 「merge」だけ・「✅」だけのような短い断片は意味がわからないので出さない
    if (line.length < (/[\u3040-\u30ff\u4e00-\u9faf]/.test(line) ? 6 : 12)) return
    const value = line.length > MAX_LINE ? `${line.slice(0, MAX_LINE).trimEnd()}…` : line
    if (!picked.includes(value)) picked.push(value)
  }
  for (let i = 0; i < lines.length && picked.length < MAX_RULES; i++) {
    if (HEADING.test(lines[i])) {
      // 見出しのあと、別の見出しか空行が 2 つ続くまで（最大 8 行）
      let blank = 0
      for (let j = i + 1, n = 0; j < lines.length && n < 8 && picked.length < MAX_RULES; j++) {
        const line = lines[j]
        if (line.trim() === "") {
          if (++blank >= 2) break
          continue
        }
        if (OTHER_HEADING.test(line) || HEADING.test(line)) break
        blank = 0
        if (isRuleLine(line, true)) {
          add(line)
          n++
        }
      }
      continue
    }
    if (lines[i].length <= 400 && isRuleLine(lines[i], false)) add(lines[i])
  }
  return picked.slice(0, MAX_RULES)
}

const TRANSLATE_MODELS = ["gemini-3.1-flash-lite"]

/**
 * ルールの行を日本語にする（同じ順番・同じ行数）。失敗したら null（原文だけを出す）
 */
export const translateLicenseRules = async (
  apiKey: string | null | undefined,
  lines: string[],
  fetchImpl: typeof fetch = (input, init) => fetchWithTimeout(input, init, 45_000),
): Promise<string[] | null> => {
  if (!apiKey || lines.length === 0) return null
  // すでに日本語の行はそのまま
  if (lines.every((line) => /[぀-ヿ一-龯]/.test(line))) return lines
  const prompt = `次の行は、画像生成 AI のモデルの作者が書いた利用のルールです。各行を自然な日本語に訳してください。意味を足したり省いたりしないでください（「if」「unless」などの条件も必ず訳す）。同じ順番・同じ行数の JSON の文字列の配列だけを返してください。\n\n${JSON.stringify(lines)}`
  for (const model of TRANSLATE_MODELS) {
    try {
      const response = await fetchImpl(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0,
              maxOutputTokens: 2048,
              responseMimeType: "application/json",
              responseSchema: { type: "ARRAY", items: { type: "STRING" } },
            },
          }),
        },
      )
      if (!response.ok) continue
      const json = (await response.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] }
      const text = json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? ""
      const parsed = JSON.parse(text)
      if (Array.isArray(parsed) && parsed.length === lines.length && parsed.every((v) => typeof v === "string")) {
        return parsed.map((v: string) => v.trim().slice(0, MAX_LINE * 2))
      }
    } catch {
      // 次のモデル
    }
  }
  return null
}
