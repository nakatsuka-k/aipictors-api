// @ts-nocheck -- 本番バンドル (aipictors-api 2026-06-20) から復元。型は順次付け直す
import { Hono as Hono2 } from "hono"
import { array, boolean, literal, nullable, number, object, optional, safeParse, string, union } from "valibot"
import { listAmazonExchangeRequestsByUser, listAmazonExchangeRequestsForAdmin } from "../lib/amazon-exchange"
import { decideSupportEarnings } from "../lib/creator-payouts/eligibility"
import { PREMIUM_SUPPORT_REJECTED_MESSAGE, SUPPORT_REJECTED_MESSAGE, SUPPORT_USER_ONLY_MESSAGE, getSupportRecipientSettings, getSupportRecipientStatus } from "../lib/coin-support/recipient"
import { workIdFromSupportSource } from "../lib/creator-payouts/config"
import { notifySupportReceived } from "../lib/coin-support/notify"
import { checkSupportMessage, saveSupportMessage } from "../lib/coin-support/message"
import { requireInternalAuth } from "../lib/auth"
import { getAchievementSupportCounts, getDailyReceivedSupports, getSupportAvailableWeekStartDates, getSupportPeriodRanking, getSupportSummary, getSupportTotals, getSupportWeeklyRanking, grantSupportCoinsAdmin, revertSupportTransferBySource, transferSupportCoins } from "../lib/coin-support"
import { getGeminiAllowance } from "../lib/gemini-allowance";
import { isImageGenerationCoinReason, isPremiumCoinGenerationDisabled } from "../lib/coins/generation-setting"
import { adminAdjustCoins, applyCoinDelta, consumeCoins, ensureInitialCoinGrant, getAdminCoinHistory, getCoinSummary, getConsumedCoinBreakdownBySource } from "../lib/coins"
import { runDailyCoinJob } from "../lib/daily-coins"
import { getLiteDayTrial, startLiteDayTrial } from "../lib/lite-day-trial"
import { getDb, getNow } from "../lib/db"
import { json } from "../lib/json"
export var planTypeSchema = union([
  literal("FREE"),
  literal("LITE"),
  literal("STANDARD"),
  literal("PREMIUM")
]);
export var ensureGrantSchema = object({
  userId: string(),
  planType: optional(planTypeSchema),
  includeLedger: optional(boolean()),
  includeExpiringLots: optional(boolean()),
  includeLedgerLimit: optional(number()),
  includeLedgerOffset: optional(number()),
  // 推す画面: 相手がプレミアムコインで推せるか・報酬に参加中かを supportTarget に足す（残高と同じ 1 回で返す）
  supportTargetUserId: optional(nullable(string()))
});
export var consumeSchema = object({
  userId: string(),
  amount: number(),
  reason: optional(nullable(string())),
  source: optional(nullable(string())),
  // true: プレミアムコインだけで払う（無料コインは使わない。スペシャルのアイコン枠など）
  premiumOnly: optional(boolean()),
  // true: フリーコインだけで払う。画像生成（reason が image-generation:）は本人の設定でも決まる
  freeOnly: optional(boolean())
});
export var consumeBreakdownSchema = object({
  userId: string(),
  source: string()
});
export var grantSchema = object({
  userId: string(),
  freeCoins: optional(number()),
  premiumCoins: optional(number()),
  reason: optional(nullable(string())),
  source: optional(nullable(string())),
  // 有効期限（UNIX 秒）。実績のコインなど、当日 24:00 より長く使えるようにするとき
  expiresAt: optional(nullable(number())),
  // 有料で買われたコイン（アプリ内課金）。STORE_PURCHASE と、おまけを除いた枚数（クリエイター報酬の対象を決める）
  sourceKind: optional(nullable(literal("STORE_PURCHASE"))),
  paidPremiumCoins: optional(nullable(number()))
});
export var bulkAdjustSchema = object({
  userIds: array(string()),
  freeDelta: optional(number()),
  premiumDelta: optional(number()),
  expiresAt: optional(nullable(number())),
  reason: optional(nullable(string())),
  source: optional(nullable(string()))
});
export var supportSchema = object({
  senderUserId: string(),
  recipientUserId: string(),
  coinType: union([literal("FREE"), literal("PREMIUM")]),
  amount: number(),
  isAnonymous: optional(boolean()),
  planType: optional(nullable(planTypeSchema)),
  reason: optional(nullable(string())),
  source: optional(nullable(string())),
  // どの作品への推しか（全年齢の作品だけがクリエイター報酬になる）。作品コメントの推しは source から読む
  workId: optional(nullable(union([string(), number()]))),
  // 推しに添えるひとことメッセージ（任意。200 文字まで、コメントと同じ検査・ブロックに従う）
  message: optional(nullable(string()))
});
export var revertSupportSchema = object({
  senderUserId: string(),
  recipientUserId: string(),
  source: string()
});
export var coinsRoutes = new Hono2();
coinsRoutes.use("*", requireInternalAuth);
// 日次コインの定期ジョブ（通常は 00:00 JST の cron で実行。失敗時の再実行・確認用）
coinsRoutes.post("/daily-job/run", async (c) => {
  const db = await getDb(c.env);
  const result = await runDailyCoinJob(db, getNow());
  return json({ error: null, data: result });
});
coinsRoutes.get("/daily-job/runs", async (c) => {
  const db = await getDb(c.env);
  const rows = await db.query(
    `SELECT job_key AS "jobKey", started_at AS "startedAt", finished_at AS "finishedAt", result
       FROM coin_job_runs ORDER BY job_key DESC LIMIT 14`
  );
  return json({ error: null, data: rows });
});
coinsRoutes.get("/admin-history", async (c) => {
  const db = await getDb(c.env);
  const userId = c.req.query("userId")?.trim() || null;
  const fromRaw = c.req.query("from");
  const toRaw = c.req.query("to");
  const offsetRaw = c.req.query("offset");
  const limitRaw = c.req.query("limit");
  const from = fromRaw ? Number.parseInt(fromRaw, 10) : null;
  const to = toRaw ? Number.parseInt(toRaw, 10) : null;
  const offset = offsetRaw ? Number.parseInt(offsetRaw, 10) : 0;
  const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 100;
  if (fromRaw && !Number.isFinite(from) || toRaw && !Number.isFinite(to)) {
    return json({ error: "Invalid range" }, 400);
  }
  if (!Number.isFinite(offset) || offset < 0 || !Number.isFinite(limit) || limit <= 0) {
    return json({ error: "Invalid paging" }, 400);
  }
  const result = await getAdminCoinHistory({
    db,
    userId,
    from,
    to,
    offset,
    limit
  });
  return json({ error: null, data: result });
});
coinsRoutes.get("/gemini-allowance/:userId", async (c) => {
  const db = await getDb(c.env);
  const allowance = await getGeminiAllowance({ db, userId: c.req.param("userId") });
  return json({ error: null, data: allowance });
});
// カード登録なしの「ライト1日体験」（lib/lite-day-trial.ts）。/:userId より前に置く
coinsRoutes.get("/lite-day-trial/:userId", async (c) => {
  const db = await getDb(c.env);
  return json({ error: null, data: await getLiteDayTrial(db, c.env, c.req.param("userId"), getNow()) });
});
export var liteDayTrialStartSchema = object({
  userId: string(),
  source: optional(nullable(string()))
});
coinsRoutes.post("/lite-day-trial/start", async (c) => {
  const parsed = safeParse(liteDayTrialStartSchema, await c.req.json());
  if (!parsed.success) {
    return json({ error: "Invalid body" }, 400);
  }
  const db = await getDb(c.env);
  const result = await startLiteDayTrial({
    db,
    env: c.env,
    userId: parsed.output.userId,
    source: parsed.output.source ?? null,
    now: getNow()
  });
  if (result.error !== null) {
    return json({ error: result.error, data: { trial: result.trial } }, 409);
  }
  return json({ error: null, data: { trial: result.trial, summary: result.summary } });
});
coinsRoutes.get("/:userId", async (c) => {
  const db = await getDb(c.env);
  const includeLedger = c.req.query("includeLedger") === "1";
  const includeExpiringLots = c.req.query("includeExpiringLots") === "1";
  const includeLedgerLimitRaw = c.req.query("includeLedgerLimit");
  const includeLedgerOffsetRaw = c.req.query("includeLedgerOffset");
  const includeLedgerLimit = includeLedgerLimitRaw ? Number.parseInt(includeLedgerLimitRaw, 10) : void 0;
  const includeLedgerOffset = includeLedgerOffsetRaw ? Number.parseInt(includeLedgerOffsetRaw, 10) : void 0;
  if (includeLedgerLimitRaw && !Number.isFinite(includeLedgerLimit) || includeLedgerOffsetRaw && !Number.isFinite(includeLedgerOffset)) {
    return json({ error: "Invalid ledger paging" }, 400);
  }
  const summary = await getCoinSummary(db, c.req.param("userId"), {
    includeLedger,
    includeExpiringLots,
    includeLedgerLimit,
    includeLedgerOffset
  });
  return json({ error: null, data: summary });
});
coinsRoutes.post("/ensure-initial-grant", async (c) => {
  const parsed = safeParse(ensureGrantSchema, await c.req.json());
  if (!parsed.success) {
    return json({ error: "Invalid body" }, 400);
  }
  const db = await getDb(c.env);
  const summary = await ensureInitialCoinGrant({
    db,
    userId: parsed.output.userId,
    planType: parsed.output.planType,
    includeLedger: parsed.output.includeLedger,
    includeExpiringLots: parsed.output.includeExpiringLots,
    includeLedgerLimit: parsed.output.includeLedgerLimit,
    includeLedgerOffset: parsed.output.includeLedgerOffset
  });
  const supportTargetUserId = parsed.output.supportTargetUserId;
  if (supportTargetUserId && supportTargetUserId !== parsed.output.userId) {
    const supportTarget = await getSupportRecipientStatus({ db, core: c.env.SYSTEM_CORE ?? null, env: c.env, recipientUserId: supportTargetUserId });
    return json({ error: null, data: { ...summary, supportTarget } });
  }
  return json({ error: null, data: summary });
});
coinsRoutes.post("/consume", async (c) => {
  const parsed = safeParse(consumeSchema, await c.req.json());
  if (!parsed.success) {
    return json({ error: "Invalid body" }, 400);
  }
  const db = await getDb(c.env);
  // 「画像生成にプレミアムコインを使わない」設定の人の生成はフリーコインだけで払う（推し・アイコン枠などには効かない）
  const freeOnly = parsed.output.freeOnly === true ||
    isImageGenerationCoinReason(parsed.output.reason) && await isPremiumCoinGenerationDisabled(c.env.SYSTEM_CORE ?? null, parsed.output.userId);
  const result = await consumeCoins({
    db,
    userId: parsed.output.userId,
    amount: parsed.output.amount,
    reason: parsed.output.reason ?? null,
    source: parsed.output.source ?? null,
    premiumOnly: parsed.output.premiumOnly ?? false,
    freeOnly
  });
  if (!result.ok) {
    const error = result.code === "INSUFFICIENT_COINS" ? freeOnly ? "Insufficient free coins" : "Insufficient coins" : "Invalid amount";
    const status = result.code === "INSUFFICIENT_COINS" ? 409 : 400;
    return json({ error, ...freeOnly ? { freeOnly: true } : {} }, status);
  }
  return json({
    error: null,
    data: {
      freeSpent: result.freeSpent,
      premiumSpent: result.premiumSpent,
      ...result.summary
    }
  });
});
coinsRoutes.post("/consume-breakdown", async (c) => {
  const parsed = safeParse(consumeBreakdownSchema, await c.req.json());
  if (!parsed.success) {
    return json({ error: "Invalid body" }, 400);
  }
  const db = await getDb(c.env);
  const result = await getConsumedCoinBreakdownBySource({
    db,
    userId: parsed.output.userId,
    source: parsed.output.source
  });
  return json({ error: null, data: result });
});
coinsRoutes.post("/grant", async (c) => {
  const parsed = safeParse(grantSchema, await c.req.json());
  if (!parsed.success) {
    return json({ error: "Invalid body" }, 400);
  }
  const freeCoins = Math.floor(parsed.output.freeCoins ?? 0);
  const premiumCoins = Math.floor(parsed.output.premiumCoins ?? 0);
  if (freeCoins === 0 && premiumCoins === 0) {
    return json({ error: "No coins to grant" }, 400);
  }
  const db = await getDb(c.env);
  const summary = await applyCoinDelta({
    db,
    userId: parsed.output.userId,
    freeDelta: freeCoins,
    premiumDelta: premiumCoins,
    kind: "GRANT",
    reason: parsed.output.reason ?? null,
    source: parsed.output.source ?? null,
    expiresAt: parsed.output.expiresAt ?? void 0,
    sourceKind: parsed.output.sourceKind ?? null,
    paidPremiumCoins: parsed.output.paidPremiumCoins ?? null
  });
  return json({ error: null, data: summary });
});
coinsRoutes.post("/bulk-adjust", async (c) => {
  const parsed = safeParse(bulkAdjustSchema, await c.req.json());
  if (!parsed.success) {
    return json({ error: "Invalid body" }, 400);
  }
  const freeDelta = Math.floor(parsed.output.freeDelta ?? 0);
  const premiumDelta = Math.floor(parsed.output.premiumDelta ?? 0);
  if (freeDelta === 0 && premiumDelta === 0) {
    return json({ error: "No coins to adjust" }, 400);
  }
  const userIds = Array.from(new Set(parsed.output.userIds.map((userId) => userId.trim()).filter(Boolean)));
  if (userIds.length === 0) {
    return json({ error: "No target users" }, 400);
  }
  const db = await getDb(c.env);
  const results = [];
  for (const userId of userIds) {
    const result = await adminAdjustCoins({
      db,
      userId,
      freeDelta,
      premiumDelta,
      expiresAt: parsed.output.expiresAt ?? void 0,
      reason: parsed.output.reason ?? null,
      source: parsed.output.source ?? null
    });
    results.push({
      userId,
      freeGranted: result.freeGranted,
      premiumGranted: result.premiumGranted,
      freeReduced: result.freeReduced,
      premiumReduced: result.premiumReduced
    });
  }
  return json({
    error: null,
    data: {
      results,
      targetCount: userIds.length
    }
  });
});
coinsRoutes.post("/support", async (c) => {
  const parsed = safeParse(supportSchema, await c.req.json());
  if (!parsed.success) {
    return json({ error: "Invalid body" }, 400);
  }
  const db = await getDb(c.env);
  await ensureInitialCoinGrant({
    db,
    userId: parsed.output.senderUserId,
    planType: parsed.output.planType ?? "FREE"
  });
  const recipientSettings = await getSupportRecipientSettings(c.env.SYSTEM_CORE ?? null, parsed.output.recipientUserId);
  // 受け取る人が「推しを受け付けない」設定なら、コインの種類にかかわらず断る（既に受け取った分はそのまま）
  if (recipientSettings.rejectAll) {
    return json({ error: SUPPORT_REJECTED_MESSAGE, code: "SUPPORT_REJECTED" }, 403);
  }
  // 受け取る人が「プレミアムコインでの推しを受け取らない」設定なら断る（既に受け取った分はそのまま）
  if (parsed.output.coinType === "PREMIUM" && recipientSettings.rejectPremium) {
    return json({ error: PREMIUM_SUPPORT_REJECTED_MESSAGE, code: "PREMIUM_SUPPORT_REJECTED" }, 403);
  }
  // 推しはユーザーへの推し（プロフィール・作品ページの「作者を推す」・アプリのユーザーの推し）だけ。作品への推し（workId・コメントの source）は、フリー・プレミアムとも断る
  // （作品ごとの推しが交流の妨げに感じる人がいること・Stripe の審査の都合で廃止。すでに受け取った分はそのまま、集計はもともとユーザーごと）
  const supportWorkId = parsed.output.workId === null || parsed.output.workId === void 0 ? workIdFromSupportSource(parsed.output.source) : String(parsed.output.workId);
  if (supportWorkId !== null) {
    return json({ error: SUPPORT_USER_ONLY_MESSAGE, code: "SUPPORT_USER_ONLY" }, 403);
  }
  // クリエイター報酬にするか（参加者・全年齢の作品だけ。読み取りは参加者の 1 行と、参加者のときだけ作品 1 行）
  const decision = await decideSupportEarnings({
    db,
    core: c.env.SYSTEM_CORE ?? null,
    env: c.env,
    senderUserId: parsed.output.senderUserId,
    recipientUserId: parsed.output.recipientUserId,
    coinType: parsed.output.coinType,
    workId: parsed.output.workId === null || parsed.output.workId === void 0 ? null : String(parsed.output.workId),
    source: parsed.output.source ?? null
  });
  // ひとことメッセージの検査（コインを動かす前に断る。メッセージがなければ何もしない）
  const messageCheck = await checkSupportMessage({
    core: c.env.SYSTEM_CORE ?? null,
    senderUserId: parsed.output.senderUserId,
    recipientUserId: parsed.output.recipientUserId,
    message: parsed.output.message
  });
  if (!messageCheck.ok) {
    return json({ error: messageCheck.error, code: messageCheck.code }, messageCheck.status);
  }
  const result = await transferSupportCoins({
    db,
    senderUserId: parsed.output.senderUserId,
    recipientUserId: parsed.output.recipientUserId,
    coinType: parsed.output.coinType,
    amount: parsed.output.amount,
    isAnonymous: parsed.output.isAnonymous ?? false,
    reason: parsed.output.reason ?? null,
    source: parsed.output.source ?? null,
    earnings: decision.earnings,
    // 「推しでフリーコインを受け取らない」設定の人には、フリーコインの推しは pt だけ（コインは渡さない）
    ...(recipientSettings.rejectFreeReceive ? { freeReceiveDailyLimit: 0 } : {})
  });
  if (!result.ok) {
    const status = result.code === "INSUFFICIENT_COINS" ? 409 : 400;
    const error = result.code === "INVALID_AMOUNT" ? "Invalid amount" : result.code === "INVALID_RECIPIENT" ? "Cannot support yourself" : "Insufficient coins";
    return json({ error }, status);
  }
  // 同じ source の送り直しではメッセージを付け直さない（最初の 1 回だけ）
  const supportNow = getNow();
  if (!result.replayed) {
    await saveSupportMessage({
      db,
      senderUserId: parsed.output.senderUserId,
      recipientUserId: parsed.output.recipientUserId,
      source: parsed.output.source ?? null,
      message: messageCheck.message,
      now: supportNow
    });
  }
  // 受け取った人へのお知らせ（サイト内通知とプッシュ）。応答は待たせない。同じ source の送り直しでは出さない
  const notifying = result.replayed ? Promise.resolve(null) : notifySupportReceived({
    env: c.env,
    db,
    core: c.env.SYSTEM_CORE ?? null,
    activity: c.env.SYSTEM_ACTIVITY ?? null,
    senderUserId: parsed.output.senderUserId,
    recipientUserId: parsed.output.recipientUserId,
    coinType: parsed.output.coinType,
    amount: result.transferredAmount ?? parsed.output.amount,
    isAnonymous: parsed.output.isAnonymous ?? false,
    message: messageCheck.message,
    now: supportNow
  });
  try {
    c.executionCtx.waitUntil(notifying);
  } catch {
    await notifying;
  }
  return json({
    error: null,
    data: {
      transferredAmount: result.transferredAmount,
      senderPtAdded: result.senderPtAdded,
      recipientPtAdded: result.recipientPtAdded,
      weekStartDate: result.weekStartDate,
      // クリエイター報酬になった有料コインの枚数（受け取る人にはコインでなく報酬として記録）
      earnedCoins: result.earnedCoins ?? 0
    }
  });
});
coinsRoutes.post("/support/revert", async (c) => {
  const parsed = safeParse(revertSupportSchema, await c.req.json());
  if (!parsed.success) {
    return json({ error: "Invalid body" }, 400);
  }
  const db = await getDb(c.env);
  const result = await revertSupportTransferBySource({
    db,
    senderUserId: parsed.output.senderUserId,
    recipientUserId: parsed.output.recipientUserId,
    source: parsed.output.source
  });
  return json({
    error: null,
    data: result
  });
});
coinsRoutes.get("/support/rankings", async (c) => {
  const db = await getDb(c.env);
  const kindRaw = c.req.query("kind")?.trim() ?? "received";
  const weekStartDate = c.req.query("weekStartDate")?.trim() || void 0;
  const recipientUserId = c.req.query("recipientUserId")?.trim() || void 0;
  const offsetRaw = c.req.query("offset");
  const limitRaw = c.req.query("limit");
  const kind = kindRaw === "sent" ? "sent" : "received";
  const offset = offsetRaw ? Number.parseInt(offsetRaw, 10) : 0;
  const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
  if (!Number.isFinite(offset) || offset < 0 || !Number.isFinite(limit) || limit <= 0) {
    return json({ error: "Invalid paging" }, 400);
  }
  return withRankingCache(c, async () => ({
    error: null,
    data: await getSupportWeeklyRanking({
      db,
      kind,
      weekStartDate,
      offset,
      limit,
      recipientUserId
    })
  }));
});
coinsRoutes.get("/support/rankings-period", async (c) => {
  const db = await getDb(c.env);
  const kindRaw = c.req.query("kind")?.trim() ?? "received";
  const periodRaw = c.req.query("period")?.trim() ?? "daily";
  const periodKey = c.req.query("periodKey")?.trim() || void 0;
  const offsetRaw = c.req.query("offset");
  const limitRaw = c.req.query("limit");
  const kind = kindRaw === "sent" ? "sent" : "received";
  const period = periodRaw === "monthly" ? "monthly" : periodRaw === "weekly" ? "weekly" : "daily";
  const offset = offsetRaw ? Number.parseInt(offsetRaw, 10) : 0;
  const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
  if (!periodKey) {
    return json({ error: "periodKey is required" }, 400);
  }
  if (!Number.isFinite(offset) || offset < 0 || !Number.isFinite(limit) || limit <= 0) {
    return json({ error: "Invalid paging" }, 400);
  }
  const ranking = await getSupportPeriodRanking({
    db,
    kind,
    period,
    periodKey,
    offset,
    limit
  });
  return json({
    error: null,
    data: ranking
  });
});
coinsRoutes.get("/support/weeks", async (c) => {
  const db = await getDb(c.env);
  const limitRaw = c.req.query("limit");
  const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 8;
  if (!Number.isFinite(limit) || limit <= 0) {
    return json({ error: "Invalid paging" }, 400);
  }
  const weekStartDates = await getSupportAvailableWeekStartDates(db, limit);
  return json({
    error: null,
    data: { weekStartDates }
  });
});
coinsRoutes.get("/support/recent", async (c) => {
  const db = await getDb(c.env);
  const limitRaw = c.req.query("limit");
  const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 3;
  if (!Number.isFinite(limit) || limit <= 0) {
    return json({ error: "Invalid limit" }, 400);
  }
  const recentTransfers = await db.query(
    `SELECT sender_user_id,
            recipient_user_id,
            coin_type,
            coin_amount,
            pt_amount,
            is_anonymous,
            created_at
       FROM coin_support_transfers
      WHERE sender_user_id <> '1'
        AND recipient_user_id <> '1'
      ORDER BY created_at DESC, id DESC
      LIMIT $1`,
    [Math.min(limit, 100)]
  );
  const items = recentTransfers.map((transfer) => ({
    senderUser: {
      id: transfer.is_anonymous ? "__anonymous__" : transfer.sender_user_id,
      login: null,
      name: null,
      iconUrl: null
    },
    recipientUser: {
      id: transfer.recipient_user_id,
      login: null,
      name: null,
      iconUrl: null
    },
    coinType: transfer.coin_type,
    coinAmount: transfer.coin_amount,
    ptAmount: transfer.pt_amount,
    isAnonymous: transfer.is_anonymous,
    createdAt: transfer.created_at
  }));
  return json({ error: null, data: { items } });
});
coinsRoutes.get("/support/summary", async (c) => {
  const db = await getDb(c.env);
  const viewerUserId = c.req.header("x-viewer-user-id");
  const weekStartDate = c.req.query("weekStartDate")?.trim() || void 0;
  if (!viewerUserId) {
    return json({ error: "Not authenticated" }, 401);
  }
  const summary = await getSupportSummary({
    db,
    userId: viewerUserId,
    weekStartDate
  });
  return json({
    error: null,
    data: {
      weeklySentCoinAmount: summary.weeklySentCoinAmount,
      weeklyReceivedCoinAmount: summary.weeklyReceivedCoinAmount,
      cumulativeSentCoins: summary.cumulativeSentCoins,
      cumulativeReceivedCoins: summary.cumulativeReceivedCoins
    }
  });
});
coinsRoutes.get("/support/totals/:userId", async (c) => {
  const db = await getDb(c.env);
  const totals = await getSupportTotals({ db, userId: c.req.param("userId") });
  return json({ error: null, data: totals });
});
// 実績（支援を送る/もらう）に数える回数。aipictors-system の実績の判定が読む
coinsRoutes.get("/support/achievement-counts/:userId", async (c) => {
  const db = await getDb(c.env);
  const counts = await getAchievementSupportCounts({ db, userId: c.req.param("userId") });
  return json({ error: null, data: counts });
});
// ダッシュボードの推移グラフ用: 指定日（JST、YYYY-MM-DD）以降に受け取った推しの日別集計
coinsRoutes.get("/support/daily-received/:userId", async (c) => {
  const fromDay = c.req.query("fromDay")?.trim() ?? "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDay)) {
    return json({ error: "fromDay (YYYY-MM-DD) is required" }, 400);
  }
  const db = await getDb(c.env);
  const result = await getDailyReceivedSupports({
    db,
    userId: c.req.param("userId"),
    fromDay,
  });
  return json({ error: null, data: result });
});
coinsRoutes.get("/support/summary/:userId", async (c) => {
  const db = await getDb(c.env);
  const weekStartDate = c.req.query("weekStartDate")?.trim() || void 0;
  const summary = await getSupportSummary({
    db,
    userId: c.req.param("userId"),
    weekStartDate
  });
  return json({
    error: null,
    data: summary
  });
});
coinsRoutes.get("/amazon-exchange", async (c) => {
  const db = await getDb(c.env);
  const userId = c.req.query("userId")?.trim();
  if (!userId) {
    return json({ error: "userId is required" }, 400);
  }
  const result = await listAmazonExchangeRequestsByUser({ db, userId });
  return json({ error: null, data: result });
});
// Amazon ギフト券への交換は 2026-11-16 に廃止（クリエイター報酬 /internal/creator-payouts に置き換え）。申請は 0 件だった
coinsRoutes.post("/amazon-exchange", (c) => json({ error: "Amazon gift card exchange has ended. Use creator rewards instead." }, 410));
coinsRoutes.get("/amazon-exchange/admin", async (c) => {
  const db = await getDb(c.env);
  const statusRaw = c.req.query("status")?.trim();
  const status = statusRaw === "APPROVED" ? "APPROVED" : "PENDING";
  const offsetRaw = c.req.query("offset");
  const limitRaw = c.req.query("limit");
  const offset = offsetRaw ? Number.parseInt(offsetRaw, 10) : 0;
  const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 50;
  if (!Number.isFinite(offset) || offset < 0 || !Number.isFinite(limit) || limit <= 0) {
    return json({ error: "Invalid paging" }, 400);
  }
  const result = await listAmazonExchangeRequestsForAdmin({
    db,
    status,
    offset,
    limit
  });
  return json({ error: null, data: result });
});
coinsRoutes.post("/amazon-exchange/:requestId/approve", (c) => json({ error: "Amazon gift card exchange has ended." }, 410));
export var grantSupportSchema = object({
  recipientUserId: string(),
  coinType: union([literal("FREE"), literal("PREMIUM")]),
  amount: number(),
  reason: optional(nullable(string()))
});
coinsRoutes.post("/grant-support", async (c) => {
  const parsed = safeParse(grantSupportSchema, await c.req.json());
  if (!parsed.success) {
    return json({ error: "Invalid body" }, 400);
  }
  const amount = Math.floor(parsed.output.amount);
  if (amount <= 0) {
    return json({ error: "amount must be a positive integer" }, 400);
  }
  const db = await getDb(c.env);
  const result = await grantSupportCoinsAdmin({
    db,
    recipientUserId: parsed.output.recipientUserId,
    coinType: parsed.output.coinType,
    amount,
    reason: parsed.output.reason ?? "admin grant support coins"
  });
  return json({ error: null, data: result });
});
export var publicCoinsRoutes = new Hono2();
// 順位の集計は 1 回で今週の全件（数万行）を読むので、同じ条件は少しの間データセンターの中で使い回す
var RANKING_CACHE_SECONDS = 900;
// Service Binding 経由の呼び出しでは Cache API が効かないので、同じ isolate の中でも覚えておく
var RANKING_MEMORY_MAX = 200;
var rankingMemory = new Map();
var withRankingCache = async (c, build) => {
  // 特定の人を推した一覧（プロフィールの累計）は件数が少なく、推した直後に反映されないと困るので使い回さない
  if (c.req.query("recipientUserId")?.trim()) {
    return json(await build());
  }
  const cache = typeof caches === "undefined" ? null : caches.default;
  const key = new Request(`https://cache.internal/support-ranking${new URL(c.req.url).pathname}?${new URL(c.req.url).searchParams.toString()}`);
  const remembered = rankingMemory.get(key.url);
  if (remembered && remembered.expiresAt > Date.now()) {
    return json(remembered.body);
  }
  const remember = (body) => {
    if (rankingMemory.size >= RANKING_MEMORY_MAX) rankingMemory.clear();
    rankingMemory.set(key.url, { expiresAt: Date.now() + RANKING_CACHE_SECONDS * 1e3, body });
  };
  const hit = await cache?.match(key).catch(() => void 0);
  if (hit) {
    const body = await hit.json();
    remember(body);
    return json(body);
  }
  const body = await build();
  if (body?.error === null) remember(body);
  c.executionCtx.waitUntil(
    cache?.put(key, new Response(JSON.stringify(body), { headers: { "Cache-Control": `public, max-age=${RANKING_CACHE_SECONDS}`, "Content-Type": "application/json" } })).catch(() => void 0) ?? Promise.resolve()
  );
  return json(body);
};
publicCoinsRoutes.get("/support/rankings/public", async (c) => {
  const db = await getDb(c.env);
  const kindRaw = c.req.query("kind")?.trim() ?? "received";
  const weekStartDate = c.req.query("weekStartDate")?.trim() || void 0;
  const recipientUserId = c.req.query("recipientUserId")?.trim() || void 0;
  const limitRaw = c.req.query("limit");
  const kind = kindRaw === "sent" ? "sent" : "received";
  const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 5;
  if (!Number.isFinite(limit) || limit <= 0) {
    return json({ error: "Invalid limit" }, 400);
  }
  return withRankingCache(c, async () => ({
    error: null,
    data: await getSupportWeeklyRanking({
      db,
      kind,
      weekStartDate,
      offset: 0,
      limit: Math.min(limit, 100),
      recipientUserId
    })
  }));
});
