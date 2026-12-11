// みんなのモデルのお気に入り（モデルライブラリの星）。公式モデルは user_settings.favorite_generator_models にあるので別
import { UserModelError, isUserModelId } from "./common"
import type { Db } from "./common"
import { toUserModel } from "./serialize"
import type { UserModelRow } from "./serialize"

/** 1 人が登録できる数（星を押し続けて表が膨らまないように） */
export const MAX_USER_MODEL_FAVORITES = 500

const requireUserId = (userId: unknown) => {
  const id = typeof userId === "string" || typeof userId === "number" ? String(userId).trim() : ""
  if (!id) throw new UserModelError(403, "FORBIDDEN", "ログインが必要です")
  return id
}

/** お気に入りに入れたモデル（新しく入れた順）。使えなくなったもの（削除・無効・他人の非公開）は含めない */
export const listFavoriteUserModels = async (db: Db, userId: unknown) => {
  const uid = requireUserId(userId)
  const rows = await db.query<UserModelRow>(
    `SELECT m.* FROM user_model_favorites f
       JOIN user_models m ON m.id = f.model_id
      WHERE f.user_id = $1 AND m.status = 'READY' AND (m.is_private = 0 OR m.user_id = $1)
      ORDER BY f.created_at DESC, f.model_id DESC
      LIMIT $2`,
    [uid, MAX_USER_MODEL_FAVORITES],
  )
  const models = rows.map(toUserModel)
  return { ids: models.map((model) => model.id), models }
}

/** お気に入りに入れる / 外す。入れるのは見えるモデルだけ。外すのはいつでもできる */
export const setUserModelFavorite = async (db: Db, id: string, userId: unknown, favorite: unknown, now: number) => {
  const uid = requireUserId(userId)
  if (typeof favorite !== "boolean") {
    throw new UserModelError(400, "INVALID_INPUT", "favorite は true か false で指定してください")
  }
  if (!isUserModelId(id)) throw new UserModelError(404, "NOT_FOUND", "モデルが見つかりません")
  if (!favorite) {
    await db.execute("DELETE FROM user_model_favorites WHERE user_id = $1 AND model_id = $2", [uid, id])
    return { id, isFavorite: false }
  }
  const row = await db.queryOne<{ status: string; is_private: number | string | null; user_id: string }>(
    "SELECT status, is_private, user_id FROM user_models WHERE id = $1",
    [id],
  )
  if (!row || row.status !== "READY" || (Number(row.is_private ?? 0) === 1 && row.user_id !== uid)) {
    throw new UserModelError(404, "NOT_FOUND", "モデルが見つかりません")
  }
  const count = await db.queryOne<{ n: number | string }>(
    "SELECT COUNT(*) AS n FROM user_model_favorites WHERE user_id = $1 AND model_id <> $2",
    [uid, id],
  )
  if (Number(count?.n ?? 0) >= MAX_USER_MODEL_FAVORITES) {
    throw new UserModelError(409, "LIMIT_EXCEEDED", `お気に入りは ${MAX_USER_MODEL_FAVORITES} 件まで登録できます`)
  }
  await db.execute(
    "INSERT INTO user_model_favorites(user_id, model_id, created_at) VALUES ($1, $2, $3) ON CONFLICT (user_id, model_id) DO NOTHING",
    [uid, id, now],
  )
  return { id, isFavorite: true }
}
