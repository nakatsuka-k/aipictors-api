// @ts-nocheck -- 本番バンドル (aipictors-api 2026-06-20) から復元。型は順次付け直す
import { getPlanAmount, getPricingSettings } from "./pricing"
import { buildTrialSubmitMessage } from "./subscription-trial"
export var encoder = new TextEncoder();
export var toHex2 = (bytes) => [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
export var signPayload = async (secret, payload) => {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  return toHex2(new Uint8Array(signature));
};
export var constantTimeEqual = (a2, b2) => {
  if (a2.length !== b2.length) return false;
  let diff = 0;
  for (let i = 0; i < a2.length; i += 1) {
    diff |= a2.charCodeAt(i) ^ b2.charCodeAt(i);
  }
  return diff === 0;
};
export var verifyStripeSignature = async (props) => {
  const parts = props.signatureHeader.split(",").map((value) => value.trim());
  const timestamp = parts.find((value) => value.startsWith("t="))?.slice(2);
  const signatures = parts.filter((value) => value.startsWith("v1=")).map((value) => value.slice(3));
  if (!timestamp || signatures.length === 0) {
    return false;
  }
  const tolerance = props.toleranceSeconds ?? 300;
  const timestampInt = Number.parseInt(timestamp, 10);
  if (!Number.isFinite(timestampInt)) {
    return false;
  }
  const now = Math.floor(Date.now() / 1e3);
  if (Math.abs(now - timestampInt) > tolerance) {
    return false;
  }
  const expected = await signPayload(props.secret, `${timestamp}.${props.payload}`);
  return signatures.some((value) => constantTimeEqual(value, expected));
};
/** 商品名（Stripe の商品名は 1 言語しか持てないので、日本語と英語を並べる） */
export var PLAN_DISPLAY_NAME = {
  LITE: "ライト / Lite",
  STANDARD: "スタンダード / Standard",
  PREMIUM: "プレミアム / Premium"
};
/** フロントから来た表示言語（"en" / "ja"。分からなければ null） */
export var toCheckoutLocale = (value) => (value === "en" || value === "ja" ? value : null);
/**
 * 決済画面の言語。英語のページから来た人は英語にする。それ以外は今までどおり Stripe に任せる（ブラウザの言語）
 */
export var setCheckoutLocale = (params, locale) => {
  if (toCheckoutLocale(locale) === "en") params.set("locale", "en");
};
/**
 * 支払いボタンの下の一文（Checkout の custom_text[submit]）。決済画面での離脱を減らすため、払ったあとどうなるかを先に書く
 * - 英語の人: 多くの国では自分の通貨で払える（Stripe の Adaptive Pricing。Stripe のレートで手数料込み）、円も選べること
 *   （11 月は英語の人の完了が 24 人中 2 人だけだった）
 * - 自動更新: いつでも解約でき、払った期間の終わりまで使えること。パス: 自動更新がないこと
 * 無料お試しは別の文（subscription-trial.ts の buildTrialSubmitMessage）
 */
export var buildCheckoutSubmitMessage = (props) => {
  if (props.locale === "en") {
    const currency = "In most countries you can pay in your local currency (converted at Stripe's rate, fees included), or choose Japanese yen (JPY).";
    return props.mode === "prepaid"
      ? `${currency} This is a one-time payment with no auto-renewal; your plan returns to Free when the period ends.`
      : `${currency} You can cancel anytime from the plan page and keep your plan until the end of the paid period.`;
  }
  return props.mode === "prepaid"
    ? "1回だけのお支払いで、自動更新はありません。期間が終わると無料プランに戻ります。"
    : "プランのページからいつでも解約できます。解約しても、お支払い済みの期間の終わりまで使えます。";
};
export var postStripeForm = async (secretKey, params) => {
  const response = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: params
  });
  return response.json();
};
export var fetchStripeCheckoutSession = async (props) => {
  const maxAttempts = 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const response = await fetch(
      `https://api.stripe.com/v1/checkout/sessions/${props.sessionId}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${props.secretKey}`
        }
      }
    );
    if (response.ok) {
      return response.json();
    }
    if (response.status === 429 && attempt < maxAttempts) {
      const retryAfterHeader = response.headers.get("retry-after");
      const retryAfterSeconds = Number.parseInt(retryAfterHeader ?? "", 10);
      const backoffMs = Number.isFinite(retryAfterSeconds) ? Math.max(1, retryAfterSeconds) * 1e3 : attempt * 500;
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
      continue;
    }
    const text = await response.text();
    throw new Error(`Stripe checkout session fetch failed (${response.status}): ${text}`);
  }
  throw new Error("Stripe checkout session fetch failed: exhausted retries");
};
export var createPointCheckout = async (props) => {
  const pricing = await getPricingSettings(props.db);
  const amount = pricing.pointPackages[String(props.points)];
  const params = new URLSearchParams();
  params.set("mode", "payment");
  params.set("success_url", `${props.origin}/settings/points?checkout=success`);
  params.set("cancel_url", `${props.origin}/settings/points?checkout=cancel`);
  params.set("client_reference_id", props.userId);
  params.set("line_items[0][quantity]", "1");
  params.set("line_items[0][price_data][currency]", "jpy");
  params.set("line_items[0][price_data][unit_amount]", String(amount));
  params.set("line_items[0][price_data][product_data][name]", `Aipictors ${props.points} points`);
  params.set("metadata[kind]", "points");
  params.set("metadata[user_id]", props.userId);
  params.set("metadata[points]", String(props.points));
  params.set("metadata[amount_jpy]", String(amount));
  params.set("payment_intent_data[metadata][kind]", "points");
  params.set("payment_intent_data[metadata][user_id]", props.userId);
  params.set("payment_intent_data[metadata][points]", String(props.points));
  setCheckoutLocale(params, props.locale);
  return postStripeForm(props.secretKey, params);
};
export var createSubscriptionCheckout = async (props) => {
  const pricing = await getPricingSettings(props.db);
  const interval = props.interval === "year" ? "year" : "month";
  const amount = getPlanAmount(pricing, props.passType, interval);
  const nanoid = crypto.randomUUID();
  const params = new URLSearchParams();
  params.set("mode", "subscription");
  // 決済後の画面で課金の完了を数える（app-analytics の purchase は session_id があるときだけ数える）
  params.set("success_url", `${props.origin}/plus/success?session_id={CHECKOUT_SESSION_ID}`);
  params.set("cancel_url", `${props.origin}/plus/cancel`);
  params.set("client_reference_id", props.userId);
  params.set("line_items[0][quantity]", "1");
  params.set("line_items[0][price_data][currency]", "jpy");
  params.set("line_items[0][price_data][unit_amount]", String(amount));
  params.set("line_items[0][price_data][recurring][interval]", interval);
  params.set(
    "line_items[0][price_data][product_data][name]",
    interval === "year"
      ? `Aipictors+ ${PLAN_DISPLAY_NAME[props.passType]}（年払い / Yearly）`
      : `Aipictors+ ${PLAN_DISPLAY_NAME[props.passType]}`
  );
  setCheckoutLocale(params, props.locale);
  // メール（お試しの終了前・解約のリマインド）の言語を決めるために覚えておく
  if (toCheckoutLocale(props.locale)) {
    params.set("metadata[locale]", props.locale);
    params.set("subscription_data[metadata][locale]", props.locale);
  }
  params.set("metadata[kind]", "subscription");
  params.set("metadata[user_id]", props.userId);
  params.set("metadata[pass_type]", props.passType);
  params.set("metadata[subscription_nanoid]", nanoid);
  params.set("subscription_data[metadata][kind]", "subscription");
  params.set("subscription_data[metadata][user_id]", props.userId);
  params.set("subscription_data[metadata][pass_type]", props.passType);
  params.set("subscription_data[metadata][subscription_nanoid]", nanoid);
  params.set("metadata[interval]", interval);
  params.set("subscription_data[metadata][interval]", interval);
  // 無料お試し（lib/subscription-trial.ts）: 決済画面に「7 日間無料、その後 ¥480/月」と出る。初月半額は付けない
  if (props.trialDays > 0) {
    params.set("success_url", `${props.origin}/plus/success?trial=1&session_id={CHECKOUT_SESSION_ID}`);
    params.set("subscription_data[trial_period_days]", String(props.trialDays));
    // 支払い方法が無いままお試しが終わったら解約する（カードは必ず登録してもらう）
    params.set("subscription_data[trial_settings][end_behavior][missing_payment_method]", "cancel");
    params.set("payment_method_collection", "always");
    // カードだけ（Link などはカードの fingerprint が取れず、同じカードの 2 回目を見分けられない。Apple Pay / Google Pay はカード扱いで使える）
    params.set("payment_method_types[0]", "card");
    params.set("metadata[trial]", "1");
    params.set("subscription_data[metadata][trial]", "1");
    params.set(
      "custom_text[submit][message]",
      buildTrialSubmitMessage({ now: Math.floor(Date.now() / 1e3), trialDays: props.trialDays, amount, locale: toCheckoutLocale(props.locale) })
    );
    return postStripeForm(props.secretKey, params);
  }
  params.set("custom_text[submit][message]", buildCheckoutSubmitMessage({ mode: "subscription", locale: toCheckoutLocale(props.locale) }));
  // はじめてプランに入る人は初月半額（Stripe のクーポン）。クーポンが使えないときは通常の決済にする
  if (props.couponId) {
    const withCoupon = new URLSearchParams(params);
    withCoupon.set("discounts[0][coupon]", props.couponId);
    withCoupon.set("metadata[first_month_coupon]", props.couponId);
    const response = await postStripeForm(props.secretKey, withCoupon);
    if (response.url) return response;
    console.error("Checkout with coupon failed, retry without coupon:", response.error?.message);
  }
  return postStripeForm(props.secretKey, params);
};
export var createPremiumCoinCheckout = async (props) => {
  const coins = Math.max(0, Math.floor(props.coins));
  const bonusCoins = Math.max(0, Math.floor(props.bonusCoins));
  const totalCoins = coins + bonusCoins;
  const priceYen = Math.max(0, Math.floor(props.priceYen));
  const successUrl = new URL(props.successPath ?? "/settings/points", props.origin);
  successUrl.searchParams.set("checkout", "premium-success");
  const successUrlWithSessionId = `${successUrl.toString()}&session_id={CHECKOUT_SESSION_ID}`;
  const cancelUrl = new URL(props.cancelPath ?? "/settings/points", props.origin);
  cancelUrl.searchParams.set("checkout", "premium-cancel");
  const params = new URLSearchParams();
  params.set("mode", "payment");
  params.set("success_url", successUrlWithSessionId);
  params.set("cancel_url", cancelUrl.toString());
  params.set("client_reference_id", props.userId);
  params.set("line_items[0][quantity]", "1");
  params.set("line_items[0][price_data][currency]", "jpy");
  params.set("line_items[0][price_data][unit_amount]", String(priceYen));
  params.set(
    "line_items[0][price_data][product_data][name]",
    `Aipictors Premium Coins ${totalCoins}`
  );
  params.set("metadata[kind]", "premium_coins");
  params.set("metadata[user_id]", props.userId);
  params.set("metadata[coins]", String(coins));
  params.set("metadata[bonus_coins]", String(bonusCoins));
  params.set("metadata[total_coins]", String(totalCoins));
  params.set("metadata[price_yen]", String(priceYen));
  params.set("payment_intent_data[metadata][kind]", "premium_coins");
  params.set("payment_intent_data[metadata][user_id]", props.userId);
  params.set("payment_intent_data[metadata][coins]", String(coins));
  params.set("payment_intent_data[metadata][bonus_coins]", String(bonusCoins));
  params.set("payment_intent_data[metadata][total_coins]", String(totalCoins));
  params.set("payment_intent_data[metadata][price_yen]", String(priceYen));
  setCheckoutLocale(params, props.locale);
  return postStripeForm(props.secretKey, params);
};
