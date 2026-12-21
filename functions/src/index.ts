import * as functions from "firebase-functions/v1";
import * as admin from "firebase-admin";
import { createHash, randomUUID } from "node:crypto";
import { ImageAnnotatorClient } from "@google-cloud/vision";
import { updateLearningReviewStats } from "./learningReview";
import { Timestamp, FieldValue, FieldPath } from "firebase-admin/firestore";
import { ServerValue } from "firebase-admin/database";
import { extractJsonObject } from "./writtenGradingJson";
import { archiveReceiptPath, deleteStagedWrittenArchive, stageWrittenArchive } from "./writtenArchive";
export { listWrittenArchiveRecords, getWrittenArchiveImage, acknowledgeWrittenArchive } from "./writtenArchive";
export { recordWrittenResultExposure, listWrittenResultExposures, acknowledgeWrittenResultExposure } from "./writtenResultExposure";
import { writtenExposurePath } from "./writtenResultExposure";
import {
  buildWrittenGradingGenerationConfig,
  requestGeminiWithSchemaFallback,
} from "./writtenGradingRequest";
import {
  normalizeRubricScores,
  WrittenRubricCriterion,
} from "./writtenRubricScoring";
import { sanitizeWrittenFeedback } from "./writtenFeedbackQuality";
import { mutateKanjiRoom } from "./kanjiBattle";
import { ALL_KANJI_UNIT_ID, loadPoolQuestions } from "./kanjiBattlePool";
import { member as kanjiMember, touch as touchKanjiRoom } from "./kanjiBattleState";
import {
  decideWrittenAttemptFinalization,
  decideWrittenAttemptReservation,
} from "./writtenAttemptState";
import { getEarnedWrittenIconReward } from "./iconRewards";
import { resolveWrittenGradingConfig } from "./writtenGradingConfig";
import { publicRankingName } from "./publicRankingName";
import {
  calculateStudentGrade,
  globalStatsDocId,
  kanjiBattleLeaderboardDocId,
  needsAcademicProfileBackfill,
  normalizeAcademicYear,
  normalizeUnitGrade,
  overallLeaderboardDocId,
  resolveEffectiveAcademicProfile,
} from "./academicGrade";
import { completeActiveAnswers, filterActiveQuestionsServer } from "./questionAvailability";
import {
  preserveTotalScoreForWrittenAttempt,
  WRITTEN_INCLUDE_IN_TOTAL_SCORE,
} from "./writtenRankingPolicy";
import { canManageUnitQuestionAvailability } from "./unitQuestionAvailability";
import { assessDrillIntegrity } from "./integrityRisk";
import {
  applyDailyXpCap,
  evaluateDrillGuard,
  getRepeatedUnitXpRate,
  normalizeDrillGuardState,
  shouldSampleIntegrityEvent,
} from "./drillAbuseGuard";
import {
  extractRecognizedCharacters,
  KanjiOcrQuestionResult,
  normalizeKanjiText,
  OcrQuestionLayout,
  processKanjiOcrResult,
} from "./kanjiOcrCore";

admin.initializeApp({
  databaseURL: "https://math-app-26c77-default-rtdb.asia-southeast1.firebasedatabase.app",
});

const db = admin.firestore();
const auth = admin.auth();
const realtimeDb = admin.database();
const STANDARD_XP_QUESTION_COUNT = 10;
const INTEGRITY_EVENT_RETENTION_DAYS = 30;
const ENFORCE_APP_CHECK = process.env.ENFORCE_APP_CHECK === "true";
const BATTLE_QUESTION_COUNT = 10;
const BATTLE_BASE_SCORE = 100;
const BATTLE_ANSWER_LIMIT_MS = 30000;
const BATTLE_MAX_SPEED_BONUS = 15;
const BATTLE_FAST_BONUS_MS = 3000;
const KANJI_BATTLE_FINALIZE_TIMEOUT_MS = 90000;
const MATH_MAX_LEVEL = 100;
const MATH_LEVEL_XP_CAP_LEVEL = 40;
const MATH_LEVEL_ICONS = [
  "📐", "✏️", "📏", "📗", "📘", "🎒", "🧮", "🖋️", "🔍", "📖",
  "🕰️", "🧭", "⚙️", "🔧", "💡", "🔋", "🖥️", "💻", "⌨️", "🖱️",
  "📡", "🔭", "🔬", "🧪", "🧫", "🧬", "📊", "📉", "📈", "📅",
  "🌱", "🌿", "🍀", "🍎", "🍏", "🌍", "🌎", "🌏", "🌑", "🌒",
  "🌓", "🌔", "🌕", "🌖", "🌗", "🌘", "☀️", "🌤️", "⛅", "🌥️",
  "🌩️", "⚡", "❄️", "🔥", "💧", "🌊", "🌬️", "🌀", "🌈", "☄️",
  "⭐", "🌟", "✨", "💫", "🔮", "🪄", "🧿", "🪬", "🪙", "🪐",
  "🛡️", "⚔️", "🗡️", "🏹", "👑", "🤴", "👸", "⚜️", "🔱", "💎",
  "💍", "🔮", "🪨", "🏆", "🏅", "🥇", "🎖️", "🚀", "🛸", "🛰️",
  "🐉", "🐲", "🦅", "🦁", "🦄", "🌋", "🌌", "🌠", "🎇", "🎆",
] as const;
const BATTLE_XP_TABLE: Record<number, number[]> = {
  2: [100, -20],
  3: [125, 0, -20],
  4: [150, 75, -20, -40],
};

const KANJI_BATTLE_LEADERBOARD_LIMIT = 40;

type DrillMode = "standard" | "wrong" | "all";
function calculateMathXpForNextLevel(level: number): number {
  const cappedLevel = Math.min(level, MATH_LEVEL_XP_CAP_LEVEL);
  return Math.floor(2.2 * Math.pow(cappedLevel, 2)) + 50;
}

type AttemptSubmittedQuestionResult = {
  questionId: string;
  questionOrder: number;
  isCorrect: boolean;
};

function clampString(value: unknown, maxLength: number): string {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function parseUserDocumentId(value: unknown): string {
  const uid = clampString(value, 128);
  if (!uid || uid.includes("/") || /[\u0000-\u001f\u007f]/.test(uid)) {
    throw new functions.https.HttpsError("invalid-argument", "A valid uid is required.");
  }
  return uid;
}

function buildLogicalDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function buildTokyoLogicalDate(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function timestampLikeToMillis(value: unknown): number | null {
  if (value instanceof Timestamp) return value.toMillis();
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value).getTime();
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (value && typeof value === "object" && "toMillis" in value) {
    const toMillis = (value as { toMillis?: unknown }).toMillis;
    if (typeof toMillis === "function") {
      const parsed = Number(toMillis.call(value));
      return Number.isFinite(parsed) ? parsed : null;
    }
  }
  return null;
}

function safeAnalyticsEventIdPart(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 120) || "unknown";
}

function normalizeEmail(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function isSchoolEmail(email: string): boolean {
  return normalizeEmail(email).endsWith("@shibaurafzk.com");
}

function hasAppAccess(context: functions.https.CallableContext): boolean {
  if (!context.auth) return false;
  const token = context.auth.token || {};
  const email = normalizeEmail(token.email);
  return token.admin === true || token.appAccess === true || isSchoolEmail(email);
}

function assertAppAccess(context: functions.https.CallableContext): void {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Authentication is required.");
  }
  if (!hasAppAccess(context)) {
    throw new functions.https.HttpsError("permission-denied", "This account is not allowed to use this service.");
  }
}

function isMathWrittenUnit(unitData: any): boolean {
  if (unitData?.drillType !== "written") return false;
  const subject = String(unitData?.subject || "").toLowerCase();
  const baseSubject = String(unitData?.baseSubject || "").toLowerCase();
  const subjectText = `${subject} ${baseSubject}`;
  return subjectText.includes("math") || subjectText.includes("数学");
}

function calculateServerScore(correctCount: number, totalAnswered: number, mode: DrillMode): number {
  if (mode === "all") {
    return totalAnswered > 0 ? Math.min(100, Math.round((correctCount / totalAnswered) * 100)) : 0;
  }

  return Math.min(100, correctCount * 10);
}

function clampScore(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return Math.min(100, Math.max(0, Math.round(numeric)));
}

function calculateWrittenXp(score: number, maxWrittenXp = 232): number {
  return Math.floor(maxWrittenXp * (clampScore(score) / 100));
}

function parseOptionalDate(value: any): Date | null {
  if (!value) return null;
  if (value?.toDate?.()) return value.toDate();
  if (typeof value === "string") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
}

function calculateLevelAndProgressServer(totalXp: number) {
  let level = 1;
  let accumulatedXp = 0;
  while (level < MATH_MAX_LEVEL) {
    const xpForNext = calculateMathXpForNextLevel(level);
    if (totalXp >= accumulatedXp + xpForNext) {
      accumulatedXp += xpForNext;
      level++;
    } else {
      const xpIntoCurrentLevel = totalXp - accumulatedXp;
      const progressPercent = Math.min(100, Math.max(0, (xpIntoCurrentLevel / xpForNext) * 100));
      return { level, currentLevelXp: xpIntoCurrentLevel, nextLevelXp: xpForNext, progressPercent };
    }
  }
  return { level: MATH_MAX_LEVEL, currentLevelXp: 0, nextLevelXp: 0, progressPercent: 100 };
}

function getTitleForLevelServer(level: number): string {
  if (level >= 100) return "Grandmaster";
  if (level >= 90) return "次世代のオイラー";
  if (level >= 80) return "数学の覇者";
  if (level >= 70) return "数学マスター";
  if (level >= 60) return "数学の賢者";
  if (level >= 50) return "芝浦の数理ハンター";
  if (level >= 40) return "数学のひらめき";
  if (level >= 30) return "論理の探求者";
  if (level >= 20) return "計算の達人";
  if (level >= 10) return "数学ビギナー";
  return "算数卒業生";
}

function clampBattleResponseMs(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return BATTLE_ANSWER_LIMIT_MS;
  return Math.min(BATTLE_ANSWER_LIMIT_MS, Math.max(0, Math.round(numeric)));
}

function calculateBattleSpeedBonus(responseMs: number): number {
  const safeResponseMs = clampBattleResponseMs(responseMs);
  if (safeResponseMs <= BATTLE_FAST_BONUS_MS) return BATTLE_MAX_SPEED_BONUS;
  if (safeResponseMs >= BATTLE_ANSWER_LIMIT_MS) return 0;
  const ratio = (BATTLE_ANSWER_LIMIT_MS - safeResponseMs) / (BATTLE_ANSWER_LIMIT_MS - BATTLE_FAST_BONUS_MS);
  return Math.max(0, Math.round(BATTLE_MAX_SPEED_BONUS * ratio));
}

function getBattleXpDelta(playerCount: number, rankIndex: number): number {
  const table = BATTLE_XP_TABLE[Math.min(4, Math.max(2, playerCount))] || BATTLE_XP_TABLE[2];
  return table[rankIndex] ?? table[table.length - 1] ?? 0;
}

function applyNonNegativeBattleXp(currentXp: unknown, xpDelta: number): number {
  const numericCurrentXp = Number(currentXp);
  const safeCurrentXp = Number.isFinite(numericCurrentXp) ? Math.max(0, numericCurrentXp) : 0;
  return Math.max(0, safeCurrentXp + xpDelta);
}

function buildAttemptSubmittedAnalyticsEvent(params: {
  now: admin.firestore.Timestamp;
  attemptId: string;
  uid: string;
  unitId: string;
  unitTitle: string;
  subject: string;
  category: string;
  score: number;
  timeSec: number;
  xpGain: number;
  correctCount: number;
  answeredCount: number;
  mode: DrillMode;
  questionResults: AttemptSubmittedQuestionResult[];
  generation: number;
  academicYear?: number;
  grade?: number | null;
  cohortYear?: number | null;
}) {
  return {
    eventType: "ATTEMPT_SUBMITTED",
    eventVersion: 1,
    occurredAt: params.now,
    logicalDate: buildLogicalDate(params.now.toDate()),
    attemptId: params.attemptId,
    uid: params.uid,
    unitId: params.unitId,
    unitTitle: params.unitTitle,
    subject: params.subject,
    category: params.category,
    score: params.score,
    timeSec: params.timeSec,
    xpGain: params.xpGain,
    correctCount: params.correctCount,
    answeredCount: params.answeredCount,
    mode: params.mode,
    source: "processDrillResult",
    questionResults: params.questionResults,
    generation: params.generation,
    ...(params.academicYear !== undefined ? { academicYear: params.academicYear } : {}),
    ...(params.grade !== undefined ? { grade: params.grade } : {}),
    ...(params.cohortYear !== undefined ? { cohortYear: params.cohortYear } : {}),
  };
}

function queueIntegritySample(
  transaction: FirebaseFirestore.Transaction,
  params: {
    uid: string;
    displayName: string;
    attemptId: string;
    unitId: string;
    unitTitle: string;
    riskScore: number;
    severity: "low" | "medium" | "high";
    signalCodes: string[];
    reasons: string[];
    metrics: Record<string, unknown>;
    now: FirebaseFirestore.Timestamp;
    totalAttemptsAtLastFlag?: number;
  },
) {
  const safeUidPart = safeAnalyticsEventIdPart(params.uid);
  const sampleWindow = Math.floor(params.now.toMillis() / (15 * 60 * 1000));
  const eventRef = db.doc(`integrity_events/${safeUidPart}_${sampleWindow}`);
  const summaryRef = db.doc(`integrity_user_summaries/${params.uid}`);
  const expireAt = Timestamp.fromDate(
    new Date(params.now.toMillis() + INTEGRITY_EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000),
  );
  const signalCounts = Object.fromEntries(
    params.signalCodes.map((code) => [code, FieldValue.increment(1)]),
  );

  transaction.set(eventRef, {
    schemaVersion: 2,
    uid: params.uid,
    actorKey: `usr_${params.uid.slice(0, 8)}`,
    displayName: params.displayName,
    attemptId: params.attemptId,
    unitId: params.unitId,
    unitTitle: params.unitTitle,
    riskScore: params.riskScore,
    severity: params.severity,
    signalCodes: params.signalCodes,
    reasons: params.reasons,
    metrics: params.metrics,
    createdAt: params.now,
    expireAt,
  }, { merge: true });

  transaction.set(summaryRef, {
    schemaVersion: 2,
    uid: params.uid,
    actorKey: `usr_${params.uid.slice(0, 8)}`,
    displayName: params.displayName,
    flaggedAttemptCount: FieldValue.increment(1),
    newEventCount: FieldValue.increment(1),
    riskPointsTotal: FieldValue.increment(params.riskScore),
    signalCounts,
    lastRiskScore: params.riskScore,
    lastSeverity: params.severity,
    lastReasons: params.reasons,
    lastUnitId: params.unitId,
    lastUnitTitle: params.unitTitle,
    lastFlaggedAt: params.now,
    ...(params.totalAttemptsAtLastFlag === undefined
      ? {}
      : { totalAttemptsAtLastFlag: params.totalAttemptsAtLastFlag }),
    reviewStatus: "unreviewed",
    updatedAt: params.now,
  }, { merge: true });
}

// ==========================================
// 1. setAdminClaim — 管理者権限の付与/剥奪
// ==========================================
export * from "./kanji";
export * from "./analyticsAggregation";
export * from "./cleanup";
export * from "./kanjiBattle";
export * from "./pushNotifications";
export * from "./adminActions";

export const setAdminClaim = functions.region("us-central1").https.onCall(async (data, context) => {
  // 呼び出し元が管理者であることを確認
  if (!context.auth?.token?.admin) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "管理者のみがこの操作を実行できます。"
    );
  }

  const { email, isAdmin } = data as { email: string; isAdmin: boolean };

  if (!email || typeof isAdmin !== "boolean") {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "email (string) と isAdmin (boolean) が必要です。"
    );
  }

  // セキュリティガード: 自分自身の権限は剥奪できない
  if (email === context.auth.token.email && !isAdmin) {
    throw new functions.https.HttpsError(
      "failed-precondition",
      "自分自身の管理者権限を剥奪することはできません。他の管理者に依頼してください。"
    );
  }

  try {
    const targetUser = await auth.getUserByEmail(email);
    
    // 1. Auth Custom Claims の更新
    await auth.setCustomUserClaims(targetUser.uid, {
      ...(targetUser.customClaims || {}),
      admin: isAdmin,
    });

    // 2. Firestore ドキュメントの同期 (互換性・UI表示用)
    await db.collection("users").doc(targetUser.uid).set({
      isAdmin: isAdmin,
      updatedAt: Timestamp.now().toDate().toISOString()
    }, { merge: true });

    return { 
      success: true, 
      message: `${email} の管理者権限を ${isAdmin ? "付与" : "剥奪"} し、Firestore データを更新しました。` 
    };
  } catch (error: any) {
    throw new functions.https.HttpsError(
      "not-found",
      `ユーザー ${email} の処理中にエラーが発生しました: ${error.message}`
    );
  }
});

