import * as functions from "firebase-functions/v1";
import * as admin from "firebase-admin";
import { FieldPath, FieldValue, Timestamp } from "firebase-admin/firestore";
import { publicRankingName } from "./publicRankingName";
import {
  AcademicRoleCategory,
  calculateStudentGrade,
  classifyAccountByEmail,
  globalStatsDocId,
  kanjiBattleLeaderboardDocId,
  kanjiLeaderboardDocId,
  normalizeAcademicYear,
  normalizeUnitGrade,
  overallLeaderboardDocId,
  resolveEffectiveAcademicProfile,
  SUPPORTED_GRADES,
} from "./academicGrade";

const db = () => admin.firestore();

const MATH_MAX_LEVEL = 100;
const MATH_LEVEL_XP_CAP_LEVEL = 40;
const OVERALL_LEADERBOARD_LIMIT = 40;
const MAX_BATCH_DELETE_ATTEMPTS = 200;

export type MathLevelData = {
  level: number;
  title: string;
  currentLevelXp: number;
  nextLevelXp: number;
  progressPercent: number;
};

export function calculateMathXpForNextLevel(level: number): number {
  const cappedLevel = Math.min(Math.max(1, level), MATH_LEVEL_XP_CAP_LEVEL);
  return Math.floor(2.2 * Math.pow(cappedLevel, 2)) + 50;
}

