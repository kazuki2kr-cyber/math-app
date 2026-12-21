// Winter-vacation clean cutover migration script for multi-grade operation.
// Default mode is a read-only preview. Pass --apply to write changes to Firestore.
const { Firestore } = require('@google-cloud/firestore');

const PROJECT_ID = 'math-app-26c77';
const DEFAULT_ACADEMIC_YEAR = 2026;
const STUDENT_EMAIL_REGEX = /^g(\d{2})[^@]*@shibaurafzk\.com$/i;
const BATCH_CHUNK_SIZE = 400;
const KANJI_SEASON_NUMBERS = [1, 2, 3, 4];

function classifyAccountByEmail(email) {
  const normalized = typeof email === 'string' ? email.trim().toLowerCase() : '';
  const match = STUDENT_EMAIL_REGEX.exec(normalized);
  if (match) {
    const entryYearCode = Number(match[1]);
    return {
      roleCategory: 'student',
      entryYearCode,
      cohortYear: 2000 + entryYearCode,
    };
  }
  return {
    roleCategory: 'teacher',
    entryYearCode: null,
    cohortYear: null,
  };
}

function planUserAcademicMigration(users) {
  const updates = [];
  const teacherUids = new Set();
  const studentCountsByCohort = {};
  let skippedOverridden = 0;
  let alreadyUpToDate = 0;

  for (const user of users) {
    const uid = user.uid;
    if (user.roleCategoryOverridden === true) {
      skippedOverridden++;
      if (user.roleCategory === 'teacher') {
        teacherUids.add(uid);
      } else if (user.cohortYear) {
        studentCountsByCohort[user.cohortYear] = (studentCountsByCohort[user.cohortYear] || 0) + 1;
      }
      continue;
    }

    const expected = classifyAccountByEmail(user.email);
    if (expected.roleCategory === 'teacher') {
      teacherUids.add(uid);
    } else if (expected.cohortYear) {
      studentCountsByCohort[expected.cohortYear] =
        (studentCountsByCohort[expected.cohortYear] || 0) + 1;
    }

    const needsUpdate =
      user.roleCategory !== expected.roleCategory ||
      (user.entryYearCode ?? null) !== expected.entryYearCode ||
      (user.cohortYear ?? null) !== expected.cohortYear;

    if (needsUpdate) {
      updates.push({
        uid,
        email: user.email || '',
        ...expected,
      });
    } else {
      alreadyUpToDate++;
    }
  }

  return {
    updates,
    teacherUids,
    studentCountsByCohort,
    skippedOverridden,
    alreadyUpToDate,
  };
}

function planUnitGradeMigration(units) {
  const updates = [];
  let alreadySet = 0;

  for (const unit of units) {
    const numericGrade = Number(unit.grade);
    if (Number.isInteger(numericGrade) && numericGrade >= 1 && numericGrade <= 6) {
      alreadySet++;
      continue;
    }
    updates.push({ unitId: unit.id, grade: 1 });
  }

  return { updates, alreadySet };
}

function filterTeachersFromRankings(rankings, teacherUids) {
  if (!Array.isArray(rankings)) return { nextRankings: [], removedCount: 0 };
  const nextRankings = rankings.filter(
    (entry) => entry && typeof entry.uid === 'string' && !teacherUids.has(entry.uid),
  );
  return {
    nextRankings,
    removedCount: rankings.length - nextRankings.length,
  };
}

function buildGrade1LogBackfillPayload(uid, teacherUids, existingData) {
  if (existingData && existingData.grade !== undefined && existingData.academicYear !== undefined) {
    return null;
  }
  if (teacherUids.has(uid)) {
    return {
      roleCategory: 'teacher',
      academicYear: DEFAULT_ACADEMIC_YEAR,
      grade: null,
    };
  }
  return {
    roleCategory: 'student',
    academicYear: DEFAULT_ACADEMIC_YEAR,
    cohortYear: DEFAULT_ACADEMIC_YEAR,
    grade: 1,
    unitGrade: 1,
    isReviewGrade: false,
  };
}

