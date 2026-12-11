// 通知の宛先の名前を読むとき、D1 の引数の上限（100）を超えないよう分けて読む
import assert from "node:assert/strict"
const API = process.env.API_SRC ?? new URL("../src", import.meta.url).pathname
const coin = await import(`${API}/lib/coin-requests/notify.ts`)
const open = await import(`${API}/lib/open-requests/notify.ts`)

const fakeCore = () => {
  const sizes: number[] = []
  return {
    sizes,
    prepare: () => ({
      bind: (...params: unknown[]) => {
        assert.ok(params.length <= 100, `引数が ${params.length} 個`)
        sizes.push(params.length)
        return { all: async () => ({ results: params.map((p) => ({ id: p, name: `u${p}` })) }) }
      },
    }),
  }
}
const ids = Array.from({ length: 250 }, (_, i) => String(i + 1))
for (const [name, fn] of [["coin", coin.userNames], ["open", open.userNames]] as const) {
  const core = fakeCore()
  const names = await fn(core, ids)
  assert.deepEqual(core.sizes, [100, 100, 50], name)
  assert.equal(names.size, 250)
  assert.equal(names.get("250"), "u250")
}
console.log("notify-chunk ok")
