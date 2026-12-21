const {
  classifyAccountByEmail,
  planUserAcademicMigration,
  planUnitGradeMigration,
  filterTeachersFromRankings,
  buildGrade1LogBackfillPayload,
  sanitizeSeasonArchiveForTeachers,
  selectPreferredLeaderboardSource,
} = require('../../scripts/migrate-academic-cohorts');

describe('migrate-academic-cohorts planners', () => {
  test('g26 生徒を入学年度 2026、規則外メールを教員へ分類し、手動オーバーライドを保護する', () => {
    const plan = planUserAcademicMigration([
      { uid: 's1', email: 'g260001@shibaurafzk.com' },
      { uid: 's2', email: 'g260002@shibaurafzk.com', roleCategory: 'student', entryYearCode: 26, cohortYear: 2026 },
      { uid: 't1', email: 'ichikawa@shibaurafzk.com' },
      { uid: 'o1', email: 'special@shibaurafzk.com', roleCategory: 'student', entryYearCode: 26, cohortYear: 2026, roleCategoryOverridden: true },
    ]);

    expect(plan.updates).toEqual([
      { uid: 's1', email: 'g260001@shibaurafzk.com', roleCategory: 'student', entryYearCode: 26, cohortYear: 2026 },
      { uid: 't1', email: 'ichikawa@shibaurafzk.com', roleCategory: 'teacher', entryYearCode: null, cohortYear: null },
    ]);
    expect(plan.alreadyUpToDate).toBe(1);
    expect(plan.skippedOverridden).toBe(1);
    expect(plan.studentCountsByCohort).toEqual({ 2026: 3 });
    expect(Array.from(plan.teacherUids)).toEqual(['t1']);
  });

  test('grade 未設定の単元のみ grade: 1 を付与する', () => {
    const plan = planUnitGradeMigration([
      { id: 'u1', title: '正負の数' },
      { id: 'u2', title: '文字式', grade: 1 },
      { id: 'u3', title: '連立方程式', grade: 2 },
    ]);

    expect(plan.updates).toEqual([{ unitId: 'u1', grade: 1 }]);
    expect(plan.alreadySet).toBe(2);
  });

  test('リーダーボードから教員 UID のみを除外する', () => {
    const teacherUids = new Set(['t1']);
    const result = filterTeachersFromRankings(
      [
        { uid: 't1', name: '教員', totalScore: 500 },
        { uid: 's1', name: '生徒A', totalScore: 400 },
      ],
      teacherUids,
    );

    expect(result.removedCount).toBe(1);
    expect(result.nextRankings).toEqual([{ uid: 's1', name: '生徒A', totalScore: 400 }]);
    expect(classifyAccountByEmail('G26999@shibaurafzk.com').entryYearCode).toBe(26);
  });

  test('buildGrade1LogBackfillPayload が生徒・教員ログを正しく補完し既存設定済みをスキップする', () => {
    const teacherUids = new Set(['t1']);
    expect(buildGrade1LogBackfillPayload('s1', teacherUids, {})).toEqual({
      roleCategory: 'student',
      academicYear: 2026,
      cohortYear: 2026,
      grade: 1,
      unitGrade: 1,
      isReviewGrade: false,
    });
    expect(buildGrade1LogBackfillPayload('t1', teacherUids, {})).toEqual({
      roleCategory: 'teacher',
      academicYear: 2026,
      grade: null,
    });
    expect(buildGrade1LogBackfillPayload('s1', teacherUids, { grade: 1, academicYear: 2026 })).toBeNull();
  });

  test('再実行時は既存の _g1 ランキングを優先し、シーズンアーカイブからも教員を除外する', () => {
    const g1Data = { rankings: [{ uid: 's1', totalScore: 999 }] };
    const legacyData = { rankings: [{ uid: 's1', totalScore: 100 }] };
    expect(selectPreferredLeaderboardSource(true, g1Data, true, legacyData)).toBe(g1Data);
    expect(selectPreferredLeaderboardSource(false, null, true, legacyData)).toBe(legacyData);
    expect(selectPreferredLeaderboardSource(false, null, false, null)).toBeNull();

    const teacherUids = new Set(['t1']);
    const cleaned = sanitizeSeasonArchiveForTeachers(
      {
        topXpRankings: [{ uid: 't1' }, { uid: 's1' }],
        topBattleRankings: [{ uid: 't1' }, { uid: 's2' }],
        certifiedUsers: [{ uid: 't1' }, { uid: 's1' }],
        certifiedCount: 2,
      },
      teacherUids,
    );
    expect(cleaned.topXpRankings).toEqual([{ uid: 's1' }]);
    expect(cleaned.topBattleRankings).toEqual([{ uid: 's2' }]);
    expect(cleaned.certifiedUsers).toEqual([{ uid: 's1' }]);
    expect(cleaned.certifiedCount).toBe(1);
  });
});