// ==========================================
// 2. submitFeedback — アプリ内フィードバックの受付
// ==========================================
export const setAppAccessClaim = functions.region("us-central1").https.onCall(async (data, context) => {
  if (!context.auth?.token?.admin) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "Only admins can change app access."
    );
  }

  const email = normalizeEmail((data as any)?.email);
  const allowed = (data as any)?.allowed;
  if (!email || typeof allowed !== "boolean") {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "email (string) and allowed (boolean) are required."
    );
  }

  if (isSchoolEmail(email)) {
    throw new functions.https.HttpsError(
      "failed-precondition",
      "School domain accounts are already allowed automatically."
    );
  }

  const inviteRef = db.collection("accessInvites").doc(email);
  const now = Timestamp.now();

  try {
    const targetUser = await auth.getUserByEmail(email);
    await auth.setCustomUserClaims(targetUser.uid, {
      ...(targetUser.customClaims || {}),
      appAccess: allowed,
    });

    await db.collection("users").doc(targetUser.uid).set({
      email,
      appAccess: allowed,
      accessUpdatedAt: now.toDate().toISOString(),
      accessUpdatedBy: context.auth.token.email || context.auth.uid,
    }, { merge: true });

    if (allowed) {
      await inviteRef.delete().catch(() => undefined);
    } else {
      await inviteRef.set({
        email,
        allowed: false,
        revokedAt: now,
        revokedBy: context.auth.uid,
        revokedByEmail: context.auth.token.email || "",
      }, { merge: true });
    }

    return {
      success: true,
      status: allowed ? "granted" : "revoked",
      message: `${email} app access ${allowed ? "granted" : "revoked"}.`,
    };
  } catch (error: any) {
    if (error?.code !== "auth/user-not-found") {
      throw new functions.https.HttpsError(
        "internal",
        `Failed to update app access for ${email}: ${error.message || error}`
      );
    }

    if (!allowed) {
      await inviteRef.delete().catch(() => undefined);
      return {
        success: true,
        status: "invite-deleted",
        message: `${email} pending app access invite deleted.`,
      };
    }

    await inviteRef.set({
      email,
      allowed: true,
      createdAt: now,
      createdBy: context.auth.uid,
      createdByEmail: context.auth.token.email || "",
    }, { merge: true });

    return {
      success: true,
      status: "invited",
      message: `${email} is not registered yet. A pending app access invite was saved.`,
    };
  }
});

export const claimAppAccessFromInvite = functions.region("us-central1").https.onCall(async (_data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Authentication is required.");
  }

  const email = normalizeEmail(context.auth.token.email);
  if (!email) {
    throw new functions.https.HttpsError("failed-precondition", "The signed-in account has no email.");
  }

  if (hasAppAccess(context)) {
    return { granted: true, alreadyAllowed: true };
  }

  const inviteRef = db.collection("accessInvites").doc(email);
  const inviteSnap = await inviteRef.get();
  const invite = inviteSnap.data();
  if (!inviteSnap.exists || invite?.allowed !== true) {
    return { granted: false };
  }

  const userRecord = await auth.getUser(context.auth.uid);
  await auth.setCustomUserClaims(context.auth.uid, {
    ...(userRecord.customClaims || {}),
    appAccess: true,
  });

  const now = Timestamp.now();
  await db.collection("users").doc(context.auth.uid).set({
    uid: context.auth.uid,
    email,
    displayName: context.auth.token.name || "",
    appAccess: true,
    accessUpdatedAt: now.toDate().toISOString(),
    accessUpdatedBy: "invite",
  }, { merge: true });

  await inviteRef.set({
    claimedAt: now,
    claimedBy: context.auth.uid,
    allowed: false,
  }, { merge: true });

  return { granted: true };
});

export const submitFeedback = functions.region("us-central1").https.onCall(async (data, context) => {
  assertAppAccess(context);
  const authContext = context.auth!;

  const message = clampString((data as any)?.message, 1000);
  const pagePath = clampString((data as any)?.pagePath, 200) || "/";
  const userAgent = clampString((data as any)?.userAgent, 300);

  if (message.length < 2) {
    throw new functions.https.HttpsError("invalid-argument", "フィードバック本文を入力してください。");
  }

  const now = Timestamp.now();
  await db.collection("user_feedback").add({
    message,
    pagePath,
    userAgent,
    source: "formix",
    status: "new",
    uid: authContext.uid,
    userName: authContext.token?.name || "",
    userEmail: authContext.token?.email || "",
    createdAt: now,
    updatedAt: now,
  });

  return { success: true };
});

// ==========================================
// 3. processDrillResult — 演習結果の統合処理
// ==========================================
// 選択肢をパース（Firestore の options フィールドが文字列の場合も対応）
export const submitWrittenGradingFeedback = functions
  .region("us-central1")
  .runWith({ invoker: "public" })
  .https.onCall(async (data, context) => {
  assertAppAccess(context);
  const authContext = context.auth!;

  const payload = data as any;
  const unitId = clampString(payload?.unitId, 120);
  const attemptId = clampString(payload?.attemptId, 120);
  const questionId = clampString(payload?.questionId, 120);
  const unitTitle = clampString(payload?.unitTitle, 200);
  const questionText = clampString(payload?.questionText, 1000);
  const message = clampString(payload?.message, 1000);
  const score = clampScore(payload?.score);
  const rating = clampString(payload?.rating, 40);
  const strictness = clampString(payload?.strictness, 40);
  const usefulness = clampString(payload?.usefulness, 40);
  const clarity = clampString(payload?.clarity, 40);
  const allowedRatings = new Set(["helpful", "partly_helpful", "not_helpful"]);
  const allowedStrictness = new Set(["too_lenient", "appropriate", "too_strict", "unsure"]);
  const allowedUsefulness = new Set(["very_useful", "somewhat_useful", "not_useful"]);
  const allowedClarity = new Set(["clear", "somewhat_unclear", "unclear"]);

  if (!unitId || !attemptId || !questionId) {
    throw new functions.https.HttpsError("invalid-argument", "必要な情報が不足しています。");
  }
  if (!allowedRatings.has(rating) || !allowedStrictness.has(strictness) || !allowedUsefulness.has(usefulness) || !allowedClarity.has(clarity)) {
    throw new functions.https.HttpsError("invalid-argument", "フィードバック項目が不正です。");
  }

  const uid = authContext.uid;
  const attemptRef = db.doc(`users/${uid}/attempts/${attemptId}`);
  const attemptSnap = await attemptRef.get();
  if (!attemptSnap.exists || attemptSnap.data()?.type !== "written" || attemptSnap.data()?.unitId !== unitId) {
    throw new functions.https.HttpsError("permission-denied", "対象の記述式結果が確認できません。");
  }

  const now = Timestamp.now();
  await db.collection("written_grading_feedback").doc(`${uid}_${attemptId}`).set({
    feedbackType: "written_grading",
    status: "new",
    uid,
    userName: authContext.token?.name || "",
    userEmail: authContext.token?.email || "",
    unitId,
    unitTitle,
    questionId,
    questionText,
    attemptId,
    score,
    rating,
    strictness,
    usefulness,
    clarity,
    message,
    rubricScores: Array.isArray(payload?.rubricScores) ? payload.rubricScores.slice(0, 10).map((item: any) => ({
      label: clampString(item?.label, 80),
      score: clampScore(item?.score),
      maxScore: Math.max(0, Math.min(100, Math.round(Number(item?.maxScore) || 0))),
    })) : [],
    source: "written_result",
    createdAt: now,
    updatedAt: now,
  });

  return { success: true };
  });

function parseOptionsServer(options: any): string[] {
  if (Array.isArray(options)) return options.map(String);
  if (typeof options === "string") {
    try {
      const parsed = JSON.parse(options);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return options.trim() ? options.split(",").map((s: string) => s.trim()) : [];
    }
  }
  return [];
}

function hashString(value: string): number {
  let hash = 0;
  for (let index = 0; index < value.length; index++) {
    hash = ((hash << 5) - hash) + value.charCodeAt(index);
    hash |= 0;
  }
  return Math.abs(hash);
}

function uniqueStrings(values: string[]): string[] {
  return Array.from(new Set(values.map((value) => String(value || "").trim()).filter(Boolean)));
}

function getKanjiQuestionAnswer(question: any): string {
  if (typeof question.answer === "string" && question.answer.trim()) {
    return question.answer.trim();
  }
  const parsedOptions = parseOptionsServer(question.options);
  const answerIndex = Number(question.answer_index) - 1;
  if (Number.isInteger(answerIndex) && answerIndex >= 0 && answerIndex < parsedOptions.length) {
    return parsedOptions[answerIndex] || "";
  }
  return "";
}

function sortQuestionsServer(questions: any[]): any[] {
  return [...questions].sort((a, b) => {
    const aOrder = Number(a?.order);
    const bOrder = Number(b?.order);
    const aHasOrder = Number.isFinite(aOrder);
    const bHasOrder = Number.isFinite(bOrder);
    if (aHasOrder && bHasOrder && aOrder !== bOrder) return aOrder - bOrder;
    if (aHasOrder !== bHasOrder) return aHasOrder ? -1 : 1;
    return String(a?.id || "").localeCompare(String(b?.id || ""), "ja", { numeric: true });
  });
}

function seededRandom(seed: string): () => number {
  let state = hashString(seed) || 1;
  return () => {
    state = Math.imul(state ^ (state >>> 15), state | 1);
    state ^= state + Math.imul(state ^ (state >>> 7), state | 61);
    return ((state ^ (state >>> 14)) >>> 0) / 4294967296;
  };
}

