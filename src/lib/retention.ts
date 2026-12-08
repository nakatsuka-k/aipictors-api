// @ts-nocheck -- 周りのファイルに合わせて型は付けていない
import { toHex } from "./auth"
import { getNow } from "./db"
import { escapeHtml, formatJstDate } from "./subscription-cancellation-email"
import { RENEWAL_BONUS_COINS } from "./loyalty"
import { getStripe } from "./subscription-stripe"
import { sanitizeLeaveDetails } from "./leave-survey"

/**
 * 解約を減らすための仕組み
 * - 解約の理由を残す（何が足りなかったかを知るため。加入 1 か月以内の解約が半分近い）
 * - 解約予約中の人に、終わる 3 日前に「続けるなら取り消せます」と知らせる（加入直後に解約予約だけして、使い続けたかった人が戻れるように）
 */

export var CANCEL_REASONS = {
  not_using: "あまり使わなかった",
  coins: "コインが足りなかった",
  price: "料金が高い",
  image_quality: "生成した絵の品質が合わなかった",
  bugs: "不具合・エラーで使えなかった",
  // 11/27 までの選択肢（品質と不具合を分ける前）。古いアプリ（1.7.9 まで）からはまだ来る
  quality: "品質・不具合（分ける前の回答）",
  slow: "生成が遅い・待ち時間が長い",
  one_month: "1か月だけ使うつもりだった",
  other_service: "ほかのサービスに移る",
  other: "その他"
};

export var ensureRetentionTables = async (db) => {
};

export var saveCancelReason = async (db, props) => {
  const reason = typeof props.reason === "string" && props.reason in CANCEL_REASONS ? props.reason : null;
  if (!reason) return;
  await ensureRetentionTables(db);
  const months = props.current?.created_at
    ? Math.round(((getNow() - Number(props.current.created_at)) / 86400 / 30) * 10) / 10
    : null;
  // 理由ごとの追加質問の答え（lib/leave-survey.ts）。古い画面からは来ない
  const details = sanitizeLeaveDetails(props.details);
  await db.execute(
    `INSERT INTO subscription_cancel_reasons(user_id, pass_type, reason, note, months, created_at${details ? ", details" : ""})
     VALUES ($1, $2, $3, $4, $5, $6${details ? ", $7" : ""})`,
    [
      String(props.userId),
      props.current?.type ?? null,
      reason,
      typeof props.note === "string" ? props.note.trim().slice(0, 500) || null : null,
      months,
      getNow(),
      ...(details ? [JSON.stringify(details)] : [])
    ]
  );
};

export var unsubscribeUrl = async (secret, userId) => {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`unsubscribe:${userId}`));
  const s = toHex(new Uint8Array(signature)).slice(0, 32);
  return `https://backend.aipictors.com/email/unsubscribe?u=${encodeURIComponent(userId)}&s=${s}`;
};

var PLAN_NAME = { LITE: "ライト", STANDARD: "スタンダード", PREMIUM: "プレミアム" };
var DAILY_COINS = { LITE: 500, STANDARD: 1000, PREMIUM: 2000 };

var PLAN_NAME_EN = { LITE: "Lite", STANDARD: "Standard", PREMIUM: "Premium" };

/** 継続特典の案内（lib/loyalty-tenure.ts と同じ段階。終わる 3 日前のメールと、始めたときのお知らせで使う） */
export var LOYALTY_PERKS_HTML_JA = [
  "<ul style=\"padding-left:20px;margin:8px 0\">",
  "<li><b>2か月目</b>: 継続者だけのヘッダー枠「継続の月桂樹」・毎日のコイン <b>+5%</b></li>",
  "<li><b>3か月目</b>: 保護できる生成画像 <b>+50枚</b></li>",
  "<li><b>6か月目</b>: 毎日のコイン <b>+10%</b></li>",
  "<li><b>12か月目</b>: 特別なヘッダー枠「継続の金冠」</li>",
  "<li><b>18か月目</b>: 保護できる生成画像 <b>+100枚</b></li>",
  "<li><b>24か月目</b>: ヘッダー枠「継続の星冠」</li>",
  "<li><b>36か月目</b>: ヘッダー枠「継続の虹冠」・保護できる生成画像 <b>+150枚</b></li>",
  "<li>使った期間（累計）で上がる<b>継続の実績バッジ</b>（1か月 ROOKIE → 3か月 REGULAR → 6か月 MASTER → 1年 LEGEND → 2年 GOD → 3年 MYTHIC → 4年 ETERNAL → 5年 INFINITY）</li>",
  "</ul>"
].join("");
export var LOYALTY_PERKS_HTML_EN = [
  "<ul style=\"padding-left:20px;margin:8px 0\">",
  "<li><b>Month 2</b>: a members-only header frame and <b>+5%</b> daily coins</li>",
  "<li><b>Month 3</b>: <b>+50</b> protected images</li>",
  "<li><b>Month 6</b>: <b>+10%</b> daily coins</li>",
  "<li><b>Month 12</b>: a special header frame</li>",
  "<li><b>Month 18</b>: <b>+100</b> protected images</li>",
  "<li><b>Month 24</b>: another special header frame</li>",
  "<li><b>Month 36</b>: a rainbow header frame and <b>+150</b> protected images</li>",
  "<li>A <b>loyalty badge</b> that ranks up with your total time (ROOKIE → REGULAR → MASTER → LEGEND → GOD → MYTHIC → ETERNAL → INFINITY)</li>",
  "</ul>"
].join("");