export function getMathTitleForLevel(level: number): string {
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

export function calculateMathLevelData(totalXp: number): MathLevelData {
  const safeXp = Number.isFinite(totalXp) ? Math.max(0, Math.floor(totalXp)) : 0;
  let level = 1;
  let accumulatedXp = 0;

  while (level < MATH_MAX_LEVEL) {
    const xpForNext = calculateMathXpForNextLevel(level);
    if (safeXp >= accumulatedXp + xpForNext) {
      accumulatedXp += xpForNext;
      level++;
    } else {
      const currentLevelXp = safeXp - accumulatedXp;
      const progressPercent = Math.min(100, Math.max(0, (currentLevelXp / xpForNext) * 100));
      return {
        level,
        title: getMathTitleForLevel(level),
        currentLevelXp,
        nextLevelXp: xpForNext,
        progressPercent,
      };
    }
  }

  return {
    level: MATH_MAX_LEVEL,
    title: getMathTitleForLevel(MATH_MAX_LEVEL),
    currentLevelXp: 0,
    nextLevelXp: 0,
    progressPercent: 100,
  };
}

export type OverallLeaderboardEntry = {
  uid: string;
  name: string;
  totalScore: number;
  xp: number;
  icon: string;
  level: number;
};

export function syncOverallLeaderboardEntry(
  rankings: unknown,
  entry: OverallLeaderboardEntry,
): OverallLeaderboardEntry[] {
  const list: OverallLeaderboardEntry[] = Array.isArray(rankings)
    ? rankings
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
        .map((item) => ({
          uid: String(item.uid || ""),
          name: publicRankingName(item.name),
          totalScore: Math.max(0, Number(item.totalScore) || 0),
          xp: Math.max(0, Number(item.xp) || 0),
          icon: typeof item.icon === "string" && item.icon ? item.icon : "📐",
          level: Math.max(1, Number(item.level) || 1),
        }))
        .filter((item) => item.uid.length > 0)
    : [];

  const normalizedEntry: OverallLeaderboardEntry = {
    uid: entry.uid,
    name: publicRankingName(entry.name),
    totalScore: Math.max(0, Number(entry.totalScore) || 0),
    xp: Math.max(0, Number(entry.xp) || 0),
    icon: entry.icon || "📐",
    level: Math.max(1, Number(entry.level) || 1),
  };

  const existingIndex = list.findIndex((item) => item.uid === normalizedEntry.uid);
  if (existingIndex >= 0) {
    list[existingIndex] = normalizedEntry;
  } else {
    list.push(normalizedEntry);
  }

  list.sort((left, right) => {
    if (right.totalScore !== left.totalScore) {
      return right.totalScore - left.totalScore;
    }
    return right.xp - left.xp;
  });

  return list.slice(0, OVERALL_LEADERBOARD_LIMIT);
}

export function chunkArray<T>(items: T[], chunkSize: number): T[][] {
  const size = Math.max(1, Math.trunc(chunkSize));
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function assertAdmin(context: functions.https.CallableContext): string {
  if (!context.auth || context.auth.token.admin !== true) {
    throw new functions.https.HttpsError("permission-denied", "管理者のみがこの操作を実行できます。");
  }
  return context.auth.uid;
}

function parseDocSegment(value: unknown, label: string): string {
  const trimmed = typeof value === "string" ? value.trim().slice(0, 128) : "";
  if (!trimmed || trimmed.includes("/") || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new functions.https.HttpsError("invalid-argument", `不正な ${label} です。`);
  }
  return trimmed;
}

function buildTokyoLogicalDate(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function safeAnalyticsDocPart(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 120) || "unknown";
}

export const adminUpdateUserXp = functions
  .region("us-central1")
  .https.onCall(async (data, context) => {
    assertAdmin(context);

    const uid = parseDocSegment((data as Record<string, unknown>)?.uid, "uid");
    const rawXp = Number((data as Record<string, unknown>)?.xp);
    if (!Number.isFinite(rawXp) || rawXp < 0 || rawXp > 10_000_000) {
      throw new functions.https.HttpsError("invalid-argument", "XPは0以上の有効な数値で指定してください。");
    }
    const newXp = Math.floor(rawXp);
    const levelData = calculateMathLevelData(newXp);
    const updatedAt = new Date().toISOString();

    const userRef = db().doc(`users/${uid}`);

    await db().runTransaction(async (transaction) => {
      const [userSnap, academicSnap] = await Promise.all([
        transaction.get(userRef),
        transaction.get(db().doc("config/academic")),
      ]);

      if (!userSnap.exists) {
        throw new functions.https.HttpsError("not-found", "対象ユーザーが見つかりません。");
      }

      const userData = userSnap.data() || {};
      const currentAcademicYear = normalizeAcademicYear(
        academicSnap.exists ? academicSnap.data()?.currentAcademicYear : undefined,
      );
      const effectiveAcademic = resolveEffectiveAcademicProfile(userData);
      const isTeacherAccount = effectiveAcademic.roleCategory === "teacher";
      const targetGrade = normalizeUnitGrade(
        calculateStudentGrade(effectiveAcademic.cohortYear, currentAcademicYear),
        1,
      );
      const leaderboardRef = db().doc(`leaderboards/${overallLeaderboardDocId(targetGrade)}`);
      const leaderboardSnap = await transaction.get(leaderboardRef);

      transaction.update(userRef, {
        xp: newXp,
        level: levelData.level,
        title: levelData.title,
        progressPercent: levelData.progressPercent,
        currentLevelXp: levelData.currentLevelXp,
        nextLevelXp: levelData.nextLevelXp,
        updatedAt,
      });

      const currentRankings = leaderboardSnap.exists ? leaderboardSnap.data()?.rankings : [];
      const isRanked = Array.isArray(currentRankings)
        && currentRankings.some((entry: Record<string, unknown>) => entry?.uid === uid);
      const totalScore = Math.max(0, Number(userData.totalScore) || 0);
      if (isTeacherAccount) {
        if (isRanked && Array.isArray(currentRankings)) {
          transaction.set(
            leaderboardRef,
            {
              rankings: currentRankings.filter((entry: Record<string, unknown>) => entry?.uid !== uid),
              updatedAt,
            },
            { merge: true }
          );
        }
      } else if (isRanked || totalScore > 0 || newXp > 0) {
        const nextRankings = syncOverallLeaderboardEntry(currentRankings, {
          uid,
          name: String(userData.displayName || userData.name || ""),
          totalScore,
          xp: newXp,
          icon: String(userData.icon || "📐"),
          level: levelData.level,
        });
        transaction.set(
          leaderboardRef,
          {
            rankings: nextRankings,
            updatedAt,
          },
          { merge: true }
        );
      }
    });

    return {
      success: true,
      uid,
      xp: newXp,
      level: levelData.level,
      title: levelData.title,
      progressPercent: levelData.progressPercent,
      currentLevelXp: levelData.currentLevelXp,
      nextLevelXp: levelData.nextLevelXp,
    };
  });

export const adminDeleteAttempts = functions
  .region("us-central1")
  .runWith({ timeoutSeconds: 120, memory: "512MB" })
  .https.onCall(async (data, context) => {
    const actorUid = assertAdmin(context);
    const payload = (data || {}) as Record<string, unknown>;
    const rawItems = payload.items;
    if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > MAX_BATCH_DELETE_ATTEMPTS) {
      throw new functions.https.HttpsError(
        "invalid-argument",
        `削除対象は1件以上${MAX_BATCH_DELETE_ATTEMPTS}件以下で指定してください。`
      );
    }

    const reason =
      typeof payload.reason === "string" && payload.reason.trim()
        ? payload.reason.trim().slice(0, 80)
        : "admin_attempt_delete";

    const uniqueTargets = new Map<string, { uid: string; attemptId: string }>();
    for (const rawItem of rawItems) {
      const item = (rawItem || {}) as Record<string, unknown>;
      const uid = parseDocSegment(item.uid, "uid");
      const attemptId = parseDocSegment(item.attemptId, "attemptId");
      uniqueTargets.set(`${uid}/${attemptId}`, { uid, attemptId });
    }

    const targetList = Array.from(uniqueTargets.values());
    const attemptRefs = targetList.map((target) =>
      db().doc(`users/${target.uid}/attempts/${target.attemptId}`)
    );
    const attemptSnaps = await db().getAll(...attemptRefs);

    const xpDeductionsByUid = new Map<string, number>();
    const existingDeletes: Array<{
      ref: FirebaseFirestore.DocumentReference;
      uid: string;
      attemptId: string;
      unitId: string | null;
    }> = [];

    attemptSnaps.forEach((snap, index) => {
      if (!snap.exists) return;
      const target = targetList[index];
      const attemptData = snap.data() || {};
      const actualXpGain = Math.max(0, Number(attemptData.xpGain) || 0);
      if (actualXpGain > 0) {
        xpDeductionsByUid.set(target.uid, (xpDeductionsByUid.get(target.uid) || 0) + actualXpGain);
      }
      existingDeletes.push({
        ref: snap.ref,
        uid: target.uid,
        attemptId: target.attemptId,
        unitId: typeof attemptData.unitId === "string" ? attemptData.unitId : null,
      });
    });

    if (existingDeletes.length === 0) {
      return { success: true, deletedCount: 0, updatedUsers: [] };
    }

    const now = Timestamp.now();
    const logicalDate = buildTokyoLogicalDate(now.toDate());
    const deleteBatchChunks = chunkArray(existingDeletes, 200);
    for (const chunk of deleteBatchChunks) {
      const batch = db().batch();
      chunk.forEach((item, index) => {
        batch.delete(item.ref);
        const eventDocId = `delete_${safeAnalyticsDocPart(item.attemptId)}_${now.toMillis()}_${index}`;
        batch.set(db().collection("analytics_events").doc(eventDocId), {
          eventType: "ATTEMPT_DELETED",
          eventVersion: 1,
          occurredAt: now,
          logicalDate,
          attemptId: item.attemptId,
          uid: item.uid,
          unitId: item.unitId,
          source: "admin",
          reason,
          actor: actorUid,
        });
      });
      await batch.commit();
    }

    const updatedUsers: Array<{ uid: string; xp: number; level: number; title: string }> = [];
    const affectedUids = Array.from(xpDeductionsByUid.keys());

    if (affectedUids.length > 0) {
      const updatedAt = now.toDate().toISOString();
      await db().runTransaction(async (transaction) => {
        const userRefs = affectedUids.map((uid) => db().doc(`users/${uid}`));
        const lbRefs = SUPPORTED_GRADES.map((g) => db().doc(`leaderboards/${overallLeaderboardDocId(g)}`));
        const [academicSnap, lbSnaps, userSnaps] = await Promise.all([
          transaction.get(db().doc("config/academic")),
          Promise.all(lbRefs.map((ref) => transaction.get(ref))),
          Promise.all(userRefs.map((ref) => transaction.get(ref))),
        ]);

        const currentAcademicYear = normalizeAcademicYear(
          academicSnap.exists ? academicSnap.data()?.currentAcademicYear : undefined,
        );
        const rankingsByGrade = new Map<number, unknown[]>();
        const dirtyGrades = new Set<number>();
        SUPPORTED_GRADES.forEach((g, idx) => {
          const snap = lbSnaps[idx];
          if (snap.exists && Array.isArray(snap.data()?.rankings)) {
            rankingsByGrade.set(g, [...snap.data()!.rankings]);
          }
        });

        userSnaps.forEach((userSnap, index) => {
          if (!userSnap.exists) return;
          const uid = affectedUids[index];
          const userData = userSnap.data() || {};
          const deduction = xpDeductionsByUid.get(uid) || 0;
          const currentXp = Math.max(0, Number(userData.xp) || 0);
          const newXp = Math.max(0, currentXp - deduction);
          const levelData = calculateMathLevelData(newXp);

          transaction.update(userRefs[index], {
            xp: newXp,
            level: levelData.level,
            title: levelData.title,
            progressPercent: levelData.progressPercent,
            currentLevelXp: levelData.currentLevelXp,
            nextLevelXp: levelData.nextLevelXp,
            updatedAt,
          });

          updatedUsers.push({
            uid,
            xp: newXp,
            level: levelData.level,
            title: levelData.title,
          });

          const effectiveAcademic = resolveEffectiveAcademicProfile(userData);
          const isTeacherAccount = effectiveAcademic.roleCategory === "teacher";
          const userGrade = normalizeUnitGrade(
            calculateStudentGrade(effectiveAcademic.cohortYear, currentAcademicYear),
            1,
          );
          const gradeRankings = rankingsByGrade.get(userGrade);
          if (!gradeRankings) return;

          const isRanked = gradeRankings.some(
            (entry) => (entry as Record<string, unknown>)?.uid === uid,
          );
          if (isRanked && isTeacherAccount) {
            rankingsByGrade.set(
              userGrade,
              gradeRankings.filter((entry) => (entry as Record<string, unknown>)?.uid !== uid),
            );
            dirtyGrades.add(userGrade);
          } else if (isRanked) {
            rankingsByGrade.set(
              userGrade,
              syncOverallLeaderboardEntry(gradeRankings, {
                uid,
                name: String(userData.displayName || userData.name || ""),
                totalScore: Math.max(0, Number(userData.totalScore) || 0),
                xp: newXp,
                icon: String(userData.icon || "📐"),
                level: levelData.level,
              }),
            );
            dirtyGrades.add(userGrade);
          }
        });

        dirtyGrades.forEach((g) => {
          const updatedRankings = rankingsByGrade.get(g);
          if (updatedRankings) {
            transaction.set(
              db().doc(`leaderboards/${overallLeaderboardDocId(g)}`),
              { rankings: updatedRankings, updatedAt },
              { merge: true },
            );
          }
        });
      });
    }

    return {
      success: true,
      deletedCount: existingDeletes.length,
      updatedUsers,
    };
  });

async function deleteCollectionGroupDocs(groupName: string): Promise<number> {
  let deleted = 0;
  while (true) {
    const snap = await db().collectionGroup(groupName).limit(400).get();
    if (snap.empty) break;
    const batch = db().batch();
    snap.docs.forEach((docSnap) => batch.delete(docSnap.ref));
    await batch.commit();
    deleted += snap.size;
    if (snap.size < 400) break;
  }
  return deleted;
}

export const adminResetAllData = functions
  .region("us-central1")
  .runWith({ timeoutSeconds: 300, memory: "512MB" })
  .https.onCall(async (_data, context) => {
    const actorUid = assertAdmin(context);
    const now = Timestamp.now();
    const nowIso = now.toDate().toISOString();

    await db().collection("analytics_events").doc(`reset_${now.toMillis()}`).set({
      eventType: "ALL_DATA_RESET",
      eventVersion: 1,
      occurredAt: now,
      logicalDate: buildTokyoLogicalDate(now.toDate()),
      source: "admin",
      actor: actorUid,
    });

    const [deletedAttempts, deletedWrongs, deletedWrittenLimits] = await Promise.all([
      deleteCollectionGroupDocs("attempts"),
      deleteCollectionGroupDocs("wrong_answers"),
      deleteCollectionGroupDocs("writtenAttemptLimits"),
    ]);

    const statsBatch = db().batch();
    for (const g of SUPPORTED_GRADES) {
      statsBatch.set(db().doc(`stats/${globalStatsDocId(g)}`), {
        totalParticipants: 0,
        updatedAt: nowIso,
      });
    }
    statsBatch.set(db().doc("stats/global"), {
      totalParticipants: 0,
      updatedAt: nowIso,
    });
    await statsBatch.commit();

    const usersSnap = await db().collection("users").select("learningGeneration").get();
    for (const chunk of chunkArray(usersSnap.docs, 400)) {
      const batch = db().batch();
      chunk.forEach((userDoc) => {
        const previousGeneration = Math.max(1, Number(userDoc.data()?.learningGeneration) || 1);
        batch.update(userDoc.ref, {
          xp: 0,
          level: 1,
          title: "算数卒業生",
          icon: "📐",
          progressPercent: 0,
          currentLevelXp: 0,
          nextLevelXp: calculateMathXpForNextLevel(1),
          totalScore: 0,
          unitStats: {},
          hasParticipated: false,
          learningGeneration: previousGeneration + 1,
          learningResetAt: now,
          writtenStats: FieldValue.delete(),
          unlockedIcons: FieldValue.delete(),
          learningDailyV1: FieldValue.delete(),
          lastAttemptTimes: FieldValue.delete(),
          integrityGuardV1: FieldValue.delete(),
          updatedAt: nowIso,
        });
      });
      await batch.commit();
    }

    const lbSnap = await db().collection("leaderboards").get();
    for (const chunk of chunkArray(lbSnap.docs, 400)) {
      const batch = db().batch();
      chunk.forEach((docSnap) => batch.delete(docSnap.ref));
      await batch.commit();
    }

    return {
      success: true,
      resetUserCount: usersSnap.size,
      deletedAttempts,
      deletedWrongs,
      deletedWrittenLimits,
    };
  });

export const adminResetAllKanjiData = functions
  .region("us-central1")
  .runWith({ timeoutSeconds: 300, memory: "512MB" })
  .https.onCall(async (data, context) => {
    assertAdmin(context);
    const payload = (data || {}) as Record<string, unknown>;
    const archiveDocumentId = parseDocSegment(payload.archiveDocumentId, "archiveDocumentId");
    const seasonId = parseDocSegment(payload.seasonId, "seasonId");
    const seasonNumber = Math.max(1, Math.trunc(Number(payload.seasonNumber) || 1));
    const certificationLevel = Math.max(1, Math.trunc(Number(payload.certificationLevel) || 100));
    const defaultBadgeImageUrl =
      typeof payload.badgeImageUrl === "string" && payload.badgeImageUrl.trim()
        ? payload.badgeImageUrl.trim().slice(0, 200)
        : `/images/kanji-season${seasonNumber}-badge.png`;

    const archiveRef = db().doc(`leaderboards/${archiveDocumentId}`);
    const archiveSnap = await archiveRef.get();
    if (!archiveSnap.exists) {
      throw new functions.https.HttpsError(
        "failed-precondition",
        `先に Season ${seasonNumber} を保存し、通常・対戦の上位者を確認してください。`
      );
    }

    const archive = archiveSnap.data() || {};
    if (
      archive.seasonId !== seasonId ||
      !Array.isArray(archive.certifiedUsers) ||
      !Array.isArray(archive.topXpRankings) ||
      !Array.isArray(archive.topBattleRankings)
    ) {
      throw new functions.https.HttpsError(
        "failed-precondition",
        "保存済みシーズン記録の形式が不正です。初期化を中止しました。"
      );
    }

    if (archive.resetCompletedAt) {
      return {
        success: true,
        alreadyCompleted: true,
        resetUserCount: 0,
        certifiedCount: archive.certifiedUsers.length,
        completedAt: String(archive.resetCompletedAt),
      };
    }

    const certifiedUsers = new Map<string, Record<string, unknown>>();
    for (const item of archive.certifiedUsers as Array<Record<string, unknown>>) {
      if (item && typeof item.uid === "string" && item.uid) {
        certifiedUsers.set(item.uid, item);
      }
    }

    const targetGrade = normalizeUnitGrade(payload.grade, 1);
    const resetAllGrades = payload.allGrades === true;
    const academicSnap = await db().doc("config/academic").get();
    const currentAcademicYear = normalizeAcademicYear(
      academicSnap.exists ? academicSnap.data()?.currentAcademicYear : undefined,
    );

    const usersSnap = await db()
      .collection("users")
      .select("uid", "email", "roleCategory", "entryYearCode", "cohortYear", "roleCategoryOverridden")
      .get();
    const completedAt = new Date().toISOString();
    const archivedAt = typeof archive.archivedAt === "string" && archive.archivedAt
      ? archive.archivedAt
      : completedAt;

    const targetUserDocs = resetAllGrades
      ? usersSnap.docs
      : usersSnap.docs.filter((userDoc) => {
          const data = userDoc.data() || {};
          const academic = resolveEffectiveAcademicProfile(data, data.email);
          if (academic.roleCategory === "teacher") return false;
          return calculateStudentGrade(academic.cohortYear, currentAcademicYear) === targetGrade;
        });

    for (const chunk of chunkArray(targetUserDocs, 400)) {
      const batch = db().batch();
      chunk.forEach((userDoc) => {
        const certifiedUser = certifiedUsers.get(userDoc.id);
        const level = Number(certifiedUser?.level || 0);
        const awardBadge = Boolean(certifiedUser) && level >= certificationLevel;
        const badgePayload = awardBadge
          ? {
              seasonId,
              seasonNumber,
              label: `Season ${seasonNumber} 認証`,
              title: "万葉の匠",
              awardedAt: archivedAt,
              level,
              xp: Number(certifiedUser?.xp || 0),
              badgeImageUrl:
                typeof certifiedUser?.badgeImageUrl === "string" && certifiedUser.badgeImageUrl
                  ? certifiedUser.badgeImageUrl
                  : defaultBadgeImageUrl,
            }
          : null;

        const args: [string | FieldPath, unknown, ...(string | FieldPath | unknown)[]] = [
          "kanjiTitle", FieldValue.delete(),
          "kanjiProgressPercent", FieldValue.delete(),
          "kanjiCurrentLevelXp", FieldValue.delete(),
          "kanjiNextLevelXp", FieldValue.delete(),
          "kanjiUnitStats", FieldValue.delete(),
          "kanjiUpdatedAt", FieldValue.delete(),
          "kanjiIcon", FieldValue.delete(),
          "kanjiXp", 0,
          "kanjiLevel", 1,
          "kanjiTotalScore", 0,
          "kanjiBattleStats", { wins: 0, xp: 0, totalBattles: 0 },
          "kanjiBattleWins", 0,
          "kanjiBattleXp", 0,
        ];

        if (badgePayload) {
          args.push(new FieldPath("kanjiSeasonBadges", seasonId), badgePayload);
        }

        batch.update(userDoc.ref, args[0], args[1], ...args.slice(2));
      });
      await batch.commit();
    }

    const lbBatch = db().batch();
    if (resetAllGrades) {
      for (const g of SUPPORTED_GRADES) {
        lbBatch.set(db().doc(`leaderboards/${kanjiLeaderboardDocId(g)}`), { rankings: [], updatedAt: completedAt }, { merge: true });
        lbBatch.set(db().doc(`leaderboards/${kanjiBattleLeaderboardDocId(g)}`), { rankings: [], updatedAt: completedAt }, { merge: true });
      }
    } else {
      lbBatch.set(db().doc(`leaderboards/${kanjiLeaderboardDocId(targetGrade)}`), { rankings: [], updatedAt: completedAt }, { merge: true });
      lbBatch.set(db().doc(`leaderboards/${kanjiBattleLeaderboardDocId(targetGrade)}`), { rankings: [], updatedAt: completedAt }, { merge: true });
    }
    lbBatch.update(archiveRef, { resetCompletedAt: completedAt });
    await lbBatch.commit();

    return {
      success: true,
      alreadyCompleted: false,
      grade: resetAllGrades ? null : targetGrade,
      resetUserCount: targetUserDocs.length,
      certifiedCount: certifiedUsers.size,
      completedAt,
    };
  });

export type AcademicOverridePayload = {
  roleCategory: AcademicRoleCategory;
  entryYearCode: number | null;
  cohortYear: number | null;
  roleCategoryOverridden: boolean;
};

export function buildAdminAcademicProfileOverride(
  email: unknown,
  mode: unknown,
  rawEntryYearCode?: unknown,
): AcademicOverridePayload {
  if (mode === "auto") {
    const autoClassified = classifyAccountByEmail(email);
    return {
      ...autoClassified,
      roleCategoryOverridden: false,
    };
  }
  if (mode === "teacher") {
    return {
      roleCategory: "teacher",
      entryYearCode: null,
      cohortYear: null,
      roleCategoryOverridden: true,
    };
  }
  if (mode === "student") {
    const code = Number(rawEntryYearCode);
    if (!Number.isInteger(code) || code < 0 || code > 99) {
      throw new functions.https.HttpsError(
        "invalid-argument",
        "入学年度コードは 0〜99 の整数（例: 26）で指定してください。",
      );
    }
    return {
      roleCategory: "student",
      entryYearCode: code,
      cohortYear: 2000 + code,
      roleCategoryOverridden: true,
    };
  }
  throw new functions.https.HttpsError(
    "invalid-argument",
    "mode は 'auto' | 'student' | 'teacher' のいずれかを指定してください。",
  );
}

export const adminSetUserAcademicProfile = functions
  .region("us-central1")
  .https.onCall(async (data, context) => {
    assertAdmin(context);

    const payload = (data || {}) as Record<string, unknown>;
    const uid = parseDocSegment(payload.uid, "uid");
    const updatedAt = new Date().toISOString();

    const userRef = db().doc(`users/${uid}`);
    const allLbRefs = [
      ...SUPPORTED_GRADES.map((g) => db().doc(`leaderboards/${overallLeaderboardDocId(g)}`)),
      ...SUPPORTED_GRADES.map((g) => db().doc(`leaderboards/${kanjiLeaderboardDocId(g)}`)),
      ...SUPPORTED_GRADES.map((g) => db().doc(`leaderboards/${kanjiBattleLeaderboardDocId(g)}`)),
    ];

    let applied: AcademicOverridePayload | null = null;

    await db().runTransaction(async (transaction) => {
      const [userSnap, academicSnap, ...lbSnaps] = await Promise.all([
        transaction.get(userRef),
        transaction.get(db().doc("config/academic")),
        ...allLbRefs.map((ref) => transaction.get(ref)),
      ]);

      if (!userSnap.exists) {
        throw new functions.https.HttpsError("not-found", "対象ユーザーが見つかりません。");
      }

      const currentAcademicYear = normalizeAcademicYear(
        academicSnap.exists ? academicSnap.data()?.currentAcademicYear : undefined,
      );
      const userData = userSnap.data() || {};
      applied = buildAdminAcademicProfileOverride(
        userData.email,
        payload.mode,
        payload.entryYearCode,
      );

      transaction.update(userRef, {
        roleCategory: applied.roleCategory,
        entryYearCode: applied.entryYearCode,
        cohortYear: applied.cohortYear,
        roleCategoryOverridden: applied.roleCategoryOverridden,
        updatedAt,
      });

      if (applied.roleCategory === "teacher") {
        allLbRefs.forEach((lbRef, index) => {
          const lbSnap = lbSnaps[index];
          if (!lbSnap.exists) return;
          const rankings = lbSnap.data()?.rankings;
          if (
            Array.isArray(rankings) &&
            rankings.some((entry: Record<string, unknown>) => entry?.uid === uid)
          ) {
            transaction.set(
              lbRef,
              {
                rankings: rankings.filter((entry: Record<string, unknown>) => entry?.uid !== uid),
                updatedAt,
              },
              { merge: true },
            );
          }
        });
      } else {
        const targetGrade = normalizeUnitGrade(
          calculateStudentGrade(applied.cohortYear, currentAcademicYear),
          1,
        );
        const targetOverallDocId = overallLeaderboardDocId(targetGrade);
        // Remove stale entries from other grade leaderboards (overall, kanji, kanjiBattle)
        const gradeCount = SUPPORTED_GRADES.length;
        SUPPORTED_GRADES.forEach((g, idx) => {
          if (g === targetGrade) return;
          for (const offset of [0, gradeCount, gradeCount * 2]) {
            const snapIndex = offset + idx;
            const lbSnap = lbSnaps[snapIndex];
            if (!lbSnap || !lbSnap.exists) continue;
            const rankings = lbSnap.data()?.rankings;
            if (
              Array.isArray(rankings) &&
              rankings.some((entry: Record<string, unknown>) => entry?.uid === uid)
            ) {
              transaction.set(
                allLbRefs[snapIndex],
                {
                  rankings: rankings.filter((entry: Record<string, unknown>) => entry?.uid !== uid),
                  updatedAt,
                },
                { merge: true },
              );
            }
          }
        });
        const totalScore = Math.max(0, Number(userData.totalScore) || 0);
        const xp = Math.max(0, Number(userData.xp) || 0);
        if (totalScore > 0 || xp > 0) {
          const levelData = calculateMathLevelData(xp);
          const targetIdx = SUPPORTED_GRADES.indexOf(targetGrade as (typeof SUPPORTED_GRADES)[number]);
          const targetSnap = targetIdx >= 0 ? lbSnaps[targetIdx] : null;
          const currentRankings = targetSnap && targetSnap.exists ? targetSnap.data()?.rankings : [];
          const nextRankings = syncOverallLeaderboardEntry(currentRankings, {
            uid,
            name: String(userData.displayName || userData.name || ""),
            totalScore,
            xp,
            icon: String(userData.icon || "📐"),
            level: levelData.level,
          });
          transaction.set(
            db().doc(`leaderboards/${targetOverallDocId}`),
            {
              rankings: nextRankings,
              updatedAt,
            },
            { merge: true },
          );
        }
      }
    });

    return {
      success: true,
      uid,
      ...(applied || {}),
    };
  });

export function validateAcademicRolloverRequest(
  currentAcademicYear: number,
  payload: Record<string, unknown>,
): { targetAcademicYear: number } {
  const safeCurrent = normalizeAcademicYear(currentAcademicYear);
  const targetRaw =
    payload.targetAcademicYear === undefined || payload.targetAcademicYear === null
      ? safeCurrent + 1
      : Number(payload.targetAcademicYear);
  if (!Number.isInteger(targetRaw) || targetRaw < 2020 || targetRaw > 2100) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      "移行先年度は 2020〜2100 の整数で指定してください。",
    );
  }
  if (targetRaw <= safeCurrent) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      `移行先年度（${targetRaw}）は現在の年度（${safeCurrent}）より大きい年度を指定してください。`,
    );
  }
  const expectedPhrase = `ROLLOVER-${targetRaw}`;
  if (String(payload.confirmPhrase || "").trim() !== expectedPhrase) {
    throw new functions.https.HttpsError(
      "invalid-argument",
      `確認フレーズが一致しません。「${expectedPhrase}」を入力してください。`,
    );
  }
  return { targetAcademicYear: targetRaw };
}