function seededFisherYatesShuffle<T>(items: T[], seed: string): T[] {
  const shuffled = [...items];
  const random = seededRandom(seed);
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

function selectKanjiBattleQuestions(unitQuestions: any[], roomId: string): any[] {
  return seededFisherYatesShuffle(unitQuestions, `kanji-battle:${roomId}`).slice(0, BATTLE_QUESTION_COUNT);
}

async function loadUnitQuestions(unitId: string, unitData: any, includeInactive = false): Promise<any[]> {
  const embeddedQuestions = Array.isArray(unitData.questions) ? unitData.questions : [];
  const questions = embeddedQuestions.length > 0
    ? embeddedQuestions
    : (await db.collection(`units/${unitId}/questions`).get()).docs.map(doc => ({ id: doc.id, ...doc.data() }));
  return sortQuestionsServer(includeInactive ? questions : filterActiveQuestionsServer(questions));
}

function buildKanjiBattleOptions(question: any, allQuestions: any[], roomId: string): { options: string[]; answerIndex: number } {
  const correctAnswer = getKanjiQuestionAnswer(question);
  const distractors = uniqueStrings([
    ...parseOptionsServer(question.options),
    ...allQuestions.map(getKanjiQuestionAnswer),
  ]).filter((option) => option !== correctAnswer);
  const options = uniqueStrings([correctAnswer, ...distractors]).slice(0, 4);
  const sortedOptions = options.sort((a, b) =>
    hashString(`${roomId}:${question.id}:${a}`) - hashString(`${roomId}:${question.id}:${b}`)
  );
  return {
    options: sortedOptions,
    answerIndex: sortedOptions.indexOf(correctAnswer),
  };
}

async function assertKanjiBattleAccess(uid: string) {
  const userSnap = await db.doc(`users/${uid}`).get();
  const userData = userSnap.exists ? userSnap.data() || {} : {};
  if (userData.kanjiAccessBlocked === true || userData.kanjiAccessGranted !== true) {
    throw new functions.https.HttpsError("permission-denied", "Kanji mode access is required.");
  }
}

function isKanjiUnit(unitData: any): boolean {
  return unitData.subject === "kanji" || unitData.subject === "漢字" || unitData.baseSubject === "漢字";
}

async function loadKanjiRoomQuestions(room: any, roomId: string): Promise<any[]> {
  if (room.unitId === ALL_KANJI_UNIT_ID) return loadPoolQuestions(room);
  const unitId = clampString(room.unitId, 120);
  if (!unitId) throw new functions.https.HttpsError('failed-precondition', 'Battle room has no unit id.');
  const unitDoc = await db.doc(`units/${unitId}`).get();
  const unitData = unitDoc.data();
  if (!unitData || !isKanjiUnit(unitData)) throw new functions.https.HttpsError('failed-precondition', '漢字単元が見つかりません。');
  return selectKanjiBattleQuestions(await loadUnitQuestions(unitId, unitData), roomId);
}

export const getKanjiBattleQuestions = functions.region("us-central1").https.onCall(async (data, context) => {
  assertAppAccess(context);
  const callerUid = context.auth!.uid;
  await assertKanjiBattleAccess(callerUid);

  const roomId = clampString((data as any)?.roomId, 12);
  if (!/^\d{4,8}$/.test(roomId)) {
    throw new functions.https.HttpsError("invalid-argument", "Invalid room id.");
  }

  const roomSnap = await realtimeDb.ref(`kanjiBattleRooms/${roomId}`).get();
  if (!roomSnap.exists()) {
    throw new functions.https.HttpsError("not-found", "Kanji battle room was not found.");
  }

  const room = roomSnap.val() || {};
  if (!room.participants?.[callerUid]) {
    throw new functions.https.HttpsError("permission-denied", "Only room participants can load battle questions.");
  }

  const selectedQuestions = await loadKanjiRoomQuestions(room, roomId);

  if (selectedQuestions.length < BATTLE_QUESTION_COUNT) {
    throw new functions.https.HttpsError("failed-precondition", "Kanji battle unit does not have enough questions.");
  }

  // 正解（answer/answer_index）はクライアントに送らない。問題文・画像・文字数のみ返す
  const includeAnswerForAdmin = context.auth?.token?.admin === true;
  const questions = selectedQuestions.map((question) => {
    let resolvedAnswer = "";
    if (question.answer_index !== undefined && Array.isArray(question.options)) {
      resolvedAnswer = (question.options as string[])[Number(question.answer_index) - 1] || "";
    } else if (typeof question.answer === "string") {
      resolvedAnswer = question.answer;
    }
    const normalized = normalizeKanjiText(resolvedAnswer);
    const expectedCharCount = Math.max(1, Array.from(normalized).length || 1);
    return {
      id: String(question.id),
      question_text: String(question.question_text || ""),
      image_url: question.image_url || null,
      expectedCharCount,
      ...(includeAnswerForAdmin ? { answer: resolvedAnswer } : {}),
    };
  });

  if (room.schemaVersion === 2) {
    await mutateKanjiRoom(roomId, current => {
      const p = kanjiMember(current, callerUid);
      if (current.matchId !== room.matchId) throw new functions.https.HttpsError("failed-precondition", "Battle changed.");
      const ids = questions.map(q => q.id);
      if (current.questionIds && JSON.stringify(current.questionIds) !== JSON.stringify(ids)) {
        throw new functions.https.HttpsError("failed-precondition", "問題が変更されました。ルームを作り直してください。");
      }
      if (p.questionsReady) return current;
      current.questionIds = ids;
      p.questionsReady = true;
      return touchKanjiRoom(current, Date.now());
    });
  }
  return { questions };
});

// ==========================================
// submitKanjiBattleOcr — 漢字対戦の手書き画像をOCR採点してRTDBに書き込む
// 通常演習の recognizeKanjiBatch と同一の OCR ロジックを kanjiOcrCore 経由で使用する
// ==========================================
export const submitKanjiBattleOcr = functions
  .region("us-central1")
  .runWith({ timeoutSeconds: 120, memory: "1GB" })
  .https.onCall(async (data, context) => {
    assertAppAccess(context);
    const callerUid = context.auth!.uid;
    await assertKanjiBattleAccess(callerUid);

    const { roomId: rawRoomId, composedImageBase64, layout, questionIds } = data as {
      roomId: string;
      composedImageBase64: string;
      layout: OcrQuestionLayout[];
      questionIds: string[];
    };

    const roomId = clampString(rawRoomId, 12);
    if (!/^\d{4,8}$/.test(roomId)) {
      throw new functions.https.HttpsError("invalid-argument", "Invalid room id.");
    }
    if (
      typeof composedImageBase64 !== "string" ||
      composedImageBase64.length === 0 ||
      composedImageBase64.length > 4_500_000 ||
      !Array.isArray(layout) ||
      layout.length > 20 ||
      !Array.isArray(questionIds)
    ) {
      throw new functions.https.HttpsError("invalid-argument", "composedImageBase64, layout, questionIds are required.");
    }

    // 1. ルーム確認
    const roomSnap = await realtimeDb.ref(`kanjiBattleRooms/${roomId}`).get();
    if (!roomSnap.exists()) {
      throw new functions.https.HttpsError("not-found", "Kanji battle room was not found.");
    }
    const room = roomSnap.val() || {};
    if (!room.participants?.[callerUid]) {
      throw new functions.https.HttpsError("permission-denied", "Only room participants can submit OCR.");
    }
    if (room.status !== "completed") {
      throw new functions.https.HttpsError("failed-precondition", "Battle is not completed yet.");
    }

    // 2. 単元の問題データ取得（正解情報はサーバーのみ保持）
    const battleQuestions = await loadKanjiRoomQuestions(room, roomId);

    // questionIds の検証（クライアント送信値が正しいルームの問題と一致するか）
    const expectedQuestionIds = battleQuestions.map((q) => String(q.id));
    const submittedQuestionIds = questionIds.map((id) => String(id));
    if (
      submittedQuestionIds.length !== expectedQuestionIds.length ||
      !submittedQuestionIds.every((id, index) => id === expectedQuestionIds[index])
    ) {
      throw new functions.https.HttpsError("invalid-argument", "questionIds do not match the battle unit.");
    }
    const questionMap = new Map(battleQuestions.map((q) => [String(q.id), q]));
    const orderedQuestions = submittedQuestionIds
      .map((id) => questionMap.get(String(id)))
      .filter(Boolean) as typeof battleQuestions;

    // 3. 入力検証後、Vision API の前に処理権をトランザクションで確保する。
    const idempotencyRef = db.doc(`kanji_battle_ocr/${roomId}_${callerUid}`);
    const claimId = randomUUID();
    const roomMatchId = String(room.matchId || "");
    const claimResult = await db.runTransaction(async (transaction) => {
      const markerSnap = await transaction.get(idempotencyRef);
      const marker = markerSnap.exists ? markerSnap.data() || {} : {};
      const isSameMatch = !roomMatchId || !marker.matchId || marker.matchId === roomMatchId;
      if (isSameMatch && marker.status === "completed") return "completed" as const;

      const startedAtMs = marker.startedAt instanceof Timestamp
        ? marker.startedAt.toMillis()
        : 0;
      if (isSameMatch && marker.status === "processing" && Date.now() - startedAtMs < 3 * 60 * 1000) {
        return "processing" as const;
      }

      transaction.set(idempotencyRef, {
        roomId,
        matchId: roomMatchId,
        uid: callerUid,
        claimId,
        status: "processing",
        startedAt: Timestamp.now(),
      });
      return "claimed" as const;
    });
    if (claimResult === "completed") {
      return { success: true, alreadySubmitted: true };
    }
    if (claimResult === "processing") {
      throw new functions.https.HttpsError("aborted", "OCR submission is already being processed.");
    }

    const releaseIdempotencyClaim = async () => {
      await db.runTransaction(async (transaction) => {
        const markerSnap = await transaction.get(idempotencyRef);
        if (markerSnap.data()?.claimId === claimId && markerSnap.data()?.status === "processing") {
          transaction.delete(idempotencyRef);
        }
      }).catch(() => undefined);
    };

    try {
      // 4. Vision API 呼び出し（recognizeKanjiBatch と同一の設定）
      const visionClient = new ImageAnnotatorClient();
      const base64Data = composedImageBase64.replace(/^data:image\/\w+;base64,/, "");
      let visionResult: any;
      try {
        const [result] = await visionClient.documentTextDetection({
          image: { content: base64Data },
          imageContext: { languageHints: ["ja"] },
        });
        visionResult = result;
      } catch (e: any) {
        console.error("Vision API Error (battle OCR):", e);
        throw new functions.https.HttpsError("internal", "画像認識処理中にエラーが発生しました。");
      }

      // 5. 文字抽出 → 正誤判定（kanjiOcrCore の共通関数を使用）
      const recognizedCharacters = extractRecognizedCharacters(visionResult);
      const ocrResults: KanjiOcrQuestionResult[] =
        processKanjiOcrResult(recognizedCharacters, orderedQuestions, layout);

      // 6. 問題ごとのresponseMs をRTDBから読む（クライアント送信値は信頼しない）
      const responseMsPromises = questionIds.map((_, qi) =>
        realtimeDb.ref(`kanjiBattleRooms/${roomId}/questionAnswers/${qi}/${callerUid}`).get()
      );
      const responseMsSnaps = await Promise.all(responseMsPromises);
      const responseMsMap: number[] = responseMsSnaps.map((snap) =>
        clampBattleResponseMs(snap.exists() && (room.schemaVersion !== 2 || snap.val()?.serverVerified === true) ? snap.val()?.responseMs : null)
      );

      // 7. 問題ごとのスコア計算
      let totalScore = 0;
      let correctCount = 0;
      let totalTimeMs = 0;
      const questionResults = ocrResults.map((result, qi) => {
        const responseMs = responseMsMap[qi] ?? BATTLE_ANSWER_LIMIT_MS;
        const accepted = room.schemaVersion !== 2 || responseMsSnaps[qi]?.val()?.serverVerified === true;
        result.isCorrect = result.isCorrect && accepted;
        const baseScore = result.isCorrect ? BATTLE_BASE_SCORE : 0;
        const speedBonus = result.isCorrect ? calculateBattleSpeedBonus(responseMs) : 0;
        const questionScore = baseScore + speedBonus;

        totalScore += questionScore;
        if (result.isCorrect) correctCount += 1;
        totalTimeMs += responseMs;

        return {
          questionId: result.questionId,
          questionText: String(orderedQuestions[qi]?.question_text || ""),
          recognizedText: result.recognizedText,
          correctText: result.correctText,
          isCorrect: result.isCorrect,
          responseMs,
          baseScore,
          speedBonus,
          questionScore,
        };
      });

      // 8. RTDB の playerScores に書き込む
      await realtimeDb.ref(`kanjiBattleRooms/${roomId}/playerScores/${callerUid}`).set({
        score: totalScore,
        correctCount,
        totalQuestions: BATTLE_QUESTION_COUNT,
        totalTimeMs,
        questionResults,
        submittedAt: ServerValue.TIMESTAMP,
      });

      // 9. べき等マーカーを Firestore に書き込む
      await idempotencyRef.set({
        roomId,
        matchId: roomMatchId,
        uid: callerUid,
        status: "completed",
        score: totalScore,
        correctCount,
        submittedAt: Timestamp.now(),
      });

      return { success: true, alreadySubmitted: false };
    } catch (err) {
      await releaseIdempotencyClaim();
      throw err;
    }
  });

// ==========================================
// finalizeKanjiBattleRoom — playerScores を集計して結果・XP を確定する
// ==========================================
export const finalizeKanjiBattleRoom = functions.region("us-central1").https.onCall(async (data, context) => {
  assertAppAccess(context);
  const callerUid = context.auth!.uid;
  await assertKanjiBattleAccess(callerUid);

  const roomId = clampString((data as any)?.roomId, 12);
  if (!/^\d{4,8}$/.test(roomId)) {
    throw new functions.https.HttpsError("invalid-argument", "Invalid room id.");
  }

  const roomRef = realtimeDb.ref(`kanjiBattleRooms/${roomId}`);
  const roomSnap = await roomRef.get();
  if (!roomSnap.exists()) {
    throw new functions.https.HttpsError("not-found", "Kanji battle room was not found.");
  }

  const room = roomSnap.val() || {};
  if (!room.participants?.[callerUid]) {
    throw new functions.https.HttpsError("permission-denied", "Only room participants can finalize this battle.");
  }
  if (room.status !== "completed") {
    throw new functions.https.HttpsError("failed-precondition", "Battle is not completed yet.");
  }
  if (room.finalizedAt && room.results) {
    return { success: true, alreadyFinalized: true };
  }

  const unitId = clampString(room.unitId, 120);
  if (!unitId) {
    throw new functions.https.HttpsError("failed-precondition", "Battle room has no unit id.");
  }

  const participants = Object.values(room.participants || {}) as Array<{ uid?: string; name?: string; abandoned?: boolean }>;
  const validParticipants = participants
    .filter((participant) => participant.uid)
    .slice(0, 4)
    .map((participant) => ({
      uid: String(participant.uid),
      name: clampString(participant.name, 80) || "Player",
      abandoned: participant.abandoned === true,
    }));

  if (validParticipants.length < 2) {
    await roomRef.update({
      status: "cancelled",
      phase: "completed",
      cancellationReason: "not-enough-participants",
      cancelledAt: ServerValue.TIMESTAMP,
      updatedAt: ServerValue.TIMESTAMP,
    });
    return { success: true, cancelled: true, reason: "not-enough-participants" };
  }

  // playerScores を RTDB から読む（submitKanjiBattleOcr が書き込んだスコア）
  const playerScoresSnap = await realtimeDb.ref(`kanjiBattleRooms/${roomId}/playerScores`).get();
  const playerScores: Record<string, any> = playerScoresSnap.val() || {};
  const activeParticipantIds = validParticipants
    .filter((participant) => !participant.abandoned)
    .map((participant) => participant.uid);
  const allActivePlayersHaveScores = activeParticipantIds.every((uid) => !!playerScores[uid]);
  const completedAt = Number(room.completedAt || 0);
  const finalizeTimedOut = completedAt > 0 && Date.now() - completedAt > KANJI_BATTLE_FINALIZE_TIMEOUT_MS;

  if (!allActivePlayersHaveScores && !finalizeTimedOut) {
    throw new functions.https.HttpsError("failed-precondition", "Battle scores are not ready yet.");
  }

  const resultEntries = validParticipants.map((participant) => {
    const ps = playerScores[participant.uid];
    if (participant.abandoned || !ps) {
      return {
        uid: participant.uid,
        name: participant.name,
        totalScore: 0,
        correctCount: 0,
        totalQuestions: BATTLE_QUESTION_COUNT,
        totalTimeMs: BATTLE_ANSWER_LIMIT_MS * BATTLE_QUESTION_COUNT,
        abandoned: true,
        finishedAt: ServerValue.TIMESTAMP,
      };
    }
    return {
      uid: participant.uid,
      name: participant.name,
      totalScore: Number(ps.score || 0),
      correctCount: Number(ps.correctCount || 0),
      totalQuestions: BATTLE_QUESTION_COUNT,
      totalTimeMs: Number(ps.totalTimeMs || 0),
      abandoned: false,
      finishedAt: ServerValue.TIMESTAMP,
    };
  }).sort((a, b) => {
    if (a.abandoned !== b.abandoned) return a.abandoned ? 1 : -1;
    if (b.totalScore !== a.totalScore) return b.totalScore - a.totalScore;
    if (a.totalTimeMs !== b.totalTimeMs) return a.totalTimeMs - b.totalTimeMs;
    return a.uid.localeCompare(b.uid);
  });

  const results: Record<string, any> = {};
  resultEntries.forEach((entry, index) => {
    const rankIndex = entry.abandoned ? validParticipants.length - 1 : index;
    results[entry.uid] = {
      ...entry,
      rank: entry.abandoned ? validParticipants.length : index + 1,
      xpDelta: getBattleXpDelta(validParticipants.length, rankIndex),
    };
  });

  const roomGrade = normalizeUnitGrade(room.grade, 1);

  const finalizeResult = await db.runTransaction(async (transaction) => {
    const markerRef = db.collection("kanji_battle_results").doc(roomId);
    const markerSnap = await transaction.get(markerRef);
    if (markerSnap.exists) {
      const markerData = markerSnap.data() || {};
      return {
        alreadyFinalized: true,
        results: markerData.results || results,
        finalizedAt: markerData.finalizedAt || Timestamp.now(),
      };
    }

    const now = Timestamp.now();
    const leaderboardRef = db.doc(`leaderboards/${kanjiBattleLeaderboardDocId(roomGrade)}`);
    const leaderboardSnap = await transaction.get(leaderboardRef);
    let battleRankings: any[] = leaderboardSnap.exists ? (leaderboardSnap.data()?.rankings || []) : [];
    const userSnapshots = await Promise.all(
      resultEntries.map((entry) => transaction.get(db.doc(`users/${entry.uid}`)))
    );
    resultEntries.forEach((entry, index) => {
      const rankIndex = entry.abandoned ? validParticipants.length - 1 : index;
      const xpDelta = getBattleXpDelta(validParticipants.length, rankIndex);
      const userRef = db.doc(`users/${entry.uid}`);
      const userData = userSnapshots[index].exists ? userSnapshots[index].data() || {} : {};
      const currentStats = userData.kanjiBattleStats || {};
      const nextXp = applyNonNegativeBattleXp(currentStats.xp, xpDelta);
      const nextWins = Number(currentStats.wins || currentStats.totalWins || userData.kanjiBattleWins || 0)
        + (index === 0 && !entry.abandoned ? 1 : 0);
      const nextTotalBattles = Number(currentStats.totalBattles || 0) + 1;
      const storedBadges = userData.kanjiSeasonBadges && typeof userData.kanjiSeasonBadges === "object"
        ? Object.values(userData.kanjiSeasonBadges) as any[]
        : [];
      const badges = [...storedBadges];
      if (!badges.some((badge: any) => badge?.seasonId === "season1") && (userData.kanjiSeason1Badge || userData.kanjiSeason1Certified === true)) {
        badges.push(userData.kanjiSeason1Badge || {
          seasonId: "season1",
          seasonNumber: 1,
          label: "Season 1 認証",
          badgeImageUrl: "/images/kanji-season1-badge.png",
        });
      }
      badges.sort((a: any, b: any) => Number(b.seasonNumber || 0) - Number(a.seasonNumber || 0));
      transaction.set(userRef, {
        kanjiBattleStats: {
          xp: nextXp,
          wins: FieldValue.increment(index === 0 && !entry.abandoned ? 1 : 0),
          totalBattles: FieldValue.increment(1),
          lastBattleAt: now,
        },
      }, { merge: true });

      const participantAcademic = resolveEffectiveAcademicProfile(userData);
      battleRankings = battleRankings.filter((ranking: any) => ranking.uid !== entry.uid);
      if (participantAcademic.roleCategory !== "teacher") {
        const leaderboardEntry = {
          uid: entry.uid,
          name: publicRankingName(entry.name || userData.displayName),
          xp: nextXp,
          wins: nextWins,
          totalBattles: nextTotalBattles,
          icon: userData.icon || userData.kanjiIcon || "",
          badges,
          lastBattleAt: now.toDate().toISOString(),
        };
        battleRankings.push(leaderboardEntry);
      }
    });
    battleRankings.sort((a: any, b: any) => {
      if (Number(b.xp || 0) !== Number(a.xp || 0)) return Number(b.xp || 0) - Number(a.xp || 0);
      if (Number(b.wins || 0) !== Number(a.wins || 0)) return Number(b.wins || 0) - Number(a.wins || 0);
      return String(a.name || "").localeCompare(String(b.name || ""), "ja");
    });
    battleRankings = battleRankings.slice(0, KANJI_BATTLE_LEADERBOARD_LIMIT);
    transaction.set(leaderboardRef, {
      rankings: battleRankings,
      updatedAt: now.toDate().toISOString(),
    }, { merge: true });
    transaction.set(markerRef, {
      roomId,
      unitId,
      grade: roomGrade,
      hostUid: room.hostUid,
      playerCount: validParticipants.length,
      results,
      finalizedAt: now,
      finalizedBy: callerUid,
    });
    return { alreadyFinalized: false, results, finalizedAt: now };
  });

  await roomRef.update({
    results: finalizeResult.results,
    finalizedAt: ServerValue.TIMESTAMP,
    finalizedBy: callerUid,
  });

  return { success: true, alreadyFinalized: finalizeResult.alreadyFinalized, playerCount: validParticipants.length };
});

export const processDrillResult = functions
  .region("us-central1")
  .runWith({ enforceAppCheck: ENFORCE_APP_CHECK })
  .https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "認証が必要です。");
  }

  // ドメイン制限: フロントエンドと同じルールをサーバーでも強制
  const callerEmail = context.auth.token.email || "";
  const isAllowedDomain = callerEmail.endsWith("@shibaurafzk.com");
  const isIndividualAllowed = context.auth.token.admin === true || context.auth.token.appAccess === true;
  if (!isAllowedDomain && !isIndividualAllowed) {
    throw new functions.https.HttpsError("permission-denied", "このサービスの対象外アカウントです。");
  }

  const { attemptId, unitId: rawUnitId, time: rawTime, answers, mode: rawMode } = data as any;
  const rawAttemptId = typeof attemptId === "string" ? attemptId.trim() : "";
  if (rawAttemptId && !/^[A-Za-z0-9_-]{8,120}$/.test(rawAttemptId)) {
    throw new functions.https.HttpsError("invalid-argument", "attemptId の形式が不正です。");
  }
  const unitId = (rawUnitId || "").trim();
  const drillMode: DrillMode = rawMode === "all" ? "all" : rawMode === "wrong" ? "wrong" : "standard";

  // time の検証: 1秒以上 86400秒以下（クライアント改ざん防止）
  const rawTimeNumber = Number(rawTime);
  const time = Math.max(1, Math.round(rawTimeNumber));
  if (!unitId || !Number.isFinite(rawTimeNumber) || rawTimeNumber < 0 || time > 86400 || !Array.isArray(answers)) {
    console.error("[processDrillResult] Missing required parameters", { unitId, rawTime, answers });
    throw new functions.https.HttpsError("invalid-argument", "必要なパラメータが不足しています。");
  }

  console.log(`[processDrillResult] Started for unitId: ${unitId}, uid: ${context.auth.uid}`);
  console.log(`[processDrillResult] Data summary: time=${time}, answers=${answers?.length}`);

  let safeAnswers: Array<{
    questionId: string;
    answerType: "selected" | "unknown";
    selectedOptionText?: string;
  }> = answers.map((answer: any) => {
    const rawAnswerType = answer?.answerType;
    if (rawAnswerType !== undefined && rawAnswerType !== "selected" && rawAnswerType !== "unknown") {
      throw new functions.https.HttpsError("invalid-argument", "回答形式が不正です。");
    }
    const answerType = rawAnswerType === "unknown" ? "unknown" : "selected";
    return {
      questionId: String(answer?.questionId || ""),
      answerType,
      ...(answerType === "selected"
        ? { selectedOptionText: String(answer?.selectedOptionText ?? "") }
        : {}),
    };
  });
  if (safeAnswers.length === 0) {
    throw new functions.https.HttpsError("invalid-argument", "回答が1件もありません。");
  }

  const uid = context.auth.uid;
  const userName = publicRankingName(context.auth.token.name);
  const now = Timestamp.now();
  const dateStr = now.toDate().toISOString();

  // ==========================================
  // --- 1. サーバー側入力検証（改ざん防止）---
  // 問題ID照合・正誤判定・スコア計算・XP計算をすべてサーバーで行う
  // ==========================================

  // 1-1. 単元ドキュメント取得と問題マップの構築
  const unitDoc = await db.doc(`units/${unitId}`).get();
  if (!unitDoc.exists) {
    throw new functions.https.HttpsError("not-found", "指定された単元が見つかりません。");
  }
  const unitData = unitDoc.data()!;
  if (unitData.drillType === "written" || isKanjiUnit(unitData)) {
    throw new functions.https.HttpsError("failed-precondition", "この単元は通常の数学演習では提出できません。");
  }
  // unitTitle はサーバー側の値を使用（クライアント送信値は信頼しない）
  const unitTitle: string = unitData.title || unitId;
  const unitSubject: string = unitData.subject || "数学";
  const unitCategory: string = unitData.category || "その他";
  const unitGrade: number = normalizeUnitGrade(unitData.grade, 1);
  const unitQuestions = await loadUnitQuestions(unitId, unitData, drillMode === "all");
  if (safeAnswers.length > unitQuestions.length) {
    throw new functions.https.HttpsError("invalid-argument", "回答数が問題数を超えています。");
  }
  if (drillMode === "standard") {
    const expectedStandardCount = Math.min(STANDARD_XP_QUESTION_COUNT, unitQuestions.length);
    if (safeAnswers.length !== expectedStandardCount) {
      throw new functions.https.HttpsError("invalid-argument", "標準演習の回答数が規定数と一致しません。");
    }
  }

  // 問題ID → 問題データ（parsedOptions 付き）のマップ
  const unitQuestionMap = new Map<string, any>();
  for (const q of unitQuestions) {
    unitQuestionMap.set(String(q.id), { ...q, parsedOptions: parseOptionsServer(q.options) });
  }

  // 1-2. 問題ID照合：送信された全問題IDが当該単元に実在するか確認
  const invalidIds = safeAnswers
    .map(a => String(a.questionId))
    .filter(id => !unitQuestionMap.has(id));
  if (invalidIds.length > 0) {
    console.warn(`[processDrillResult] Invalid question IDs from uid=${uid}:`, invalidIds);
    const invalidDisplayName = clampString(context.auth.token?.name, 80)
      || `利用者 ${uid.slice(0, 8)}`;
    await db.runTransaction(async (transaction) => {
      const userRef = db.doc(`users/${uid}`);
      const userSnap = await transaction.get(userRef);
      const userData = userSnap.data() || {};
      const logicalDate = buildTokyoLogicalDate(now.toDate());
      const guard = normalizeDrillGuardState(
        userData.integrityGuardV1,
        logicalDate,
        timestampLikeToMillis,
      );
      if (!shouldSampleIntegrityEvent(guard.lastSampledAtMs, now.toMillis())) return;

      transaction.set(userRef, {
        integrityGuardV1: {
          logicalDate,
          acceptedAttempts: guard.acceptedAttempts,
          earnedXp: guard.earnedXp,
          consecutiveBurstCount: guard.consecutiveBurstCount,
          lastAcceptedAt: guard.lastAcceptedAtMs === null
            ? null
            : Timestamp.fromMillis(guard.lastAcceptedAtMs),
          lastSampledAt: now,
        },
      }, { merge: true });
      queueIntegritySample(transaction, {
        uid,
        displayName: invalidDisplayName,
        attemptId: typeof attemptId === "string" ? attemptId.slice(0, 120) : "invalid",
        unitId,
        unitTitle,
        riskScore: 100,
        severity: "high",
        signalCodes: ["invalid_question_ids"],
        reasons: [`存在しない問題IDを${invalidIds.length}件送信`],
        metrics: { timeSec: time, invalidQuestionIdCount: invalidIds.length },
        now,
      });
    });
    throw new functions.https.HttpsError("invalid-argument", "不正な問題IDが含まれています。");
  }

  const uniqueQuestionIds = new Set(safeAnswers.map((answer) => answer.questionId));
  if (uniqueQuestionIds.size !== safeAnswers.length) {
    throw new functions.https.HttpsError("invalid-argument", "同じ問題に複数回答することはできません。");
  }

  if (drillMode === "all") {
    const activeAnswers = completeActiveAnswers(unitQuestions, safeAnswers);
    if (!activeAnswers) {
      throw new functions.https.HttpsError("failed-precondition", "全問分の回答がそろっていません。問題が更新された場合は演習を開き直してください。");
    }
    safeAnswers = activeAnswers;
  }

  const hasInvalidSelectedOption = safeAnswers.some((answer) => {
    if (answer.answerType === "unknown") return false;
    const question = unitQuestionMap.get(answer.questionId);
    return !question?.parsedOptions.some(
      (option: unknown) => String(option) === String(answer.selectedOptionText),
    );
  });
  if (hasInvalidSelectedOption) {
    throw new functions.https.HttpsError("invalid-argument", "選択肢にない回答が含まれています。");
  }

  // 1-3. サーバー側で正誤判定・スコア計算・XP計算を実施
  const safeCorrectQuestions: any[] = [];
  const safeWrongQuestions: any[] = [];
  const answerOrderForCombo: boolean[] = [];
  const questionResultsForAnalytics: AttemptSubmittedQuestionResult[] = [];

  for (const [index, answer] of safeAnswers.entries()) {
    const q = unitQuestionMap.get(String(answer.questionId))!;
    const answerIndex = Number(q.answer_index);
    const correctOptionText = q.parsedOptions[answerIndex - 1] ?? ""; // answer_index は 1-based
    const selectedOptionText = answer.answerType === "unknown"
      ? "わからない"
      : String(answer.selectedOptionText);
    const isCorrect = answer.answerType === "selected"
      && selectedOptionText === String(correctOptionText);

    answerOrderForCombo.push(isCorrect);
    questionResultsForAnalytics.push({
      questionId: String(q.id),
      questionOrder: Number(q.order ?? index + 1),
      isCorrect,
    });

    if (isCorrect) {
      safeCorrectQuestions.push({
        id: q.id,
        question_text: q.question_text,
        correctOptionText,
        explanation: q.explanation || "",
      });
    } else {
      safeWrongQuestions.push({
        id: q.id,
        question_text: q.question_text,
        selectedOptionText,
        answerType: answer.answerType,
        correctOptionText,
        explanation: q.explanation || "",
        options: q.parsedOptions,
      });
    }
  }

  const totalAnswered = safeAnswers.length;
  const serverScore = calculateServerScore(safeCorrectQuestions.length, totalAnswered, drillMode);

  // XP計算（正解順序によるコンボボーナスを含む）
  let baseTotal = 0;
  let comboTotal = 0;
  let currentCombo = 0;
  for (const isCorrect of answerOrderForCombo) {
    if (isCorrect) {
      currentCombo++;
      baseTotal += 10;
      comboTotal += currentCombo;
    } else {
      currentCombo = 0;
    }
  }
  const correctRatio = totalAnswered > 0 ? safeCorrectQuestions.length / totalAnswered : 0;
  let multiplier = 0;
  if (correctRatio === 1) multiplier = 1.5;
  else if (correctRatio >= 0.7) multiplier = 1.0;
  else if (correctRatio >= 0.5) multiplier = 0.5;
  // 全問モードで50問以上を解いても、XPの上限は標準の10問演習と同等に抑える。
  // base は線形、combo は連続正解が問題数の二乗で増えるため二乗スケールで正規化する。
  const questionCountFactor = totalAnswered > 0
    ? Math.min(1, STANDARD_XP_QUESTION_COUNT / totalAnswered)
    : 0;
  const normalizedBaseTotal = Math.round(baseTotal * questionCountFactor);
  const normalizedComboTotal = Math.round(comboTotal * questionCountFactor * questionCountFactor);
  const preMultiplierXp = normalizedBaseTotal + normalizedComboTotal;
  // finalXpGain・xpDetails はトランザクション内で drillCount 参照後に確定

  // alreadyProcessed 時に返すための結果オブジェクト（問題の詳細を含む）
  const questionResults = {
    score: serverScore,
    correctQuestions: safeCorrectQuestions,
    wrongQuestions: safeWrongQuestions,
  };
  const attemptDocId = rawAttemptId || db.collection(`users/${uid}/attempts`).doc().id;

  try {
    // --- 2. トランザクションによるデータ更新 ---
    const result = await db.runTransaction(async (transaction) => {
    const userRef = db.doc(`users/${uid}`);
    
    // Idempotency: attemptIdを使ってすでに記録が存在するか確認
    const attemptRef = db.collection(`users/${uid}/attempts`).doc(attemptDocId);
    const analyticsEventRef = db.collection("analytics_events").doc(`submit_${attemptDocId}`);

    const [userSnap, attemptSnap, analyticsEventSnap, academicConfigSnap] = await Promise.all([
      transaction.get(userRef),
      transaction.get(attemptRef),
      transaction.get(analyticsEventRef),
      transaction.get(db.doc("config/academic")),
    ]);

    if (attemptSnap.exists) {
      console.log(`[processDrillResult] Attempt ${attemptDocId} is already processed. Bailing out early.`);
      return {
        success: true,
        alreadyProcessed: true,
        isHighScore: false,
        isLevelUp: false,
        xpDetails: { base: 0, combo: 0, multiplier: 0, multiplierBonus: 0, finalXp: 0 },
        _rapidSubmission: null,
        ...questionResults,
      };
    }

    if (analyticsEventSnap.exists && analyticsEventSnap.data()?.uid && analyticsEventSnap.data()?.uid !== uid) {
      throw new functions.https.HttpsError("invalid-argument", "attemptId が既に使用されています。");
    }

    const userData = userSnap.data() || {};
    const currentAcademicYear = normalizeAcademicYear(
      academicConfigSnap.exists ? academicConfigSnap.data()?.currentAcademicYear : undefined,
    );
    const callerEmail = normalizeEmail(context.auth?.token?.email);
    const effectiveAcademic = resolveEffectiveAcademicProfile(userData, callerEmail);
    const isTeacherAccount = effectiveAcademic.roleCategory === "teacher";
    const studentGrade = calculateStudentGrade(effectiveAcademic.cohortYear, currentAcademicYear);
    if (!isTeacherAccount && studentGrade !== null && unitGrade > studentGrade) {
      throw new functions.https.HttpsError(
        "permission-denied",
        "現在の学年より上の学年の単元は演習できません。",
      );
    }
    const isReviewGrade = !isTeacherAccount && studentGrade !== null && unitGrade < studentGrade;
    const effectiveLeaderboardGrade = normalizeUnitGrade(studentGrade ?? unitGrade, 1);
    const logicalDate = buildTokyoLogicalDate(now.toDate());
    const guard = normalizeDrillGuardState(
      userData.integrityGuardV1,
      logicalDate,
      timestampLikeToMillis,
    );
    const guardDecision = evaluateDrillGuard({
      state: guard,
      nowMs: now.toMillis(),
      timeSec: time,
      answeredCount: totalAnswered,
    });
    const integrityDisplayName = clampString(
      userData.displayName || context.auth?.token?.name,
      80,
    ) || `利用者 ${uid.slice(0, 8)}`;

    if (guardDecision.blocked) {
      if (shouldSampleIntegrityEvent(guard.lastSampledAtMs, now.toMillis())) {
        transaction.set(userRef, {
          integrityGuardV1: {
            logicalDate,
            acceptedAttempts: guard.acceptedAttempts,
            earnedXp: guard.earnedXp,
            consecutiveBurstCount: guard.consecutiveBurstCount,
            lastAcceptedAt: guard.lastAcceptedAtMs === null
              ? null
              : Timestamp.fromMillis(guard.lastAcceptedAtMs),
            lastSampledAt: now,
          },
        }, { merge: true });
        queueIntegritySample(transaction, {
          uid,
          displayName: integrityDisplayName,
          attemptId: attemptDocId,
          unitId,
          unitTitle,
          riskScore: 100,
          severity: "high",
          signalCodes: [guardDecision.blockCode || "submission_blocked"],
          reasons: [guardDecision.reason || "演習結果を拒否しました"],
          metrics: {
            timeSec: time,
            answeredCount: totalAnswered,
            intervalSec: guardDecision.intervalSec,
            dailyAcceptedAttempts: guard.acceptedAttempts,
          },
          now,
        });
      }

      return {
        _blocked: true,
        blockCode: guardDecision.blockCode,
        retryAfterSeconds: guardDecision.retryAfterSeconds,
      };
    }

    // ③: lastAttemptTimes からインターバルチェック（subcollection クエリ不要・1読み取り削減）
    const _rapidSubmissionSec = guardDecision.intervalSec !== null
      && guardDecision.intervalSec < 30
      && totalAnswered >= 10
      ? Math.round(guardDecision.intervalSec)
      : null;
    if (_rapidSubmissionSec !== null) {
      console.warn(`[processDrillResult] Rapid submission uid=${uid}: ${_rapidSubmissionSec}s`);
    }

    const integrityAssessment = assessDrillIntegrity({
      timeSec: time,
      answeredCount: totalAnswered,
      correctCount: safeCorrectQuestions.length,
      rapidSubmissionSec: _rapidSubmissionSec,
    });

    if (isReviewGrade) {
      const expireAt = new Date(now.toDate().getTime() + 90 * 24 * 60 * 60 * 1000);
      transaction.set(attemptRef, {
        uid,
        userName,
        unitId,
        unitTitle,
        score: serverScore,
        time,
        date: dateStr,
        mode: drillMode,
        xpGain: 0,
        answeredCount: totalAnswered,
        generation: Math.max(1, Number(userData.learningGeneration) || 1),
        roleCategory: effectiveAcademic.roleCategory,
        cohortYear: effectiveAcademic.cohortYear,
        academicYear: currentAcademicYear,
        grade: studentGrade,
        unitGrade,
        isReviewGrade: true,
        submittedAt: now,
        expireAt: Timestamp.fromDate(expireAt),
        details: [
          ...safeCorrectQuestions.map((q: any) => ({ qId: q.id, isCorrect: true })),
          ...safeWrongQuestions.map((q: any) => ({ qId: q.id, isCorrect: false })),
        ],
      });
      const currentXpReview = Number(userData.xp) || 0;
      const currentLevelReview = calculateLevelAndProgressServer(currentXpReview).level;
      return {
        success: true,
        isHighScore: false,
        isLevelUp: false,
        oldLevel: currentLevelReview,
        newLevel: currentLevelReview,
        xpGain: 0,
        newTotalXp: currentXpReview,
        isReviewGrade: true,
        xpDetails: {
          base: 0,
          combo: 0,
          multiplier: 1,
          multiplierBonus: 0,
          finalXp: 0,
          xpCapped: false,
          xpEarningLocked: false,
          isReviewGrade: true,
        },
        ...questionResults,
        _rapidSubmission: _rapidSubmissionSec,
      };
    }

    const currentXp = Number(userData.xp) || 0;
    const currentIcon = userData.icon || "📐";

    // 2-1. スコア更新判定 (High Score) と unitStats マージ
    // unitStats マップ全体を取得してマージ（ドット記法ではなくリテラルキーで保存するため）
    const existingUnitStats = userData.unitStats || {};
    const isFirstParticipation = userData.hasParticipated !== true
      && Object.keys(existingUnitStats).length === 0;
    const existingUnitData = existingUnitStats[unitId] || {};
    const existingMaxScore = existingUnitData.maxScore || 0;
    const existingBestTime = existingUnitData.bestTime || Infinity;

    let isHighScore = false;
    if (existingUnitData.maxScore === undefined) {
      isHighScore = true;
    } else {
      if (serverScore > existingMaxScore || (serverScore === existingMaxScore && time < existingBestTime)) {
        isHighScore = true;
      }
    }

    // 2-2. drillCount ベースの XP 逓減レート計算
    const drillCount = existingUnitData.drillCount || 0;
    const attemptNumber = drillCount + 1; // 1始まり
    const xpRateMultiplier = getRepeatedUnitXpRate(attemptNumber);
    const proposedXpGain = Math.floor(preMultiplierXp * multiplier * xpRateMultiplier);
    const xpCapResult = applyDailyXpCap(
      proposedXpGain,
      guard.earnedXp,
      userData.xpEarningLocked === true,
    );
    const finalXpGain = xpCapResult.awardedXp;
    const xpDetailsResult = {
      base: normalizedBaseTotal,
      combo: normalizedComboTotal,
      multiplier,
      multiplierBonus: proposedXpGain - preMultiplierXp,
      finalXp: finalXpGain,
      xpCapped: xpCapResult.capped,
      xpEarningLocked: userData.xpEarningLocked === true,
    };

    // 2-3. XP / レベル計算
    const newTotalXp = currentXp + finalXpGain;

    const calculateLevelAndProgress = (totalXp: number) => {
      let level = 1;
      let accumulatedXp = 0;
      while (level < MATH_MAX_LEVEL) {
        const xpForNext = calculateMathXpForNextLevel(level);
        if (totalXp >= accumulatedXp + xpForNext) {
          accumulatedXp += xpForNext;
          level++;
        } else {
          const xpIntoCurrentLevel = totalXp - accumulatedXp;
          const progressPercent = Math.min(100, Math.max(0, (xpIntoCurrentLevel / xpForNext) * 100));
          return { level, currentLevelXp: xpIntoCurrentLevel, nextLevelXp: xpForNext, progressPercent };
        }
      }
      return { level: MATH_MAX_LEVEL, currentLevelXp: 0, nextLevelXp: 0, progressPercent: 100 };
    };

    const getTitleForLevel = (level: number): string => {
      if (level >= 100) return 'Grandmaster';
      if (level >= 90) return '次世代のオイラー';
      if (level >= 80) return '数学の覇者';
      if (level >= 70) return '数学マスター';
      if (level >= 60) return '数学の賢者';
      if (level >= 50) return '芝浦の数理ハンター';
      if (level >= 40) return '数学のひらめき';
      if (level >= 30) return '論理の探求者';
      if (level >= 20) return '計算の達人';
      if (level >= 10) return '数学ビギナー';
      return '算数卒業生';
    };

    const oldLevelData = calculateLevelAndProgress(currentXp);
    const newLevelData = calculateLevelAndProgress(newTotalXp);
    const oldLevel = oldLevelData.level;
    const newLevel = newLevelData.level;
    const isLevelUp = newLevel > oldLevel;

    // --- 各種書き込み実行 ---
    
    // User Update (XP, totalScore, unitStats, level details)
    const userUpdate: any = { 
      xp: newTotalXp,
      level: newLevel,
      title: getTitleForLevel(newLevel),
      progressPercent: newLevelData.progressPercent,
      currentLevelXp: newLevelData.currentLevelXp,
      nextLevelXp: newLevelData.nextLevelXp,
      updatedAt: dateStr,
      learningGeneration: Math.max(1, Number(userData.learningGeneration) || 1),
      hasParticipated: isTeacherAccount ? Boolean(userData.hasParticipated) : true,
      ...(needsAcademicProfileBackfill(userData, callerEmail)
        ? {
            roleCategory: effectiveAcademic.roleCategory,
            entryYearCode: effectiveAcademic.entryYearCode,
            cohortYear: effectiveAcademic.cohortYear,
          }
        : {}),
      ...(userSnap.exists && currentIcon !== "📐" ? {} : { icon: "📐" })
    };
    
    // unitStatsの構築 (scoresとwrong_answersを内包)
    // Wrong Answers List (間違えた問題のID配列を保持)
    let currentWrongs: string[] = existingUnitData.wrongQuestionIds || [];
    const newlyCorrectIds = safeCorrectQuestions.map((q: any) => q.id);
    const newlyWrongIds = safeWrongQuestions.map((q: any) => q.id);
    currentWrongs = currentWrongs.filter((id: string) => !newlyCorrectIds.includes(id));
    newlyWrongIds.forEach((id: string) => { if (!currentWrongs.includes(id)) currentWrongs.push(id); });

    const learningReviewUpdate = updateLearningReviewStats({
      existingReview: existingUnitData.reviewV1,
      existingDaily: userData.learningDailyV1 || null,
      correctCount: safeCorrectQuestions.length,
      answeredCount: totalAnswered,
      studyTimeSec: time,
      now: now.toDate(),
    });

    // 修正: FieldPath オブジェクトを {} のキーに使うと "[object Object]" という文字列になってしまうため、
    // 複数の FieldPath を含む更新には可変引数形式 (variadic) を使用する。
    const statsPathValue = {
      maxScore: isHighScore ? serverScore : (existingUnitData.maxScore || 0),
      bestTime: isHighScore ? time : (existingUnitData.bestTime ?? null),
      wrongQuestionIds: currentWrongs,
      totalCorrect: (existingUnitData.totalCorrect || 0) + safeCorrectQuestions.length,
      drillCount: drillCount + 1,
      reviewV1: learningReviewUpdate.reviewV1,
      grade: unitGrade,
      updatedAt: dateStr
    };

    // 2-4. totalScore の再計算 (自己修復ロジック：現学年の単元のみ合算)
    // increment を使わず、該当学年の maxScore を合計することで不整合を防ぐ
    const updatedStatsForTotal = { ...existingUnitStats, [unitId]: statsPathValue };
    const recalculatedTotalScore = Object.values(updatedStatsForTotal).reduce((acc: number, stat: any) => {
      const statGrade = stat?.grade === undefined ? 1 : normalizeUnitGrade(stat.grade, 1);
      if (studentGrade !== null && statGrade !== effectiveLeaderboardGrade) {
        return acc;
      }
      return acc + (stat?.maxScore || 0);
    }, 0);
    const totalAttemptsAtLastFlag = Object.values(updatedStatsForTotal).reduce((acc: number, stat: any) => {
      return acc + Number(stat.drillCount || 0);
    }, 0);
    userUpdate.totalScore = recalculatedTotalScore;
    if (!isTeacherAccount && (isHighScore || isLevelUp || Math.floor(currentXp / 100) < Math.floor(newTotalXp / 100))) {
      await updateLeaderboard(transaction, {
        uid, userName, icon: currentIcon, level: newLevel, xp: newTotalXp,
        totalScore: recalculatedTotalScore, incrementParticipantCount: isFirstParticipation,
        grade: effectiveLeaderboardGrade,
      });
    }

    const shouldSampleIntegrity = integrityAssessment.flagged
      && shouldSampleIntegrityEvent(guard.lastSampledAtMs, now.toMillis());
    userUpdate.integrityGuardV1 = {
      logicalDate,
      acceptedAttempts: guard.acceptedAttempts + 1,
      earnedXp: guard.earnedXp + finalXpGain,
      consecutiveBurstCount: guardDecision.nextBurstCount,
      lastAcceptedAt: now,
      lastSampledAt: shouldSampleIntegrity ? now : (
        guard.lastSampledAtMs === null ? null : Timestamp.fromMillis(guard.lastSampledAtMs)
      ),
    };

    // 他の基本フィールドの更新
    const baseUpdates: any = { ...userUpdate };
    baseUpdates.learningDailyV1 = learningReviewUpdate.learningDailyV1;
    delete baseUpdates.unitStats;
    delete baseUpdates.lastAttemptTimes;

    const statsPath = new FieldPath("unitStats", unitId);
    const lastAttemptPath = new FieldPath("lastAttemptTimes", unitId);

    // Firestore のコミットは同一ドキュメントへの複数 write を受け付けないため、
    // 動的な FieldPath と通常フィールドを単一の update にまとめる。
    const baseUpdateFields = Object.entries(baseUpdates)
      .flatMap(([field, value]) => [field, value]);
    transaction.update(
      userRef,
      statsPath,
      statsPathValue,
      lastAttemptPath,
      dateStr,
      ...baseUpdateFields
    );

    // Attempts (Subcollection) - トランザクション内で事前作成した attemptRef を使用
    // TTL用 expireAt: 90日後に自動削除対象
    const expireAt = new Date(now.toDate().getTime() + 90 * 24 * 60 * 60 * 1000);
    transaction.set(attemptRef, {
      uid, userName, // Admin画面でAttemptsベースの集計をするためにuid/userNameを保存
      unitId, unitTitle, score: serverScore, time, date: dateStr,
      mode: drillMode,
      xpGain: finalXpGain,
      answeredCount: totalAnswered,
      generation: Math.max(1, Number(userData.learningGeneration) || 1),
      roleCategory: effectiveAcademic.roleCategory,
      cohortYear: effectiveAcademic.cohortYear,
      academicYear: currentAcademicYear,
      grade: studentGrade,
      unitGrade,
      isReviewGrade: false,
      submittedAt: now,
      expireAt: Timestamp.fromDate(expireAt),
      details: [
        ...safeCorrectQuestions.map((q: any) => ({ qId: q.id, isCorrect: true })),
        ...safeWrongQuestions.map((q: any) => ({ qId: q.id, isCorrect: false }))
      ]
    });

    // Keep only the lightweight participant counter here. Drill/correct totals
    // are derived from analytics_events by the BigQuery aggregation pipeline.
    if (!isTeacherAccount && isFirstParticipation) {
      transaction.set(db.doc(`stats/${globalStatsDocId(effectiveLeaderboardGrade)}`), {
        totalParticipants: FieldValue.increment(1),
        updatedAt: dateStr,
      }, { merge: true });
    }
    if (!isTeacherAccount) {
      transaction.set(analyticsEventRef, buildAttemptSubmittedAnalyticsEvent({
        now,
        attemptId: attemptDocId,
        uid,
        unitId,
        unitTitle,
        subject: unitSubject,
        category: unitCategory,
        score: serverScore,
        timeSec: time,
        xpGain: finalXpGain,
        correctCount: safeCorrectQuestions.length,
        answeredCount: safeCorrectQuestions.length + safeWrongQuestions.length,
        mode: drillMode,
        questionResults: questionResultsForAnalytics,
        generation: Math.max(1, Number(userData.learningGeneration) || 1),
        academicYear: currentAcademicYear,
        grade: studentGrade,
        cohortYear: effectiveAcademic.cohortYear,
      }));
    }

    if (shouldSampleIntegrity) {
      queueIntegritySample(transaction, {
        uid,
        displayName: integrityDisplayName,
        attemptId: attemptDocId,
        unitId,
        unitTitle,
        riskScore: integrityAssessment.riskScore,
        severity: integrityAssessment.severity,
        signalCodes: integrityAssessment.signals.map((signal) => signal.code),
        reasons: integrityAssessment.reasons,
        metrics: {
          timeSec: time,
          answeredCount: totalAnswered,
          correctCount: safeCorrectQuestions.length,
          accuracy: integrityAssessment.accuracy,
          averageSecondsPerQuestion: integrityAssessment.averageSecondsPerQuestion,
          rapidSubmissionSec: _rapidSubmissionSec,
        },
        now,
        totalAttemptsAtLastFlag,
      });
    }

    return {
      success: true,
      isHighScore,
      isLevelUp,
      oldLevel,
      newLevel,
      xpGain: finalXpGain,
      newTotalXp,
      xpDetails: xpDetailsResult,
      ...questionResults,
      _rapidSubmission: _rapidSubmissionSec,
    };
  });

  // --- 3. トランザクション後の非クリティカル処理 ---
  const resultAny = result as any;

  if (resultAny._blocked) {
    throw new functions.https.HttpsError(
      "resource-exhausted",
      "演習結果の送信間隔または1日の利用上限を確認してください。",
      {
        code: resultAny.blockCode,
        retryAfterSeconds: resultAny.retryAfterSeconds,
      },
    );
  }


  // 内部フィールドはクライアントに返さない
  const clientResult = { ...resultAny };
  delete clientResult._rapidSubmission;
  delete clientResult._blocked;
  return clientResult;

} catch (error: any) {
  console.error("[processDrillResult] Transaction failed:", error);
  console.error("[processDrillResult] Stack trace:", error.stack);
  // 内部エラー詳細はログのみ。クライアントには汎用メッセージを返す
  if (error instanceof functions.https.HttpsError) throw error;
  throw new functions.https.HttpsError("internal", "内部処理エラーが発生しました。");
}
});

