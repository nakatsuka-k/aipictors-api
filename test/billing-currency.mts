// npx tsx test/billing-currency.mts
import assert from "node:assert/strict"
import { fromStripeMinorUnits, toBillingCurrency } from "../src/lib/billing-currency"

assert.equal(fromStripeMinorUnits(6999, "czk"), 69.99)
assert.equal(fromStripeMinorUnits(8605, "krw"), 8605)
assert.equal(fromStripeMinorUnits(1000, "XOF"), 1000)

// 円の契約
assert.deepEqual(toBillingCurrency({ currency: "jpy" }, null), { currency: "jpy", ratePerJpy: 1 })
assert.deepEqual(toBillingCurrency({ currency: "jpy", presentment_details: { presentment_currency: "jpy" } }, null), { currency: "jpy", ratePerJpy: 1 })
// 現地通貨の契約: 直近の支払いの額からレート
const krw = toBillingCurrency(
  { currency: "jpy", presentment_details: { presentment_currency: "krw" } },
  { amount: 990, presentment_details: { presentment_amount: 8605, presentment_currency: "krw" } },
)
assert.equal(krw?.currency, "krw")
assert.ok(Math.abs((krw?.ratePerJpy ?? 0) - 8605 / 990) < 1e-9)
const czk = toBillingCurrency(
  { currency: "jpy", presentment_details: { presentment_currency: "czk" } },
  { amount: 480, presentment_details: { presentment_amount: 6999, presentment_currency: "czk" } },
)
assert.ok(Math.abs((czk?.ratePerJpy ?? 0) - 69.99 / 480) < 1e-9)
// 支払いがまだ・通貨が違う: レートは null
assert.deepEqual(toBillingCurrency({ currency: "jpy", presentment_details: { presentment_currency: "eur" } }, null), { currency: "eur", ratePerJpy: null })
// 取れない
assert.equal(toBillingCurrency(null, null), null)
console.log("ok")