export const adminRolloverAcademicYear = functions
  .region("us-central1")
  .runWith({ timeoutSeconds: 540, memory: "512MB" })
  .https.onCall(async (data, context) => {
    const actorUid = assertAdmin(context);
    const payload = (data || {}) as Record<string, unknown>;
    const now = Timestamp.now();
    const nowIso = now.toDate().toISOString();

    const academicRef = db().doc("config/academic");
    const academicSnap = await academicRef.get();
    const previousAcademicYear = normalizeAcademicYear(
      academicSnap.exists ? academicSnap.data()?.currentAcademicYear : undefined,
    );
    const { targetAcademicYear } = validateAcademicRolloverRequest(previousAcademicYear, payload);

    // 1. Archive existing active grade leaderboards
    const lbSnap = await db().collection("leaderboards").get();
    const activeGradeLbIds = new Set<string>(
      SUPPORTED_GRADES.flatMap((g) => [
        overallLeaderboardDocId(g),
        kanjiLeaderboardDocId(g),
        kanjiBattleLeaderboardDocId(g),
      ]),
    );
    const archiveWrites: Array<{ id: string; data: Record<string, unknown> }> = [];
    for (const docSnap of lbSnap.docs) {
      if (!activeGradeLbIds.has(docSnap.id)) continue;
      const docData = docSnap.data() || {};
      if (!Array.isArray(docData.rankings) || docData.rankings.length === 0) continue;
      archiveWrites.push({
        id: `archive_${previousAcademicYear}_${docSnap.id}`,
        data: {
          ...docData,
          sourceLeaderboardId: docSnap.id,
          academicYear: previousAcademicYear,
          archivedAt: nowIso,
          archivedBy: actorUid,
        },
      });
    }
    for (const chunk of chunkArray(archiveWrites, 400)) {
      const batch = db().batch();
      chunk.forEach((item) => batch.set(db().doc(`leaderboards/${item.id}`), item.data));
      await batch.commit();
    }

    // 2. Record rollover event (resets BigQuery derived table window)
    await db()
      .collection("analytics_events")
      .doc(`rollover_${previousAcademicYear}_to_${targetAcademicYear}_${now.toMillis()}`)
      .set({
        eventType: "ACADEMIC_YEAR_ROLLOVER",
        eventVersion: 1,
        occurredAt: now,
        logicalDate: buildTokyoLogicalDate(now.toDate()),
        previousAcademicYear,
        targetAcademicYear,
        source: "adminRolloverAcademicYear",
        actor: actorUid,
      });

    // 3. Delete per-user subcollections
    const [deletedAttempts, deletedWrongs, deletedWrittenLimits] = await Promise.all([
      deleteCollectionGroupDocs("attempts"),
      deleteCollectionGroupDocs("wrong_answers"),
      deleteCollectionGroupDocs("writtenAttemptLimits"),
    ]);

    // 4. Reset all users (including unlockedIcons and kanjiSeasonBadges)
    const usersSnap = await db().collection("users").select("learningGeneration").get();
    for (const chunk of chunkArray(usersSnap.docs, 400)) {
      const batch = db().batch();
      chunk.forEach((userDoc) => {
        const previousGeneration = Math.max(1, Number(userDoc.data()?.learningGeneration) || 1);
        batch.update(userDoc.ref, {
          xp: 0,
          level: 1,
          title: "算数卒業生",
          icon: "📐",
          progressPercent: 0,
          currentLevelXp: 0,
          nextLevelXp: calculateMathXpForNextLevel(1),
          totalScore: 0,
          unitStats: {},
          hasParticipated: false,
          learningGeneration: previousGeneration + 1,
          learningResetAt: now,
          writtenStats: FieldValue.delete(),
          unlockedIcons: FieldValue.delete(),
          learningDailyV1: FieldValue.delete(),
          lastAttemptTimes: FieldValue.delete(),
          integrityGuardV1: FieldValue.delete(),
          kanjiXp: 0,
          kanjiLevel: 1,
          kanjiTotalScore: 0,
          kanjiTitle: FieldValue.delete(),
          kanjiProgressPercent: FieldValue.delete(),
          kanjiCurrentLevelXp: FieldValue.delete(),
          kanjiNextLevelXp: FieldValue.delete(),
          kanjiUnitStats: FieldValue.delete(),
          kanjiUpdatedAt: FieldValue.delete(),
          kanjiIcon: FieldValue.delete(),
          kanjiBattleStats: { wins: 0, xp: 0, totalBattles: 0 },
          kanjiBattleWins: 0,
          kanjiBattleXp: 0,
          kanjiSeasonBadges: FieldValue.delete(),
          kanjiSeason1Badge: FieldValue.delete(),
          kanjiSeason1Certified: FieldValue.delete(),
          updatedAt: nowIso,
        });
      });
      await batch.commit();
    }

    // 5. Clear active grade leaderboards and kanji season docs (keep archive_* docs)
    const docsToDelete = lbSnap.docs.filter((docSnap) => {
      const id = docSnap.id;
      if (id.startsWith("archive_")) return false;
      return activeGradeLbIds.has(id) || /^kanjiSeason\d+_g\d+$/.test(id) || id === "overall" || id === "kanji" || id === "kanjiBattle";
    });
    for (const chunk of chunkArray(docsToDelete, 400)) {
      const batch = db().batch();
      chunk.forEach((docSnap) => batch.delete(docSnap.ref));
      await batch.commit();
    }

    // 6. Reset grade stats counters
    const statsBatch = db().batch();
    for (const g of SUPPORTED_GRADES) {
      statsBatch.set(db().doc(`stats/${globalStatsDocId(g)}`), {
        totalParticipants: 0,
        updatedAt: nowIso,
      });
    }
    statsBatch.set(db().doc("stats/global"), {
      totalParticipants: 0,
      updatedAt: nowIso,
    });
    await statsBatch.commit();

    // 7. Advance currentAcademicYear
    await academicRef.set(
      {
        currentAcademicYear: targetAcademicYear,
        previousAcademicYear,
        rolledOverAt: nowIso,
        updatedAt: nowIso,
        updatedBy: actorUid,
      },
      { merge: true },
    );

    return {
      success: true,
      previousAcademicYear,
      currentAcademicYear: targetAcademicYear,
      archivedLeaderboardCount: archiveWrites.length,
      resetUserCount: usersSnap.size,
      deletedAttempts,
      deletedWrongs,
      deletedWrittenLimits,
    };
  });