function parseDataUrlImage(dataUrl: string): { mimeType: string; data: string } {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) {
    throw new functions.https.HttpsError("invalid-argument", "解答画像の形式が不正です。");
  }
  return { mimeType: match[1], data: match[2] };
}

function parseLegacyRubricText(text: string, index: number): WrittenRubricCriterion {
  const trimmed = text.trim();
  const [head, ...tailParts] = trimmed.split(/\s+-\s+/);
  const headText = head || trimmed;
  const description = clampString(tailParts.join(" - ") || trimmed, 800);
  const scoreMatch = headText.match(/(\d+(?:\.\d+)?)\s*(?:点|pts?|points?)/i);
  const maxScore = Math.max(1, Math.min(100, Math.round(Number(scoreMatch?.[1]) || 100)));
  const label = clampString(
    headText.replace(/[:：]?\s*\d+(?:\.\d+)?\s*(?:点|pts?|points?).*$/i, "").replace(/[:：]\s*$/, ""),
    80
  ) || `評価項目${index + 1}`;

  return {
    criterionIndex: index + 1,
    label,
    description,
    maxScore,
  };
}

function normalizeWrittenRubric(value: unknown): WrittenRubricCriterion[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 8).map((item: any, index: number) => {
    if (typeof item === "string") {
      return parseLegacyRubricText(item, index);
    }

    const maxScore = Math.max(1, Math.min(100, Math.round(Number(item?.maxScore ?? item?.points ?? item?.score ?? 100) || 100)));
    const label = clampString(item?.label ?? item?.name ?? item?.criterion, 80) || `評価項目${index + 1}`;
    const description = clampString(item?.description ?? item?.criterionText ?? item?.detail ?? item?.details ?? "", 800);

    return {
      criterionIndex: Math.max(1, Math.trunc(Number(item?.criterionIndex)) || index + 1),
      label,
      description,
      maxScore,
    };
  });
}

