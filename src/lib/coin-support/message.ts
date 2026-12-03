// 推しに添えるひとことメッセージ: 文字数・検査・保存
// 検査は作品コメントと同じ考え方（aipictors-system の lib/moderation/comment-rules.ts と同じ語）。
// コメントは AI の確認を後回しに送れるが、メッセージは相手に直接届くので、リンク・宣伝・強い言葉・連絡先のどれかが入っていたら送らない。
// ブロックされている人は送れない（コメントと同じ。相手がブロックしたことは伝えない）
// @ts-nocheck

/** メッセージの文字数の上限（コードポイント） */
export const SUPPORT_MESSAGE_MAX_LENGTH = 200

export const SUPPORT_MESSAGE_BLOCKED_MESSAGE = "このユーザーにはメッセージを送れません。"
export const SUPPORT_MESSAGE_REJECTED_MESSAGE = "メッセージに送れない言葉（リンク・宣伝・強い言葉・連絡先など）が含まれています。"
export const SUPPORT_MESSAGE_TOO_LONG_MESSAGE = `メッセージは ${SUPPORT_MESSAGE_MAX_LENGTH} 文字までです。`

const URL_PATTERN =
  /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|jp|xyz|io|me|ly|gg|cc|top|shop|site|info|biz|link|club|online|app|vip)\b)/i
const INVITE_PATTERN =
  /(discord\.gg|discord\.com\/invite|line\.me|lin\.ee|t\.me\/|telegram\.me|bit\.ly|tinyurl|onl\.bz|lit\.link|linktr\.ee)/i
const PROMO_PATTERN =
  /(稼げ|稼ぐ|副業|儲か|日給|月収|高収入|投資|仮想通貨|暗号資産|ﾌﾟﾚｾﾞﾝﾄ|プレゼント企画|無料プレゼント|ライン追加|LINE追加|友だち追加|友達追加|招待コード|紹介コード|クーポンコード|出会い|副収入|在宅ワーク|フォロバ100|相互希望|相互フォロー|フォロワー購入|いいね購入|宣伝させて|見に来て|チャンネル登録|casino|カジノ|ギャンブル)/i
const ABUSE_PATTERN =
  /(死ね|しね[!！。\s]|しね$|氏ね|タヒね|ﾀﾋね|殺す|ころす|殺され|消えろ|きえろ|失せろ|ゴミ|ごみ|カス|クズ|くず|キモ|きも[いっ]|ブス|下手くそ|へたくそ|ヘタクソ|ガイジ|池沼|障害者|知恵遅れ|チョン|支那|土人|盗作|パクリ|ぱくり|無断転載|通報し|晒す|晒し|特定し|住所|本名|垢消し|引退しろ|やめちまえ|二度と|つまらん|センスない|才能ない|AI絵師(は|が|なんて)|AI絵(は|なんて)|絵師気取り|泥棒)/i
const PERSONAL_INFO_PATTERN = /(\b0\d{1,4}[-\s]?\d{1,4}[-\s]?\d{4}\b|[\w.+-]+@[\w-]+\.[\w.]+)/
const FLOOD_PATTERN = /(.)\1{29,}/u

/** 前後の空白と制御文字を除く。空なら null */
export const normalizeSupportMessage = (raw) => {
  if (typeof raw !== "string") return null
  const text = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/\r\n?/g, "\n").trim()
  return text.length === 0 ? null : text
}

export const isSupportMessageTooLong = (text) => Array.from(text).length > SUPPORT_MESSAGE_MAX_LENGTH

/** 送れない言葉が入っているか */
export const hasRejectedSupportMessageWord = (text) => {
  const normalized = text.normalize("NFKC")
  return (
    URL_PATTERN.test(normalized) ||
    INVITE_PATTERN.test(normalized) ||
    PROMO_PATTERN.test(normalized) ||
    ABUSE_PATTERN.test(normalized) ||
    PERSONAL_INFO_PATTERN.test(normalized) ||
    FLOOD_PATTERN.test(normalized)
  )
}

/** 受け取る人が送る人をブロックしているか（取り消したブロックは数えない）。読めないときは送らせない */
export const isBlockedByRecipient = async (core, senderUserId, recipientUserId) => {
  if (!core || !/^\d+$/.test(String(senderUserId)) || !/^\d+$/.test(String(recipientUserId))) return false
  try {
    const row = await core
      .prepare(`SELECT 1 AS hit FROM blocked_users WHERE is_canceled = 0 AND user_id = ?1 AND blocked_user_id = ?2 LIMIT 1`)
      .bind(Number(recipientUserId), Number(senderUserId))
      .first()
    return Boolean(row)
  } catch {
    return true
  }
}

/** コメントの投稿の停止（ガイドライン違反が続いた人）を受けているか。読めないときは止めない（コメントと同じ） */
export const hasActiveCommentRestriction = async (core, userId) => {
  if (!core || !/^\d+$/.test(String(userId))) return false
  try {
    const row = await core
      .prepare(
        `SELECT 1 AS hit FROM moderation_restrictions WHERE user_id = ?1 AND kind = 'COMMENT' AND lifted_at IS NULL AND (ends_at IS NULL OR ends_at > datetime('now')) LIMIT 1`,
      )
      .bind(Number(userId))
      .first()
    return Boolean(row)
  } catch {
    return false
  }
}

/**
 * 推しの前の検査。通れば { ok: true, message }（メッセージなしなら message は null）、断るなら { ok: false, code, status, error }
 */
export const checkSupportMessage = async ({ core, senderUserId, recipientUserId, message }) => {
  const text = normalizeSupportMessage(message)
  if (text === null) return { ok: true, message: null }
  if (isSupportMessageTooLong(text)) return { ok: false, status: 400, code: "SUPPORT_MESSAGE_TOO_LONG", error: SUPPORT_MESSAGE_TOO_LONG_MESSAGE }
  if (await isBlockedByRecipient(core, senderUserId, recipientUserId)) {
    return { ok: false, status: 403, code: "SUPPORT_MESSAGE_BLOCKED", error: SUPPORT_MESSAGE_BLOCKED_MESSAGE }
  }
  if (await hasActiveCommentRestriction(core, senderUserId)) {
    return { ok: false, status: 403, code: "SUPPORT_MESSAGE_RESTRICTED", error: SUPPORT_MESSAGE_BLOCKED_MESSAGE }
  }
  if (hasRejectedSupportMessageWord(text)) {
    return { ok: false, status: 400, code: "SUPPORT_MESSAGE_REJECTED", error: SUPPORT_MESSAGE_REJECTED_MESSAGE }
  }
  return { ok: true, message: text }
}

/** 通った推しにメッセージを結びつける（同じ source の送り直しでは呼ばない）。失敗しても推しは止めない */
export const saveSupportMessage = async ({ db, senderUserId, recipientUserId, source, message, now }) => {
  if (!message || !source) return false
  try {
    const transfer = await db.queryOne(
      `SELECT id FROM coin_support_transfers WHERE sender_user_id = $1 AND recipient_user_id = $2 AND source = $3 ORDER BY id DESC LIMIT 1`,
      [String(senderUserId), String(recipientUserId), source],
    )
    if (!transfer) return false
    await db.execute(
      `INSERT OR REPLACE INTO coin_support_messages(transfer_id, sender_user_id, recipient_user_id, message, created_at) VALUES ($1, $2, $3, $4, $5)`,
      [transfer.id, String(senderUserId), String(recipientUserId), message, now],
    )
    return true
  } catch (error) {
    console.error(JSON.stringify({ event: "coin_support.message_save_failed", message: String(error?.message ?? error) }))
    return false
  }
}