/**
 * 解約のリマインドのメール。言語が分かっていれば（locale が "en" / "ja"）その言語だけ、分からなければ日本語と英語の両方
 */
export var buildCancelReminderEmail = (props) => {
  const plan = PLAN_NAME[props.passType] ?? props.passType;
  const planEn = PLAN_NAME_EN[props.passType] ?? props.passType;
  const endText = formatJstDate(props.periodEnd) ?? "";
  const endTextEn = props.periodEnd
    ? new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Tokyo", year: "numeric", month: "short", day: "numeric" }).format(new Date(props.periodEnd * 1e3))
    : "";
  const bonus = RENEWAL_BONUS_COINS[props.passType] ?? 0;
  const daily = DAILY_COINS[props.passType] ?? 0;
  const button = (href, label) =>
    `<p><a href="${href}" style="display:inline-block;background:#0ea5e9;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">${label}</a></p>`;
  // 今の期間に作った枚数（0 枚・不明のときは出さない）
  const generated = Number.isFinite(props.generatedCount) && props.generatedCount > 0 ? Math.floor(props.generatedCount) : 0;
  // スタンダード・プレミアムの人には、やめる代わりにライト（月額 480 円）で続ける道も出す
  const canDowngrade = props.passType === "STANDARD" || props.passType === "PREMIUM";
  const japanese = [
    "<p>Aipictors をご利用いただきありがとうございます。</p>",
    `<p>Aipictors+（${escapeHtml(plan)}）は <b>${escapeHtml(endText)}</b> で終了します。</p>`,
    generated > 0 ? `<p>今の期間に作った画像は <b>${generated.toLocaleString("ja-JP")} 枚</b> でした。</p>` : "",
    `<p>終了後は、毎日もらえるフリーコインが ${daily} から 100 に減り、1回にまとめて生成できる枚数や広告なしなどの特典もなくなります。</p>`,
    `<p>続ける場合は、プランのページで「解約を取り消す」を押すだけで、今と同じ内容で続けられます。続けると、更新のたびに<b>継続ボーナス ${bonus} プレミアムコイン（期限なし）</b>もお届けします。</p>`,
    "<p>また、プランを使った期間（累計）に応じて特典が増える<b>継続特典</b>があります。</p>" + LOYALTY_PERKS_HTML_JA + "<p>期間は累計なので解約しても消えませんが、プランが無い間は特典が止まり、期間も増えません。</p>",
    canDowngrade
      ? "<p>料金を抑えたい場合は、<b>ライト（月額480円・毎日500コイン・広告なし）</b>に変えて続けることもできます。プランのページの「ライト（480円）で続ける」から変えられます。</p>"
      : "",
    button("https://www.aipictors.com/plus", "プランのページを開く"),
    "<p>このまま終了する場合は、何もしなくて大丈夫です（料金はかかりません）。困っていることがあれば、<a href=\"https://www.aipictors.com/support/chat\">お問い合わせ</a>からお気軽にどうぞ。</p>",
    props.optout ? `<p style="color:#9ca3af;font-size:12px"><a href="${props.optout}" style="color:#9ca3af">このようなお知らせを受け取らない</a></p>` : ""
  ];
  const english = [
    "<p>Thank you for using Aipictors.</p>",
    `<p>Your Aipictors+ (${escapeHtml(planEn)}) plan ends on <b>${escapeHtml(endTextEn)}</b> (Japan time).</p>`,
    generated > 0 ? `<p>You made <b>${generated.toLocaleString("en-US")} images</b> during this plan period.</p>` : "",
    `<p>After it ends, your daily free coins go from ${daily} down to 100, and you lose plan benefits such as generating several images per click and no ads.</p>`,
    `<p>To keep your plan, just press "Undo cancellation" on the plan page. If you continue, you also get a <b>renewal bonus of ${bonus} premium coins (no expiry)</b> every time the plan renews.</p>`,
    "<p>We also have <b>loyalty perks</b> that grow with your total time on the plan:</p>" + LOYALTY_PERKS_HTML_EN + "<p>Your total time isn't lost if you cancel, but perks stop and the count pauses while you have no plan.</p>",
    canDowngrade
      ? "<p>If you'd like to pay less, you can also switch to <b>Lite (¥480/month, 500 coins a day, no ads)</b> instead of leaving. Use \"Continue with Lite (480 JPY)\" on the plan page.</p>"
      : "",
    button("https://www.aipictors.com/en/plus", "Open the plan page"),
    "<p>If you'd rather let it end, you don't need to do anything (you won't be charged). If you need help, <a href=\"https://www.aipictors.com/en/support/chat\">contact us</a> anytime.</p>",
    props.optout ? `<p style="color:#9ca3af;font-size:12px"><a href="${props.optout}" style="color:#9ca3af">Stop receiving emails like this</a></p>` : ""
  ];
  const divider = '<hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0">';
  const body = props.locale === "en" ? english : props.locale === "ja" ? japanese : [...japanese, divider, ...english];
  const subjectJa = `【Aipictors】Aipictors+ は ${endText} で終了します`;
  const subjectEn = `[Aipictors] Your Aipictors+ plan ends on ${endTextEn}`;
  return {
    endText,
    subject: props.locale === "en" ? subjectEn : props.locale === "ja" ? subjectJa : `${subjectJa} / Your plan ends on ${endTextEn}`,
    html: ['<div style="font-family:-apple-system,BlinkMacSystemFont,Helvetica,Arial,sans-serif;line-height:1.8;color:#111827">', ...body, "</div>"].join("")
  };
};

