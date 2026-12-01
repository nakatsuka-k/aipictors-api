# aipictors-api

Hono + Cloudflare Workers + Neon Postgres の内部 API。この文書は 2026-11-04 に確認した内容。

## 本番の元

- 2026-11-04 時点で本番は Worker version `1615ae18`（11/03 03:31:49 JST）。元は `feat/gemini-daily-limit` の 663b890（同 03:31:40 JST）で、時刻とメモから対応づけた。
- `origin/main` は 663b890 の祖先で、24 コミット遅れている。
- `.github/workflows/deploy.yml` は main への push で `wrangler deploy` する。main に入れると本番に出る。ここ最近の本番は main ではなくブランチから deploy されている。
- 今の版は `npx wrangler deployments list` で見る。

## テスト

```sh
npm run check           # tsc（src の多くは @ts-nocheck なので、これだけでは足りない）
npm run check:names     # @ts-nocheck を無視して import 漏れを調べる
npm test                # test/*.mts をすべて実行。埋め込みの Postgres を使い、本番にはつながらない
npm run compare:logic   # 663b890 とトップレベルの文ごとに比較
```

- `test/fixtures/api-golden.json` と `routes.json` は 663b890 の応答とルート一覧。応答を意図して変えたときだけ `UPDATE_GOLDEN=1 npx tsx test/api-golden.pg-test.mts` で作り直す。
- `test/fixtures/image-generation-schema.sql` は本番のテーブル定義（データなし）。

## デプロイ

```sh
npx wrangler deploy --dry-run --outdir /tmp/aipictors-api-dry-run   # バンドルの確認（デプロイしない）
npx wrangler deploy
```

- `schemaStatements`（`src/lib/db.ts`）を変えると `SCHEMA_VERSION` が変わり、次のリクエストで DDL がすべて流れる。インデックスの追加は先に本番で別途作ってから入れる。
- カスタムドメインは wrangler.toml ではなく Dashboard で設定している（wrangler.toml のコメントより）。

## 戻し方

```sh
npx wrangler deployments list        # 戻し先の version を確認
npx wrangler rollback <version-id>
```

DDL は戻らない。

## 構成

- `src/index.ts`: Worker の入口と cron。`src/app.ts`: ルートの組み立て。`src/routes/`: ルート。`src/lib/`: 処理。
- `lib/coins.ts`、`lib/coin-support.ts`、`lib/user-models.ts` は同名のディレクトリへの再 export。中身はディレクトリ側を直す。
- `/internal/subscriptions/current/:userId` は契約者の取得のたびに呼ばれる。`customer.subscription.updated` を受けていないのでポータルでの解約予約と取り消しは Stripe に聞く必要があるが、解約予定の契約だけ同期（1 分に 1 回）、他は裏で確認（10 分に 1 回）にしている。
- Neon は 1 文ごとに HTTP の往復になる。互いに依存しない読み取りは `Promise.all` で同時に投げる。

## 無料お試しと紹介特典（2026-11-12）

- ライトの 7 日間無料お試し: `src/lib/subscription-trial.ts`、表 `subscription_trials`。日数は wrangler の var `LITE_TRIAL_DAYS`（空にすると止まる）。決済画面は `/stripe/checkout/subscription` に `trial: true`、対象の判定は `/stripe/checkout/trial/:userId`。
  - お試しの開始は `invoice.payment_succeeded`（¥0・`billing_reason=subscription_create`・metadata `trial=1`）で受け、ここでカードの fingerprint を見て重複ならその契約をすぐ解約する（`subscriptions` に行を作らない）。
  - お試し中の `subscriptions.status` は `trialing`。プランの判定は status を見ていない（`canceled` / `cancellation_requested` だけ特別扱い）ので、ふつうの会員と同じに扱われる。
  - 終了 3 日前のメールは `customer.subscription.trial_will_end`（Stripe の webhook `we_1Nmro1…` で受信済みのイベント）。
- 紹介特典: `src/lib/referrals.ts`、表 `referral_codes`・`referrals`・`referral_rejections`。入口は `/internal/referrals/{summary,attach,stats}`。
  - 紹介された人のはじめての生成・投稿は 5 分ごとの cron で確かめる（GENLOG の `generated_queues` / `image_generation_results`、core の `works`）。はじめての支払いは `invoice.payment_succeeded`（¥1 以上）と自動更新なしのパスの反映で付ける。
  - 登録時刻と同じ IP の利用は aipictors-system の core（バインド `SYSTEM_CORE` の `wp_users`・`ip_bindings`）から読む。
  - 数字（300 / 300 / 2,000、7 日、月 20 人）を変えるときは、フロントの `app/lib/referral/referral-rewards.ts` も直す。
- 紹介特典を止める: wrangler の var `REFERRAL_ENABLED` を `""` か `"0"` にしてデプロイ（新しいひも付けと付与が止まる。画面は `/internal/referrals/status` を見て「受け付けていません」と出す）。
- Stripe の画面の言語: 決済・カード変更の入口は body の `locale`（"en" / "ja"）を受け取り、"en" のときだけ Stripe に `locale=en` を渡す。契約の metadata `locale` に残し、お試しの終了前・解約のリマインドのメールの言語に使う（無ければ日英併記）。
- `node_modules` を別の worktree へのシンボリックリンクにするときは、コミットに入っていないことを確かめる（一度入ってしまい、pull した側の node_modules が消えた）。

## クリエイター報酬（推しの換金、2026-11-16）

- 設計・レートの根拠・法務: `~/Documents/aipictors-coin-payout-2026-11-16/design.md`。コードは `src/lib/creator-payouts/`、入口は `/internal/creator-payouts/*`、Connect の webhook は `/webhooks/stripe/connect`。
- 参加者が全年齢の作品で受け取った「有料・おまけ以外」のプレミアムコインは、コインでなく `creator_earnings`（円建て、0.5 円/枚）に記録する（`transferSupportCoins` の batch の中）。有料の割合は `coin_lots.paid_ratio_ppm`。
- 保留 7 日。締めは毎月 10 日・25 日 10:00 JST の cron（`runCreatorPayoutJob`、その日の 0:00 までに保留が明けた分、period = "YYYY-MM-DD"、月の上限 10 万円は 2 回の合計、本人確認から 30 日以内は 1 回 3 万円まで）、送金は毎日。設定は wrangler の `CREATOR_PAYOUT_*`（design.md の 7 章）。
- テスト: `npx tsx test/creator-payouts.d1-test.mts`。D1 では数値の引数が REAL になるので、割り算の前に `CAST(... AS INTEGER)` する。

## AI モデルの費用（必ず守る）

- LLM・画像 AI を呼ぶコード・スクリプト・一時的な作業では、用が足りるいちばん安いモデルを使う。既定値もいちばん安いものにする（Gemini は `gemini-3.1-flash-lite`、Claude は Haiku、Grok は `grok-4.20-0309-non-reasoning`、OpenAI は mini / nano）。
- Pro・Opus・Sonnet・Ultra・reasoning 系、`*-pro-latest` のような「最新の上位モデル」のエイリアスを既定にしない・勝手に選ばない。必要なときは、使う前に見込み額を出してオーナーの了承を取る。
- 全言語の訳し直し・全作品の判定のような量の多い一括処理は、先に 20 件ほどで単価を測り、合計の見込みが 1,000 円を超えるならオーナーに聞いてから走らせる。
- 理由: 2026-11-30、画面の全文翻訳を `gemini-pro-latest` で走らせて 1 日で約 2 万円かかった（Flash-Lite なら数百円）。
