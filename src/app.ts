// @ts-nocheck -- 本番バンドル (aipictors-api 2026-06-20) から復元。型は順次付け直す
// ルートの組み立て（index.ts は Worker の入口だけ。テストはここを直接呼ぶ）
import { Hono as Hono2 } from "hono"
import { json } from "./lib/json"
import { adminRoutes } from "./routes/admin"
import { analyticsRoutes } from "./routes/analytics"
import { appPushRoutes } from "./routes/app-push"
import { campaignRoutes, emailPublicRoutes } from "./routes/campaigns"
import { coinsRoutes, publicCoinsRoutes } from "./routes/coins"
import { creatorPayoutRoutes } from "./routes/creator-payouts"
import { coinRequestRoutes } from "./routes/coin-requests"
import { marketRoutes } from "./routes/market"
import { commentReactionRoutes } from "./routes/comment-reactions"
import { openRequestRoutes } from "./routes/open-requests"
import { d1ProxyRoutes } from "./routes/d1-proxy"
import { discordBotRoutes, discordRoutes } from "./routes/discord"
import { imageGenerationRoutes } from "./routes/image-generation"
import { generationRecipeRoutes, publicGenerationRecipeRoutes } from "./routes/generation-recipes"
import { loraTrainingPodRoutes, loraTrainingRoutes } from "./routes/lora-training"
import { pointsRoutes } from "./routes/points"
import { pictorRunRoutes } from "./routes/pictor-run"
import { referralRoutes } from "./routes/referrals"
import { dailyPostBonusRoutes } from "./routes/daily-post-bonus"
import { limitedEventRoutes } from "./routes/limited-events"
import { stripeRoutes } from "./routes/stripe"
import { studioRoutes } from "./routes/studio-compose"
import { subscriptionRoutes } from "./routes/subscriptions"
import { copyrightRoutes } from "./routes/copyright"
import { supportRoutes } from "./routes/support"
import { translationRoutes } from "./routes/translations"
import { userModelsRoutes } from "./routes/user-models"
import { videoGenerationRoutes } from "./routes/video-generation"
import { userModelPickupRoutes } from "./routes/user-model-pickups"
import { userRoutes } from "./routes/users"
import { webhookRoutes } from "./routes/webhooks"
import { workOriginalJudgmentRoutes } from "./routes/work-original-judgments"
export const app = new Hono2();
app.get("/healthz", (c) => {
  return json({ ok: true, service: "aipictors-api" });
});
app.route("/internal/coins", coinsRoutes);
app.route("/internal/creator-payouts", creatorPayoutRoutes);
app.route("/internal/requests", coinRequestRoutes);
app.route("/internal/market", marketRoutes);
app.route("/internal/open-requests", openRequestRoutes);
app.route("/internal/comment-reactions", commentReactionRoutes);
app.route("/internal/work-original-judgments", workOriginalJudgmentRoutes);
app.route("/internal/app-push", appPushRoutes);
app.route("/api/coins", publicCoinsRoutes);
app.route("/internal/image-generation", imageGenerationRoutes);
app.route("/internal/video-generation", videoGenerationRoutes);
app.route("/internal/generation-recipes", generationRecipeRoutes);
app.route("/api/generation-recipes", publicGenerationRecipeRoutes);
app.route("/internal/d1", d1ProxyRoutes);
app.route("/internal/points", pointsRoutes);
app.route("/internal/referrals", referralRoutes);
app.route("/internal/daily-post-bonus", dailyPostBonusRoutes);
app.route("/internal/limited-events", limitedEventRoutes);
app.route("/internal/pictor-run", pictorRunRoutes);
app.route("/internal/subscriptions", subscriptionRoutes);
app.route("/internal/user-models", userModelsRoutes);
app.route("/internal/lora-training", loraTrainingRoutes);
// 学習の Pod 向け（バッチごとの合言葉で認証。INTERNAL_API_TOKEN は使わない）
app.route("/internal/lora-training-pod", loraTrainingPodRoutes);
app.route("/internal/user-model-pickups", userModelPickupRoutes);
app.route("/internal/users", userRoutes);
app.route("/admin", adminRoutes);
app.route("/internal/campaigns", campaignRoutes);
app.route("/internal/analytics", analyticsRoutes);
app.route("/internal/support", supportRoutes);
app.route("/internal/copyright", copyrightRoutes);
app.route("/internal/translations", translationRoutes);
app.route("/internal/studio", studioRoutes);
app.route("/internal/discord", discordRoutes);
app.route("/discord-bot", discordBotRoutes);
app.route("/email", emailPublicRoutes);
app.route("/stripe", stripeRoutes);
app.route("/webhooks", webhookRoutes);
app.notFound(() => json({ error: "Not found" }, 404));
// 内部のエラーの文（SQL・ファイル名など）は返さない。詳細はログにだけ出し、問い合わせ用の requestId を返す
app.onError((error, c) => {
  const requestId = c.req.header("cf-ray") ?? crypto.randomUUID();
  console.error(JSON.stringify({ event: "api.unhandled_error", requestId, method: c.req.method, path: c.req.path, message: String(error?.message ?? error), stack: String(error?.stack ?? "").slice(0, 1000) }));
  return json({ error: "Internal Server Error", requestId }, 500);
});
