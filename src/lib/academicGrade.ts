export const DEFAULT_ACADEMIC_YEAR = 2026;
export const SCHOOL_EMAIL_DOMAIN = '@shibaurafzk.com';
export const SUPPORTED_GRADES = [1, 2, 3, 4, 5, 6] as const;
export const JUNIOR_HIGH_GRADES = [1, 2, 3] as const;
export const TEACHER_PREVIEW_GRADE_STORAGE_KEY = 'formix:teacher-preview-grade';
const STUDENT_EMAIL_REGEX = /^g(\d{2})[^@]*@shibaurafzk\.com$/i;

export type AcademicRoleCategory = 'student' | 'teacher';

export interface AcademicClassification {
  roleCategory: AcademicRoleCategory;
  entryYearCode: number | null;
  cohortYear: number | null;
}

export interface EffectiveAcademicProfile extends AcademicClassification {
  overridden: boolean;
}

export function normalizeAcademicYear(
  value: unknown,
  fallback = DEFAULT_ACADEMIC_YEAR,
): number {
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < 2020 || numeric > 2100) {
    return fallback;
  }
  return numeric;
}

export function classifyAccountByEmail(email: unknown): AcademicClassification {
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

function parseStoredStudentYears(
  userData: Record<string, unknown>,
): { entryYearCode: number; cohortYear: number } | null {
  const rawCode = Number(userData.entryYearCode);
  if (
    userData.entryYearCode !== null
    && userData.entryYearCode !== undefined
    && Number.isInteger(rawCode)
    && rawCode >= 0
    && rawCode <= 99
  ) {
    return {
      entryYearCode: rawCode,
      cohortYear: 2000 + rawCode,
    };
  }

  const rawCohort = Number(userData.cohortYear);
  if (
    userData.cohortYear !== null
    && userData.cohortYear !== undefined
    && Number.isInteger(rawCohort)
    && rawCohort >= 2000
    && rawCohort <= 2099
  ) {
    return {
      entryYearCode: rawCohort - 2000,
      cohortYear: rawCohort,
    };
  }

  return null;
}

export function resolveEffectiveAcademicProfile(
  userData: Record<string, unknown> | null | undefined,
  fallbackEmail?: unknown,
): EffectiveAcademicProfile {
  const overridden = userData?.roleCategoryOverridden === true;

  if (overridden && userData) {
    if (userData.roleCategory === 'teacher') {
      return {
        roleCategory: 'teacher',
        entryYearCode: null,
        cohortYear: null,
        overridden: true,
      };
    }
    if (userData.roleCategory === 'student') {
      const years = parseStoredStudentYears(userData);
      if (years) {
        return {
          roleCategory: 'student',
          entryYearCode: years.entryYearCode,
          cohortYear: years.cohortYear,
          overridden: true,
        };
      }
    }
  }

  const candidateEmail =
    typeof fallbackEmail === 'string' && fallbackEmail.trim()
      ? fallbackEmail
      : typeof userData?.email === 'string' && userData.email.trim()
        ? userData.email
        : null;

  if (candidateEmail) {
    return {
      ...classifyAccountByEmail(candidateEmail),
      overridden: false,
    };
  }

  if (userData?.roleCategory === 'teacher') {
    return {
      roleCategory: 'teacher',
      entryYearCode: null,
      cohortYear: null,
      overridden: false,
    };
  }

  if (userData?.roleCategory === 'student') {
    const years = parseStoredStudentYears(userData);
    if (years) {
      return {
        roleCategory: 'student',
        entryYearCode: years.entryYearCode,
        cohortYear: years.cohortYear,
        overridden: false,
      };
    }
  }

  return {
    roleCategory: 'teacher',
    entryYearCode: null,
    cohortYear: null,
    overridden: false,
  };
}

export function needsAcademicProfileBackfill(
  userData: Record<string, unknown> | null | undefined,
  fallbackEmail?: unknown,
): boolean {
  if (!userData) return true;
  if (userData.roleCategoryOverridden === true) return false;
  const expected = classifyAccountByEmail(fallbackEmail ?? userData.email);
  return (
    userData.roleCategory !== expected.roleCategory
    || (userData.entryYearCode ?? null) !== expected.entryYearCode
    || (userData.cohortYear ?? null) !== expected.cohortYear
  );
}

export function calculateStudentGrade(
  cohortYear: number | null | undefined,
  currentAcademicYear = DEFAULT_ACADEMIC_YEAR,
): number | null {
  if (typeof cohortYear !== 'number' || !Number.isInteger(cohortYear)) {
    return null;
  }
  return normalizeAcademicYear(currentAcademicYear) - cohortYear + 1;
}

export function formatGradeLabel(grade: number | null | undefined): string {
  if (grade === null || grade === undefined || !Number.isInteger(grade)) {
    return '教員';
  }
  if (grade <= 0) return '入学前';
  if (grade === 1) return '中1';
  if (grade === 2) return '中2';
  if (grade === 3) return '中3';
  if (grade === 4) return '高1';
  if (grade === 5) return '高2';
  if (grade === 6) return '高3';
  return '卒業生';
}

export function formatAcademicBadgeLabel(
  profile: AcademicClassification,
  currentAcademicYear = DEFAULT_ACADEMIC_YEAR,
): string {
  if (profile.roleCategory === 'teacher' || profile.cohortYear === null) {
    return '教員';
  }
  const grade = calculateStudentGrade(profile.cohortYear, currentAcademicYear);
  const codeLabel =
    profile.entryYearCode !== null
      ? String(profile.entryYearCode).padStart(2, '0')
      : String(profile.cohortYear).slice(-2);
  return `${formatGradeLabel(grade)} (${codeLabel}期)`;
}

export function normalizeUnitGrade(value: unknown, fallback = 1): number {
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < 1 || numeric > 6) {
    return fallback;
  }
  return numeric;
}

export function overallLeaderboardDocId(grade: number): string {
  return `overall_g${normalizeUnitGrade(grade)}`;
}

export function globalStatsDocId(grade: number): string {
  return `global_g${normalizeUnitGrade(grade)}`;
}

export function kanjiLeaderboardDocId(grade: number): string {
  return `kanji_g${normalizeUnitGrade(grade)}`;
}

export function kanjiBattleLeaderboardDocId(grade: number): string {
  return `kanjiBattle_g${normalizeUnitGrade(grade)}`;
}

export function kanjiSeasonArchiveDocId(baseArchiveId: string, grade: number): string {
  return `${baseArchiveId}_g${normalizeUnitGrade(grade)}`;
}

export function kanjiBattlePoolActiveDocId(grade: number): string {
  return `active_g${normalizeUnitGrade(grade)}`;
}

export function analyticsServingDocId(grade: number): string {
  return `current_g${normalizeUnitGrade(grade)}`;
}

export function resolveUserEffectiveGrade(
  userData: Record<string, unknown> | null | undefined,
  currentAcademicYear = DEFAULT_ACADEMIC_YEAR,
  fallbackEmail?: unknown,
): number | null {
  const profile = resolveEffectiveAcademicProfile(userData, fallbackEmail);
  if (profile.roleCategory === 'teacher') {
    return null;
  }
  return calculateStudentGrade(profile.cohortYear, currentAcademicYear);
}
