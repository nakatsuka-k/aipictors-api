import { runLoyaltyJob } from "./lib/loyalty-tenure"
import { purgeOldGenerationQueues, runGenerationRetention } from "./lib/generation-retention"
// @ts-nocheck -- 本番バンドル (aipictors-api 2026-06-20) から復元。型は順次付け直す
import { app } from "./app"
import { fillRecommendedSettings } from "./lib/user-model-recommendations";
import { jstDateKey, runDailyCoinJob } from "./lib/daily-coins"
import { sendCancelReminders, sendLoyaltyMilestoneEmail } from "./lib/retention"
import { sendPaymentFailedNotices } from "./lib/payment-failed-notice"
import { sendNewSubscriberNudges } from "./lib/new-subscriber-nudge"
import { getDb, getGenlogDb, getNow } from "./lib/db"
import { grantReferralActionRewards } from "./lib/referrals"
import { runDailyPostBonusJob } from "./lib/daily-post-bonus"
import { runCampaignJob } from "./lib/limited-events"
import { collectAnalyticsDay, collectAnalyticsUsersMonth, jstDayBefore } from "./lib/analytics"
import { rollupYesterdayEvents } from "./lib/event-log"
import { runDiscordSyncBatch, sendCoinExpiryDms } from "./lib/discord"
import { getStripeCustomerEmail } from "./routes/subscriptions"
import { runWeeklyPickup } from "./lib/user-model-pickups"
import { processPendingCopyrightClaims } from "./lib/copyright-claims";
import { copyrightDeps } from "./routes/copyright";
import { checkPendingUserModelRatings } from "./lib/user-model-rating-check"
import { checkPendingLoraTrainingJobs } from "./lib/lora-training"
import { taggerClassify } from "./routes/lora-training"
import { processVideoQueue } from "./lib/video-generation"
import { runGrokVideoJobs } from "./lib/grok-video"
import { pickupDepsFromEnv } from "./routes/user-model-pickups"
import { runUserEventDigest } from "./lib/user-event-digest"
import { runCreatorPayoutJob } from "./lib/creator-payouts"
import { runRequestJob } from "./lib/coin-requests/service"
import { runOpenRequestJob } from "./lib/open-requests/service"
import { runRankingPush, runWeeklyDigestPush } from "./lib/app-push"
// 毎日 00:00 JST（15:00 UTC）に日次コインの失効・付与。00:30 JST に再実行して取りこぼしを拾う（何度実行しても同じ結果）
const scheduled = async (controller: ScheduledController, env: any, ctx: ExecutionContext) => {
  ctx.waitUntil(
    (async () => {
      const db = await getDb(env);
      // 1 分ごと: 動画生成（画像の確認 → 外部 API への送信、生成中の確認と mp4 の保存）。xAI はふつう 30〜60 秒で終わるので、
      // 1 回の cron の中で 15 秒おきに 4 回回す。何もなければ GENLOG を数回読むだけ
      if (controller?.cron === "* * * * *") {
        const genlog = await getGenlogDb(env);
        for (let round = 0; round < 4; round++) {
          if (round > 0) await new Promise((resolve) => setTimeout(resolve, 15_000));
          const deps = { db, genlog, env, now: getNow(), classify: taggerClassify(env) };
          const queue = await processVideoQueue(deps).catch((error) => {
            console.log(JSON.stringify({ event: "video.queue_failed", message: String(error?.message ?? error) }));
            return null;
          });
          const grok = await runGrokVideoJobs(deps).catch((error) => {
            console.log(JSON.stringify({ event: "video_grok.cron_failed", message: String(error?.message ?? error) }));
            return null;
          });
          if ((grok && (grok.dispatched > 0 || Object.keys(grok.synced ?? {}).length > 0)) || (queue && queue.check?.checked > 0)) {
            console.log(JSON.stringify({ event: "video.cron", round, grok, queue }));
          }
        }
        return;
      }
      // 5 分ごと: おすすめ設定のないチェックポイントに自動で入れる
      if (controller?.cron === "*/5 * * * *") {
        // アプリの通知: 12:00 JST に朝のランキングに入った人へ（1 日 1 通）、日曜 19:00 JST に 1 週間の反応のまとめ（週 1 通）。
        // 送ったことは push_sends に残すので、同じ時間帯の 5 分ごとの回が重なっても 2 通目は送らない
        const jstNow = new Date((getNow() + 9 * 3600) * 1000);
        if (jstNow.getUTCHours() === 12 && jstNow.getUTCMinutes() < 10) {
          const ranking = await runRankingPush({ env, db, core: env.SYSTEM_CORE ?? null, now: getNow() }).catch((error) => {
            console.log(JSON.stringify({ event: "app_push.ranking_failed", message: String(error?.message ?? error) }));
            return null;
          });
          if (ranking && (ranking.sent ?? 0) > 0) console.log(JSON.stringify({ event: "app_push.ranking_done", ...ranking }));
        }
        if (jstNow.getUTCDay() === 0 && jstNow.getUTCHours() === 19 && jstNow.getUTCMinutes() < 10) {
          const digest = await runWeeklyDigestPush({ env, db, core: env.SYSTEM_CORE ?? null, activity: env.SYSTEM_ACTIVITY ?? null, now: getNow() }).catch((error) => {
            console.log(JSON.stringify({ event: "app_push.digest_failed", message: String(error?.message ?? error) }));
            return null;
          });
          if (digest && (digest.sent ?? 0) > 0) console.log(JSON.stringify({ event: "app_push.digest_done", ...digest }));
        }
        const retention = await runGenerationRetention(env).catch((error) => {
          console.log(JSON.stringify({ event: "generation.retention.failed", message: String(error?.message ?? error) }));
          return null;
        });
        if (retention && retention.expired > 0) {
          console.log(JSON.stringify({ event: "generation.retention.done", ...retention }));
        }
        // 終わった生成の依頼の記録を 45 日で消す（D1 の保存量を減らす。履歴は image_generation_results に残る）
        const queuePurge = await purgeOldGenerationQueues(env).catch((error) => {
          console.log(JSON.stringify({ event: "generation.queue_purge.failed", message: String(error?.message ?? error) }));
          return null;
        });
        if (queuePurge && queuePurge.purged > 0) {
          console.log(JSON.stringify({ event: "generation.queue_purge.done", ...queuePurge }));
        }
        // 有料リクエストの期限（承諾待ちの期限切れ・納期超過の自動キャンセル・自動確定・期限が近い知らせ）
        const requestJob = await runRequestJob({ db, env, core: env.SYSTEM_CORE ?? null, activity: env.SYSTEM_ACTIVITY ?? null, now: getNow() }).catch((error) => {
          console.log(JSON.stringify({ event: "coin_requests.job_failed", message: String(error?.message ?? error) }));
          return null;
        });
        if (requestJob && Object.values(requestJob).some((n) => n > 0)) {
          console.log(JSON.stringify({ event: "coin_requests.job_done", ...requestJob }));
        }
        // 募集リクエストの締切（いいね最多の自動採用・提案なしの全額返却・締切が近い知らせ）
        const openRequestJob = await runOpenRequestJob({ db, env, core: env.SYSTEM_CORE ?? null, activity: env.SYSTEM_ACTIVITY ?? null, now: getNow() }).catch((error) => {
          console.log(JSON.stringify({ event: "open_requests.job_failed", message: String(error?.message ?? error) }));
          return null;
        });
        if (openRequestJob && Object.values(openRequestJob).some((n) => n > 0)) {
          console.log(JSON.stringify({ event: "open_requests.job_done", ...openRequestJob }));
        }
        // Discord 連携の反映（準備が済むまでは何もしない）
        if (env.DISCORD_BOT_TOKEN) {
          const discordResult = await runDiscordSyncBatch(env, db, 25).catch((error) => {
            console.log(JSON.stringify({ event: "discord.sync.batch_failed", message: String(error?.message ?? error) }));
            return null;
          });
          if (discordResult && discordResult.synced + discordResult.failed > 0) {
            console.log(JSON.stringify({ event: "discord.sync.done", ...discordResult }));
          }
        }
        // 紹介特典: 紹介された人のはじめての生成・投稿を確かめて、紹介した人にコインを付ける（確かめる紹介がなければ 1 文読むだけ）
        const referral = await grantReferralActionRewards({
          db,
          genlog: env.GENLOG ? await getGenlogDb(env) : null,
          core: env.SYSTEM_CORE ?? null,
          env,
        }).catch((error) => {
          console.log(JSON.stringify({ event: "referral.action_rewards.failed", message: String(error?.message ?? error) }));
          return null;
        });
        if (referral && referral.granted > 0) console.log(JSON.stringify({ event: "referral.action_rewards.done", ...referral }));
        // 毎日の投稿ボーナス: 投稿から 1 時間たった公開の作品に、その日はじめての分のフリーコインを付ける（見る投稿がなければ 1 文読むだけ）
        const postBonus = await runDailyPostBonusJob({ db, core: env.SYSTEM_CORE ?? null, env }).catch((error) => {
          console.log(JSON.stringify({ event: "daily_post_bonus.job_failed", message: String(error?.message ?? error) }));
          return null;
        });
        if (postBonus && (postBonus.granted > 0 || postBonus.skipped > 0)) console.log(JSON.stringify({ event: "daily_post_bonus.job_done", ...postBonus }));
        // 期間限定の企画の参加賞: 企画のタグを付けて 1 時間たった公開の作品に、1 人 1 回フリーコイン（期間外は何も読まない）
        const campaign = await runCampaignJob({ db, core: env.SYSTEM_CORE ?? null }).catch((error) => {
          console.log(JSON.stringify({ event: "campaign.job_failed", message: String(error?.message ?? error) }));
          return null;
        });
        if (campaign && (campaign.granted > 0 || campaign.skipped > 0)) console.log(JSON.stringify({ event: "campaign.job_done", ...campaign }));
        // LoRA の学習の依頼の画像の確認（image-tagger。確認待ちがなければ 1 文読むだけ）
        const loraCheck = await checkPendingLoraTrainingJobs({ db, now: getNow(), classify: taggerClassify(env), activity: env.SYSTEM_ACTIVITY ?? null }).catch((error) => {
          console.log(JSON.stringify({ event: "lora_training.check_failed", message: String(error?.message ?? error) }));
          return null;
        });
        if (loraCheck && loraCheck.checked > 0) console.log(JSON.stringify({ event: "lora_training.check_done", ...loraCheck }));
        // 今週のピックアップモデル（週が変わって最初の回で選ぶ。決まっていれば読むだけ。モデルが使えなくなっていたら選び直す）
        const pickup = await runWeeklyPickup(await pickupDepsFromEnv(env)).catch((error) => {
          console.log(JSON.stringify({ event: "user_models.pickup.failed", message: String(error?.message ?? error) }));
          return null;
        });
        if (pickup && pickup.action !== "kept" && pickup.action !== "waiting") console.log(JSON.stringify({ event: "user_models.pickup.done", ...pickup }));
        // 著作権の申請の自動確認（Civitai の作者のページの受付番号。見る申請がなければ 1 文読むだけ）
        const copyright = await copyrightDeps(env).then((deps) => processPendingCopyrightClaims(deps, 5)).catch((error) => {
          console.log(JSON.stringify({ event: "copyright.job_failed", message: String(error?.message ?? error) }));
          return null;
        });
        if (copyright && copyright.checked > 0) console.log(JSON.stringify({ event: "copyright.job_done", ...copyright }));
        // みんなのモデルの年齢区分の自動の判定（Civitai の区分・サムネイルと作例の画像。見るモデルがなければ 1 文読むだけ）
        const ratingCheck = await checkPendingUserModelRatings({
          db,
          now: getNow(),
          classify: taggerClassify(env),
          activity: env.SYSTEM_ACTIVITY ?? null,
          source: { fetch: (input, init) => fetch(input, init), civitaiToken: env.CIVITAI_API_TOKEN ?? null },
        }).catch((error) => {
          console.log(JSON.stringify({ event: "user_models.rating_check.failed", message: String(error?.message ?? error) }));
          return null;
        });
        if (ratingCheck && ratingCheck.checked > 0) console.log(JSON.stringify({ event: "user_models.rating_check.done", ...ratingCheck }));
        const result = await fillRecommendedSettings({
          db,
          fetch: (input, init) => fetch(input, init),
          limit: 5,
          now: Math.floor(Date.now() / 1000),
        }).catch((error) => {
          console.log(JSON.stringify({ event: "user_models.recommend.failed", message: String(error?.message ?? error) }));
          return null;
        });
        if (result && result.checked > 0) {
          console.log(JSON.stringify({ event: "user_models.recommend.done", ...result }));
        }
        return;
      }
      // 10:00 JST: 解約予約中であと 2〜3 日で終わる人へのお知らせ
      if (controller?.cron === "0 1 * * *") {
        // ユーザー主催のお題の主催者へ前日の参加数（お題ごとに 1 日 1 件）
        if (env.SYSTEM_CORE && env.SYSTEM_ACTIVITY) {
          const digest = await runUserEventDigest({ core: env.SYSTEM_CORE, activity: env.SYSTEM_ACTIVITY }, getNow()).catch((error) => {
            console.log(JSON.stringify({ event: "user_events.digest.failed", message: String(error?.message ?? error) }));
            return null;
          });
          if (digest) console.log(JSON.stringify({ event: "user_events.digest.done", ...digest }));
        }
        // 先に支払いの失敗のお知らせ（解約のリマインドが途中で失敗しても届くように、それぞれ失敗を受け止める）
        const failedNotices = await sendPaymentFailedNotices(env, db).catch((error) => {
          console.log(JSON.stringify({ event: "payment_failed_notice.batch_failed", message: String(error?.message ?? error) }));
          return null;
        });
        if (failedNotices) console.log(JSON.stringify({ event: "payment_failed_notice.done", ...failedNotices }));
        // 入ったばかりで、最初の日のあと生成していない会員への使い方のお知らせ
        const nudges = await sendNewSubscriberNudges(env, db).catch((error) => {
          console.log(JSON.stringify({ event: "new_subscriber_nudge.batch_failed", message: String(error?.message ?? error) }));
          return null;
        });
        if (nudges) console.log(JSON.stringify({ event: "new_subscriber_nudge.done", ...nudges }));
        // クリエイター報酬: 10 日は前月分を締める。毎日、承認済みの振込を送る（失敗のやり直しを含む）
        const payouts = await runCreatorPayoutJob(env, db).catch((error) => {
          console.log(JSON.stringify({ event: "creator_payouts.job_failed", message: String(error?.message ?? error) }));
          return null;
        });
        if (payouts) console.log(JSON.stringify({ event: "creator_payouts.job_done", ...payouts }));
        const result = await sendCancelReminders(env, db, getStripeCustomerEmail).catch((error) => {
          console.log(JSON.stringify({ event: "retention.cancel_reminders.failed", message: String(error?.message ?? error) }));
          return null;
        });
        if (result) console.log(JSON.stringify({ event: "retention.cancel_reminders.done", ...result }));
        if (env.DISCORD_BOT_TOKEN) {
          const expiryResult = await sendCoinExpiryDms(env, db).catch((error) => {
            console.log(JSON.stringify({ event: "discord.expiry_dm.batch_failed", message: String(error?.message ?? error) }));
            return null;
          });
          if (expiryResult) console.log(JSON.stringify({ event: "discord.expiry_dm.done", ...expiryResult }));
        }
        return;
      }
      // 継続特典の日数を先に数える（同じ日の 00:30 の回では足さない）。そのあとの毎日のコインに上乗せが効く
      const loyalty = await runLoyaltyJob({
        db,
        core: env.SYSTEM_CORE ?? null,
        now: getNow(),
        today: jstDateKey(getNow()),
        notify: (input) => sendLoyaltyMilestoneEmail(env, db, getStripeCustomerEmail, input),
      }).catch((error) => {
        console.log(JSON.stringify({ event: "loyalty.job_failed", message: String(error?.message ?? error) }));
        return null;
      });
      if (loyalty) console.log(JSON.stringify({ event: "loyalty.job_done", ...loyalty }));
      const result = await runDailyCoinJob(db, getNow());
      console.log(JSON.stringify({ event: "coins.daily_job.done", ...result }));
      // 00:30 JST: 前日の分析用の数字を保存する（00:00 の回は日付が変わった直後なので 00:30 だけ）
      if (controller?.cron === "30 15 * * *") {
        const day = jstDayBefore(getNow(), 1);
        const analytics = await collectAnalyticsDay(env, db, day).catch((error) => {
          console.log(JSON.stringify({ event: "analytics.daily.failed", day, message: String(error?.message ?? error) }));
          return null;
        });
        if (analytics) console.log(JSON.stringify({ event: "analytics.daily.done", day, errors: analytics.metrics.errors }));
        // 操作の記録（フロントの /api/ev → Analytics Engine）の前日分をまとめて D1 と R2 に残す
        const events = await rollupYesterdayEvents(env, db, getNow()).catch((error) => {
          console.log(JSON.stringify({ event: "event_log.rollup.failed", day, message: String(error?.message ?? error) }));
          return null;
        });
        if (events) console.log(JSON.stringify({ event: "event_log.rollup.done", ...events }));
        // 利用者の月別の数字（その日が入る月を数え直す）
        await collectAnalyticsUsersMonth(env, db, day.slice(0, 7)).catch((error) => {
          console.log(JSON.stringify({ event: "analytics.users_monthly.failed", day, message: String(error?.message ?? error) }));
        });
      }
    })()
  );
};

export default { fetch: app.fetch, scheduled }

// URL からのモデル取り込み（wrangler.toml の [[workflows]]）
export { UserModelImportWorkflow } from "./workflows/user-model-import"
