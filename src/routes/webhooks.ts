// @ts-nocheck -- 本番バンドル (aipictors-api 2026-06-20) から復元。型は順次付け直す
import { fetchWithTimeout } from "../lib/fetch-timeout"
import { Hono as Hono2 } from "hono"
import { getDb, getNow } from "../lib/db"
import { json } from "../lib/json"
import { applyPointDelta } from "../lib/points"
import { grantRenewalBonus } from "../lib/loyalty"
import { createPremiumCoinPurchase, refundPremiumCoinPurchase } from "../lib/premium-coins"
import { applyAccountUpdated, reverseEarningsForSenderRefund } from "../lib/creator-payouts"
import { getNumber, getString } from "../lib/record-fields"
import { verifyStripeSignature } from "../lib/stripe"
import { disableSubscriptionByStripeId, upsertSubscription } from "../lib/subscriptions"
import { cancelPausedSubscriptionsOnNewSubscription } from "../lib/subscription-pause"
import { applyPrepaidPassFromSession } from "../lib/prepaid-pass"
import { applyCheckoutSessionEvent } from "../lib/checkout-recovery"
import { grantReferralPaidReward } from "../lib/referrals"
import { markTrialConverted, markTrialEnded, startTrial } from "../lib/subscription-trial"
import { handleKreatorflowWebhook } from "../lib/kreatorflow-video"
import { getGenlogDb } from "../lib/db"
// 先に webhook_events に行を入れて取る（INSERT OR IGNORE）。取れた配信だけ処理する。
// 同じイベントが同時に・再送で届いても 2 回処理しない（SELECT してから処理して最後に INSERT する方式だとすり抜ける）
export var claimWebhookEvent = async (db, eventId, type) => {
  const result = await db.executeResult(
    "INSERT OR IGNORE INTO webhook_events(event_id, type, processed_at) VALUES ($1, $2, $3)",
    [eventId, type, getNow()]
  );
  return result.rowCount === 1;
};
// 処理が失敗したら取った行を消す。Stripe の再送で処理し直せるようにする
export var releaseWebhookEvent = async (db, eventId) => {
  try {
    await db.execute("DELETE FROM webhook_events WHERE event_id = $1", [eventId]);
  } catch (error) {
    console.error(JSON.stringify({ event: "webhook.release_failed", eventId, error: String(error?.message ?? error) }));
  }
};
export var getStringByKeys = (record, keys) => {
  for (const key of keys) {
    const value = getString(record, key);
    if (value) {
      return value;
    }
  }
  return null;
};
export var stripeProductIdToPassType = {
  prod_One9y8yOCumS2G: "LITE",
  prod_OaCLGmzAoDVJjY: "STANDARD",
  prod_OneEB60sXmxvu1: "PREMIUM"
};
export var stripePriceIdToPassType = {
  price_1O02qmGjkGNUZhU2amH1gS8U: "LITE",
  price_1O02dwGjkGNUZhU2hJZvfT3Y: "STANDARD",
  price_1O02vrGjkGNUZhU2Lx0X217T: "PREMIUM"
};
export var inferPassType = (props) => {
  if (props.stripePriceId && stripePriceIdToPassType[props.stripePriceId]) {
    return stripePriceIdToPassType[props.stripePriceId];
  }
  if (props.stripeProductId && stripeProductIdToPassType[props.stripeProductId]) {
    return stripeProductIdToPassType[props.stripeProductId];
  }
  return null;
};
export var getMetadataFromInvoice = (invoice) => {
  const direct = invoice.subscription_details;
  if (direct?.metadata) {
    return direct.metadata;
  }
  const parent = invoice.parent;
  const parentSubscription = parent?.subscription_details;
  if (parentSubscription?.metadata) {
    return parentSubscription.metadata;
  }
  const paymentIntent = invoice.payment_intent;
  if (paymentIntent?.metadata) {
    return paymentIntent.metadata;
  }
  return invoice.metadata ?? {};
};
export var fetchStripeSubscription = async (secretKey, subscriptionId) => {
  const response = await fetchWithTimeout(
    `https://api.stripe.com/v1/subscriptions/${subscriptionId}?expand[]=items.data.price`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${secretKey}`
      }
    }
  );
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Stripe subscription fetch failed (${response.status}): ${text}`);
  }
  return response.json();
};
export var webhookRoutes = new Hono2();
// 動画生成の外部 API（KreatorFlow）の完了通知。中身は信用せず、URL の署名を確かめてから相手の API に状態を聞きに行く
webhookRoutes.post("/kreatorflow/:nanoid", async (c) => {
  try {
    const result = await handleKreatorflowWebhook(
      { db: await getDb(c.env), genlog: await getGenlogDb(c.env), env: c.env, now: getNow() },
      c.req.param("nanoid"),
      c.req.query("t") ?? "",
    );
    if (!result.ok) return json({ error: "Unauthorized" }, result.status ?? 401);
    return json({ received: true, result: result.result ?? null });
  } catch (error) {
    console.error(JSON.stringify({ event: "video_kf.webhook_error", error: String(error?.stack ?? error) }));
    return json({ error: "Internal error" }, 500);
  }
});
webhookRoutes.post("/stripe/premium-coins", async (c) => {
  const db = await getDb(c.env);
  const webhookSecret = c.env.STRIPE_WEBHOOK_SECRET_PREMIUM_COINS ?? c.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    return json(
      { error: "STRIPE_WEBHOOK_SECRET_PREMIUM_COINS (or STRIPE_WEBHOOK_SECRET) is not configured" },
      500
    );
  }
  const signature = c.req.header("stripe-signature");
  if (!signature) {
    return json({ error: "Missing stripe-signature" }, 400);
  }
  const payload = await c.req.text();
  const verified = await verifyStripeSignature({
    payload,
    signatureHeader: signature,
    secret: webhookSecret
  });
  if (!verified) {
    return json({ error: "Invalid signature" }, 401);
  }
  const event = JSON.parse(payload);
  const dedupKey = `premium-coins:${event.id}`;
  if (!(await claimWebhookEvent(db, dedupKey, event.type))) {
    return json({ error: null, data: { deduplicated: true } });
  }
  try {
  const object2 = event.data.object;
  // コンビニ払いなど後から支払う方法では、checkout.session.completed の時点ではまだ払われていない（payment_status = unpaid）。
  // 支払われたとき（completed で paid、または後で届く async_payment_succeeded）だけコインやパスを付ける
  const isPaidCheckout =
    (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") &&
    getString(object2, "payment_status") === "paid";
  if (isPaidCheckout) {
    const metadata = object2.metadata ?? {};
    const kind = getString(metadata, "kind");
    // 自動更新なしのプラン（PayPay などの 1 回払い）。決済後の画面からも反映するが、画面を閉じた人のためにここでも反映する
    if (kind === "prepaid_pass") {
      const result = await applyPrepaidPassFromSession(db, object2, c.env);
      if (result.error) {
        console.error("[webhooks.premium-coins] prepaid pass not applied", { eventId: event.id, error: result.error });
      }
    }
    if (kind === "premium_coins") {
      const userId = getString(metadata, "user_id");
      const coins = Number.parseInt(getString(metadata, "coins") ?? "", 10);
      const bonusCoins = Number.parseInt(getString(metadata, "bonus_coins") ?? "", 10);
      const priceYen = Number.parseInt(getString(metadata, "price_yen") ?? "", 10);
      if (userId && Number.isFinite(coins) && Number.isFinite(bonusCoins) && Number.isFinite(priceYen)) {
        await createPremiumCoinPurchase({
          db,
          userId,
          stripeEventId: event.id,
          stripeSessionId: getString(object2, "id"),
          stripePaymentIntentId: getString(object2, "payment_intent"),
          stripeChargeId: null,
          coins,
          bonusCoins,
          priceYen
        });
      }
    }
  }
  // プランの決済画面の完了・期限切れ（「お手続きの続き」の判定。lib/checkout-recovery.ts）
  if (event.type === "checkout.session.completed" || event.type === "checkout.session.expired") {
    await applyCheckoutSessionEvent(db, event.type, object2);
  }
  if (event.type === "charge.refunded") {
    await refundPremiumCoinPurchase({
      db,
      stripeEventId: event.id,
      stripePaymentIntentId: getString(object2, "payment_intent"),
      stripeChargeId: getString(object2, "id")
    });
  }
  // 返金・チャージバック: その購入者が購入後に送った推しのクリエイター報酬を、買った有料コインの枚数まで取り消す
  if (event.type === "charge.refunded" || event.type === "charge.dispute.created") {
    const chargeId = event.type === "charge.refunded" ? getString(object2, "id") : getString(object2, "charge");
    const purchase = await db.queryOne(
      `SELECT user_id, coins, created_at AS purchased_at FROM premium_coin_purchases
        WHERE ($1 IS NOT NULL AND stripe_payment_intent_id = $1) OR ($2 IS NOT NULL AND stripe_charge_id = $2)
        ORDER BY created_at DESC LIMIT 1`,
      [getString(object2, "payment_intent"), chargeId]
    );
    if (purchase) {
      const reversed = await reverseEarningsForSenderRefund({
        db,
        senderUserId: String(purchase.user_id),
        since: Number(purchase.purchased_at),
        maxCoins: Number(purchase.coins),
        reason: event.type === "charge.refunded" ? "coin_refund" : "coin_dispute"
      });
      if (reversed.reversedCoins + reversed.clawbackCoins > 0) {
        console.log(JSON.stringify({ event: "creator_payouts.sender_refund", stripeEvent: event.id, ...reversed }));
      }
    }
  }
  } catch (error) {
    await releaseWebhookEvent(db, dedupKey);
    throw error;
  }
  return json({ error: null, data: true });
});
// Stripe Connect（クリエイター報酬の連結アカウント）の webhook。連結アカウントのイベントを受ける設定（connect=true）の宛先
webhookRoutes.post("/stripe/connect", async (c) => {
  const db = await getDb(c.env);
  const webhookSecret = c.env.STRIPE_WEBHOOK_SECRET_CONNECT;
  if (!webhookSecret) {
    return json({ error: "STRIPE_WEBHOOK_SECRET_CONNECT is not configured" }, 500);
  }
  const signature = c.req.header("stripe-signature");
  if (!signature) {
    return json({ error: "Missing stripe-signature" }, 400);
  }
  const payload = await c.req.text();
  const verified = await verifyStripeSignature({ payload, signatureHeader: signature, secret: webhookSecret });
  if (!verified) {
    return json({ error: "Invalid signature" }, 401);
  }
  const event = JSON.parse(payload);
  const dedupKey = `connect:${event.id}`;
  if (!(await claimWebhookEvent(db, dedupKey, event.type))) {
    return json({ error: null, data: { deduplicated: true } });
  }
  try {
  if (event.type === "account.updated") {
    await applyAccountUpdated({ db, account: event.data.object, livemode: event.livemode === true });
  }
  // 連結アカウントから銀行への入金の失敗（口座の誤りなど）は記録だけ（本人は Stripe のダッシュボードで直す）
  if (event.type === "payout.failed") {
    console.log(JSON.stringify({ event: "creator_payouts.bank_payout_failed", account: event.account, code: event.data?.object?.failure_code ?? null }));
  }
  } catch (error) {
    await releaseWebhookEvent(db, dedupKey);
    throw error;
  }
  return json({ error: null, data: true });
});
webhookRoutes.post("/stripe", async (c) => {
  const db = await getDb(c.env);
  if (!c.env.STRIPE_WEBHOOK_SECRET) {
    return json({ error: "STRIPE_WEBHOOK_SECRET is not configured" }, 500);
  }
  const signature = c.req.header("stripe-signature");
  if (!signature) {
    return json({ error: "Missing stripe-signature" }, 400);
  }
  const payload = await c.req.text();
  const verified = await verifyStripeSignature({
    payload,
    signatureHeader: signature,
    secret: c.env.STRIPE_WEBHOOK_SECRET
  });
  if (!verified) {
    return json({ error: "Invalid signature" }, 401);
  }
  const event = JSON.parse(payload);
  const dedupKey = `stripe:${event.id}`;
  if (!(await claimWebhookEvent(db, dedupKey, event.type))) {
    return json({ error: null, data: { deduplicated: true } });
  }
  try {
  const object2 = event.data.object;
  if (event.type === "checkout.session.completed") {
    const metadata = object2.metadata ?? {};
    const kind = getString(metadata, "kind");
    if (kind === "points") {
      const userId = getString(metadata, "user_id");
      const points = Number.parseInt(getString(metadata, "points") ?? "", 10);
      if (userId && Number.isFinite(points)) {
        await applyPointDelta({
          db,
          userId,
          delta: points,
          kind: "PURCHASE",
          reason: "Stripe checkout completed",
          stripeEventId: event.id,
          stripeSessionId: getString(object2, "id")
        });
      }
    }
  }
  if (event.type === "invoice.payment_succeeded") {
    let metadata = getMetadataFromInvoice(object2);
    const subscriptionId = getString(object2, "subscription");
    let userId = getStringByKeys(metadata, ["user_id", "user_index"]);
    let nanoid = getStringByKeys(metadata, ["subscription_nanoid", "pass_id", "subscription_id"]);
    let passType = getString(metadata, "pass_type");
    let subscriptionCurrentPeriodStart = null;
    let subscriptionCurrentPeriodEnd = null;
    let stripePriceId = null;
    let stripeProductId = null;
    let stripeSubscriptionItemId = null;
    if ((!userId || !nanoid || !passType) && subscriptionId && c.env.STRIPE_SECRET_KEY) {
      try {
        const stripeSubscription = await fetchStripeSubscription(
          c.env.STRIPE_SECRET_KEY,
          subscriptionId
        );
        const stripeMetadata = stripeSubscription.metadata ?? {};
        metadata = { ...stripeMetadata, ...metadata };
        userId = userId ?? getStringByKeys(stripeMetadata, ["user_id", "user_index"]);
        nanoid = nanoid ?? getStringByKeys(stripeMetadata, ["subscription_nanoid", "pass_id", "subscription_id"]);
        passType = passType ?? getString(stripeMetadata, "pass_type");
        subscriptionCurrentPeriodStart = getNumber(stripeSubscription, "current_period_start");
        subscriptionCurrentPeriodEnd = getNumber(stripeSubscription, "current_period_end");
        const items = stripeSubscription.items;
        const firstItem = Array.isArray(items?.data) ? items.data[0] : void 0;
        stripeSubscriptionItemId = getString(firstItem ?? {}, "id");
        const price = firstItem?.price ?? {};
        stripePriceId = getString(price, "id");
        stripeProductId = getString(price, "product");
        passType = passType ?? inferPassType({ stripePriceId, stripeProductId });
      } catch (error) {
        console.warn("Failed to fetch Stripe subscription for metadata fallback", {
          eventId: event.id,
          subscriptionId,
          message: error instanceof Error ? error.message : String(error)
        });
      }
    }
    const createdAt = getNumber(object2, "created") ?? Math.floor(Date.now() / 1e3);
    const lines = object2.lines;
    const firstLine = Array.isArray(lines?.data) ? lines.data[0] : void 0;
    const period = firstLine?.period ?? {};
    const periodStart = getNumber(period, "start") ?? getNumber(object2, "period_start") ?? createdAt;
    const periodEnd = getNumber(period, "end") ?? getNumber(object2, "period_end") ?? createdAt + 30 * 24 * 60 * 60;
    const debugInfo = {
      eventId: event.id,
      metadata,
      userId,
      nanoid,
      passType,
      subscriptionId,
      invoiceId: getString(object2, "id"),
      source: (!getStringByKeys(getMetadataFromInvoice(object2), ["user_id", "user_index"]) || !getStringByKeys(getMetadataFromInvoice(object2), [
        "subscription_nanoid",
        "pass_id",
        "subscription_id"
      ]) || !getString(getMetadataFromInvoice(object2), "pass_type")) && subscriptionId ? "stripe.subscription_fallback" : "invoice_metadata",
      period_start: periodStart,
      period_end: periodEnd,
      stripePriceId,
      stripeProductId
    };
    console.log("invoice.payment_succeeded webhook:", debugInfo);
    try {
      await db.execute(
        `INSERT INTO webhook_debug(event_id, event_type, debug_info, created_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (event_id) DO UPDATE SET
           event_type = EXCLUDED.event_type,
           debug_info = EXCLUDED.debug_info,
           created_at = EXCLUDED.created_at`,
        [event.id, event.type, JSON.stringify(debugInfo), getNow()]
      );
    } catch (error) {
      console.warn("Failed to persist webhook_debug record", {
        eventId: event.id,
        message: error instanceof Error ? error.message : String(error)
      });
    }
    const amountPaid = getNumber(object2, "amount_paid") ?? 0;
    // 無料お試しの開始（¥0 の請求の成功）。同じカードを別の人が使っていたら、ここで契約をすぐ解約して行を作らない
    let trial = null;
    if (userId && subscriptionId && getString(metadata, "trial") === "1" && getString(object2, "billing_reason") === "subscription_create" && amountPaid === 0) {
      trial = await startTrial({
        db,
        secretKey: c.env.STRIPE_SECRET_KEY,
        userId,
        stripeSubscriptionId: subscriptionId,
        passType,
        periodEnd
      });
    }
    if (trial?.rejected) {
      console.log("Trial rejected, subscription canceled:", { userId, subscriptionId, status: trial.status });
    } else if (userId && nanoid && passType) {
      console.log("Upserting subscription for user:", userId);
      // お試しのあとの最初の支払い（¥1 以上）は「はじめての支払い」。更新ではないので継続ボーナスは付けない
      const isFirstPaymentAfterTrial = amountPaid > 0 ? await markTrialConverted(db, subscriptionId) : false;
      await upsertSubscription(db, {
        nanoid,
        userId,
        type: passType,
        // お試し中は trialing（プランの特典はそのまま効く。解約予約・再開で cancellation_requested / paid に変わる）
        status: trial ? "trialing" : getString(object2, "status") ?? "active",
        isDisabled: false,
        createdAt,
        currentPeriodStart: subscriptionCurrentPeriodStart ?? periodStart,
        currentPeriodEnd: trial?.trialEnd ?? subscriptionCurrentPeriodEnd ?? periodEnd,
        trialStart: trial?.trialStart ?? null,
        trialEnd: trial?.trialEnd ?? null,
        stripeSubscriptionId: subscriptionId ?? "",
        stripeLatestInvoiceId: getString(object2, "id"),
        stripePaymentIntentId: getString(object2, "payment_intent"),
        stripeSubscriptionItemId,
        stripePriceId,
        stripeProductId
      });
      // 紹介特典: 紹介された人のはじめての支払い（¥1 以上。無料お試しの開始は含めない）で、紹介した人にコインを付ける
      if (amountPaid > 0) {
        await grantReferralPaidReward({ db, core: c.env.SYSTEM_CORE ?? null, env: c.env, userId }).catch((error) => {
          console.warn("Failed to grant referral paid reward", { eventId: event.id, message: error instanceof Error ? error.message : String(error) });
        });
      }
      // 休止中の人が新しく入り直したら、休止中の古い契約を止める（再開時の二重請求を防ぐ）
      if (getString(object2, "billing_reason") === "subscription_create") {
        await cancelPausedSubscriptionsOnNewSubscription(c.env.STRIPE_SECRET_KEY, db, userId, subscriptionId);
      }
      // 更新（2か月目以降）のたびに継続ボーナスのプレミアムコインを付ける
      if (getString(object2, "billing_reason") === "subscription_cycle" && amountPaid > 0 && !isFirstPaymentAfterTrial) {
        try {
          await grantRenewalBonus({ db, userId, passType, invoiceId: getString(object2, "id") });
        } catch (error) {
          console.warn("Failed to grant renewal bonus", {
            eventId: event.id,
            message: error instanceof Error ? error.message : String(error)
          });
        }
      }
    } else {
      console.warn("Missing required metadata for subscription upsert:", {
        userId: !!userId,
        nanoid: !!nanoid,
        passType: !!passType
      });
    }
  }
  if (event.type === "customer.subscription.deleted") {
    const subscriptionId = getString(object2, "id");
    if (subscriptionId) {
      await disableSubscriptionByStripeId(db, subscriptionId);
      await markTrialEnded(db, subscriptionId);
    }
  }
  // 無料お試しの終了 3 日前のお知らせメールは送らない（運営の方針）。sendTrialWillEndEmail は使わずに残す
  if (event.type === "customer.subscription.trial_will_end") {
    console.log(JSON.stringify({ event: "trial.reminder", subscriptionId: getString(object2, "id"), sent: false, skipped: "disabled" }));
  }
  } catch (error) {
    await releaseWebhookEvent(db, dedupKey);
    throw error;
  }
  return json({ error: null, data: true });
});