async function gradeWrittenAnswerWithGemini(params: {
  unitTitle: string;
  questionText: string;
  modelAnswer: string;
  gradingRubric: unknown;
  answerImageDataUrl: string;
}) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new functions.https.HttpsError("failed-precondition", "Gemini API key is not configured.");
  }

  const model = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
  const image = parseDataUrlImage(params.answerImageDataUrl);
  const rubricCriteria = normalizeWrittenRubric(params.gradingRubric);
  const prompt = [
    "You are grading a Japanese middle-school math written answer.",
    "Return only strict JSON. Do not include markdown.",
    "Score the full handwritten work, including intermediate steps, out of 100.",
    "Use the provided model answer and rubric. Grade strictly, but keep feedback concise and age-appropriate.",
    "Return rubricScores in the exact same order as the provided rubric. Each rubric score must be an integer between 0 and that criterion's maxScore.",
    "The top-level score must equal the exact sum of all rubricScores[].score values.",
    "Default scoring policy: process/reasoning is 60 points, final answer/conclusion is 40 points. Follow a more specific rubric only if it is stricter.",
    "If the final answer or required conclusion is mathematically wrong, the total score must be at most 60, even if the process is mostly correct.",
    "If the final answer is correct but there is no meaningful reasoning, setup, proof, or calculation process, the total score must be at most 40.",
    "If the final answer is correct but the reasoning is incomplete, award 40 points for the result plus only the justified part of the 60 process points.",
    "If the final answer is missing, ambiguous, or does not answer the exact question, the total score must be at most 60.",
    "If the reasoning contains a serious contradiction or invalid step that happens to lead to the right answer, the total score must be at most 50.",
    "For proof problems, treat the proved conclusion as the 40-point result component and the assumptions, logical chain, and cited reasons as the 60-point process component.",
    "For pure calculation problems, still require enough written work to identify the method unless the problem explicitly asks for answer only.",
    "For word/explanation problems, check the exact target, unit, sign, comparison direction, and what the final value refers to. Missing or wrong target/unit/sign/comparison should be penalized.",
    "For problems that require explanation, do not accept formulas alone as a complete response unless their meaning is clear from the student's written words.",
    "For variable introductions, theorem use, formulas, substitutions, and case splits, require visible definitions or reasons in the answer. Do not supply them yourself.",
    "Do not infer unstated reasoning. Grade only what is visible in the submitted answer image.",
    "Do not give full credit for a correct final answer if the reasoning is incomplete.",
    "Deduct points when variables are introduced without definition, for example using r or h without stating what they represent.",
    "Deduct points for missing units, missing conclusion sentence, unclear comparison target, skipped justification, formula misuse, algebra mistakes, or ambiguous notation.",
    "If the rubric is vague, reserve 10 to 20 points for mathematical communication: variable definitions, readable steps, and answering the exact question.",
    "Write all natural-language output in Japanese. Never add English explanations, labels, or parenthetical notes.",
    "Before grading, transcribe only the writing that is actually visible in the answer image, line by line, preserving the original line breaks and order.",
    "In transcription, never solve the problem, correct an equation, reorder steps, fill in omitted symbols, or infer reasoning that the student did not write. If a part is unreadable, write [判読不能].",
    "For detectedAnswer, copy only the student's visibly written final answer. Do not add an omitted variable, equality sign, unit, conclusion, or explanation.",
    "For example, if the visible final line is only -2, detectedAnswer must be \\(-2\\), not \\(x=-2\\), and must not include notes such as '(implied by final value)'.",
    "If handwriting is unclear, use [判読不能] only in transcription. Do not copy uncertain OCR characters into feedback, improvementPoints, or rubric comments; describe the unreadable part in ordinary Japanese instead.",
    "Proofread all Japanese feedback before returning JSON. Use standard modern Japanese and valid mathematical symbols. Never output replacement boxes, stray radicals, invented glyphs, or malformed degree signs.",
    "In feedback, improvementPoints, rubric comments, and detectedAnswer, wrap all mathematical expressions in LaTeX delimiters like \\( ... \\). Use \\times, \\div, \\frac{}, and \\pi instead of plain symbols where appropriate.",
    "",
    `Unit: ${params.unitTitle}`,
    `Question: ${params.questionText}`,
    `Model answer: ${params.modelAnswer || "Not provided"}`,
    `Rubric: ${JSON.stringify(rubricCriteria.length > 0 ? rubricCriteria : params.gradingRubric || [])}`,
    "",
    "JSON schema:",
    '{"score":number,"transcription":string,"detectedAnswer":string,"rubricScores":[{"score":number,"comment":string}],"feedback":string,"improvementPoints":[string]}',
  ].join("\n");

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const contents = [{
    role: "user",
    parts: [
      { text: prompt },
      { inlineData: { mimeType: image.mimeType, data: image.data } },
    ],
  }];
  const requestGemini = (includeJsonSchema: boolean) => fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents,
        generationConfig: buildWrittenGradingGenerationConfig(rubricCriteria.length, includeJsonSchema),
      }),
    });

  const requestResult = await requestGeminiWithSchemaFallback(requestGemini);
  const { response, errorText } = requestResult;
  if (requestResult.usedFallback) {
    console.warn("[submitWrittenDrillResult] Gemini rejected responseJsonSchema; retried with JSON mode only", {
      status: response.status,
      model,
    });
  }

  if (!response.ok) {
    console.error("[submitWrittenDrillResult] Gemini error:", response.status, errorText.slice(0, 1000));
    throw new functions.https.HttpsError("internal", "AI採点に失敗しました。");
  }

  const json = await response.json() as any;
  const responseText = json?.candidates?.[0]?.content?.parts?.map((part: any) => part.text || "").join("") || "";
  const parsed = extractJsonObject(responseText);
  const detectedAnswer = clampString(parsed?.detectedAnswer, 300)
    .replace(/\s*\((?:implied|inferred|based|from|because|therefore|answer|final)\b[^)]*\)\s*$/i, "")
    .trim();

  const parsedScore = clampScore(parsed?.score);
  const rubricScores = normalizeRubricScores(parsed?.rubricScores, rubricCriteria, parsedScore);
  const reconciledScore = rubricScores.length > 0
    ? clampScore(rubricScores.reduce((sum, item) => sum + item.score, 0))
    : parsedScore;
  if (rubricScores.length > 0 && reconciledScore !== parsedScore) {
    console.warn("[submitWrittenDrillResult] Reconciled inconsistent rubric total", {
      parsedScore,
      reconciledScore,
      rubricCount: rubricScores.length,
    });
  }

  const narrative = sanitizeWrittenFeedback({
    rubricScores,
    feedback: clampString(parsed?.feedback, 1200),
    improvementPoints: Array.isArray(parsed?.improvementPoints)
      ? parsed.improvementPoints.slice(0, 5).map((point: unknown) => clampString(point, 300)).filter(Boolean)
      : [],
  });
  if (narrative.sanitized) {
    console.warn("[submitWrittenDrillResult] Replaced unreadable AI feedback", { model });
  }

  return {
    score: reconciledScore,
    transcription: clampString(parsed?.transcription, 2000),
    detectedAnswer,
    rubricScores: narrative.rubricScores,
    feedback: narrative.feedback,
    improvementPoints: narrative.improvementPoints,
    usageMetadata: {
      model,
      promptHash: createHash("sha256").update(prompt).digest("hex"),
      promptTokenCount: Math.max(0, Math.round(Number(json?.usageMetadata?.promptTokenCount) || 0)),
      candidatesTokenCount: Math.max(0, Math.round(Number(json?.usageMetadata?.candidatesTokenCount) || 0)),
      totalTokenCount: Math.max(0, Math.round(Number(json?.usageMetadata?.totalTokenCount) || 0)),
    },
  };
}

