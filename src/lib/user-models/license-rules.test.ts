// @ts-nocheck
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { extractLicenseRules, translateLicenseRules } from "./license-rules"

// Civitai の Nova Anime XL の説明欄（テキストにしたもの、一部）
const nova = `Nova Anime XL is Nova Anime: Anime/2.5D/3D checkpoint model for SDXL
PixAI - IL v19.0
PixAI - IL v18.0
Rules
You cannot use the generated images for commercial use if it's not edited (or just turning it to black and white)
You can share images without any restriction if you don't monetize it
Advertising this model to outside is always welcome
Recommend Settings
Sampler: Euler a
Steps: 20~30`

describe("extractLicenseRules", () => {
  it("Rules の段を取り、次の見出しで止める", () => {
    assert.deepEqual(extractLicenseRules(nova), [
      "You cannot use the generated images for commercial use if it's not edited (or just turning it to black and white)",
      "You can share images without any restriction if you don't monetize it",
      "Advertising this model to outside is always welcome",
    ])
  })

  it("見出しが無くても商用・再配布に触れた行は取る", () => {
    const text = "Great model!\nDo not re-upload this model to other sites.\n商用利用は禁止です。\nSteps: 30"
    assert.deepEqual(extractLicenseRules(text), ["Do not re-upload this model to other sites.", "商用利用は禁止です。"])
  })

  it("ルールが無ければ空", () => {
    assert.deepEqual(extractLicenseRules("Anime model\nSteps: 30\nCFG 5"), [])
    assert.deepEqual(extractLicenseRules(null), [])
  })
})

describe("translateLicenseRules", () => {
  it("鍵が無ければ null（原文だけ出す）", async () => {
    assert.equal(await translateLicenseRules(null, ["No commercial use"]), null)
  })

  it("行数が合わない返事は使わない", async () => {
    const fake = (async () =>
      new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '["a"]' }] } }] }))) as typeof fetch
    assert.equal(await translateLicenseRules("k", ["x", "y"], fake), null)
  })

  it("同じ行数なら訳を返す", async () => {
    const fake = (async () =>
      new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: '["商用利用は禁止","共有は自由"]' }] } }] }),
      )) as typeof fetch
    assert.deepEqual(await translateLicenseRules("k", ["No commercial use", "Sharing is free"], fake), ["商用利用は禁止", "共有は自由"])
  })
})

describe("extractLicenseRules（ルールでない行は拾わない）", () => {
  it("マージの紹介文・使い方・短い断片は拾わない", () => {
    const text = [
      "I just wanted to upload my merge to train loras with it.",
      "This is the merge model for my personal taste.",
      "Easy to use. No trigger prompts are necessary.",
      "merge",
      "Please obtain permission before selling generated images, merging model release, and more.",
    ].join("\n")
    assert.deepEqual(extractLicenseRules(text), [
      "Please obtain permission before selling generated images, merging model release, and more.",
    ])
  })
})

describe("extractLicenseRules（段の外は商用・再配布などの話題だけ）", () => {
  it("共有のお願い・マージの紹介は段の外では拾わない", () => {
    const text = [
      "Please share your creations",
      "If you generate something you like, feel free to share it.",
      "That's it. Nothing special done, just a merge. I tried merging v12 with v13 without luck.",
      "Do NOT repost on other sites, I'll post them myself.",
    ].join("\n")
    assert.deepEqual(extractLicenseRules(text), ["Do NOT repost on other sites, I'll post them myself."])
  })
})