function sanitizeSeasonArchiveForTeachers(data, teacherUids) {
  if (!data || typeof data !== 'object') return data;
  const next = { ...data };
  if (Array.isArray(data.topXpRankings)) {
    next.topXpRankings = filterTeachersFromRankings(data.topXpRankings, teacherUids).nextRankings;
  }
  if (Array.isArray(data.topBattleRankings)) {
    next.topBattleRankings = filterTeachersFromRankings(data.topBattleRankings, teacherUids).nextRankings;
  }
  if (Array.isArray(data.certifiedUsers)) {
    next.certifiedUsers = filterTeachersFromRankings(data.certifiedUsers, teacherUids).nextRankings;
    next.certifiedCount = next.certifiedUsers.length;
  }
  return next;
}

function selectPreferredLeaderboardSource(grade1Exists, grade1Data, legacyExists, legacyData) {
  if (grade1Exists) return grade1Data;
  if (legacyExists) return legacyData;
  return null;
}

function initializeFirestore() {
  if (process.env.FIRESTORE_EMULATOR_HOST || process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    return new Firestore({ projectId: PROJECT_ID });
  }
  const { configstore } = require('firebase-tools/lib/configstore');
  const refreshToken = configstore.get('tokens')?.refresh_token;
  if (!refreshToken) {
    throw new Error('Firebase CLI login or GOOGLE_APPLICATION_CREDENTIALS is required.');
  }
  const { clientId, clientSecret } = require('firebase-tools/lib/api');
  return new Firestore({
    projectId: PROJECT_ID,
    credentials: {
      type: 'authorized_user',
      client_id: clientId(),
      client_secret: clientSecret(),
      refresh_token: refreshToken,
    },
  });
}