/**
 * その時刻からあとに作った画像の枚数（生成 1 枚につき coin_ledger に CONSUME が 1 行。索引 user_id, created_at）
 */
export var countGeneratedImages = async (db, userId, since) => {
  if (!Number.isFinite(since) || since <= 0) return 0;
  const row = await db.queryOne(
    `SELECT count(*) AS n FROM coin_ledger
      WHERE user_id = $1 AND created_at >= $2 AND kind = 'CONSUME' AND reason LIKE 'image-generation:%'`,
    [userId, since]
  );
  return Number(row?.n ?? 0);
};

/**
 * 解約予約中で、あと 2〜3 日で終わる人に一度だけ知らせる（毎日の定期処理から呼ぶ）
 */
export var sendCancelReminders = async (env, db, getStripeCustomerEmail) => {
  if (!env.RESEND_API_KEY || !env.STRIPE_SECRET_KEY) return { sent: 0, skipped: "not configured" };
  await ensureRetentionTables(db);
  const now = getNow();
  const rows = await db.query(
    `SELECT s.user_id, s.type, s.current_period_start, s.current_period_end, s.stripe_subscription_id
       FROM subscriptions s
      WHERE s.status = 'cancellation_requested' AND s.is_disabled = FALSE
        AND s.type IN ('LITE', 'STANDARD', 'PREMIUM')
        AND coalesce(s.stripe_subscription_id, '') <> ''
        AND s.current_period_end BETWEEN $1 AND $2
        AND NOT EXISTS (SELECT 1 FROM email_optouts o WHERE o.user_id = s.user_id)
        AND NOT EXISTS (SELECT 1 FROM email_campaign_sends e WHERE e.campaign = 'cancel-reminder:' || s.stripe_subscription_id)
      LIMIT 50`,
    [now + 36 * 3600, now + 72 * 3600]
  );
  const secret = env.INTERNAL_API_TOKEN ?? env.AIPICTORS_API_INTERNAL_TOKEN;
  const from = `Aipictors <${env.RESEND_FROM_EMAIL ?? "noreply@info.aipictors.com"}>`;
  let sent = 0;
  for (const row of rows) {
    // 契約を 1 回読んで、送り先（顧客）と、決済のときの表示言語（metadata.locale）を得る
    const stripeSubscription = await getStripe(env.STRIPE_SECRET_KEY, `/subscriptions/${row.stripe_subscription_id}`).catch(() => null);
    const customerId = typeof stripeSubscription?.customer === "string" ? stripeSubscription.customer : null;
    const email = await getStripeCustomerEmail(env.STRIPE_SECRET_KEY, customerId, row.stripe_subscription_id).catch(() => null);
    if (!email) continue;
    const optout = secret ? await unsubscribeUrl(secret, String(row.user_id)) : null;
    const generatedCount = await countGeneratedImages(db, String(row.user_id), Number(row.current_period_start)).catch(() => 0);
    const message = buildCancelReminderEmail({
      passType: row.type,
      periodEnd: Number(row.current_period_end),
      generatedCount,
      locale: stripeSubscription?.metadata?.locale ?? null,
      optout
    });
    const endText = message.endText;
    const html = message.html;
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from,
        to: [email],
        subject: message.subject,
        html,
        headers: optout ? { "List-Unsubscribe": `<${optout}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } : undefined
      })
    });
    const resJson = await response.json().catch(() => null);
    if (!response.ok) {
      console.error(JSON.stringify({ event: "retention.reminder_failed", message: resJson?.message ?? response.status }));
      break;
    }
    await db.execute(
      `INSERT INTO email_campaign_sends(campaign, user_id, email, sent_at, resend_id) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT DO NOTHING`,
      [`cancel-reminder:${row.stripe_subscription_id}`, String(row.user_id), email, getNow(), resJson?.id ?? null]
    );
    sent += 1;
  }
  return { sent, candidates: rows.length };
};

/**
 * 継続特典を始めたお知らせ（解約予約中で期間が残っている人へ 1 回だけ）。運営が内部 API から 1 回呼ぶ
 * dryRun: 送らずに宛先の数と文面だけ返す
 */
export var buildLoyaltyLaunchEmail = (props) => {
  const plan = PLAN_NAME[props.passType] ?? props.passType;
  const planEn = PLAN_NAME_EN[props.passType] ?? props.passType;
  const endText = formatJstDate(props.periodEnd) ?? "";
  const endTextEn = props.periodEnd
    ? new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Tokyo", year: "numeric", month: "short", day: "numeric" }).format(new Date(props.periodEnd * 1e3))
    : "";
  const button = (href, label) =>
    `<p><a href="${href}" style="display:inline-block;background:#d946ef;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">${label}</a></p>`;
  const japanese = [
    "<p>Aipictors をご利用いただきありがとうございます。</p>",
    `<p>Aipictors+ を使った期間（累計）に応じて特典が増える<b>継続特典</b>を始めました。</p>`,
    LOYALTY_PERKS_HTML_JA,
    `<p>いまご利用中のプラン（${escapeHtml(plan)}）は、解約の手続きにより <b>${escapeHtml(endText)}</b> で終了する予定です。続ける場合は、プランのページで「解約を取り消す」を押すだけで、今と同じ内容のまま継続特典の対象になります。</p>`,
    button("https://www.aipictors.com/plus", "プランのページを開く"),
    "<p>このまま終了する場合は、何もしなくて大丈夫です（料金はかかりません）。</p>",
    props.optout ? `<p style="color:#9ca3af;font-size:12px"><a href="${props.optout}" style="color:#9ca3af">このようなお知らせを受け取らない</a></p>` : ""
  ];
  const english = [
    "<p>Thank you for using Aipictors.</p>",
    "<p>Starting today, Aipictors+ has <b>loyalty perks</b> that grow the longer you stay. They count from this update, so current members earn them from here too.</p>",
    LOYALTY_PERKS_HTML_EN,
    `<p>Your plan (${escapeHtml(planEn)}) is set to end on <b>${escapeHtml(endTextEn)}</b> (Japan time) because it was canceled. To keep it, just press "Undo cancellation" on the plan page and you'll be eligible for the perks.</p>`,
    button("https://www.aipictors.com/en/plus", "Open the plan page"),
    "<p>If you'd rather let it end, you don't need to do anything (you won't be charged).</p>",
    props.optout ? `<p style="color:#9ca3af;font-size:12px"><a href="${props.optout}" style="color:#9ca3af">Stop receiving emails like this</a></p>` : ""
  ];
  const body = props.locale === "en" ? english : props.locale === "ja" ? japanese : [...japanese, '<hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0">', ...english];
  const subjectJa = "【Aipictors】続けるほど特典が増える「継続特典」を始めました";
  const subjectEn = "[Aipictors] New: loyalty perks that grow the longer you stay";
  return {
    subject: props.locale === "en" ? subjectEn : props.locale === "ja" ? subjectJa : `${subjectJa} / ${subjectEn}`,
    html: ['<div style="font-family:-apple-system,BlinkMacSystemFont,Helvetica,Arial,sans-serif;line-height:1.8;color:#111827">', ...body, "</div>"].join("")
  };
};

export var sendLoyaltyLaunchNotices = async (env, db, getStripeCustomerEmail, props = {}) => {
  if (!env.RESEND_API_KEY || !env.STRIPE_SECRET_KEY) return { sent: 0, skipped: "not configured" };
  await ensureRetentionTables(db);
  const now = getNow();
  const rows = await db.query(
    `SELECT s.user_id, s.type, s.current_period_end, s.stripe_subscription_id
       FROM subscriptions s
      WHERE s.status = 'cancellation_requested' AND s.is_disabled = FALSE
        AND s.type IN ('LITE', 'STANDARD', 'PREMIUM')
        AND s.stripe_subscription_id LIKE 'sub_%'
        AND s.current_period_end > $1
        AND NOT EXISTS (SELECT 1 FROM email_optouts o WHERE o.user_id = s.user_id)
        AND NOT EXISTS (SELECT 1 FROM email_campaign_sends e WHERE e.campaign = 'loyalty-launch:' || s.stripe_subscription_id)
      LIMIT 100`,
    [now + 3600]
  );
  if (props.dryRun) {
    const sample = rows[0] ? buildLoyaltyLaunchEmail({ passType: rows[0].type, periodEnd: Number(rows[0].current_period_end), locale: "ja", optout: null }) : null;
    return { dryRun: true, candidates: rows.length, sample };
  }
  const secret = env.INTERNAL_API_TOKEN ?? env.AIPICTORS_API_INTERNAL_TOKEN;
  const from = `Aipictors <${env.RESEND_FROM_EMAIL ?? "noreply@info.aipictors.com"}>`;
  let sent = 0;
  for (const row of rows) {
    const stripeSubscription = await getStripe(env.STRIPE_SECRET_KEY, `/subscriptions/${row.stripe_subscription_id}`).catch(() => null);
    // Stripe でもう解約が取り消されている・終わっている人には送らない
    if (!stripeSubscription || stripeSubscription.cancel_at_period_end !== true || stripeSubscription.status === "canceled") continue;
    const customerId = typeof stripeSubscription.customer === "string" ? stripeSubscription.customer : null;
    const email = await getStripeCustomerEmail(env.STRIPE_SECRET_KEY, customerId, row.stripe_subscription_id).catch(() => null);
    if (!email) continue;
    const optout = secret ? await unsubscribeUrl(secret, String(row.user_id)) : null;
    const message = buildLoyaltyLaunchEmail({
      passType: row.type,
      periodEnd: Number(row.current_period_end),
      locale: stripeSubscription.metadata?.locale ?? null,
      optout
    });
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from,
        to: [email],
        subject: message.subject,
        html: message.html,
        headers: optout ? { "List-Unsubscribe": `<${optout}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } : undefined
      })
    });
    const resJson = await response.json().catch(() => null);
    if (!response.ok) {
      console.error(JSON.stringify({ event: "retention.loyalty_launch_failed", message: resJson?.message ?? response.status }));
      break;
    }
    await db.execute(
      `INSERT INTO email_campaign_sends(campaign, user_id, email, sent_at, resend_id) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT DO NOTHING`,
      [`loyalty-launch:${row.stripe_subscription_id}`, String(row.user_id), email, getNow(), resJson?.id ?? null]
    );
    sent += 1;
  }
  return { sent, candidates: rows.length };
};

var LOYALTY_MILESTONE_TEXT = {
  2: { ja: "ヘッダー枠「継続の月桂樹」が届き、毎日のコインが +5% になりました", en: "you received the \"Laurel of Loyalty\" header frame, and your daily coins are now +5%" },
  3: { ja: "保護できる生成画像が +50 枚になりました", en: "you can now protect 50 more generated images" },
  6: { ja: "毎日のコインが +10% になりました", en: "your daily coins are now +10%" },
  12: { ja: "ヘッダー枠「継続の金冠」が届きました", en: "you received the \"Crown of Loyalty\" header frame" },
  18: { ja: "保護できる生成画像が +100 枚になりました", en: "you can now protect 100 more generated images" },
  24: { ja: "ヘッダー枠「継続の星冠」が届きました", en: "you received the \"Star Crown of Loyalty\" header frame" },
  36: { ja: "ヘッダー枠「継続の虹冠」が届き、保護できる生成画像が +150 枚になりました", en: "you received the \"Rainbow Crown of Loyalty\" header frame, and you can now protect 150 more images" }
};

/** 継続特典の段階に届いたお知らせ（1 段階 1 回。lib/loyalty-tenure.ts の runLoyaltyJob から） */
export var buildLoyaltyMilestoneEmail = (props) => {
  const top = props.milestones[props.milestones.length - 1];
  const items = props.milestones.map((m) => LOYALTY_MILESTONE_TEXT[m]).filter(Boolean);
  const button = (href, label) =>
    `<p><a href="${href}" style="display:inline-block;background:#d946ef;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">${label}</a></p>`;
  const japanese = [
    "<p>いつも Aipictors+ を続けていただき、ありがとうございます。</p>",
    `<p>継続 <b>${top}か月目</b> になりました。継続特典として、${items.map((x) => escapeHtml(x.ja)).join("。また、")}。</p>`,
    props.milestones.some((m) => m === 2 || m === 12 || m === 24 || m === 36) ? "<p>ヘッダー枠は、プロフィールの設定の「ヘッダー枠」から着けられます。</p>" : "",
    button("https://www.aipictors.com/settings/profile", "プロフィールの設定を開く"),
    "<p>これからの特典は、プランのページで確認できます。</p>",
    props.optout ? `<p style="color:#9ca3af;font-size:12px"><a href="${props.optout}" style="color:#9ca3af">このようなお知らせを受け取らない</a></p>` : ""
  ];
  const english = [
    "<p>Thank you for staying with Aipictors+.</p>",
    `<p>You've reached <b>month ${top}</b>. As a loyalty perk, ${items.map((x) => escapeHtml(x.en)).join("; ")}.</p>`,
    button("https://www.aipictors.com/en/settings/profile", "Open profile settings"),
    props.optout ? `<p style="color:#9ca3af;font-size:12px"><a href="${props.optout}" style="color:#9ca3af">Stop receiving emails like this</a></p>` : ""
  ];
  const body = props.locale === "en" ? english : props.locale === "ja" ? japanese : [...japanese, '<hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0">', ...english];
  const subjectJa = `【Aipictors】継続${top}か月目の特典が届きました`;
  const subjectEn = `[Aipictors] Your month-${top} loyalty perk is here`;
  return {
    subject: props.locale === "en" ? subjectEn : props.locale === "ja" ? subjectJa : `${subjectJa} / ${subjectEn}`,
    html: ['<div style="font-family:-apple-system,BlinkMacSystemFont,Helvetica,Arial,sans-serif;line-height:1.8;color:#111827">', ...body, "</div>"].join("")
  };
};

export var sendLoyaltyMilestoneEmail = async (env, db, getStripeCustomerEmail, props) => {
  if (!env.RESEND_API_KEY || !env.STRIPE_SECRET_KEY) return false;
  const optedOut = await db.queryOne("SELECT 1 AS x FROM email_optouts WHERE user_id = $1", [props.userId]);
  if (optedOut) return false;
  const row = await db.queryOne(
    `SELECT stripe_subscription_id FROM subscriptions
      WHERE user_id = $1 AND is_disabled = FALSE AND stripe_subscription_id LIKE 'sub_%'
      ORDER BY current_period_end DESC LIMIT 1`,
    [props.userId]
  );
  if (!row) return false;
  const stripeSubscription = await getStripe(env.STRIPE_SECRET_KEY, `/subscriptions/${row.stripe_subscription_id}`).catch(() => null);
  const customerId = typeof stripeSubscription?.customer === "string" ? stripeSubscription.customer : null;
  const email = await getStripeCustomerEmail(env.STRIPE_SECRET_KEY, customerId, row.stripe_subscription_id).catch(() => null);
  if (!email) return false;
  const secret = env.INTERNAL_API_TOKEN ?? env.AIPICTORS_API_INTERNAL_TOKEN;
  const optout = secret ? await unsubscribeUrl(secret, String(props.userId)) : null;
  const message = buildLoyaltyMilestoneEmail({ milestones: props.milestones, locale: stripeSubscription?.metadata?.locale ?? null, optout });
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: `Aipictors <${env.RESEND_FROM_EMAIL ?? "noreply@info.aipictors.com"}>`,
      to: [email],
      subject: message.subject,
      html: message.html,
      headers: optout ? { "List-Unsubscribe": `<${optout}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } : undefined
    })
  });
  return response.ok;
};
