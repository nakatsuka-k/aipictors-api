// @ts-nocheck -- 本番バンドル (aipictors-api 2026-06-20) から復元。型は順次付け直す
import { getCurrentSubscription } from "../lib/subscriptions";
import { Hono as Hono2 } from "hono"
import { boolean, literal, nullable, number, object, optional, safeParse, string, union } from "valibot"
import { requireInternalAuth } from "../lib/auth"
import { getDb } from "../lib/db"
import { json } from "../lib/json"
import { getString } from "../lib/record-fields"
import { createPremiumCoinPurchase } from "../lib/premium-coins"
import { applyPrepaidPassFromSession, checkPrepaidPassAvailability, createPrepaidPassCheckout, getActivePrepaidSubscription, isPaypayAvailable } from "../lib/prepaid-pass"
import { getPlanAmount, getPricingSettings } from "../lib/pricing"
import { getTrialDays, getTrialEligibility, getTrialOffer, TRIAL_PASS_TYPE } from "../lib/subscription-trial"
import { createPointCheckout, createPremiumCoinCheckout, createSubscriptionCheckout, fetchStripeCheckoutSession } from "../lib/stripe"
import { getCheckoutRecovery, markCheckoutRecovery, recordCheckoutSession } from "../lib/checkout-recovery"
// locale: フロントの表示言語（"en" のとき決済画面を英語にする。省略可）
export var pointCheckoutSchema = object({
  userId: string(),
  points: union([literal(100), literal(300), literal(1e3)]),
  origin: string(),
  locale: optional(nullable(string()))
});
export var subscriptionCheckoutSchema = object({
  userId: string(),
  passType: union([literal("LITE"), literal("STANDARD"), literal("PREMIUM")]),
  origin: string(),
  // 省略時は月払い
  interval: optional(union([literal("month"), literal("year")])),
  // ライトの 7 日間無料お試し（lib/subscription-trial.ts）
  trial: optional(boolean()),
  locale: optional(nullable(string()))
});
export var premiumCoinCheckoutSchema = object({
  userId: string(),
  coins: number(),
  bonusCoins: number(),
  priceYen: number(),
  origin: string(),
  successPath: optional(string()),
  cancelPath: optional(string()),
  locale: optional(nullable(string()))
});
export var premiumCoinConfirmSchema = object({
  userId: string(),
  sessionId: string()
});
export var stripeRoutes = new Hono2();
stripeRoutes.use("/checkout/*", requireInternalAuth);
stripeRoutes.post("/checkout/points", async (c) => {
  if (!c.env.STRIPE_SECRET_KEY) {
    return json({ error: "STRIPE_SECRET_KEY is not configured" }, 500);
  }
  const parsed = safeParse(pointCheckoutSchema, await c.req.json());
  if (!parsed.success) {
    return json({ error: "Invalid body" }, 400);
  }
  const db = await getDb(c.env);
  const response = await createPointCheckout({
    secretKey: c.env.STRIPE_SECRET_KEY,
    origin: parsed.output.origin,
    userId: parsed.output.userId,
    points: parsed.output.points,
    locale: parsed.output.locale,
    db
  });
  if (!response.url) {
    return json({ error: response.error?.message ?? "Failed to create checkout session" }, 502);
  }
  return json({ error: null, data: { url: response.url } });
});
stripeRoutes.post("/checkout/subscription", async (c) => {
  if (!c.env.STRIPE_SECRET_KEY) {
    return json({ error: "STRIPE_SECRET_KEY is not configured" }, 500);
  }
  const parsed = safeParse(subscriptionCheckoutSchema, await c.req.json());
  if (!parsed.success) {
    console.error("Invalid checkout request:", parsed.issues);
    return json({ error: "Invalid body" }, 400);
  }
  try {
    const db = await getDb(c.env);
    const interval = parsed.output.interval ?? "month";
    // 今プランに入っていない人（はじめての人・以前入っていた人）は初月半額のクーポンを付ける。
    // 年払いはもともと 2 か月分安いので付けない（クーポンは 1 回目の請求の半額なので、年額が半分になってしまう）
    let trialDays = 0;
    if (parsed.output.trial === true) {
      if (parsed.output.passType !== TRIAL_PASS_TYPE || interval !== "month") {
        return json({ error: "無料お試しはライトプランの月払いだけです", code: "trial_invalid_plan" }, 400);
      }
      const eligibility = await getTrialEligibility(db, c.env, parsed.output.userId);
      if (!eligibility.eligible) {
        return json(
          {
            error: eligibility.reason === "disabled" ? "無料お試しは現在受け付けていません" : "無料お試しは、はじめてプランに入る方が 1 回だけ使えます",
            code: "trial_not_eligible",
            reason: eligibility.reason
          },
          409
        );
      }
      trialDays = eligibility.trialDays;
    }
    const isFirstSubscription = trialDays > 0 ? false : c.env.FIRST_MONTH_COUPON_ID && interval === "month" ? !await getCurrentSubscription(db, parsed.output.userId) : false;
    const response = await createSubscriptionCheckout({
      secretKey: c.env.STRIPE_SECRET_KEY,
      origin: parsed.output.origin,
      userId: parsed.output.userId,
      passType: parsed.output.passType,
      interval,
      couponId: isFirstSubscription ? c.env.FIRST_MONTH_COUPON_ID : null,
      trialDays,
      locale: parsed.output.locale,
      db
    });
    if (!response.url) {
      const errorMsg = response.error?.message ?? "Failed to create checkout session";
      console.error("Checkout session creation failed:", {
        userId: parsed.output.userId,
        passType: parsed.output.passType,
        error: errorMsg
      });
      return json({ error: errorMsg }, 502);
    }
    // 途中でやめた人への「お手続きの続き」のための記録（lib/checkout-recovery.ts）
    await recordCheckoutSession(db, {
      sessionId: response.id,
      userId: parsed.output.userId,
      kind: trialDays > 0 ? "trial" : "subscription",
      passType: parsed.output.passType,
      interval,
      locale: parsed.output.locale
    });
    console.log("Checkout session created successfully:", {
      userId: parsed.output.userId,
      passType: parsed.output.passType,
      url: response.url?.substring(0, 50) + "..."
    });
    return json({ error: null, data: { url: response.url } });
  } catch (error) {
    console.error("Checkout error:", error);
    return json({ error: error instanceof Error ? error.message : "Unknown error" }, 500);
  }
});
// 無料お試しの対象か（対象外なら理由）と、直近のお試しの状態（カードの重複で解約されたかを画面が知るため）
stripeRoutes.get("/checkout/trial/:userId", async (c) => {
  const db = await getDb(c.env);
  // 未ログインの人に出す内容（受付中か・日数・その後の料金だけ。対象かどうかはログインするまで分からない）
  if (c.req.param("userId") === "anonymous") {
    const trialDays = getTrialDays(c.env);
    const pricing = await getPricingSettings(db);
    return json({
      error: null,
      data: {
        eligible: trialDays > 0,
        reason: trialDays > 0 ? null : "disabled",
        trialDays,
        passType: TRIAL_PASS_TYPE,
        priceYenAfterTrial: getPlanAmount(pricing, TRIAL_PASS_TYPE, "month"),
        latestTrial: null
      }
    });
  }
  return json({ error: null, data: await getTrialOffer(db, c.env, c.req.param("userId")) });
});
export var prepaidPassCheckoutSchema = object({
  userId: string(),
  passType: union([literal("LITE"), literal("STANDARD"), literal("PREMIUM")]),
  interval: union([literal("month"), literal("year")]),
  origin: string(),
  locale: optional(nullable(string()))
});
// 自動更新なしのプラン（PayPay などの 1 回払い。lib/prepaid-pass.ts）
stripeRoutes.post("/checkout/prepaid-pass", async (c) => {
  if (!c.env.STRIPE_SECRET_KEY) {
    return json({ error: "STRIPE_SECRET_KEY is not configured" }, 500);
  }
  const parsed = safeParse(prepaidPassCheckoutSchema, await c.req.json());
  if (!parsed.success) {
    return json({ error: "Invalid body" }, 400);
  }
  const db = await getDb(c.env);
  const reason = await checkPrepaidPassAvailability(db, parsed.output.userId, parsed.output.passType);
  if (reason) {
    return json({ error: reason }, 409);
  }
  const response = await createPrepaidPassCheckout({
    secretKey: c.env.STRIPE_SECRET_KEY,
    db,
    ...parsed.output
  });
  if (!response.url) {
    return json({ error: response.error?.message ?? "Failed to create checkout session" }, 502);
  }
  await recordCheckoutSession(db, {
    sessionId: response.id,
    userId: parsed.output.userId,
    kind: "prepaid_pass",
    passType: parsed.output.passType,
    interval: parsed.output.interval,
    locale: parsed.output.locale
  });
  return json({ error: null, data: { url: response.url } });
});
// 決済画面を開いたのに払わずに離れた人への「お手続きの続き」（lib/checkout-recovery.ts）。出さないときは data: null
stripeRoutes.get("/checkout/recovery/:userId", async (c) => {
  const db = await getDb(c.env);
  return json({ error: null, data: await getCheckoutRecovery(db, c.env, c.req.param("userId")) });
});
export var checkoutRecoveryMarkSchema = object({
  userId: string(),
  sessionId: string(),
  action: union([literal("shown"), literal("dismissed"), literal("resumed")]),
  choice: optional(union([literal("same"), literal("prepaid")]))
});
// 出した・閉じた・押したの記録
stripeRoutes.post("/checkout/recovery", async (c) => {
  const parsed = safeParse(checkoutRecoveryMarkSchema, await c.req.json().catch(() => null));
  if (!parsed.success) {
    return json({ error: "Invalid body" }, 400);
  }
  const db = await getDb(c.env);
  await markCheckoutRecovery(db, parsed.output);
  return json({ error: null, data: true });
});
stripeRoutes.post("/checkout/prepaid-pass/confirm", async (c) => {
  if (!c.env.STRIPE_SECRET_KEY) {
    return json({ error: "STRIPE_SECRET_KEY is not configured" }, 500);
  }
  const parsed = safeParse(premiumCoinConfirmSchema, await c.req.json());
  if (!parsed.success) {
    return json({ error: "Invalid body" }, 400);
  }
  const session = await fetchStripeCheckoutSession({
    secretKey: c.env.STRIPE_SECRET_KEY,
    sessionId: parsed.output.sessionId
  });
  if (getString(session.metadata ?? {}, "user_id") !== parsed.output.userId) {
    return json({ error: "Checkout session does not belong to this user" }, 403);
  }
  const db = await getDb(c.env);
  const result = await applyPrepaidPassFromSession(db, session, c.env);
  if (result.error) {
    return json({ error: result.error }, result.status ?? 400);
  }
  return json({ error: null, data: result.data });
});
stripeRoutes.get("/checkout/prepaid-pass/status/:userId", async (c) => {
  const db = await getDb(c.env);
  const [row, paypayAvailable] = await Promise.all([
    getActivePrepaidSubscription(db, c.req.param("userId")),
    isPaypayAvailable(c.env.STRIPE_SECRET_KEY)
  ]);
  return json({
    error: null,
    data: {
      pass: row ? { passType: getString(row, "type"), periodEnd: Number(row.current_period_end) } : null,
      paypayAvailable
    }
  });
});
// コイン購入の上乗せの判定に使う（はじめての購入か、今のプラン）。量の計算はフロント（lib/premium-coins.ts）
stripeRoutes.get("/checkout/premium-coins/offer/:userId", async (c) => {
  const userId = c.req.param("userId");
  const db = await getDb(c.env);
  const [purchase, current] = await Promise.all([
    db.queryOne("SELECT id FROM premium_coin_purchases WHERE user_id = $1 LIMIT 1", [userId]),
    getCurrentSubscription(db, userId)
  ]);
  return json({
    error: null,
    data: {
      isFirstPurchase: purchase === null,
      passType: current ? getString(current, "type") : null
    }
  });
});
stripeRoutes.post("/checkout/premium-coins", async (c) => {
  if (!c.env.STRIPE_SECRET_KEY) {
    return json({ error: "STRIPE_SECRET_KEY is not configured" }, 500);
  }
  const parsed = safeParse(premiumCoinCheckoutSchema, await c.req.json());
  if (!parsed.success) {
    return json({ error: "Invalid body" }, 400);
  }
  const response = await createPremiumCoinCheckout({
    secretKey: c.env.STRIPE_SECRET_KEY,
    origin: parsed.output.origin,
    userId: parsed.output.userId,
    coins: parsed.output.coins,
    bonusCoins: parsed.output.bonusCoins,
    priceYen: parsed.output.priceYen,
    successPath: parsed.output.successPath,
    cancelPath: parsed.output.cancelPath,
    locale: parsed.output.locale
  });
  if (!response.url) {
    return json({ error: response.error?.message ?? "Failed to create checkout session" }, 502);
  }
  return json({ error: null, data: { url: response.url } });
});
stripeRoutes.post("/checkout/premium-coins/confirm", async (c) => {
  if (!c.env.STRIPE_SECRET_KEY) {
    return json({ error: "STRIPE_SECRET_KEY is not configured" }, 500);
  }
  const parsed = safeParse(premiumCoinConfirmSchema, await c.req.json());
  if (!parsed.success) {
    return json({ error: "Invalid body" }, 400);
  }
  const db = await getDb(c.env);
  const existing = await db.queryOne(
    `SELECT id, total_coins
       FROM premium_coin_purchases
      WHERE user_id = $1
        AND stripe_session_id = $2
      LIMIT 1`,
    [parsed.output.userId, parsed.output.sessionId]
  );
  if (existing) {
    return json({
      error: null,
      data: {
        reflected: true,
        created: false,
        totalCoins: existing.total_coins,
        purchaseId: existing.id
      }
    });
  }
  let session;
  try {
    session = await fetchStripeCheckoutSession({
      secretKey: c.env.STRIPE_SECRET_KEY,
      sessionId: parsed.output.sessionId
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Stripe checkout session fetch failed";
    if (message.includes("Stripe checkout session fetch failed (429)")) {
      return json({
        error: null,
        data: {
          reflected: false,
          created: false,
          paymentStatus: "rate_limited"
        }
      });
    }
    throw error;
  }
  const metadata = session.metadata ?? {};
  const kind = getString(metadata, "kind");
  const userId = getString(metadata, "user_id");
  const paymentStatus = getString(session, "payment_status");
  if (kind !== "premium_coins") {
    return json({ error: "Invalid checkout kind" }, 400);
  }
  if (userId !== parsed.output.userId) {
    return json({ error: "Checkout session does not belong to this user" }, 403);
  }
  if (paymentStatus !== "paid") {
    return json({
      error: null,
      data: {
        reflected: false,
        created: false,
        paymentStatus
      }
    });
  }
  const coins = Number.parseInt(getString(metadata, "coins") ?? "", 10);
  const bonusCoins = Number.parseInt(getString(metadata, "bonus_coins") ?? "", 10);
  const priceYen = Number.parseInt(getString(metadata, "price_yen") ?? "", 10);
  if (!Number.isFinite(coins) || !Number.isFinite(bonusCoins) || !Number.isFinite(priceYen)) {
    return json({ error: "Invalid premium coin metadata" }, 400);
  }
  const result = await createPremiumCoinPurchase({
    db,
    userId: parsed.output.userId,
    stripeEventId: `checkout_session:${parsed.output.sessionId}`,
    stripeSessionId: getString(session, "id"),
    stripePaymentIntentId: getString(session, "payment_intent"),
    stripeChargeId: null,
    coins,
    bonusCoins,
    priceYen
  });
  return json({
    error: null,
    data: {
      reflected: true,
      created: result.created,
      totalCoins: result.totalCoins,
      purchaseId: result.purchaseId
    }
  });
});
