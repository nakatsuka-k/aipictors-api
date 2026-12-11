// 一覧の take / skip の丸め（NaN・負・大きすぎる値）
import assert from "node:assert/strict"
const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const { clampTake, clampSkip } = await import(`${API}/lib/image-generation.ts`)

assert.equal(clampTake(20), 20)
assert.equal(clampTake(100), 100)
assert.equal(clampTake(5000), 100)
assert.equal(clampTake(-3), 0)
assert.equal(clampTake(Number.NaN), 100)
assert.equal(clampTake(undefined), 100)
assert.equal(clampTake(7.9), 7)
assert.equal(clampSkip(0), 0)
assert.equal(clampSkip(250), 250)
assert.equal(clampSkip(1e9), 10000)
assert.equal(clampSkip(-5), 0)
assert.equal(clampSkip(Number.NaN), 0)
assert.equal(clampSkip("abc"), 0)
console.log("take-skip-clamp ok")
