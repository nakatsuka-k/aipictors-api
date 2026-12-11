// 契約中の自動更新（Stripe）が実際にどの通貨で請求されるか。
// Adaptive Pricing で申し込んだ海外の人の契約は、価格の通貨は円（jpy）のまま、presentment_details.presentment_currency
// （krw・czk など）で請求される。現地通貨の額は請求のたびに Stripe がそのときのレート（2〜4% 上乗せ）で決めるので、
// 前もって正確な額は分からない。直近の支払い（payment_intent の presentment_details）の額 ÷ 円の額を、目安のレートとして返す。
// プラン変更の画面（Stripe の決済画面を通らずに確定する）で、円の契約は円、現地通貨の契約はその通貨で金額を見せるのに使う。
import { fetchWithTimeout } from "./fetch-timeout"

const STRIPE_API_VERSION = "2025-09-30.clover";

// Stripe で小数のない通貨（金額の最小単位がそのまま 1 通貨）。ISK・UGX は API では 2 桁の扱いなのでここに入れない
const ZERO_DECIMAL_CURRENCIES = new Set([
  "bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg", "rwf", "vnd", "vuv", "xaf", "xof", "xpf"
]);

export type BillingCurrency = { currency: string; ratePerJpy: number | null };

type StripeSubscription = {
  error?: { message?: string };
  currency?: string;
  latest_invoice?: unknown;
  presentment_details?: { presentment_currency?: string } | null;
};
type StripePaymentIntent = {
  amount?: number;
  presentment_details?: { presentment_amount?: number; presentment_currency?: string } | null;
};
type StripeInvoice = { payments?: { data?: Array<{ payment?: { payment_intent?: unknown } }> } };

const CACHE_MS = 10 * 60 * 1000;
const cache = new Map<string, { value: BillingCurrency | null; expiresAt: number }>();

const stripeGet = async <T>(secretKey: string, path: string): Promise<T> => {
  const response = await fetchWithTimeout(`https://api.stripe.com/v1${path}`, {
    headers: { Authorization: `Bearer ${secretKey}`, "Stripe-Version": STRIPE_API_VERSION }
  });
  return (await response.json()) as T;
};

/** Stripe の最小単位の額を、その通貨の額にする */
export var fromStripeMinorUnits = (amount: number, currency: string): number =>
  ZERO_DECIMAL_CURRENCIES.has(currency.toLowerCase()) ? amount : amount / 100;

/**
 * 契約の請求の通貨と、1 円あたりの目安のレート
 * - 円の契約: { currency: "jpy", ratePerJpy: 1 }
 * - 現地通貨の契約: { currency: "krw", ratePerJpy: 8.69 }（直近の支払いから。支払いがまだ・取れなければ null）
 * - 取れないとき: null
 */
export var toBillingCurrency = (
  subscription: StripeSubscription | null,
  paymentIntent: StripePaymentIntent | null
): BillingCurrency | null => {
  const currency = subscription?.presentment_details?.presentment_currency;
  if (typeof currency !== "string" || currency === "" || currency === "jpy") {
    return typeof subscription?.currency === "string" ? { currency: "jpy", ratePerJpy: 1 } : null;
  }
  const details = paymentIntent?.presentment_details;
  const amountJpy = paymentIntent?.amount;
  let ratePerJpy: number | null = null;
  if (
    details?.presentment_currency === currency &&
    typeof details?.presentment_amount === "number" &&
    typeof amountJpy === "number" &&
    amountJpy > 0
  ) {
    ratePerJpy = fromStripeMinorUnits(details.presentment_amount, currency) / amountJpy;
  }
  return { currency, ratePerJpy };
};

export var getSubscriptionBillingCurrency = async (
  secretKey: string,
  stripeSubscriptionId: string
): Promise<BillingCurrency | null> => {
  const cached = cache.get(stripeSubscriptionId);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  let value: BillingCurrency | null = null;
  try {
    const subscription = await stripeGet<StripeSubscription>(secretKey, `/subscriptions/${stripeSubscriptionId}`);
    if (subscription?.error) throw new Error(subscription.error.message);
    let paymentIntent: StripePaymentIntent | null = null;
    const currency = subscription?.presentment_details?.presentment_currency;
    const invoiceId = typeof subscription?.latest_invoice === "string" ? subscription.latest_invoice : null;
    if (currency && currency !== "jpy" && invoiceId) {
      const invoice = await stripeGet<StripeInvoice>(secretKey, `/invoices/${invoiceId}?expand[]=payments`);
      const paymentIntentId = (invoice?.payments?.data ?? [])
        .map((payment) => payment?.payment?.payment_intent)
        .find((id) => typeof id === "string");
      if (typeof paymentIntentId === "string") paymentIntent = await stripeGet<StripePaymentIntent>(secretKey, `/payment_intents/${paymentIntentId}`);
    }
    value = toBillingCurrency(subscription, paymentIntent);
  } catch {
    value = null;
  }
  if (cache.size > 5000) cache.clear();
  cache.set(stripeSubscriptionId, { value, expiresAt: Date.now() + CACHE_MS });
  return value;
};