export const submitWrittenDrillResult = functions
  .region("us-central1")
  .runWith({ timeoutSeconds: 120, memory: "512MB", invoker: "public" })
  .https.onCall(async (data, context) => {
    if (!context.auth) {
      throw new functions.https.HttpsError("unauthenticated", "認証が必要です。");
    }

    const callerEmail = context.auth.token.email || "";
    const isAllowedDomain = callerEmail.endsWith("@shibaurafzk.com");
    const isIndividualAllowed = context.auth.token.admin === true || context.auth.token.appAccess === true;
    if (!isAllowedDomain && !isIndividualAllowed) {
      throw new functions.https.HttpsError("permission-denied", "このサービスの対象外アカウントです。");
    }

    const { attemptId, unitId: rawUnitId, questionId: rawQuestionId, time: rawTime, answerImageDataUrl } = data as any;
    const rawAttemptId = typeof attemptId === "string" ? attemptId.trim() : "";
    if (rawAttemptId && !/^[A-Za-z0-9_-]{8,120}$/.test(rawAttemptId)) {
      throw new functions.https.HttpsError("invalid-argument", "attemptId の形式が不正です。");
    }
    const unitId = clampString(rawUnitId, 120);
    const questionId = clampString(rawQuestionId, 120);
    const imageDataUrl = typeof answerImageDataUrl === "string" ? answerImageDataUrl : "";
    const rawTimeNumber = Number(rawTime);
    const time = Math.max(1, Math.round(rawTimeNumber));

    if (!unitId || !questionId || !Number.isFinite(rawTimeNumber) || rawTimeNumber < 0 || time > 86400 || imageDataUrl.length < 100) {
      throw new functions.https.HttpsError("invalid-argument", "必要なパラメータが不足しています。");
    }
    if (imageDataUrl.length > 4_500_000) {
      throw new functions.https.HttpsError("invalid-argument", "解答画像が大きすぎます。");
    }

    const uid = context.auth.uid;
    const userName = publicRankingName(context.auth.token.name);
    const now = Timestamp.now();
    const dateStr = now.toDate().toISOString();

    const unitDoc = await db.doc(`units/${unitId}`).get();
    if (!unitDoc.exists) {
      throw new functions.https.HttpsError("not-found", "指定された記述式イベントが見つかりません。");
    }
    const unitData = unitDoc.data() || {};
    if (unitData.drillType !== "written") {
      throw new functions.https.HttpsError("failed-precondition", "この単元は記述式イベントではありません。");
    }
    if ((unitData.eventStatus || "active") !== "active") {
      throw new functions.https.HttpsError("failed-precondition", "この記述式イベントは現在受け付けていません。");
    }
    const startsAt = parseOptionalDate(unitData.eventStartsAt);
    const endsAt = parseOptionalDate(unitData.eventEndsAt);
    const nowDate = now.toDate();
    if ((startsAt && nowDate < startsAt) || (endsAt && nowDate > endsAt)) {
      throw new functions.https.HttpsError("failed-precondition", "この記述式イベントは開催期間外です。");
    }

    const unitQuestions = await loadUnitQuestions(unitId, unitData);
    if (unitQuestions.length !== 1) {
      throw new functions.https.HttpsError("failed-precondition", "記述式イベントは1問構成である必要があります。");
    }
    const question = unitQuestions.find((q) => String(q.id) === questionId);
    if (!question) {
      throw new functions.https.HttpsError("invalid-argument", "不正な問題IDが含まれています。");
    }

    const unitGrade = normalizeUnitGrade(unitData.grade, 1);
    const gradingConfigSnap = await db.doc(`units/${unitId}/grading_configs/${questionId}`).get();
    const resolvedConfig = resolveWrittenGradingConfig(
      question as Record<string, unknown>,
      gradingConfigSnap.exists ? (gradingConfigSnap.data() as Record<string, unknown>) : null,
      unitData as Record<string, unknown>
    );
    const modelAnswerText = resolvedConfig.modelAnswer;
    const resolvedGradingRubric = resolvedConfig.gradingRubric;
    const resolvedIconReward = resolvedConfig.iconReward;
    const limit = Math.max(2, Math.trunc(Number(unitData.writtenAttemptLimit) || 2));
    const limitRef = db.doc(`users/${uid}/writtenAttemptLimits/${unitId}`);
    const attemptDocId = rawAttemptId || db.collection(`users/${uid}/attempts`).doc().id;
    const attemptRef = db.collection(`users/${uid}/attempts`).doc(attemptDocId);
    const gradingClaimId = randomUUID();
    const reservation = await db.runTransaction(async (transaction) => {
      const userRef = db.doc(`users/${uid}`);
      const [userSnap, attemptTxnSnap, limitTxnSnap, academicSnap] = await Promise.all([
        transaction.get(userRef),
        transaction.get(attemptRef),
        transaction.get(limitRef),
        transaction.get(db.doc("config/academic")),
      ]);
      const reserveUserData = userSnap.exists ? userSnap.data() || {} : {};
      const reserveAcademicYear = normalizeAcademicYear(
        academicSnap.exists ? academicSnap.data()?.currentAcademicYear : undefined,
      );
      const reserveCallerEmail = normalizeEmail(context.auth?.token?.email);
      const reserveAcademic = resolveEffectiveAcademicProfile(reserveUserData, reserveCallerEmail);
      const reserveStudentGrade = calculateStudentGrade(reserveAcademic.cohortYear, reserveAcademicYear);
      if (reserveAcademic.roleCategory !== "teacher" && reserveStudentGrade !== null && unitGrade > reserveStudentGrade) {
        throw new functions.https.HttpsError(
          "permission-denied",
          "現在の学年より上の学年の記述式イベントは提出できません。",
        );
      }
      const limitData = limitTxnSnap.data() || {};
      const lastAttemptId = clampString(limitData.lastAttemptId, 120) || null;
      const lastAttemptRef =
        !attemptTxnSnap.exists && lastAttemptId && lastAttemptId !== attemptDocId
          ? db.collection(`users/${uid}/attempts`).doc(lastAttemptId)
          : null;
      const lastAttemptSnap = lastAttemptRef ? await transaction.get(lastAttemptRef) : null;
      const attemptGroupId = `${uid}:${unitId}:${questionId}`;
      const decision = decideWrittenAttemptReservation({
        existingAttempt: attemptTxnSnap.exists ? attemptTxnSnap.data() || {} : null,
        lastAttempt: lastAttemptSnap?.exists ? lastAttemptSnap.data() || {} : null,
        lastAttemptId,
        usedAttempts: limitData.usedAttempts,
        limit,
        fallbackGroupId: attemptGroupId,
        previousAttemptId: lastAttemptId,
        nowMs: now.toMillis(),
      });

      if (decision.kind === "already_processed") {
        return {
          kind: "already_processed" as const,
          existing: decision.existing,
          gradingClaimId,
          ...decision.metadata,
        };
      }
      if (decision.kind === "retry") {
        transaction.update(attemptRef, {
          status: "grading",
          gradingClaimId,
          gradingErrorCode: FieldValue.delete(),
          retryStartedAt: now,
          updatedAt: now,
        });
        return {
          kind: "reserved" as const,
          gradingClaimId,
          ...decision.metadata,
        };
      }
      if (decision.kind === "in_progress") {
        throw new functions.https.HttpsError("aborted", "この答案は現在採点中です。しばらく待ってから結果画面を更新してください。");
      }
      if (decision.kind === "exhausted") {
        throw new functions.https.HttpsError("resource-exhausted", "この記述式イベントの提出回数上限に達しています。");
      }

      if (decision.kind === "reclaim_failed_slot" && lastAttemptRef && lastAttemptSnap?.exists) {
        transaction.update(lastAttemptRef, {
          status: "superseded",
          supersededBy: attemptDocId,
          gradingClaimId: FieldValue.delete(),
          updatedAt: now,
        });
      }

      const userData = userSnap.exists ? userSnap.data() || {} : {};
      const existingWrittenStats = userData.writtenStats?.[unitId] || {};
      const {
        attemptOrdinal,
        remainingAttempts,
        previousAttemptId,
        isFinalAllowedAttempt,
      } = decision.metadata;
      const expireAt = new Date(now.toDate().getTime() + 90 * 24 * 60 * 60 * 1000);
      const nextAttemptCount =
        decision.kind === "reclaim_failed_slot"
          ? Math.max(1, Number(existingWrittenStats.attemptCount) || attemptOrdinal)
          : (existingWrittenStats.attemptCount || 0) + 1;

      transaction.set(userRef, {
        updatedAt: dateStr,
        writtenStats: {
          [unitId]: {
            maxScore: Number(existingWrittenStats.maxScore) || 0,
            bestAttemptId: existingWrittenStats.bestAttemptId || null,
            attemptCount: nextAttemptCount,
            totalXpEarned: Number(existingWrittenStats.totalXpEarned) || 0,
            remainingAttempts,
            limit,
            grade: unitGrade,
            updatedAt: dateStr,
          },
        },
      }, { merge: true });
      transaction.set(limitRef, {
        unitId,
        usedAttempts: attemptOrdinal,
        limit,
        lastAttemptId: attemptDocId,
        lastAttemptOrdinal: attemptOrdinal,
        lastAttemptAt: now,
        updatedAt: now,
      }, { merge: true });
      transaction.set(attemptRef, {
        uid,
        userName,
        type: "written",
        status: "grading",
        gradingClaimId,
        unitId,
        unitTitle: String(unitData.title || unitId),
        questionId,
        score: null,
        time,
        date: dateStr,
        xpGain: 0,
        includeInTotalScore: WRITTEN_INCLUDE_IN_TOTAL_SCORE,
        attemptOrdinal,
        attemptLimit: limit,
        attemptGroupId,
        previousAttemptId,
        isFinalAllowedAttempt,
        remainingAttempts,
        reservedAt: now,
        updatedAt: now,
        expireAt: Timestamp.fromDate(expireAt),
      });

      return {
        kind: "reserved" as const,
        gradingClaimId,
        attemptOrdinal,
        attemptLimit: limit,
        attemptGroupId,
        previousAttemptId,
        isFinalAllowedAttempt,
        remainingAttempts,
      };
    });

    if (reservation.kind === "already_processed") {
      const existing = reservation.existing || {};
      return {
        success: true,
        alreadyProcessed: true,
        isHighScore: false,
        isLevelUp: false,
        score: existing.score || 0,
        xpGain: 0,
        remainingAttempts: reservation.remainingAttempts ?? 0,
        attemptOrdinal: existing.attemptOrdinal || null,
        attemptLimit: existing.attemptLimit || existing.limit || limit,
        attemptGroupId: existing.attemptGroupId || null,
        previousAttemptId: existing.previousAttemptId || null,
        isFinalAllowedAttempt: existing.isFinalAllowedAttempt || false,
        grading: existing.grading || null,
        modelAnswer: modelAnswerText,
        iconReward: existing.iconReward
          ? { ...(existing.iconReward as Record<string, unknown>), newlyUnlocked: false }
          : null,
      };
    }
    let grading: Awaited<ReturnType<typeof gradeWrittenAnswerWithGemini>>;
    let archive: Awaited<ReturnType<typeof stageWrittenArchive>>;
    try {
      grading = await gradeWrittenAnswerWithGemini({
        unitTitle: String(unitData.title || unitId),
        questionText: String(question.question_text || ""),
        modelAnswer: modelAnswerText,
        gradingRubric: resolvedGradingRubric,
        answerImageDataUrl: imageDataUrl,
      });
      archive = await stageWrittenArchive({
        uid,
        attemptId: attemptDocId,
        imageDataUrl,
        unitId,
        unitTitle: String(unitData.title || unitId),
        subject: String(unitData.subject || unitData.baseSubject || "数学"),
        field: String(unitData.archiveField || unitData.category || "未分類"),
        questionId,
        questionText: String(question.question_text || ""),
        modelAnswer: modelAnswerText,
        rubric: normalizeWrittenRubric(resolvedGradingRubric),
        submittedAt: dateStr,
        grading,
        gradingVersion: grading.usageMetadata.promptHash,
        score: grading.score,
        attemptOrdinal: reservation.attemptOrdinal,
        attemptGroupId: reservation.attemptGroupId,
        lessonSessionId: clampString(unitData.analysisLessonSessionId, 80),
        classKey: clampString(unitData.analysisClassKey, 80),
        instructionVersion: clampString(unitData.analysisInstructionVersion, 80),
      });
    } catch (gradingErr: unknown) {
      const gradingErrorCode =
        typeof gradingErr === "object" &&
        gradingErr !== null &&
        "code" in gradingErr &&
        typeof gradingErr.code === "string"
          ? gradingErr.code
          : "internal";
      await db.runTransaction(async (transaction) => {
        const currentSnap = await transaction.get(attemptRef);
        const currentData = currentSnap.data() || {};
        if (
          currentSnap.exists &&
          currentData.status === "grading" &&
          currentData.gradingClaimId === reservation.gradingClaimId
        ) {
          transaction.update(attemptRef, {
            status: "grading_failed",
            gradingErrorCode: clampString(gradingErrorCode, 80),
            updatedAt: Timestamp.now(),
          });
        }
      }).catch(() => undefined);
      throw gradingErr;
    }
    const finalXpGain = calculateWrittenXp(grading.score, Number(unitData.writtenXpBase) || 232);
    const earnedIconReward = getEarnedWrittenIconReward(resolvedIconReward, grading.score);

    const result = await db.runTransaction(async (transaction) => {
      const userRef = db.doc(`users/${uid}`);
      const analyticsEventRef = db.collection("analytics_events").doc(`written_${attemptDocId}`);
      const [userSnap, attemptTxnSnap, analyticsEventSnap, academicConfigSnap] = await Promise.all([
        transaction.get(userRef),
        transaction.get(attemptRef),
        transaction.get(analyticsEventRef),
        transaction.get(db.doc("config/academic")),
      ]);

      if (!attemptTxnSnap.exists) {
        throw new functions.https.HttpsError("internal", "予約済み答案が見つかりません。");
      }
      if (analyticsEventSnap.exists && analyticsEventSnap.data()?.uid && analyticsEventSnap.data()?.uid !== uid) {
        throw new functions.https.HttpsError("invalid-argument", "attemptId が既に使用されています。");
      }
      const attemptTxnData = attemptTxnSnap.data() || {};
      const finalization = decideWrittenAttemptFinalization({
        attempt: attemptTxnData,
        reservation,
        limit,
        expectedClaimId: reservation.gradingClaimId,
      });
      if (finalization.kind === "already_processed") {
        return {
          success: true,
          alreadyProcessed: true,
          isHighScore: false,
          isLevelUp: false,
          xpGain: 0,
          score: attemptTxnData.score || 0,
          remainingAttempts: attemptTxnData.remainingAttempts ?? reservation.remainingAttempts,
          attemptOrdinal: attemptTxnData.attemptOrdinal || null,
          attemptLimit: attemptTxnData.attemptLimit || attemptTxnData.limit || limit,
          attemptGroupId: attemptTxnData.attemptGroupId || null,
          previousAttemptId: attemptTxnData.previousAttemptId || null,
          isFinalAllowedAttempt: attemptTxnData.isFinalAllowedAttempt || false,
          grading: attemptTxnData.grading || null,
          modelAnswer: modelAnswerText,
          iconReward: attemptTxnData.iconReward
            ? { ...attemptTxnData.iconReward, newlyUnlocked: false }
            : null,
        };
      }
      if (finalization.kind === "stale_claim") {
        throw new functions.https.HttpsError("aborted", "別の再試行によって採点が引き継がれました。");
      }
      if (finalization.kind === "invalid_status") {
        throw new functions.https.HttpsError("failed-precondition", "この答案は採点できない状態です。");
      }
      if (finalization.kind === "exhausted") {
        throw new functions.https.HttpsError("resource-exhausted", "この記述式イベントの提出回数上限に達しています。");
      }
      const {
        attemptOrdinal,
        remainingAttempts,
        attemptGroupId,
        previousAttemptId,
        isFinalAllowedAttempt,
      } = finalization.metadata;

      const userData = userSnap.exists ? userSnap.data() || {} : {};
      const currentAcademicYear = normalizeAcademicYear(
        academicConfigSnap.exists ? academicConfigSnap.data()?.currentAcademicYear : undefined,
      );
      const callerEmail = normalizeEmail(context.auth?.token?.email);
      const effectiveAcademic = resolveEffectiveAcademicProfile(userData, callerEmail);
      const isTeacherAccount = effectiveAcademic.roleCategory === "teacher";
      const studentGrade = calculateStudentGrade(effectiveAcademic.cohortYear, currentAcademicYear);
      const isReviewGrade = !isTeacherAccount && studentGrade !== null && unitGrade < studentGrade;
      const effectiveLeaderboardGrade = normalizeUnitGrade(studentGrade ?? unitGrade, 1);
      const appliedWrittenXpGain = isReviewGrade ? 0 : finalXpGain;
      const appliedIconReward = isReviewGrade ? null : earnedIconReward;
      const currentXp = Number(userData.xp) || 0;
      const currentIcon = userData.icon || "📐";
      const existingWrittenStats = userData.writtenStats?.[unitId] || {};
      const previousMaxScore = Number(existingWrittenStats.maxScore) || 0;
      const isHighScore = !isReviewGrade && grading.score > previousMaxScore;
      const newTotalXp = currentXp + appliedWrittenXpGain;
      const oldLevelData = calculateLevelAndProgressServer(currentXp);
      const newLevelData = calculateLevelAndProgressServer(newTotalXp);
      const isLevelUp = newLevelData.level > oldLevelData.level;
      const existingUnlockedIcons = userData.unlockedIcons && typeof userData.unlockedIcons === "object"
        ? userData.unlockedIcons
        : {};
      const isNewIconReward = Boolean(
        appliedIconReward
        && !Object.prototype.hasOwnProperty.call(existingUnlockedIcons, appliedIconReward.id)
      );
      const iconRewardRecord = appliedIconReward
        ? {
            id: appliedIconReward.id,
            name: appliedIconReward.name,
            imageUrl: appliedIconReward.imageUrl,
            sourceUnitId: unitId,
            sourceQuestionId: questionId,
            sourceAttemptId: attemptDocId,
            unlockedAt: now,
          }
        : null;

      if (!isTeacherAccount && !isReviewGrade && (isLevelUp || Math.floor(currentXp / 100) < Math.floor(newTotalXp / 100))) {
        await updateLeaderboard(transaction, {
          uid, userName, icon: currentIcon, level: newLevelData.level, xp: newTotalXp,
          totalScore: preserveTotalScoreForWrittenAttempt(userData.totalScore), incrementParticipantCount: false,
          grade: effectiveLeaderboardGrade,
        });
      }

      if (!isReviewGrade) {
        transaction.set(userRef, {
          xp: newTotalXp,
          level: newLevelData.level,
          title: getTitleForLevelServer(newLevelData.level),
          progressPercent: newLevelData.progressPercent,
          currentLevelXp: newLevelData.currentLevelXp,
          nextLevelXp: newLevelData.nextLevelXp,
          updatedAt: dateStr,
          ...(needsAcademicProfileBackfill(userData, callerEmail)
            ? {
                roleCategory: effectiveAcademic.roleCategory,
                entryYearCode: effectiveAcademic.entryYearCode,
                cohortYear: effectiveAcademic.cohortYear,
              }
            : {}),
          ...(currentIcon !== "📐" ? {} : { icon: "📐" }),
          ...(isNewIconReward && iconRewardRecord
            ? { unlockedIcons: { [iconRewardRecord.id]: iconRewardRecord } }
            : {}),
          writtenStats: {
            [unitId]: {
              maxScore: isHighScore ? grading.score : previousMaxScore,
              bestAttemptId: isHighScore ? attemptDocId : (existingWrittenStats.bestAttemptId || null),
              totalXpEarned: (existingWrittenStats.totalXpEarned || 0) + appliedWrittenXpGain,
              remainingAttempts,
              limit,
              grade: unitGrade,
              updatedAt: dateStr,
            },
          },
        }, { merge: true });
      } else {
        const isReviewHigher = grading.score > previousMaxScore;
        transaction.set(userRef, {
          updatedAt: dateStr,
          ...(needsAcademicProfileBackfill(userData, callerEmail)
            ? {
                roleCategory: effectiveAcademic.roleCategory,
                entryYearCode: effectiveAcademic.entryYearCode,
                cohortYear: effectiveAcademic.cohortYear,
              }
            : {}),
          writtenStats: {
            [unitId]: {
              maxScore: isReviewHigher ? grading.score : previousMaxScore,
              bestAttemptId: isReviewHigher ? attemptDocId : (existingWrittenStats.bestAttemptId || null),
              totalXpEarned: Number(existingWrittenStats.totalXpEarned) || 0,
              remainingAttempts,
              limit,
              grade: unitGrade,
              updatedAt: dateStr,
            },
          },
        }, { merge: true });
      }
      transaction.set(limitRef, {
        unitId,
        usedAttempts: attemptOrdinal,
        limit,
        lastAttemptId: attemptDocId,
        lastAttemptOrdinal: attemptOrdinal,
        lastAttemptAt: now,
        updatedAt: now,
      }, { merge: true });
      transaction.update(attemptRef, {
        status: "graded",
        uid,
        userName,
        type: "written",
        unitId,
        unitTitle: String(unitData.title || unitId),
        questionId,
        score: grading.score,
        time,
        date: dateStr,
        xpGain: appliedWrittenXpGain,
        includeInTotalScore: WRITTEN_INCLUDE_IN_TOTAL_SCORE,
        attemptOrdinal,
        attemptLimit: limit,
        attemptGroupId,
        previousAttemptId,
        isFinalAllowedAttempt,
        remainingAttempts,
        roleCategory: effectiveAcademic.roleCategory,
        cohortYear: effectiveAcademic.cohortYear,
        academicYear: currentAcademicYear,
        grade: studentGrade,
        unitGrade,
        isReviewGrade,
        grading,
        archive,
        ...(appliedIconReward ? {
          iconReward: {
            id: appliedIconReward.id,
            name: appliedIconReward.name,
            imageUrl: appliedIconReward.imageUrl,
          },
        } : {}),
        gradedAt: now,
        updatedAt: now,
      });
      transaction.set(db.doc(archiveReceiptPath(uid, attemptDocId)), {
        uid,
        attemptId: attemptDocId,
        sha256: archive.sha256,
        createdAt: now,
      });
      if (!isTeacherAccount && !isReviewGrade) {
        transaction.set(analyticsEventRef, {
          eventType: "WRITTEN_ATTEMPT_SUBMITTED",
          eventVersion: 2,
          occurredAt: now,
          logicalDate: buildLogicalDate(now.toDate()),
          attemptId: attemptDocId,
          uid,
          unitId,
          unitTitle: String(unitData.title || unitId),
          subject: unitData.subject || "math",
          category: unitData.category || "written",
          score: grading.score,
          timeSec: time,
          xpGain: appliedWrittenXpGain,
          attemptOrdinal,
          attemptLimit: limit,
          attemptGroupId,
          previousAttemptId,
          isFinalAllowedAttempt,
          remainingAttempts,
          academicYear: currentAcademicYear,
          grade: studentGrade,
          unitGrade,
          isReviewGrade: false,
          cohortYear: effectiveAcademic.cohortYear,
          source: "submitWrittenDrillResult",
          includeInTotalScore: WRITTEN_INCLUDE_IN_TOTAL_SCORE,
          questionResults: [{
            questionId,
            questionOrder: Number(question.order || 1),
            score: grading.score,
            attemptOrdinal,
            attemptLimit: limit,
            attemptGroupId,
            previousAttemptId,
            isFinalAllowedAttempt,
          }],
        });
      }

      return {
        success: true,
        isHighScore,
        isLevelUp,
        oldLevel: oldLevelData.level,
        newLevel: newLevelData.level,
        score: grading.score,
        xpGain: appliedWrittenXpGain,
        isReviewGrade,
        newTotalXp,
        remainingAttempts,
        attemptOrdinal,
        attemptLimit: limit,
        attemptGroupId,
        previousAttemptId,
        isFinalAllowedAttempt,
        grading,
        modelAnswer: modelAnswerText,
        iconReward: appliedIconReward
          ? {
              id: appliedIconReward.id,
              name: appliedIconReward.name,
              imageUrl: appliedIconReward.imageUrl,
              newlyUnlocked: isNewIconReward,
            }
          : null,
      };
    });

    return result;
  });

