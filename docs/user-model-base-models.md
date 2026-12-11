# みんなのモデルのベースモデル（系統）の分類

Civitai の「Base Model」と同じように、LoRA・チェックポイントを系統（SD1.5・SDXL・Illustrious・Z-Image・Anima …）で分けて、
合わない LoRA を一覧から隠したり、アップロードで取り違えを止めたりする。系統の決め方は 1 か所にある。

## どこで決めるか

| 何を決めるか | どこ |
| --- | --- |
| 系統の一覧・登録できる種類・生成できるか・Civitai の名前との対応・ファイルの中身での判定 | API `src/lib/user-models/base-models.ts`（`BASE_MODEL_FAMILIES`） |
| 値の一覧（型） | API `src/lib/user-models/common.ts`（`USER_MODEL_BASE_MODELS`） |
| 「その他」のまま残ったものの分類し直し | API `src/lib/user-models/reclassify.ts`、`POST /internal/user-models/base-models/reclassify` |
| 画面の選択肢・LoRA が効く組み合わせ・種類ごとの候補 | front `app/lib/user-models/types.ts`・`constants.ts`・`lora-compat.ts`（`BASE_MODEL_COMPAT`） |
| アップロード前の自動判定（ブラウザ） | front `app/lib/user-models/upload-engine.ts`（`isAnimaKeys` など。API の判定と同じ形に保つ） |
| 生成で LoRA とモデルを組み合わせられるか | system `application/commands/generation/utils/resolve-generation-user-models.ts` |

`USER_MODEL_BASE_MODELS` に値を足すと、API の `BASE_MODEL_FAMILIES` と front の `BASE_MODEL_COMPAT` に項目が無い間は型エラーになる。

## 新しい系統（例: Flux）を足す手順

1. **実物のファイルで確かめる。** Civitai から LoRA・チェックポイントを 1 本ずつ取り、safetensors のヘッダー（先頭 8 バイトの長さ + JSON）で
   メタデータ（`modelspec.architecture`・`ss_base_model_version`）とキー名を見る。推測で書かない。他の系統（SDXL・Wan・Flux・Z-Image）と
   取り違えないキーを選ぶ。
2. API `common.ts` の `USER_MODEL_BASE_MODELS` に値を足す。
3. API `base-models.ts` の `BASE_MODEL_FAMILIES` に項目を足す。
   - `kinds`: 登録できる種類（LoRA だけ・チェックポイントだけ・両方）
   - `generation`: 今の生成サーバーで生成できるか。まだなら `false`（登録・一覧表示だけ。取り込みで注意が出る）
   - `civitai`: Civitai の `baseModel` の名前（正規表現）。Civitai 取り込みで自動でこの系統になる
   - `detect`: ファイルの中身での判定（`LORA` / `CHECKPOINT` ごと）。決め手がある系統だけ。登録が「その他」でも中身から直る
   - `strictDetect`: 取り違えると生成で使えない系統だけ `true`（判定に当たらないファイルは登録を断る）。迷ったら付けない
4. API `test/user-model-base-models.test.mts` に、実物から抜き出したキーで判定・Civitai の名前・他系統と取り違えないことのテストを足す。
5. front `types.ts` の `UserModelBaseModel`、`constants.ts` の `USER_MODEL_BASE_MODELS`（選択肢）、`lora-compat.ts` の
   `BASE_MODEL_COMPAT`（`lora`・`checkpoint`・`kinds`）と `LoraFamily`・`loraFamilyLabel` に足す。`upload-engine.ts` に
   同じ形の判定を足す（`__tests__/anima-upload.test.ts` が見本）。新しい `msg` を足したら `bun run i18n:extract` で全言語の訳に入れる
   （固有名詞は訳さず同じ文字）。
6. system `lib/aipictors-api-user-models.ts` の型に足し、`isUserLoraCompatibleWithSd` に合う組み合わせを書く。
7. 出す順番は front → system → API。API が新しい値を返し始める前に、画面とシステムが知っている状態にする
   （front は知らない値が来ても「その他」として扱い落ちないが、古い画面では合わない LoRA が隠れない）。
8. 既存の「その他」を直す: `POST /internal/user-models/base-models/reclassify?dryRun=1` で変わるものを確かめ、`dryRun` を外して実行する。
   出典の名前（`source_base_model`）と R2 のファイルのヘッダーで判定する。登録した人が選んだ系統（「その他」以外）は触らない。

## 「その他」について

- 判定できない系統は `OTHER`。元の名前は `source_base_model` に残るので、系統を足したあとの分類し直しで拾える。
- front の LoRA 一覧は、系統が分かっていて今のモデルに合わない LoRA だけを隠す。`OTHER` は相性が分からないので隠さない。
  隠したいなら、系統を足して分類し直すのが先。
- アップロード・取り込みでは、登録が `OTHER` でもファイルの中身から系統が分かれば自動で直る（`adoptDetectedBaseModel`）。

## 実物で確かめた判定（Anima）

- LoRA（kohya 形式）: `ss_base_model_version=anima`、`modelspec.architecture=anima-preview/lora`、キー `lora_unet_blocks_N_self_attn_q_proj`・
  `lora_unet_blocks_N_cross_attn_k_proj`・`lora_unet_blocks_N_mlp_layer1`、テキストエンコーダー（Qwen3）は `lora_te_layers_N_…`
- チェックポイント: メタデータなし、キー `net.blocks.N.self_attn.q_proj.weight`・`net.blocks.N.mlp.layer1.weight`・`net.llm_adapter.*`
- Z-Image の LoRA（`layers_N_attention_to_k`）・Wan の LoRA（`blocks.N.self_attn.q`）・SD3/Flux（`transformer_blocks`）とは分かれる
- Anima は非商用ライセンスのため、サイトでは生成できない（`generation: false`）。登録と分類だけ行う