async function runMigration() {
  const apply = process.argv.includes('--apply');
  const db = initializeFirestore();

  try {
    const seasonDocIds = KANJI_SEASON_NUMBERS.map((n) => `kanjiSeason${n}`);
    const [
      academicSnap,
      usersSnap,
      unitsSnap,
      overallLbSnap,
      kanjiLbSnap,
      battleLbSnap,
      overallG1Snap,
      kanjiG1Snap,
      battleG1Snap,
      statsG1Snap,
      ...seasonSnaps
    ] = await Promise.all([
      db.doc('config/academic').get(),
      db.collection('users').get(),
      db.collection('units').get(),
      db.doc('leaderboards/overall').get(),
      db.doc('leaderboards/kanji').get(),
      db.doc('leaderboards/kanjiBattle').get(),
      db.doc('leaderboards/overall_g1').get(),
      db.doc('leaderboards/kanji_g1').get(),
      db.doc('leaderboards/kanjiBattle_g1').get(),
      db.doc('stats/global_g1').get(),
      ...seasonDocIds.map((id) => db.doc(`leaderboards/${id}`).get()),
    ]);

    const seasonG1Snaps = await Promise.all(
      seasonDocIds.map((id) => db.doc(`leaderboards/${id}_g1`).get()),
    );

    const users = usersSnap.docs.map((docSnap) => ({ uid: docSnap.id, ...docSnap.data() }));
    const units = unitsSnap.docs.map((docSnap) => ({ id: docSnap.id, ...docSnap.data() }));

    const userPlan = planUserAcademicMigration(users);
    const unitPlan = planUnitGradeMigration(units);

    const participatingStudentCount = users.filter((u) => {
      if (userPlan.teacherUids.has(u.uid)) return false;
      const hasMathScore = Number(u.totalScore || 0) > 0 || Number(u.xp || 0) > 0;
      const hasUnitStats =
        u.unitStats && typeof u.unitStats === 'object' && Object.keys(u.unitStats).length > 0;
      return u.hasParticipated === true || hasMathScore || hasUnitStats;
    }).length;

    const overallSource = selectPreferredLeaderboardSource(
      overallG1Snap.exists,
      overallG1Snap.exists ? overallG1Snap.data() : null,
      overallLbSnap.exists,
      overallLbSnap.exists ? overallLbSnap.data() : null,
    );
    const kanjiSource = selectPreferredLeaderboardSource(
      kanjiG1Snap.exists,
      kanjiG1Snap.exists ? kanjiG1Snap.data() : null,
      kanjiLbSnap.exists,
      kanjiLbSnap.exists ? kanjiLbSnap.data() : null,
    );
    const battleSource = selectPreferredLeaderboardSource(
      battleG1Snap.exists,
      battleG1Snap.exists ? battleG1Snap.data() : null,
      battleLbSnap.exists,
      battleLbSnap.exists ? battleLbSnap.data() : null,
    );

    const overallClean = filterTeachersFromRankings(overallSource?.rankings, userPlan.teacherUids);
    const kanjiClean = filterTeachersFromRankings(kanjiSource?.rankings, userPlan.teacherUids);
    const battleClean = filterTeachersFromRankings(battleSource?.rankings, userPlan.teacherUids);

    // Plan live Firestore attempts and analytics_events backfill
    const [attemptsSnap, analyticsSnap] = await Promise.all([
      db.collectionGroup('attempts').get(),
      db.collection('analytics_events').get(),
    ]);

    const attemptUpdates = [];
    for (const docSnap of attemptsSnap.docs) {
      const data = docSnap.data() || {};
      const pathUid = docSnap.ref.path.split('/')[1] || '';
      const uid = typeof data.uid === 'string' && data.uid ? data.uid : pathUid;
      const payload = buildGrade1LogBackfillPayload(uid, userPlan.teacherUids, data);
      if (payload) {
        attemptUpdates.push({ ref: docSnap.ref, payload });
      }
    }

    const analyticsUpdates = [];
    for (const docSnap of analyticsSnap.docs) {
      const data = docSnap.data() || {};
      if (!['ATTEMPT_SUBMITTED', 'WRITTEN_ATTEMPT_SUBMITTED'].includes(data.eventType)) continue;
      const payload = buildGrade1LogBackfillPayload(String(data.uid || ''), userPlan.teacherUids, data);
      if (payload) {
        analyticsUpdates.push({ ref: docSnap.ref, payload });
      }
    }

    const seasonsToCopy = [];
    seasonDocIds.forEach((id, idx) => {
      if (seasonSnaps[idx].exists && !seasonG1Snaps[idx].exists) {
        seasonsToCopy.push({ from: id, to: `${id}_g1`, data: seasonSnaps[idx].data() });
      }
    });

    const academicExists = academicSnap.exists;
    const currentAcademicYear = academicExists
      ? Number(academicSnap.data()?.currentAcademicYear) || DEFAULT_ACADEMIC_YEAR
      : DEFAULT_ACADEMIC_YEAR;

    const summary = {
      mode: apply ? 'apply' : 'preview',
      project: PROJECT_ID,
      academicConfig: {
        exists: academicExists,
        currentAcademicYear,
        willInitialize: !academicExists,
      },
      users: {
        total: users.length,
        studentsByCohort: userPlan.studentCountsByCohort,
        teachersTotal: userPlan.teacherUids.size,
        willUpdate: userPlan.updates.length,
        alreadyUpToDate: userPlan.alreadyUpToDate,
        skippedOverridden: userPlan.skippedOverridden,
      },
      units: {
        total: units.length,
        willSetGrade1: unitPlan.updates.length,
        alreadySet: unitPlan.alreadySet,
      },
      grade1UniformPaths: {
        overallG1TargetExists: overallG1Snap.exists,
        overallTeachersRemoved: overallClean.removedCount,
        kanjiG1TargetExists: kanjiG1Snap.exists,
        kanjiTeachersRemoved: kanjiClean.removedCount,
        battleG1TargetExists: battleG1Snap.exists,
        battleTeachersRemoved: battleClean.removedCount,
        statsGlobalG1Exists: statsG1Snap.exists,
        recalculatedStudentParticipants: participatingStudentCount,
        seasonsToCopyToG1: seasonsToCopy.map((s) => `${s.from} -> ${s.to}`),
      },
      liveLogBackfill: {
        attemptsTotal: attemptsSnap.size,
        attemptsToUpdate: attemptUpdates.length,
        analyticsEventsTotal: analyticsSnap.size,
        analyticsEventsToUpdate: analyticsUpdates.length,
      },
    };

    console.log(JSON.stringify(summary, null, 2));

    if (!apply) {
      return;
    }

    const nowIso = new Date().toISOString();

    if (!academicExists) {
      await db.doc('config/academic').set(
        {
          currentAcademicYear: DEFAULT_ACADEMIC_YEAR,
          updatedAt: nowIso,
        },
        { merge: true },
      );
    }

    for (let i = 0; i < userPlan.updates.length; i += BATCH_CHUNK_SIZE) {
      const batch = db.batch();
      for (const item of userPlan.updates.slice(i, i + BATCH_CHUNK_SIZE)) {
        batch.update(db.doc(`users/${item.uid}`), {
          roleCategory: item.roleCategory,
          entryYearCode: item.entryYearCode,
          cohortYear: item.cohortYear,
        });
      }
      await batch.commit();
    }

    for (let i = 0; i < unitPlan.updates.length; i += BATCH_CHUNK_SIZE) {
      const batch = db.batch();
      for (const item of unitPlan.updates.slice(i, i + BATCH_CHUNK_SIZE)) {
        batch.update(db.doc(`units/${item.unitId}`), {
          grade: item.grade,
        });
      }
      await batch.commit();
    }

    const lbBatch = db.batch();
    if (overallSource) {
      lbBatch.set(
        db.doc('leaderboards/overall_g1'),
        {
          rankings: overallClean.nextRankings,
          totalParticipants: Math.max(participatingStudentCount, overallClean.nextRankings.length),
          updatedAt: nowIso,
        },
        { merge: true },
      );
    }
    if (kanjiSource) {
      lbBatch.set(
        db.doc('leaderboards/kanji_g1'),
        {
          rankings: kanjiClean.nextRankings,
          updatedAt: nowIso,
        },
        { merge: true },
      );
    }
    if (battleSource) {
      lbBatch.set(
        db.doc('leaderboards/kanjiBattle_g1'),
        {
          rankings: battleClean.nextRankings,
          updatedAt: nowIso,
        },
        { merge: true },
      );
    }
    for (const season of seasonsToCopy) {
      lbBatch.set(db.doc(`leaderboards/${season.to}`), {
        ...sanitizeSeasonArchiveForTeachers(season.data, userPlan.teacherUids),
        migratedFrom: season.from,
        grade: 1,
      });
    }
    lbBatch.set(
      db.doc('stats/global_g1'),
      {
        totalParticipants: participatingStudentCount,
        updatedAt: nowIso,
      },
      { merge: true },
    );
    await lbBatch.commit();

    for (let i = 0; i < attemptUpdates.length; i += BATCH_CHUNK_SIZE) {
      const batch = db.batch();
      for (const item of attemptUpdates.slice(i, i + BATCH_CHUNK_SIZE)) {
        batch.set(item.ref, item.payload, { merge: true });
      }
      await batch.commit();
    }

    const ANALYTICS_BATCH_SIZE = 200;
    const ANALYTICS_BATCH_PAUSE_MS = 150;
    for (let i = 0; i < analyticsUpdates.length; i += ANALYTICS_BATCH_SIZE) {
      const batch = db.batch();
      const slice = analyticsUpdates.slice(i, i + ANALYTICS_BATCH_SIZE);
      for (const item of slice) {
        batch.set(item.ref, item.payload, { merge: true });
      }
      await batch.commit();
      const done = i + slice.length;
      if (done % 2000 === 0 || done === analyticsUpdates.length) {
        console.error(`Backfilled analytics_events: ${done}/${analyticsUpdates.length}`);
      }
      if (done < analyticsUpdates.length) {
        await new Promise((r) => setTimeout(r, ANALYTICS_BATCH_PAUSE_MS));
      }
    }

    console.log(
      JSON.stringify({
        completed: true,
        updatedUsers: userPlan.updates.length,
        updatedUnits: unitPlan.updates.length,
        copiedSeasons: seasonsToCopy.length,
        backfilledAttempts: attemptUpdates.length,
        backfilledAnalyticsEvents: analyticsUpdates.length,
        completedAt: nowIso,
      }),
    );
  } finally {
    await db.terminate();
  }
}

if (require.main === module) {
  runMigration().catch((err) => {
    console.error('Migration error:', err.message || err);
    process.exitCode = 1;
  });
}

module.exports = {
  classifyAccountByEmail,
  planUserAcademicMigration,
  planUnitGradeMigration,
  filterTeachersFromRankings,
  buildGrade1LogBackfillPayload,
  sanitizeSeasonArchiveForTeachers,
  selectPreferredLeaderboardSource,
};