export const setUnitQuestionsActive = functions
  .region("us-central1")
  .https.onCall(async (data, context) => {
    if (!canManageUnitQuestionAvailability(context.auth?.token)) {
      throw new functions.https.HttpsError("permission-denied", "管理者のみが問題の公開状態を変更できます。");
    }

    const unitId = clampString((data as any)?.unitId, 120);
    const active = (data as any)?.active;
    if (!unitId || unitId.includes("/") || typeof active !== "boolean") {
      throw new functions.https.HttpsError("invalid-argument", "unitId と active を正しく指定してください。");
    }

    const unitRef = db.doc(`units/${unitId}`);
    const [unitSnap, questionsSnap] = await Promise.all([
      unitRef.get(),
      unitRef.collection("questions").get(),
    ]);
    if (!unitSnap.exists) {
      throw new functions.https.HttpsError("not-found", "指定された単元が見つかりません。");
    }
    if (questionsSnap.empty) {
      throw new functions.https.HttpsError("failed-precondition", "この単元には切り替え可能な問題がありません。");
    }

    const now = Timestamp.now();
    const writer = db.bulkWriter();
    writer.onWriteError((error) => error.failedAttempts < 3);
    questionsSnap.docs.forEach((questionDoc) => {
      writer.update(questionDoc.ref, { active, updatedAt: now });
    });
    await writer.close();

    const metadataBatch = db.batch();
    metadataBatch.update(unitRef, {
      activeQuestionCount: active ? questionsSnap.size : 0,
      questionAvailabilityRevision: FieldValue.increment(1),
      updatedAt: now,
    });
    metadataBatch.set(db.doc("config/unit_catalog"), {
      revision: FieldValue.increment(1),
      updatedAt: now,
    }, { merge: true });
    await metadataBatch.commit();

    return {
      success: true,
      unitId,
      active,
      questionCount: questionsSnap.size,
      activeQuestionCount: active ? questionsSnap.size : 0,
    };
  });

export const setUserXpEarningLock = functions
  .region("us-central1")
  .https.onCall(async (data, context) => {
    if (!context.auth?.token?.admin) {
      throw new functions.https.HttpsError("permission-denied", "管理者のみが実行できます。");
    }

    const uid = parseUserDocumentId((data as any)?.uid);
    const locked = (data as any)?.locked === true;

    const now = Timestamp.now();
    const userRef = db.doc(`users/${uid}`);
    const userSnap = await userRef.get();
    if (!userSnap.exists) {
      throw new functions.https.HttpsError("not-found", "ユーザーが見つかりません。");
    }

    const batch = db.batch();
    batch.update(userRef, {
      xpEarningLocked: locked,
      xpEarningLockUpdatedAt: now,
      xpEarningLockUpdatedBy: context.auth.uid,
      updatedAt: now.toDate().toISOString(),
    });
    batch.set(db.doc(`integrity_user_summaries/${uid}`), {
      uid,
      displayName: clampString(userSnap.data()?.displayName, 80) || `利用者 ${uid.slice(0, 8)}`,
      reviewStatus: locked ? "confirmed" : "monitoring",
      reviewedAt: now,
      reviewedBy: context.auth.uid,
      newEventCount: 0,
      xpEarningLocked: locked,
      updatedAt: now,
    }, { merge: true });
    await batch.commit();

    return { success: true, uid, locked };
  });

