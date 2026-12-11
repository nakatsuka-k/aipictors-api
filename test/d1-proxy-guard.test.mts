// d1-proxy の入口の検査: WHERE のない UPDATE/DELETE は断る、LIMIT のない SELECT には付ける、応答の行数を切る
import assert from "node:assert/strict"
const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const { guardSql, MAX_ROWS } = await import(`${API}/routes/d1-proxy.ts`)

assert.equal(guardSql("UPDATE generated_queues SET status = 'x'"), null)
assert.equal(guardSql("DELETE FROM generated_queues"), null)
assert.equal(guardSql("delete from t where 1"), "delete from t where 1")
assert.equal(guardSql("UPDATE t SET note = 'where' "), null, "文字列の中の where は数えない")
assert.equal(guardSql("UPDATE t SET a = 1 WHERE id = ?1 RETURNING *"), "UPDATE t SET a = 1 WHERE id = ?1 RETURNING *")
assert.equal(guardSql("SELECT * FROM t"), `SELECT * FROM t LIMIT ${MAX_ROWS}`)
assert.equal(guardSql("SELECT * FROM t;"), `SELECT * FROM t LIMIT ${MAX_ROWS}`)
assert.equal(guardSql("SELECT * FROM t LIMIT 5"), "SELECT * FROM t LIMIT 5")
assert.equal(guardSql("SELECT * FROM t WHERE id = 'limit'"), `SELECT * FROM t WHERE id = 'limit' LIMIT ${MAX_ROWS}`)
assert.equal(guardSql("WITH x AS (SELECT 1) SELECT * FROM x"), `WITH x AS (SELECT 1) SELECT * FROM x LIMIT ${MAX_ROWS}`)
assert.equal(guardSql("WITH x AS (SELECT id FROM t) DELETE FROM u"), null)
assert.equal(guardSql("INSERT INTO t(a) VALUES (1) RETURNING id"), "INSERT INTO t(a) VALUES (1) RETURNING id")
assert.equal(guardSql("SELECT 1; DELETE FROM t WHERE 1"), null, "複数の文は断る")
console.log("d1-proxy-guard ok")
