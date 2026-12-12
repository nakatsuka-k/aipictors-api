// @ts-nocheck
// 商品のファイル（購入者だけが受け取れる）。非公開の R2 aipictors-market（バインド MARKET_FILES）に置く
import { MARKET_FILES_MAX, MARKET_FILE_MAX_BYTES, MARKET_FILE_TYPES, MARKET_PRODUCT_MAX_BYTES } from "./config"
import { getProductRow, hasPurchased } from "./service"

const safeName = (name) =>
  String(name ?? "file")
    .normalize("NFKC")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .slice(-120) || "file"

const randomId = () => [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("")

export const toFile = (row) => ({
  id: String(row.id),
  name: row.name,
  contentType: row.content_type,
  bytes: Number(row.bytes),
  sort: Number(row.sort),
})

export const listFiles = (db, productId) =>
  db.query(`SELECT * FROM market_product_files WHERE product_id = $1 ORDER BY sort, id`, [Number(productId)]).then((rows) => rows.map(toFile))

/** ファイルを受け取れるか: 出品者本人・買った人・運営 */
export const canAccessFiles = async ({ db, product, userId, isStaff }) => {
  if (!product || !userId) return false
  if (isStaff || String(product.user_id) === String(userId)) return true
  return hasPurchased(db, userId, product.id)
}

const refreshProductFiles = (db, productId, now) =>
  db.execute(
    `UPDATE market_products
        SET file_count = (SELECT COUNT(*) FROM market_product_files WHERE product_id = $1),
            file_bytes = (SELECT COALESCE(SUM(bytes), 0) FROM market_product_files WHERE product_id = $1),
            updated_at = $2
      WHERE id = $1`,
    [Number(productId), now],
  )

/** 本人がファイルを足す（body をそのまま R2 へ） */
export const uploadFile = async ({ db, env, now, userId, productId, name, contentType, bytes, body }) => {
  if (!env.MARKET_FILES) return { ok: false, code: "STORAGE_UNAVAILABLE" }
  const product = await getProductRow(db, productId)
  if (!product || String(product.user_id) !== String(userId) || ["DELETED", "BANNED"].includes(product.status)) return { ok: false, code: "NOT_FOUND" }
  const type = String(contentType ?? "").split(";")[0].trim().toLowerCase()
  if (!MARKET_FILE_TYPES.includes(type)) return { ok: false, code: "INVALID_FILE_TYPE" }
  const size = Number(bytes)
  if (!Number.isFinite(size) || size <= 0 || size > MARKET_FILE_MAX_BYTES) return { ok: false, code: "FILE_TOO_LARGE" }
  if (Number(product.file_count) >= MARKET_FILES_MAX) return { ok: false, code: "TOO_MANY_FILES" }
  if (Number(product.file_bytes) + size > MARKET_PRODUCT_MAX_BYTES) return { ok: false, code: "PRODUCT_TOO_LARGE" }
  const fileName = safeName(name)
  const key = `products/${Number(productId)}/${randomId()}`
  const object = await env.MARKET_FILES.put(key, body, {
    httpMetadata: { contentType: type },
    customMetadata: { productId: String(productId), userId: String(userId), name: fileName },
  })
  const stored = Number(object?.size ?? size)
  if (stored !== size) {
    await env.MARKET_FILES.delete(key)
    return { ok: false, code: "UPLOAD_INCOMPLETE" }
  }
  const sort = await db.queryOne(`SELECT COALESCE(MAX(sort), -1) + 1 AS next FROM market_product_files WHERE product_id = $1`, [Number(productId)])
  await db.execute(
    `INSERT INTO market_product_files(product_id, r2_key, name, content_type, bytes, sort, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [Number(productId), key, fileName, type, stored, Number(sort?.next ?? 0), now],
  )
  await refreshProductFiles(db, productId, now)
  return { ok: true, files: await listFiles(db, productId) }
}

/** 本人がファイルを外す。売れたあとの商品は、買った人が受け取れなくならないよう外させない */
export const deleteFile = async ({ db, env, now, userId, productId, fileId }) => {
  const product = await getProductRow(db, productId)
  if (!product || String(product.user_id) !== String(userId)) return { ok: false, code: "NOT_FOUND" }
  if (Number(product.sales_count) > 0) return { ok: false, code: "SOLD_FILES_LOCKED" }
  const row = await db.queryOne(`SELECT * FROM market_product_files WHERE id = $1 AND product_id = $2`, [Number(fileId), Number(productId)])
  if (!row) return { ok: false, code: "NOT_FOUND" }
  await db.execute(`DELETE FROM market_product_files WHERE id = $1`, [Number(fileId)])
  await env.MARKET_FILES?.delete(row.r2_key)
  await refreshProductFiles(db, productId, now)
  return { ok: true, files: await listFiles(db, productId) }
}

/** ファイルの中身（受け取れる人だけ）。Range にも応える */
export const readFile = async ({ db, env, userId, isStaff, fileId, range }) => {
  if (!env.MARKET_FILES || !/^\d+$/.test(String(fileId))) return null
  const row = await db.queryOne(`SELECT * FROM market_product_files WHERE id = $1`, [Number(fileId)])
  if (!row) return null
  const product = await getProductRow(db, row.product_id)
  if (!(await canAccessFiles({ db, product, userId, isStaff }))) return { forbidden: true }
  const object = await env.MARKET_FILES.get(row.r2_key, range ? { range } : undefined)
  if (!object) return null
  return { object, row }
}