export const resetUserLearningData = functions
  .region("us-central1")
  .runWith({ timeoutSeconds: 120, memory: "512MB" })
  .https.onCall(async (data, context) => {
    if (!context.auth?.token?.admin) {
      throw new functions.https.HttpsError("permission-denied", "管理者のみが実行できます。");
    }

    const uid = parseUserDocumentId((data as any)?.uid);

    const now = Timestamp.now();
    const userRef = db.doc(`users/${uid}`);
    const resetResult = await db.runTransaction(async (transaction) => {
      const [userSnap, academicSnap] = await Promise.all([
        transaction.get(userRef),
        transaction.get(db.doc("config/academic")),
      ]);
      if (!userSnap.exists) {
        throw new functions.https.HttpsError("not-found", "ユーザーが見つかりません。");
      }

      const userData = userSnap.data() || {};
      const currentAcademicYear = normalizeAcademicYear(
        academicSnap.exists ? academicSnap.data()?.currentAcademicYear : undefined,
      );
      const effectiveAcademic = resolveEffectiveAcademicProfile(userData);
      const targetGrade = normalizeUnitGrade(
        calculateStudentGrade(effectiveAcademic.cohortYear, currentAcademicYear),
        1,
      );
      const leaderboardRef = db.doc(`leaderboards/${overallLeaderboardDocId(targetGrade)}`);
      const leaderboardSnap = await transaction.get(leaderboardRef);
      const previousGeneration = Math.max(1, Number(userData.learningGeneration) || 1);
      const learningGeneration = previousGeneration + 1;
      const hadParticipation = userData.hasParticipated === true
        || Number(userData.xp) > 0
        || Object.keys(userData.unitStats || {}).length > 0
        || Object.keys(userData.writtenStats || {}).length > 0;

      transaction.update(userRef, {
        xp: 0,
        level: 1,
        title: "算数卒業生",
        totalScore: 0,
        unitStats: {},
        icon: "📐",
        progressPercent: 0,
        currentLevelXp: 0,
        nextLevelXp: calculateMathXpForNextLevel(1),
        learningGeneration,
        learningResetAt: now,
        hasParticipated: hadParticipation,
        integrityGuardV1: {
          logicalDate: buildTokyoLogicalDate(now.toDate()),
          acceptedAttempts: 0,
          earnedXp: 0,
          consecutiveBurstCount: 0,
          lastAcceptedAt: null,
          lastSampledAt: null,
        },
        lastAttemptTimes: FieldValue.delete(),
        learningDailyV1: FieldValue.delete(),
        writtenStats: FieldValue.delete(),
        unlockedIcons: FieldValue.delete(),
        updatedAt: now.toDate().toISOString(),
      });

      if (leaderboardSnap.exists) {
        const rankings = Array.isArray(leaderboardSnap.data()?.rankings)
          ? leaderboardSnap.data()!.rankings.filter((entry: any) => entry?.uid !== uid)
          : [];
        transaction.update(leaderboardRef, {
          rankings,
          updatedAt: now.toDate().toISOString(),
        });
      }

      const resetEventRef = db.doc(
        `analytics_events/user_reset_${safeAnalyticsEventIdPart(uid)}_${now.toMillis()}`,
      );
      transaction.set(resetEventRef, {
        eventType: "USER_DATA_RESET",
        eventVersion: 1,
        occurredAt: now,
        logicalDate: buildTokyoLogicalDate(now.toDate()),
        uid,
        previousGeneration,
        learningGeneration,
        source: "resetUserLearningData",
        actor: context.auth!.uid,
      });

      return { learningGeneration };
    });

    const [wrongAnswersSnap, writtenLimitsSnap] = await Promise.all([
      userRef.collection("wrong_answers").get(),
      userRef.collection("writtenAttemptLimits").get(),
    ]);
    const writer = db.bulkWriter();
    writer.onWriteError((error) => error.failedAttempts < 3);
    wrongAnswersSnap.docs.forEach((doc) => writer.delete(doc.ref));
    writtenLimitsSnap.docs.forEach((doc) => writer.delete(doc.ref));
    await writer.close();

    return {
      success: true,
      uid,
      learningGeneration: resetResult.learningGeneration,
      retainedAttemptsForAudit: true,
      deletedWrongAnswers: wrongAnswersSnap.size,
      deletedWrittenAttemptLimits: writtenLimitsSnap.size,
    };
  });

export const setUserIcon = functions
  .region("us-central1")
  .https.onCall(async (data, context) => {
    assertAppAccess(context);
    const uid = context.auth!.uid;
    const requestedIcon = clampString((data as any)?.icon, 200);
    if (!requestedIcon) {
      throw new functions.https.HttpsError("invalid-argument", "アイコンを選択してください。");
    }

    const userRef = db.doc(`users/${uid}`);
    await db.runTransaction(async (transaction) => {
      const [userSnap, academicSnap] = await Promise.all([
        transaction.get(userRef),
        transaction.get(db.doc("config/academic")),
      ]);
      if (!userSnap.exists) {
        throw new functions.https.HttpsError("not-found", "ユーザープロフィールが見つかりません。");
      }

      const userData = userSnap.data() || {};
      const currentAcademicYear = normalizeAcademicYear(
        academicSnap.exists ? academicSnap.data()?.currentAcademicYear : undefined,
      );
      const effectiveAcademic = resolveEffectiveAcademicProfile(userData, context.auth?.token?.email);
      const targetGrade = normalizeUnitGrade(
        calculateStudentGrade(effectiveAcademic.cohortYear, currentAcademicYear),
        1,
      );
      const leaderboardRef = db.doc(`leaderboards/${overallLeaderboardDocId(targetGrade)}`);
      const leaderboardSnap =
        effectiveAcademic.roleCategory !== "teacher" ? await transaction.get(leaderboardRef) : null;
      const level = calculateLevelAndProgressServer(Number(userData.xp) || 0).level;
      const isLevelIcon = MATH_LEVEL_ICONS.slice(0, level).includes(requestedIcon as typeof MATH_LEVEL_ICONS[number]);
      const unlockedIcons = userData.unlockedIcons && typeof userData.unlockedIcons === "object"
        ? Object.values(userData.unlockedIcons) as any[]
        : [];
      const isUnlockedRewardIcon = unlockedIcons.some((reward) => (
        reward
        && typeof reward === "object"
        && reward.imageUrl === requestedIcon
      ));
      if (!isLevelIcon && !isUnlockedRewardIcon) {
        throw new functions.https.HttpsError("permission-denied", "このアイコンはまだ解放されていません。");
      }

      transaction.update(userRef, {
        icon: requestedIcon,
        updatedAt: new Date().toISOString(),
      });

      if (leaderboardSnap && leaderboardSnap.exists) {
        const leaderboardData = leaderboardSnap.data() || {};
        const rankings = Array.isArray(leaderboardData.rankings)
          ? leaderboardData.rankings.map((entry: any) => (
              entry?.uid === uid ? { ...entry, icon: requestedIcon } : entry
            ))
          : [];
        transaction.update(leaderboardRef, {
          rankings,
          updatedAt: new Date().toISOString(),
        });
      }
    });

    return { success: true, icon: requestedIcon };
  });

export const resetWrittenEventData = functions.region("us-central1").https.onCall(async (data, context) => {
  if (!context.auth?.token?.admin) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "管理者のみがこの操作を実行できます。"
    );
  }

  const unitId = clampString((data as any)?.unitId, 120);
  const restoreXp = (data as any)?.restoreXp === true;
  if (!unitId) {
    throw new functions.https.HttpsError("invalid-argument", "unitId is required.");
  }

  const unitSnap = await db.doc(`units/${unitId}`).get();
  if (!unitSnap.exists || !isMathWrittenUnit(unitSnap.data() || {})) {
    throw new functions.https.HttpsError(
      "failed-precondition",
      "指定された単元は数学の記述式イベントではありません。"
    );
  }

  const attemptsSnap = await db.collectionGroup("attempts")
    .where("type", "==", "written")
    .where("unitId", "==", unitId)
    .get();

  const xpByUid = new Map<string, number>();
  const touchedUids = new Set<string>();

  for (let index = 0; index < attemptsSnap.docs.length; index += 150) {
    const batch = db.batch();
    const chunk = attemptsSnap.docs.slice(index, index + 150);
    chunk.forEach((attemptDoc) => {
      const attempt = attemptDoc.data() || {};
      const pathSegments = attemptDoc.ref.path.split("/");
      const uid = clampString(attempt.uid || pathSegments[1], 128);
      if (uid) {
        touchedUids.add(uid);
        if (restoreXp) {
          xpByUid.set(uid, (xpByUid.get(uid) || 0) + Math.max(0, Number(attempt.xpGain) || 0));
        }
      }
      batch.delete(attemptDoc.ref);
      batch.delete(db.collection("analytics_events").doc(`written_${attemptDoc.id}`));
      batch.delete(db.doc(archiveReceiptPath(uid, attemptDoc.id)));
      batch.delete(db.doc(writtenExposurePath(uid, attemptDoc.id)));
    });
    await batch.commit();
    await Promise.all(chunk.map((attemptDoc) => deleteStagedWrittenArchive(attemptDoc.data()?.archive)));
  }

  const limitDocsSnap = await db.collectionGroup("writtenAttemptLimits")
    .where("unitId", "==", unitId)
    .get();
  for (let index = 0; index < limitDocsSnap.docs.length; index += 400) {
    const batch = db.batch();
    limitDocsSnap.docs.slice(index, index + 400).forEach((limitDoc) => {
      const pathSegments = limitDoc.ref.path.split("/");
      const uid = clampString(limitDoc.data()?.uid || pathSegments[1], 128);
      if (uid) {
        touchedUids.add(uid);
      }
      batch.delete(limitDoc.ref);
    });
    await batch.commit();
  }

  let restoredXp = 0;
  const touchedUidList = Array.from(touchedUids);
  for (let index = 0; index < touchedUidList.length; index += 400) {
    const batch = db.batch();
    const users = await Promise.all(touchedUidList.slice(index, index + 400).map(async (uid) => {
      const userRef = db.doc(`users/${uid}`);
      const userSnap = await userRef.get();
      return { uid, userRef, userSnap };
    }));

    users.forEach(({ uid, userRef, userSnap }) => {
      if (!userSnap.exists) return;

      const updatePayload: Record<string, unknown> = {
        updatedAt: Timestamp.now().toDate().toISOString(),
      };
      if (restoreXp) {
        const xpDelta = xpByUid.get(uid) || 0;
        restoredXp += xpDelta;
        const currentXp = Math.max(0, Number(userSnap.data()?.xp) || 0);
        const newXp = Math.max(0, currentXp - xpDelta);
        const levelData = calculateLevelAndProgressServer(newXp);
        updatePayload.xp = newXp;
        updatePayload.level = levelData.level;
        updatePayload.title = getTitleForLevelServer(levelData.level);
        updatePayload.progressPercent = levelData.progressPercent;
        updatePayload.currentLevelXp = levelData.currentLevelXp;
        updatePayload.nextLevelXp = levelData.nextLevelXp;
      }

      batch.update(
        userRef,
        new FieldPath("writtenStats", unitId), FieldValue.delete(),
        ...Object.entries(updatePayload).flatMap(([key, value]) => [key, value])
      );
    });

    await batch.commit();
  }

  if (restoreXp && touchedUidList.length > 0) {
    const unitGrade = normalizeUnitGrade(unitSnap.data()?.grade, 1);
    const leaderboardRef = db.doc(`leaderboards/${overallLeaderboardDocId(unitGrade)}`);
    await db.runTransaction(async (transaction) => {
      const leaderboardSnap = await transaction.get(leaderboardRef);
      if (!leaderboardSnap.exists) return;
      const existingRankings = Array.isArray(leaderboardSnap.data()?.rankings)
        ? leaderboardSnap.data()!.rankings
        : [];
      const rankedUids = new Set(
        existingRankings
          .map((entry: any) => String(entry?.uid || ""))
          .filter(Boolean)
      );
      const impactedRankedUids = touchedUidList.filter((uid) => rankedUids.has(uid));
      if (impactedRankedUids.length === 0) return;

      const userSnaps = await Promise.all(
        impactedRankedUids.map((uid) => transaction.get(db.doc(`users/${uid}`)))
      );
      const updatedUserByUid = new Map<string, { xp: number; level: number }>();
      userSnaps.forEach((snap, idx) => {
        if (!snap.exists) return;
        const uData = snap.data() || {};
        const safeXp = Math.max(0, Number(uData.xp) || 0);
        const levelData = calculateLevelAndProgressServer(safeXp);
        updatedUserByUid.set(impactedRankedUids[idx], { xp: safeXp, level: levelData.level });
      });

      const nextRankings = existingRankings
        .map((entry: any) => {
          const updated = updatedUserByUid.get(String(entry?.uid || ""));
          if (!updated) return entry;
          return {
            ...entry,
            name: publicRankingName(entry?.name),
            xp: updated.xp,
            level: updated.level,
          };
        })
        .sort((left: any, right: any) => {
          if (Number(right.totalScore || 0) !== Number(left.totalScore || 0)) {
            return Number(right.totalScore || 0) - Number(left.totalScore || 0);
          }
          return Number(right.xp || 0) - Number(left.xp || 0);
        });

      transaction.update(leaderboardRef, {
        rankings: nextRankings,
        updatedAt: Timestamp.now().toDate().toISOString(),
      });
    });
  }

  await db.collection("analytics_events").doc(`reset_written_${safeAnalyticsEventIdPart(unitId)}_${Date.now()}`).set({
    eventType: "WRITTEN_EVENT_DATA_RESET",
    eventVersion: 2,
    occurredAt: Timestamp.now(),
    logicalDate: buildLogicalDate(new Date()),
    unitId,
    restoreXp,
    deletedAttempts: attemptsSnap.size,
    deletedAttemptLimitDocs: limitDocsSnap.size,
    touchedUsers: touchedUids.size,
    restoredXp,
    clearsAttemptOrdinalState: true,
    source: "resetWrittenEventData",
    actor: context.auth.uid,
  });

  return {
    success: true,
    unitId,
    deletedAttempts: attemptsSnap.size,
    touchedUsers: touchedUids.size,
    restoredXp,
  };
});

// ==========================================
// 3. updateLeaderboard — リーダーボード更新ヘルパー
// ==========================================
async function updateLeaderboard(transaction: FirebaseFirestore.Transaction, info: {
  uid: string;
  userName: string;
  icon: string;
  level: number;
  xp: number;
  totalScore: number;
  incrementParticipantCount: boolean;
  grade: number;
}) {
  const leaderboardRef = db.doc(`leaderboards/${overallLeaderboardDocId(info.grade)}`);
  const leaderboardSnap = await transaction.get(leaderboardRef);
  const leaderboardData = leaderboardSnap.exists ? leaderboardSnap.data() || {} : {};
  let rankings: any[] = Array.isArray(leaderboardData.rankings)
    ? [...leaderboardData.rankings]
    : [];
  const previousRankingCount = rankings.length;

  rankings = rankings.map(ranking => ({ ...ranking, name: publicRankingName(ranking.name) }));
  const existingIndex = rankings.findIndex((ranking: any) => ranking.uid === info.uid);
  const entry = {
    uid: info.uid,
    name: info.userName,
    totalScore: Math.max(0, Number(info.totalScore) || 0),
    xp: Math.max(0, Number(info.xp) || 0),
    icon: info.icon || "📐",
    level: Math.max(1, Number(info.level) || 1),
  };

  if (existingIndex >= 0) {
    rankings[existingIndex] = entry;
  } else {
    rankings.push(entry);
  }

  rankings.sort((left: any, right: any) => {
    if (Number(right.totalScore || 0) !== Number(left.totalScore || 0)) {
      return Number(right.totalScore || 0) - Number(left.totalScore || 0);
    }
    return Number(right.xp || 0) - Number(left.xp || 0);
  });
  rankings = rankings.slice(0, 40);

  const previousParticipantCount = Math.max(
    Number(leaderboardData.totalParticipants) || 0,
    previousRankingCount,
  );
  const nextParticipantCount = info.incrementParticipantCount && existingIndex < 0
    ? previousParticipantCount + 1
    : previousParticipantCount;
  const totalParticipants = Math.max(nextParticipantCount, rankings.length);

  transaction.set(leaderboardRef, {
    rankings,
    totalParticipants,
    updatedAt: new Date().toISOString(),
  });
}

// ==========================================
// initializeAdminClaims — 初回セットアップ用
// (セキュリティ向上のため削除済み)
// ==========================================

// ==========================================
// 4. listAdmins — 管理者一覧を取得
// ==========================================
export const listAdmins = functions.region("us-central1").https.onCall(async (data, context) => {
  if (!context.auth?.token?.admin) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "管理者のみがこの操作を実行できます。"
    );
  }

  const admins: Array<{ uid: string; email: string; displayName: string }> = [];

  // Firebase Auth の全ユーザーを走査して admin Claim を持つユーザーを抽出
  let nextPageToken: string | undefined;
  do {
    const listResult = await auth.listUsers(1000, nextPageToken);
    for (const userRecord of listResult.users) {
      if (userRecord.customClaims?.admin === true) {
        admins.push({
          uid: userRecord.uid,
          email: userRecord.email || "",
          displayName: userRecord.displayName || "名前なし",
        });
      }
    }
    nextPageToken = listResult.pageToken;
  } while (nextPageToken);

  return { admins };
});

export const listAppAccessAccounts = functions.region("us-central1").https.onCall(async (_data, context) => {
  if (!context.auth?.token?.admin) {
    throw new functions.https.HttpsError(
      "permission-denied",
      "Only admins can list app access accounts."
    );
  }

  const accounts: Array<{ uid: string; email: string; displayName: string; appAccess: boolean }> = [];
  let nextPageToken: string | undefined;
  do {
    const listResult = await auth.listUsers(1000, nextPageToken);
    for (const userRecord of listResult.users) {
      if (userRecord.customClaims?.appAccess === true) {
        accounts.push({
          uid: userRecord.uid,
          email: userRecord.email || "",
          displayName: userRecord.displayName || "",
          appAccess: true,
        });
      }
    }
    nextPageToken = listResult.pageToken;
  } while (nextPageToken);

  const inviteSnap = await db.collection("accessInvites").where("allowed", "==", true).get();
  const invites = inviteSnap.docs.map((docSnap) => {
    const invite = docSnap.data() || {};
    return {
      email: String(invite.email || docSnap.id),
      createdAt: invite.createdAt?.toDate?.()?.toISOString?.() || "",
      createdByEmail: String(invite.createdByEmail || ""),
    };
  });

  return { accounts, invites };
});
