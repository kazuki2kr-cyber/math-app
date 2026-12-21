import {
  analyticsServingDocId,
  calculateStudentGrade,
  classifyAccountByEmail,
  DEFAULT_ACADEMIC_YEAR,
  formatAcademicBadgeLabel,
  formatGradeLabel,
  globalStatsDocId,
  kanjiBattleLeaderboardDocId,
  kanjiBattlePoolActiveDocId,
  kanjiLeaderboardDocId,
  kanjiSeasonArchiveDocId,
  needsAcademicProfileBackfill,
  normalizeAcademicYear,
  normalizeUnitGrade,
  overallLeaderboardDocId,
  resolveEffectiveAcademicProfile,
  resolveUserEffectiveGrade,
} from '@/lib/academicGrade';
import {
  classifyAccountByEmail as classifyAccountByEmailServer,
  resolveEffectiveAcademicProfile as resolveEffectiveAcademicProfileServer,
} from '../../functions/src/academicGrade';

describe('academicGrade utilities', () => {
  test('gYY で始まる学校メールアドレスを生徒・入学年度として自動判定する', () => {
    expect(classifyAccountByEmail('g261234@shibaurafzk.com')).toEqual({
      roleCategory: 'student',
      entryYearCode: 26,
      cohortYear: 2026,
    });
    expect(classifyAccountByEmail('  G27abcd@shibaurafzk.com  ')).toEqual({
      roleCategory: 'student',
      entryYearCode: 27,
      cohortYear: 2027,
    });
    expect(classifyAccountByEmailServer('g09test@shibaurafzk.com')).toEqual({
      roleCategory: 'student',
      entryYearCode: 9,
      cohortYear: 2009,
    });
  });

  test('gYY 規則に当てはまらないメールアドレスはすべて教員としてカテゴライズする', () => {
    for (const email of [
      'ichikawa@shibaurafzk.com',
      'admin@shibaurafzk.com',
      'g2a001@shibaurafzk.com',
      's26001@shibaurafzk.com',
      'g26001@example.com',
      '',
      null,
    ]) {
      expect(classifyAccountByEmail(email)).toEqual({
        roleCategory: 'teacher',
        entryYearCode: null,
        cohortYear: null,
      });
    }
  });

  test('現在年度と入学年度から現在の学年とラベルを算出する', () => {
    expect(DEFAULT_ACADEMIC_YEAR).toBe(2026);
    expect(calculateStudentGrade(2026, 2026)).toBe(1);
    expect(calculateStudentGrade(2026, 2027)).toBe(2);
    expect(calculateStudentGrade(2027, 2027)).toBe(1);
    expect(calculateStudentGrade(null, 2026)).toBeNull();

    expect(formatGradeLabel(1)).toBe('中1');
    expect(formatGradeLabel(2)).toBe('中2');
    expect(formatGradeLabel(3)).toBe('中3');
    expect(formatGradeLabel(4)).toBe('高1');
    expect(formatGradeLabel(null)).toBe('教員');

    expect(
      formatAcademicBadgeLabel(classifyAccountByEmail('g26001@shibaurafzk.com'), 2026),
    ).toBe('中1 (26期)');
    expect(
      formatAcademicBadgeLabel(classifyAccountByEmail('g26001@shibaurafzk.com'), 2027),
    ).toBe('中2 (26期)');
    expect(
      formatAcademicBadgeLabel(classifyAccountByEmail('teacher@shibaurafzk.com'), 2026),
    ).toBe('教員');
  });

  test('管理者による手動オーバーライドがある場合はメールアドレスより優先する', () => {
    const overriddenStudent = resolveEffectiveAcademicProfile(
      {
        email: 'special-student@shibaurafzk.com',
        roleCategory: 'student',
        entryYearCode: 26,
        cohortYear: 2026,
        roleCategoryOverridden: true,
      },
      'special-student@shibaurafzk.com',
    );
    expect(overriddenStudent).toEqual({
      roleCategory: 'student',
      entryYearCode: 26,
      cohortYear: 2026,
      overridden: true,
    });
    expect(needsAcademicProfileBackfill({
      email: 'special-student@shibaurafzk.com',
      roleCategory: 'student',
      entryYearCode: 26,
      cohortYear: 2026,
      roleCategoryOverridden: true,
    })).toBe(false);

    const overriddenTeacher = resolveEffectiveAcademicProfileServer(
      {
        email: 'g26demo@shibaurafzk.com',
        roleCategory: 'teacher',
        entryYearCode: null,
        cohortYear: null,
        roleCategoryOverridden: true,
      },
      'g26demo@shibaurafzk.com',
    );
    expect(overriddenTeacher).toEqual({
      roleCategory: 'teacher',
      entryYearCode: null,
      cohortYear: null,
      overridden: true,
    });
  });

  test('未設定・不整合ドキュメントのバックフィル要否と単元学年正規化を判定する', () => {
    expect(needsAcademicProfileBackfill({ email: 'g26001@shibaurafzk.com' })).toBe(true);
    expect(
      needsAcademicProfileBackfill({
        email: 'g26001@shibaurafzk.com',
        roleCategory: 'student',
        entryYearCode: 26,
        cohortYear: 2026,
      }),
    ).toBe(false);

    expect(normalizeAcademicYear(2027)).toBe(2027);
    expect(normalizeAcademicYear('invalid')).toBe(2026);
    expect(normalizeUnitGrade(undefined)).toBe(1);
    expect(normalizeUnitGrade(2)).toBe(2);
    expect(normalizeUnitGrade(99)).toBe(1);
  });

  test('統一 _g{grade} ドキュメントIDヘルパーと実効学年ヘルパーが正しく動作する', () => {
    expect(overallLeaderboardDocId(1)).toBe('overall_g1');
    expect(overallLeaderboardDocId(2)).toBe('overall_g2');
    expect(globalStatsDocId(3)).toBe('global_g3');
    expect(kanjiLeaderboardDocId(1)).toBe('kanji_g1');
    expect(kanjiBattleLeaderboardDocId(2)).toBe('kanjiBattle_g2');
    expect(kanjiSeasonArchiveDocId('kanjiSeason4', 1)).toBe('kanjiSeason4_g1');
    expect(kanjiBattlePoolActiveDocId(2)).toBe('active_g2');
    expect(analyticsServingDocId(1)).toBe('current_g1');

    expect(resolveUserEffectiveGrade({ email: 'g26001@shibaurafzk.com' }, 2026)).toBe(1);
    expect(resolveUserEffectiveGrade({ email: 'g26001@shibaurafzk.com' }, 2027)).toBe(2);
    expect(resolveUserEffectiveGrade({ email: 'teacher@shibaurafzk.com' }, 2027)).toBeNull();
  });
});
