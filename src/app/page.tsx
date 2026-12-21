'use client';

import { useAuth } from '@/contexts/AuthContext';
import { calculateLevelAndProgress, getTitleForLevel, getAvailableIcons } from '@/lib/xp';
import { hasAcceptedCurrentLegalDocs, PRIVACY_POLICY_EFFECTIVE_DATE_LABEL } from '@/lib/legal';
import { Button } from '@/components/ui/button';
import { LogOut, PlayCircle, Trophy, Clock, Medal, Database, RefreshCw, MessageSquare, Send, XCircle, Megaphone, Download, NotebookPen, BarChart3 } from 'lucide-react';
import Image from 'next/image';
import { db, functions } from '@/lib/firebase';
import { collection, getDocs, doc, getDoc, query, where } from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import React, { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Card, CardHeader, CardTitle, CardDescription, CardContent, CardFooter } from '@/components/ui/card';
import { PwaHeaderActions } from '@/components/PwaProvider';
import { ThemeSettingsButton } from '@/components/ThemeSettingsButton';
import {
  getMathDashboardUnits,
  type DashboardUnit,
} from '@/lib/dashboardUnits';
import { buildLearningProgressReport, getLearningProgressReadiness, getLearningUnitStat } from '@/lib/learningProgress';
import { UserAvatarIcon } from '@/components/UserAvatarIcon';
import { getUnlockedRewardIcons, type UnlockedRewardIcon } from '@/lib/rewardIcons';
import { normalizeMathSubject } from '@/lib/mathSubjects';
import {
  formatGradeLabel,
  JUNIOR_HIGH_GRADES,
  normalizeUnitGrade,
  overallLeaderboardDocId,
  TEACHER_PREVIEW_GRADE_STORAGE_KEY,
} from '@/lib/academicGrade';

interface Unit extends DashboardUnit {
  id: string;
  title: string;
  questions?: any[]; 
  totalQuestions?: number;
  category?: string;
  baseSubject?: string;
  writtenAttemptLimit?: number;
}

interface Score {
  unitId: string;
  maxScore: number;
  bestTime: number;
}

interface OverallRank {
  uid: string;
  name: string;
  totalScore: number;
  xp: number;
  icon?: string;
  level?: number;
}

interface WrittenStat {
  maxScore?: number;
  attemptCount?: number;
  remainingAttempts?: number;
  limit?: number;
}

interface UserProfileData {
  xp: number;
  icon: string;
  title: string;
  level: number;
  progress: number;
  unlockedRewardIcons: UnlockedRewardIcon[];
}

const UNITS_CACHE_KEY = 'math_units_cache_v5';
const UNITS_CACHE_EXPIRY_MS = 24 * 60 * 60 * 1000;
const DRILL_DATA_CACHE_PREFIX = 'math_drill_data_cache_v1:';

function clearDrillDataCache() {
  if (typeof window === 'undefined') return;
  Object.keys(localStorage)
    .filter(key => key.startsWith(DRILL_DATA_CACHE_PREFIX))
    .forEach(key => localStorage.removeItem(key));
}

export default function Home() {
  const { user, isAdmin, studentGrade, isTeacher, logout, agreeToTerms } = useAuth();
  const [allMathUnits, setAllMathUnits] = useState<Unit[]>([]);
  const [teacherPreviewGrade, setTeacherPreviewGrade] = useState<number>(1);
  const [selectedReviewGrade, setSelectedReviewGrade] = useState<number | null>(null);
  const ownGrade = isTeacher ? teacherPreviewGrade : normalizeUnitGrade(studentGrade ?? 1, 1);
  const reviewableGrades = useMemo(() => {
    if (isTeacher || ownGrade <= 1) return [];
    const available = new Set(allMathUnits.map(unit => normalizeUnitGrade(unit.grade, 1)));
    const grades: number[] = [];
    for (let g = ownGrade - 1; g >= 1; g--) {
      if (available.has(g)) grades.push(g);
    }
    return grades;
  }, [allMathUnits, isTeacher, ownGrade]);
  const activeViewGrade =
    !isTeacher && selectedReviewGrade !== null && reviewableGrades.includes(selectedReviewGrade)
      ? selectedReviewGrade
      : ownGrade;
  const isReviewTab = !isTeacher && activeViewGrade < ownGrade;
  const units = useMemo(
    () => allMathUnits.filter(unit => normalizeUnitGrade(unit.grade, 1) === activeViewGrade),
    [allMathUnits, activeViewGrade],
  );
  const [selectedSubject, setSelectedSubject] = useState<'数学甲' | '数学乙'>('数学甲');
  const [selectedCategoryOverride, setSelectedCategoryOverride] = useState<string | null>(null);
  const availableCategories = useMemo(() => Array.from(new Set(units
    .filter(unit => normalizeMathSubject(unit.subject) === selectedSubject)
    .map(unit => unit.category || 'その他')))
    .sort((a, b) => a.localeCompare(b, 'ja', { numeric: true })), [units, selectedSubject]);
  const selectedCategory = selectedCategoryOverride && (selectedCategoryOverride === 'all' || availableCategories.includes(selectedCategoryOverride))
    ? selectedCategoryOverride
    : availableCategories.at(-1) || 'all';

  useEffect(() => {
    if (!isTeacher || typeof window === 'undefined') return;
    const saved = Number(sessionStorage.getItem(TEACHER_PREVIEW_GRADE_STORAGE_KEY));
    if (Number.isInteger(saved) && saved >= 1 && saved <= 6) {
      setTeacherPreviewGrade(saved);
    }
  }, [isTeacher]);

  const handleTeacherPreviewGradeChange = (nextGrade: number) => {
    setTeacherPreviewGrade(nextGrade);
    setSelectedCategoryOverride(null);
    setShowRanking(false);
    setOverallRanking([]);
    setMyRankInfo(null);
    if (typeof window !== 'undefined') {
      sessionStorage.setItem(TEACHER_PREVIEW_GRADE_STORAGE_KEY, String(nextGrade));
    }
  };
  const [scores, setScores] = useState<Record<string, Score>>({});
  const [overallRanking, setOverallRanking] = useState<OverallRank[]>([]);
  const [showMoreRanking, setShowMoreRanking] = useState(false);
  const [showRanking, setShowRanking] = useState(false);
  const [rankingLoading, setRankingLoading] = useState(false);
  const [totalParticipants, setTotalParticipants] = useState(0);
  const [myRankInfo, setMyRankInfo] = useState<{ rank: number; data: OverallRank } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [wrongAnswers, setWrongAnswers] = useState<Record<string, number>>({});
  const [drillCounts, setDrillCounts] = useState<Record<string, number>>({});
  const [writtenStats, setWrittenStats] = useState<Record<string, WrittenStat>>({});
  const [showXpInfo, setShowXpInfo] = useState(false);
  const [userData, setUserData] = useState<UserProfileData | null>(null);
  const [isAvatarModalOpen, setIsAvatarModalOpen] = useState(false);
  const [showTermsModal, setShowTermsModal] = useState(false);
  const [termsChecked, setTermsChecked] = useState(false);
  const [savingTerms, setSavingTerms] = useState(false);
  const [feedbackText, setFeedbackText] = useState('');
  const [feedbackStatus, setFeedbackStatus] = useState('');
  const [feedbackSubmitting, setFeedbackSubmitting] = useState(false);
  const [isFeedbackModalOpen, setIsFeedbackModalOpen] = useState(false);
  const [unitsRefreshToken, setUnitsRefreshToken] = useState(0);
  const [learningProgressReady, setLearningProgressReady] = useState(false);
  const router = useRouter();

  useEffect(() => {
    if (user && !hasAcceptedCurrentLegalDocs(user) && process.env.NEXT_PUBLIC_USE_FIREBASE_EMULATOR !== 'true') {
      setShowTermsModal(true);
    } else {
      setShowTermsModal(false);
    }
  }, [user]);

  useEffect(() => {
    async function fetchData() {
      if (!user) return;
      setLoading(true);
      setError(null);
      setLearningProgressReady(false);
      try {
        // 1. Fetch units with caching
        localStorage.removeItem('math_units_cache'); // v1 cleanup
        const catalogSnap = await getDoc(doc(db, 'config', 'unit_catalog'));
        const catalogRevision = catalogSnap.exists() ? Number(catalogSnap.data().revision) || 0 : 0;
        const cachedUnits = unitsRefreshToken > 0 ? null : localStorage.getItem(UNITS_CACHE_KEY);
        let unitsData: Unit[] = [];
        
        if (cachedUnits) {
          try {
            const parsed = JSON.parse(cachedUnits);
            if (
              Date.now() - parsed.timestamp < UNITS_CACHE_EXPIRY_MS
              && typeof parsed.revision === 'number'
              && parsed.revision === catalogRevision
            ) {
              unitsData = parsed.data;
            }
          } catch (e) {
            console.error('Failed to parse units cache', e);
          }
        }
        
        if (unitsData.length === 0) {
          const unitsSnap = await getDocs(collection(db, 'units'));
          unitsData = unitsSnap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Unit));
          localStorage.setItem(UNITS_CACHE_KEY, JSON.stringify({
            timestamp: Date.now(),
            revision: catalogRevision,
            data: unitsData,
          }));
        }

        const soloUnitsData = getMathDashboardUnits(unitsData);

        // 2 & 3. Fetch user's stats and extract scores / wrong answers
        const newScores: Record<string, Score> = {};
        const newWrongAnswers: Record<string, number> = {};
        const newDrillCounts: Record<string, number> = {};
        const newWrittenStats: Record<string, WrittenStat> = {};

        const userRef = doc(db, 'users', user.uid);
        const userSnap = await getDoc(userRef);
        if (userSnap.exists()) {
          const ud = userSnap.data();
          
          if (ud.unitStats) {
            // Helper to get nested value from object using dot-notated key
            const getNestedValue = (obj: any, path: string) => {
              if (obj[path]) return obj[path];
              const parts = path.split('.');
              let current = obj;
              for (const part of parts) {
                if (current && typeof current === 'object' && part in current) {
                  current = current[part];
                } else {
                  return undefined;
                }
              }
              return current;
            };

            soloUnitsData.forEach(unit => {
              const stat = getNestedValue(ud.unitStats, unit.id);
              if (stat && stat.maxScore !== undefined) {
                newScores[unit.id] = {
                  unitId: unit.id,
                  maxScore: stat.maxScore,
                  bestTime: stat.bestTime || Infinity,
                };
                if (stat.wrongQuestionIds && stat.wrongQuestionIds.length > 0) {
                  newWrongAnswers[unit.id] = stat.wrongQuestionIds.length;
                }
                if (stat.drillCount !== undefined) {
                  newDrillCounts[unit.id] = stat.drillCount;
                }
              }
            });
          }
          if (ud.writtenStats) {
            soloUnitsData.forEach(unit => {
              const stat = getLearningUnitStat(ud.writtenStats, unit.id) as WrittenStat;
              if (stat && Object.keys(stat).length > 0) {
                newWrittenStats[unit.id] = stat;
              }
            });
          }

          setUserData({
            xp: ud.xp || 0,
            icon: ud.icon || '📐',
            title: ud.title || '算数卒業生',
            level: ud.level || 1,
            progress: ud.progressPercent !== undefined ? ud.progressPercent : calculateLevelAndProgress(ud.xp || 0).progressPercent,
            unlockedRewardIcons: getUnlockedRewardIcons(ud.unlockedIcons),
          });
          setLearningProgressReady(
            getLearningProgressReadiness(
              buildLearningProgressReport(
                soloUnitsData.filter(u => normalizeUnitGrade(u.grade, 1) === ownGrade),
                ud,
              ),
            ).ready,
          );
        }

        setWrongAnswers(newWrongAnswers);
        setDrillCounts(newDrillCounts);
        setWrittenStats(newWrittenStats);
        // Sort units: Category ASC, then Title ASC
        soloUnitsData.sort((a, b) => {
          const catA = a.category || 'その他';
          const catB = b.category || 'その他';
          if (catA !== catB) return catA.localeCompare(catB, 'ja', { numeric: true });
          return a.title.localeCompare(b.title, 'ja', { numeric: true });
        });

        setAllMathUnits(soloUnitsData);

        setScores(newScores);
      } catch (err) {
        console.error("Error fetching dashboard data:", err);
        setError("データの読み込み中にエラーが発生しました。通信環境を確認して、ページを再読み込みしてください。");
      } finally {
        setLoading(false);
      }
    }

    fetchData();
  }, [user, unitsRefreshToken, ownGrade]);

  const startDrill = (unitId: string) => {
    router.push(`/drill/${unitId}`);
  };

  const handleSubmitFeedback = async () => {
    const message = feedbackText.trim();
    if (!message || feedbackSubmitting) return;
    setFeedbackSubmitting(true);
    setFeedbackStatus('');
    try {
      const submitFeedback = httpsCallable(functions, 'submitFeedback');
      await submitFeedback({
        message,
        pagePath: typeof window !== 'undefined' ? window.location.pathname : '/',
        userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
      });
      setFeedbackText('');
      setFeedbackStatus('送信しました。ありがとうございます。');
    } catch (err) {
      console.error('Failed to submit feedback:', err);
      setFeedbackStatus('送信に失敗しました。時間をおいてもう一度お試しください。');
    } finally {
      setFeedbackSubmitting(false);
    }
  };

  // ランキング読み込み（ボタン押下時のみ）
  const loadRanking = async () => {
    if (!user) return;
    setRankingLoading(true);
    try {
      const leaderboardSnap = await getDoc(doc(db, 'leaderboards', overallLeaderboardDocId(ownGrade)));
      if (leaderboardSnap.exists()) {
        const data = leaderboardSnap.data();
        const rankings: OverallRank[] = (data.rankings || []).map((r: any) => ({
          uid: r.uid,
          name: r.name,
          totalScore: r.totalScore,
          xp: r.xp || 0,
          icon: r.icon || '📐',
          level: r.level || 1,
        }));
        const ownEntryIndex = rankings.findIndex((ranking) => ranking.uid === user.uid);
        if (ownEntryIndex >= 0 && userData) {
          rankings[ownEntryIndex] = {
            ...rankings[ownEntryIndex],
            xp: userData.xp,
            icon: userData.icon,
            level: userData.level,
          };
          rankings.sort((left, right) => (
            right.totalScore - left.totalScore || right.xp - left.xp
          ));
        }
        setOverallRanking(rankings);
        setTotalParticipants(data.totalParticipants || 0);

        // 自分の順位を特定
        const myIndex = rankings.findIndex(r => r.uid === user.uid);
        if (myIndex !== -1) {
          setMyRankInfo({ rank: myIndex + 1, data: rankings[myIndex] });
        } else {
          // 圏外（41位以下）の場合
          const calculatedTotalScore = allMathUnits
            .filter(unit => normalizeUnitGrade(unit.grade, 1) === ownGrade)
            .reduce((acc, unit) => acc + (scores[unit.id]?.maxScore || 0), 0);
          setMyRankInfo({
            rank: 41, // 41位以下のフラグとして使用
            data: {
              uid: user.uid,
              name: user.displayName || 'あなた',
              totalScore: calculatedTotalScore,
              xp: userData?.xp || 0,
              icon: userData?.icon || '📐',
              level: userData?.level || 1
            }
          });
        }
      }
      setShowRanking(true);
    } catch (err) {
      console.error('Error loading leaderboard:', err);
    } finally {
      setRankingLoading(false);
    }
  };

  const handleIconChange = async (icon: string) => {
    if (!user) return;
    try {
      const setIcon = httpsCallable<{ icon: string }, { success: boolean; icon: string }>(functions, 'setUserIcon');
      await setIcon({ icon });
      setUserData(prev => prev ? { ...prev, icon } : null);
      setIsAvatarModalOpen(false);
    } catch (e) {
      console.error(e);
      alert('アバターの保存に失敗しました');
    }
  };

  const handleAgreeToTerms = async () => {
    if (!termsChecked) return;
    setSavingTerms(true);
    await agreeToTerms();
    setSavingTerms(false);
    setShowTermsModal(false);
  };

  return (
    <div className="min-h-screen bg-[#F8FAEB] flex flex-col">
      <header className="bg-white/95 backdrop-blur-md border-b border-primary/10 px-3 py-3 md:px-6 md:py-4 flex items-center justify-between sticky top-0 z-50 transition-all shadow-sm">
        <div className="flex min-w-0 items-center gap-2 md:gap-4">
          <div className="w-10 h-10 md:w-12 md:h-12 overflow-hidden rounded-[1rem] shadow-md flex items-center justify-center flex-shrink-0">
            <Image src="/images/icon.webp" alt="Formix Icon" width={64} height={64} className="object-cover w-full h-full" />
          </div>
          <div className="flex flex-col justify-center">
            <h1 className="text-xl md:text-3xl font-black text-gray-900 tracking-tight leading-none mb-[2px]">Formix</h1>
            <p className="hidden sm:block text-[10px] text-muted-foreground/80 uppercase tracking-widest font-semibold leading-none">Forming the Essence of Knowledge.</p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1 md:gap-4">
          <PwaHeaderActions />
          {learningProgressReady && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => router.push('/progress')}
              className="text-muted-foreground hover:text-primary"
              title="学習の振り返り"
              aria-label="学習の振り返りを開く"
            >
              <BarChart3 className="h-4 w-4" />
              <span className="ml-2 hidden lg:inline">学習の振り返り</span>
            </Button>
          )}
          <ThemeSettingsButton />
          <Button
            variant="outline"
            size="sm"
            onClick={() => setIsFeedbackModalOpen(true)}
            className="inline-flex border-primary/20 bg-primary/5 text-primary hover:bg-primary/10 font-bold"
            title="意見を送る"
          >
            <MessageSquare className="w-4 h-4 md:mr-2" />
            <span className="hidden md:inline">意見を送る</span>
          </Button>
          <span className="text-sm font-medium text-gray-700 hidden sm:inline-block bg-gray-100 px-3 py-1.5 rounded-full">
            {user?.displayName} <span className="text-xs text-muted-foreground font-normal ml-1">さん</span>
          </span>
          <Button variant="ghost" size="sm" onClick={logout} className="text-muted-foreground hover:text-primary" title="ログアウト">
            <LogOut className="w-4 h-4 md:mr-2" />
            <span className="hidden md:inline">ログアウト</span>
          </Button>
        </div>
      </header>

      <main className="flex-1 p-4 md:p-8 max-w-7xl mx-auto w-full">
        {loading ? (
          <div className="flex justify-center py-20">
            <div className="animate-spin h-10 w-10 border-4 border-primary/20 border-t-primary rounded-full"></div>
          </div>
        ) : error ? (
          <div className="flex items-center justify-center py-20">
            <Card className="max-w-md w-full border-0 shadow-xl">
              <CardHeader className="text-center">
                <div className="flex justify-center mb-4">
                  <div className="bg-red-50 p-4 rounded-full">
                    <Database className="w-10 h-10 text-red-500" />
                  </div>
                </div>
                <CardTitle className="text-xl font-bold">データの読み込みに失敗しました</CardTitle>
                <CardDescription className="text-sm mt-2">
                  {error}
                </CardDescription>
              </CardHeader>
              <CardFooter className="flex justify-center pb-8 p-6">
                <Button 
                  onClick={() => window.location.reload()}
                  className="bg-primary hover:bg-primary/90 font-bold px-8 shadow-md"
                >
                  <RefreshCw className="w-4 h-4 mr-2" /> 再読み込み
                </Button>
              </CardFooter>
            </Card>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">

            {/* User XP Profile Banner */}
            {userData && (
              <div className="lg:col-span-3 bg-white rounded-2xl p-6 shadow-sm border border-primary/10 flex flex-col md:flex-row items-center gap-6 relative overflow-hidden group">
                <div className="absolute top-0 right-0 w-64 h-64 bg-primary/5 rounded-full blur-3xl -mr-20 -mt-20"></div>

                {/* Avatar */}
                <div
                  className="relative cursor-pointer transition-transform hover:scale-105"
                  onClick={() => setIsAvatarModalOpen(true)}
                >
                  <div className="w-24 h-24 bg-gradient-to-br from-[#F8FAEB] to-green-100 rounded-full border-4 border-white shadow-lg flex items-center justify-center text-5xl flex-shrink-0 z-10 relative">
                    <UserAvatarIcon icon={userData.icon} className="max-h-20 max-w-20" />
                    <div className="absolute -bottom-2 -right-2 bg-primary text-primary-foreground text-xs font-bold px-2 py-0.5 rounded-full border-2 border-white shadow-sm tracking-widest uppercase">
                      Lv.{userData.level}
                    </div>
                  </div>
                  <div className="absolute inset-0 bg-black/60 rounded-full opacity-0 hover:opacity-100 transition-opacity flex flex-col items-center justify-center text-white text-xs font-bold z-20">
                    <span className="mb-0.5 tracking-wider">変更</span>
                    <span className="text-[10px] font-normal opacity-80">クリック</span>
                  </div>
                </div>

                {/* Info & Progress */}
                <div className="flex-1 w-full relative z-10">
                  <div className="flex justify-between items-end mb-2">
                    <div>
                      <p className="text-sm font-bold text-primary/80 tracking-widest">{userData.title}</p>
                      <h2 className="text-2xl font-black text-gray-800 tracking-tight">{user?.displayName} <span className="text-sm font-bold text-muted-foreground ml-1">さん</span></h2>
                    </div>
                    <div className="text-right">
                      <p className="text-[10px] text-muted-foreground uppercase tracking-widest leading-none">Total XP</p>
                      <p className="text-2xl font-black text-primary font-mono">{userData.xp}</p>
                    </div>
                  </div>

                  {/* Progress Bar */}
                  <div className="w-full bg-gray-100 h-3.5 rounded-full overflow-hidden shadow-inner">
                    <div
                      className="bg-gradient-to-r from-[#88c946] to-primary h-full rounded-full transition-all duration-1000 ease-out relative"
                      style={{ width: `${userData.progress}%` }}
                    >
                      <div className="absolute top-0 right-0 bottom-0 left-0 bg-white/20 animate-pulse"></div>
                    </div>
                  </div>
                  <div className="flex justify-between mt-1.5 text-[11px] font-mono text-muted-foreground font-semibold">
                    <span>Lv.{userData.level}</span>
                    <span>Lv.{userData.level + 1}</span>
                  </div>
                </div>
              </div>
            )}

            {/* XP Rules Info */}
            <div className="lg:col-span-3">
              <button
                onClick={() => setShowXpInfo(v => !v)}
                className="flex items-center gap-2 text-xs text-muted-foreground/60 hover:text-primary transition-colors font-semibold tracking-wider uppercase mb-2"
              >
                <Database className="w-3.5 h-3.5" />
                経験値(XP)の獲得ルール {showXpInfo ? '▲' : '▼'}
              </button>
              {showXpInfo && (
                <div className="bg-white/80 rounded-xl border border-gray-100 shadow-sm p-4 text-xs text-gray-600 space-y-1.5 leading-relaxed">
                  <p>・ 正解数に応じてベースXPが加算されます。</p>
                  <p>・ <span className="font-semibold text-primary">連続正解</span>が続くほどコンボボーナスが積み上がります。</p>
                  <p>・ <span className="font-semibold text-primary">正答率</span>が高いほど倍率ボーナスがかかります。</p>
                  <p>・ 同じ単元への取り組み回数が増えるほど、獲得XPが段階的に減少します。</p>
                  <p>・ 11回目以降は全問正解ボーナスが加わるようになります。</p>
                </div>
              )}
            </div>

            {/* Update Log */}
            <div className="lg:col-span-3 bg-white/80 rounded-xl border border-gray-100 shadow-sm p-4">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                <div className="flex items-center gap-2">
                  <Megaphone className="w-3.5 h-3.5 text-primary/60" />
                  <span className="text-xs font-semibold tracking-wider uppercase text-muted-foreground/60">最新のアップデート</span>
                </div>
                <span className="text-[10px] font-semibold text-muted-foreground/50">最終更新: 2026年9月16日</span>
              </div>

              <section
                aria-labelledby="pwa-update-title"
                className="relative overflow-hidden rounded-2xl border border-primary/25 bg-gradient-to-br from-primary/15 via-card to-primary/5 p-4 shadow-[0_16px_38px_-28px_rgba(20,83,45,0.9)] md:p-5"
              >
                <div className="pointer-events-none absolute -right-10 -top-12 h-36 w-36 rounded-full bg-primary/10 blur-2xl" />
                <div className="relative">
                  <div className="mb-3 flex items-center gap-2">
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-primary px-2.5 py-1 text-[10px] font-black tracking-wider text-primary-foreground shadow-sm">
                      <Download className="h-3 w-3" />
                      NEW・PWA対応
                    </span>
                    <span className="text-[10px] font-bold uppercase tracking-[0.18em] text-primary/70">Formix App</span>
                  </div>

                  <h3 id="pwa-update-title" className="text-base font-black leading-relaxed text-foreground md:text-lg">
                    Formixが<span className="mx-1 rounded-md bg-primary/15 px-1.5 py-0.5 text-primary">デスクトップアプリ（PWA）</span>に対応しました。
                  </h3>
                  <p className="mt-1.5 text-sm font-semibold leading-relaxed text-foreground/80">
                    画面上部の<span className="mx-1 inline-flex rounded-md border border-primary/25 bg-card px-2 py-0.5 font-black text-primary shadow-sm">「アプリ」</span>から追加して使ってみてください。
                  </p>

                  <ul className="mt-4 grid gap-2 text-xs leading-relaxed text-muted-foreground md:grid-cols-3">
                    <li className="rounded-xl border border-primary/10 bg-card/70 p-3">
                      <span className="mr-1 font-black text-primary">・</span>
                      ブラウザのタブを探さずに、デスクトップやスタートメニューからすぐ起動でき、専用ウィンドウで学習できます。
                    </li>
                    <li className="rounded-xl border border-primary/10 bg-card/70 p-3">
                      <span className="mr-1 font-black text-primary">・</span>
                      通知を有効にすると、アプリを閉じているときも新しい課題や大切なお知らせを受け取れます。
                    </li>
                    <li className="rounded-xl border border-primary/10 bg-card/70 p-3">
                      <span className="mr-1 font-black text-primary">・</span>
                      届いた内容は、画面上部の<span className="font-black text-primary">「お知らせ」</span>からいつでも読み返せます。インターネット接続は引き続き必要です。
                    </li>
                  </ul>
                </div>
              </section>

              <section
                aria-labelledby="recent-update-title"
                className="mt-4 overflow-hidden rounded-2xl border border-blue-200/80 bg-gradient-to-br from-blue-50 via-card to-amber-50/50 p-4 md:p-5"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-blue-600 px-2.5 py-1 text-[10px] font-black tracking-wider text-white shadow-sm">
                    <Megaphone className="h-3 w-3" />
                    NEW・9月アップデート
                  </span>
                </div>

                <h3 id="recent-update-title" className="mt-3 text-base font-black leading-relaxed text-foreground md:text-lg">
                  振り返りや計算用紙、対戦後のごほうびを<span className="mx-1 text-blue-700">もっと使いやすく</span>しました。
                </h3>

                <div className="mt-4 grid gap-3 md:grid-cols-3">
                  <article className="rounded-xl border border-blue-100 bg-white/80 p-4 shadow-sm">
                    <h4 className="flex items-center gap-2 text-sm font-black text-blue-900">
                      <BarChart3 className="h-4 w-4 text-blue-600" />
                      学習の振り返り
                    </h4>
                    <p className="mt-2 text-xs leading-relaxed text-slate-600">
                      画面上部の「学習状況」から、演習回数・正答率・分野別の定着度をまとめて確認し、次に取り組む単元を選べます。
                    </p>
                  </article>
                  <article className="rounded-xl border border-emerald-100 bg-white/80 p-4 shadow-sm">
                    <h4 className="flex items-center gap-2 text-sm font-black text-emerald-900">
                      <NotebookPen className="h-4 w-4 text-emerald-600" />
                      計算用紙と復習を改善
                    </h4>
                    <p className="mt-2 text-xs leading-relaxed text-slate-600">
                      計算用紙を問題ごとに最大10ページ保存し、間違えた問題と一緒に見返せます。ダーク表示の消しゴムと、端末内AIが使えない場合の復習案内も改善しました。
                    </p>
                  </article>
                  <article className="rounded-xl border border-amber-100 bg-white/80 p-4 shadow-sm">
                    <h4 className="flex items-center gap-2 text-sm font-black text-amber-900">
                      <Trophy className="h-4 w-4 text-amber-600" />
                      新しい対戦とごほうび
                    </h4>
                    <p className="mt-2 text-xs leading-relaxed text-slate-600">
                      漢字対戦に「全単元ランダム10問」を追加しました。対象の問題で条件を達成すると、特別なアバターも獲得できます。
                    </p>
                  </article>
                </div>
              </section>
            </div>

            {/* Teacher Preview Grade Switcher */}
            {isTeacher && (
              <div className="lg:col-span-3 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-purple-200 bg-purple-50/80 px-5 py-3 shadow-sm">
                <div className="text-sm font-bold text-purple-900">
                  教員プレビューモード（生徒ランキング・学習統計には集計されません）
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-xs font-bold text-purple-800">表示学年:</span>
                  {JUNIOR_HIGH_GRADES.map((g) => (
                    <Button
                      key={g}
                      type="button"
                      size="sm"
                      variant={teacherPreviewGrade === g ? 'default' : 'outline'}
                      onClick={() => handleTeacherPreviewGradeChange(g)}
                      className={
                        teacherPreviewGrade === g
                          ? 'bg-purple-700 hover:bg-purple-800 text-white font-bold'
                          : 'border-purple-200 bg-white text-purple-800 font-bold'
                      }
                    >
                      {formatGradeLabel(g)}
                    </Button>
                  ))}
                </div>
              </div>
            )}

            {/* Units List (Left/Top) */}
            <div className="lg:col-span-2 space-y-6">
              {!isTeacher && reviewableGrades.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-primary/15 bg-white p-3 shadow-sm">
                  <Button
                    type="button"
                    size="sm"
                    variant={selectedReviewGrade === null ? 'default' : 'outline'}
                    onClick={() => {
                      setSelectedReviewGrade(null);
                      setSelectedCategoryOverride(null);
                    }}
                    className="font-bold"
                  >
                    {formatGradeLabel(ownGrade)}の学習
                  </Button>
                  {reviewableGrades.map((g) => (
                    <Button
                      key={g}
                      type="button"
                      size="sm"
                      variant={selectedReviewGrade === g ? 'default' : 'outline'}
                      onClick={() => {
                        setSelectedReviewGrade(g);
                        setSelectedCategoryOverride(null);
                      }}
                      className={
                        selectedReviewGrade === g
                          ? 'bg-amber-600 hover:bg-amber-700 text-white font-bold'
                          : 'border-amber-200 text-amber-800 hover:bg-amber-50 font-bold'
                      }
                    >
                      復習（{formatGradeLabel(g)}）
                    </Button>
                  ))}
                </div>
              )}

              {isReviewTab && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs font-bold text-amber-900">
                  復習モード（{formatGradeLabel(activeViewGrade)}）：正誤判定と解説の確認ができます（現在の学年のランキング得点・経験値には加算されません）。
                </div>
              )}

              <div className="flex flex-col md:flex-row items-stretch md:items-center justify-between gap-4 bg-white p-5 rounded-2xl border border-gray-100 shadow-sm">
                <div className="flex items-center gap-3">
                  <PlayCircle className="w-8 h-8 text-primary flex-shrink-0" />
                  <div>
                    <h2 className="text-xl md:text-2xl font-black text-gray-900 tracking-tight">教科・分野一覧</h2>
                    <p className="text-[11px] md:text-xs text-muted-foreground font-medium uppercase tracking-wider">Select a unit to start</p>
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      localStorage.removeItem(UNITS_CACHE_KEY);
                      clearDrillDataCache();
                      setUnitsRefreshToken(prev => prev + 1);
                    }}
                    disabled={loading}
                    className="h-10 font-bold"
                  >
                    <RefreshCw className={`w-4 h-4 mr-2 ${loading ? 'animate-spin' : ''}`} />
                    更新
                  </Button>
                  {/* Subject Selector */}
                  <div className="flex items-center gap-2 bg-gray-50 p-1 rounded-xl border border-gray-100 shadow-inner group transition-all hover:border-primary/30">
                    <span className="text-[11px] font-bold text-primary/70 pl-3 uppercase tracking-tighter">教科</span>
                    <select
                      value={selectedSubject}
                      onChange={(e) => { setSelectedSubject(e.target.value as '数学甲' | '数学乙'); setSelectedCategoryOverride(null); }}
                      className="flex-1 w-full sm:w-28 text-sm border-none bg-white rounded-lg px-2 py-2 font-bold text-gray-800 outline-none cursor-pointer focus:ring-2 ring-primary/20 transition-all"
                    >
                      <option value="数学甲">数学甲</option>
                      <option value="数学乙">数学乙</option>
                    </select>
                  </div>

                  {/* Category Selector */}
                  <div className="flex items-center gap-2 bg-gray-50 p-1 rounded-xl border border-gray-100 shadow-inner group transition-all hover:border-primary/30">
                    <span className="text-[11px] font-bold text-primary/70 pl-3 uppercase tracking-tighter">分野</span>
                    <select
                      value={selectedCategory}
                      onChange={(e) => setSelectedCategoryOverride(e.target.value)}
                      className="flex-1 w-full sm:w-40 text-sm border-none bg-white rounded-lg px-2 py-2 font-bold text-gray-800 outline-none cursor-pointer focus:ring-2 ring-primary/20 transition-all"
                    >
                      <option value="all">すべて表示</option>
                      {availableCategories.map(cat => (
                        <option key={cat} value={cat}>{cat}</option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>

              {units.length === 0 ? (
                <Card className="border-dashed border-2 shadow-none bg-white/50">
                  <CardContent className="flex flex-col items-center justify-center p-16 text-muted-foreground">
                    <p className="text-lg">利用可能な単元がありません。</p>
                    {isAdmin && (
                      <Button variant="link" onClick={() => router.push('/admin')} className="mt-4 text-primary">
                        管理画面でCSVアップロード
                      </Button>
                    )}
                  </CardContent>
                </Card>
              ) : (
                <div className="grid gap-6 sm:grid-cols-2">
                  {units
                    .filter(unit => normalizeMathSubject(unit.subject) === selectedSubject)
                    .filter(unit => selectedCategory === 'all' || (unit.category || 'その他') === selectedCategory)
                    .map((unit) => {
                      const myScore = scores[unit.id];
                      const totalQ = unit.activeQuestionCount !== undefined
                        ? unit.activeQuestionCount
                        : unit.totalQuestions !== undefined ? unit.totalQuestions : (unit.questions?.length || 0);
                      const isWrittenUnit = unit.drillType === 'written';
                      const writtenStat = writtenStats[unit.id];
                      const writtenLimit = Math.max(2, Number(unit.writtenAttemptLimit) || 2);
                      const writtenAttemptCount = writtenStat?.attemptCount || 0;
                      const writtenRemaining = Math.max(
                        writtenStat?.remainingAttempts ?? 0,
                        Math.max(0, writtenLimit - writtenAttemptCount)
                      );
                      const hasPlayed = isWrittenUnit ? !!writtenStat : !!myScore;
                      const displayTitle = unit.title.replace(/^単元\s*/, '');
                      const drillCount = drillCounts[unit.id];

                      return (
                        <Card
                          key={unit.id}
                          className="flex flex-col overflow-hidden transition-all duration-300 hover:shadow-xl hover:-translate-y-1 group bg-white border-transparent hover:border-primary/20"
                        >
                          <CardHeader className="pb-4 border-b bg-gray-50/50 group-hover:bg-primary/5 transition-colors">
                            <div className="space-y-1">
                              <div className="text-[10px] font-black text-primary/60 uppercase tracking-widest transition-colors group-hover:text-primary/80">
                                {unit.category || 'その他'}
                              </div>
                              <CardTitle className="text-lg font-bold text-gray-900 group-hover:text-primary transition-colors leading-tight">
                                {displayTitle}
                              </CardTitle>
                            </div>
                          </CardHeader>
                          <CardContent className="flex-1 pt-4 pb-5">
                            {hasPlayed ? (
                              <div className="space-y-1 mt-1 bg-green-50/70 p-4 rounded-xl border border-green-100/50 shadow-inner">
                                <div className="text-xs font-semibold text-green-800/70 flex items-center mb-2 uppercase tracking-wide">
                                  <Trophy className="w-3.5 h-3.5 mr-1" />
                                  {isWrittenUnit ? 'Best Written Score' : 'Highest Score'}
                                </div>
                                <div className="text-4xl font-extrabold text-primary flex items-baseline gap-1">
                                  {isWrittenUnit ? writtenStat?.maxScore || 0 : myScore.maxScore} <span className="text-sm font-medium text-primary/60">/ 100</span>
                                </div>
                                {isWrittenUnit ? (
                                  <div className="text-xs text-primary/70 mt-2 font-mono">
                                    残り提出回数: {writtenRemaining}/{writtenLimit}
                                  </div>
                                ) : (
                                  <div className="flex items-center text-xs text-primary/70 mt-2 font-mono">
                                    <Clock className="w-3 h-3 mr-1" />
                                    Time: {myScore.bestTime}s
                                  </div>
                                )}
                                {drillCount !== undefined && (
                                  <div className="mt-2 pt-2 border-t border-green-100">
                                    <span className="text-xs text-gray-400 font-mono">演習回数: {drillCount}回</span>
                                  </div>
                                )}
                              </div>
                            ) : (
                              <div className="space-y-2 mt-1 bg-gray-50/80 p-4 rounded-xl border border-gray-100 flex items-center justify-center min-h-[110px]">
                                <span className="text-muted-foreground/60 text-sm font-bold tracking-widest uppercase">未受験</span>
                              </div>
                            )}
                          </CardContent>
                          <CardFooter className="flex flex-col gap-2 px-6 pb-6 pt-0">
                            <Button
                              className="w-full shadow-md hover:shadow-lg transition-shadow bg-primary text-primary-foreground font-semibold"
                              onClick={() => startDrill(unit.id)}
                              disabled={totalQ === 0 || (isWrittenUnit && writtenRemaining <= 0)}
                            >
                              <PlayCircle className="w-4 h-4 mr-2" />
                              演習開始
                            </Button>
                            {!isWrittenUnit && <Button
                              variant="outline"
                              className="w-full shadow-sm hover:shadow-md transition-shadow border-primary/20 bg-white text-primary text-xs font-bold"
                              onClick={() => router.push(`/drill/${unit.id}?mode=all`)}
                              disabled={totalQ === 0}
                            >
                              <PlayCircle className="w-3.5 h-3.5 mr-1.5 opacity-70" />
                              全問に取り組む ({totalQ}問)
                            </Button>}
                            {isWrittenUnit && (
                              <p className="text-[10px] text-muted-foreground text-center leading-relaxed">
                                1問イベントです。スコアは総合ランキングには含まれず、XPのみ得点に応じて反映されます。
                              </p>
                            )}
                            {!isWrittenUnit && wrongAnswers[unit.id] > 0 && (
                              <Button
                                variant="secondary"
                                className="w-full shadow-sm hover:shadow-md transition-shadow bg-amber-100 text-amber-800 hover:bg-amber-200 border border-amber-200 text-xs font-bold"
                                onClick={() => router.push(`/drill/${unit.id}?mode=wrong`)}
                              >
                                <PlayCircle className="w-3.5 h-3.5 mr-1.5 opacity-70" />
                                間違えた問題のみ復習 ({wrongAnswers[unit.id]}問)
                              </Button>
                            )}
                          </CardFooter>
                        </Card>
                      );
                    })}
                </div>
              )}
            </div>

            {/* Overall Ranking (Right/Bottom) */}
            <div className="space-y-6">
              <div className="flex items-center justify-between">
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="text-2xl font-extrabold text-amber-500 flex items-center gap-2">
                      <Medal className="w-6 h-6" /> 総合ランキング
                    </h2>
                    <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-bold text-amber-800">
                      {formatGradeLabel(ownGrade)}
                    </span>
                  </div>
                  <p className="text-sm text-muted-foreground mt-1 ml-8">{formatGradeLabel(ownGrade)}の全単元の合計スコア</p>
                </div>
              </div>

              {!showRanking ? (
                <Card className="shadow-sm border-t-4 border-t-amber-400 overflow-hidden bg-white/95">
                  <CardContent className="p-8 flex flex-col items-center gap-4">
                    <div className="w-16 h-16 bg-amber-50 rounded-full flex items-center justify-center">
                      <Trophy className="w-8 h-8 text-amber-400" />
                    </div>
                    <div className="text-center">
                      <p className="text-[10px] text-muted-foreground/60">同点の場合は経験値(XP)が多い方が上位です</p>
                    </div>
                    <Button
                      onClick={loadRanking}
                      disabled={rankingLoading}
                      className="bg-amber-500 hover:bg-amber-600 text-white font-bold shadow-md hover:shadow-lg transition-all"
                    >
                      {rankingLoading ? (
                        <><div className="animate-spin h-4 w-4 border-2 border-white border-t-transparent rounded-full mr-2" /> 読み込み中...</>
                      ) : (
                        <><Medal className="w-4 h-4 mr-2" /> 総合ランキングを表示</>
                      )}
                    </Button>
                  </CardContent>
                </Card>
              ) : (
                <Card className="shadow-lg border-t-4 border-t-amber-400 overflow-hidden bg-white/95">
                  <CardContent className="p-0 flex flex-col">
                    {/* Highlight My Rank if available */}
                    {myRankInfo && (
                      <div className="bg-amber-100/60 border-b border-amber-200 p-4 flex items-center justify-between">
                        <div className="flex items-center gap-3">
                          <div className="w-10 h-10 bg-amber-500 text-white rounded-full flex items-center justify-center font-black text-sm shadow-sm">
                            {myRankInfo.rank > 40 ? '圏外' : myRankInfo.rank}
                          </div>
                          <div>
                            <p className="text-xs font-bold text-amber-800 tracking-wider">
                              {myRankInfo.rank > 40 ? '41位以下' : 'あなたの現在の順位'}
                            </p>
                            <p className="text-xl font-black text-amber-900 leading-none mt-1 flex items-baseline gap-0.5">
                              {myRankInfo.data.totalScore}
                              <span className="text-xs font-bold opacity-70">点</span>
                            </p>
                          </div>
                        </div>
                        <p className="text-[10px] text-amber-700/60 font-mono">{totalParticipants}名中</p>
                      </div>
                    )}

                    {overallRanking.length === 0 ? (
                      <div className="text-center p-8 text-muted-foreground text-sm">
                        まだ誰のスコアもありません。
                      </div>
                    ) : (
                      <div className="divide-y divide-gray-100">
                        {overallRanking.slice(0, showMoreRanking ? 40 : 10).map((rankUser, index) => {
                          const rank = index + 1;
                          const isCurrentUser = rankUser.uid === user?.uid;

                          return (
                            <div
                              key={rankUser.uid}
                              className={`flex items-center px-5 py-4 transition-colors ${isCurrentUser ? 'bg-amber-50/50 relative' : 'hover:bg-gray-50'
                                }`}
                            >
                              {isCurrentUser && <div className="absolute left-0 top-0 bottom-0 w-1 bg-amber-400"></div>}
                              <div className="w-8 flex-shrink-0 text-center font-black mr-3">
                                {rank === 1 ? <Medal className="text-yellow-500 w-6 h-6 mx-auto" /> :
                                  rank === 2 ? <Medal className="text-gray-400 w-5 h-5 mx-auto" /> :
                                    rank === 3 ? <Medal className="text-amber-700 w-5 h-5 mx-auto" /> :
                                      <span className="text-gray-400">{rank}</span>}
                              </div>
                              <div className="flex-1 min-w-0 flex items-center gap-3">
                                <div className="h-10 w-10 text-3xl filter drop-shadow hover:scale-110 transition-transform hidden sm:flex items-center justify-center">
                                  <UserAvatarIcon icon={rankUser.icon} className="max-h-10 max-w-10" />
                                </div>
                                <div>
                                  <p className="font-bold text-gray-800 truncate text-sm flex items-center">
                                    <span className="h-7 w-7 text-xl inline-flex sm:hidden mr-1 items-center justify-center">
                                      <UserAvatarIcon icon={rankUser.icon} className="max-h-7 max-w-7" />
                                    </span>
                                    {rankUser.name}
                                    {isCurrentUser && <span className="ml-2 text-[10px] bg-amber-100 text-amber-800 px-1.5 py-0.5 rounded-full uppercase">You</span>}
                                  </p>
                                  <p className="text-[10px] text-muted-foreground font-mono font-semibold">Lv.{rankUser.level || 1}</p>
                                </div>
                              </div>
                              <div className="text-right flex-shrink-0 ml-4">
                                <p className="text-lg font-black text-amber-600 leading-none flex items-baseline justify-end gap-0.5">
                                  {rankUser.totalScore}
                                  <span className="text-[10px] font-bold opacity-70">点</span>
                                </p>
                                <p className="text-[10px] text-gray-400 font-mono mt-1">
                                  XP {rankUser.xp?.toLocaleString()}
                                </p>
                              </div>
                            </div>
                          );
                        })}

                        {overallRanking.length > 10 && !showMoreRanking && (
                          <Button
                            variant="ghost"
                            className="w-full text-[10px] h-9 text-muted-foreground hover:bg-amber-50 transition-colors"
                            onClick={() => setShowMoreRanking(true)}
                          >
                            もっと見る (Top 40まで)
                          </Button>
                        )}
                      </div>
                    )}
                  </CardContent>
                </Card>
              )}

              <Card className="shadow-sm border-t-4 border-t-primary overflow-hidden bg-white/95">
                <CardHeader className="pb-3">
                  <CardTitle className="text-lg font-extrabold text-gray-900 flex items-center gap-2">
                    <MessageSquare className="w-5 h-5 text-primary" />
                    フィードバック
                  </CardTitle>
                  <CardDescription className="text-xs leading-relaxed">
                    Formix を少しずつみんなで良くしていくための入り口です。<br />
                    小さな気づきも歓迎しています！
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3 text-sm text-gray-600">
                  <Button
                    onClick={() => setIsFeedbackModalOpen(true)}
                    className="w-full shadow-sm font-bold"
                  >
                    <MessageSquare className="w-4 h-4 mr-2" />
                    フィードバックを書く
                  </Button>
                  {feedbackStatus && (
                    <p className="text-xs font-medium text-primary">{feedbackStatus}</p>
                  )}
                </CardContent>
              </Card>
            </div>

          </div>
        )}
      </main>

      {/* Avatar Select Modal */}
      {isAvatarModalOpen && userData && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm animate-in fade-in">
          <div className="bg-white rounded-2xl w-full max-w-lg overflow-hidden shadow-2xl scale-in-center flex flex-col max-h-[85vh]">
            <div className="p-6 border-b bg-gray-50 flex justify-between items-center sticky top-0 z-10">
              <div>
                <h3 className="text-xl font-bold text-gray-900">アバター設定</h3>
                <p className="text-xs text-muted-foreground mt-1">レベルや実績で解放されているアバター</p>
              </div>
              <Button variant="ghost" size="sm" onClick={() => setIsAvatarModalOpen(false)} className="hover:bg-gray-200">閉じる</Button>
            </div>
            <div className="p-6 overflow-y-auto" style={{ scrollbarWidth: 'thin' }}>
              <div className="grid grid-cols-5 sm:grid-cols-6 gap-3">
                {getAvailableIcons(userData.level).map((icon, i) => (
                  <button
                    key={i}
                    onClick={() => handleIconChange(icon)}
                    title={`Lv.${i + 1} で解放`}
                    className={`aspect-square text-3xl sm:text-4xl flex items-center justify-center rounded-xl transition-all ${userData.icon === icon
                        ? 'bg-primary/20 ring-4 ring-primary scale-110 shadow-md z-10'
                        : 'bg-gray-50 hover:bg-gray-100 hover:scale-110 border border-gray-100'
                      }`}
                  >
                    <UserAvatarIcon icon={icon} className="max-h-12 max-w-12" />
                  </button>
                ))}
              </div>
              {userData.unlockedRewardIcons.length > 0 && (
                <div className="mt-7 border-t pt-6">
                  <p className="mb-3 text-sm font-black text-amber-700">実績アイコン</p>
                  <div className="grid grid-cols-5 sm:grid-cols-6 gap-3">
                    {userData.unlockedRewardIcons.map((reward) => (
                      <button
                        key={reward.id}
                        onClick={() => handleIconChange(reward.imageUrl)}
                        title={reward.name}
                        className={`aspect-square flex items-center justify-center rounded-xl p-1 transition-all ${userData.icon === reward.imageUrl
                          ? 'bg-amber-100 ring-4 ring-amber-400 scale-110 shadow-md z-10'
                          : 'bg-amber-50 hover:bg-amber-100 hover:scale-110 border border-amber-100'
                        }`}
                      >
                        <UserAvatarIcon icon={reward.imageUrl} className="h-full w-full" />
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {showTermsModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm">
          <div className="bg-white rounded-2xl shadow-2xl p-8 max-w-lg w-full flex flex-col gap-6 transform animate-in zoom-in-95 duration-200">
            <div className="text-center space-y-2">
              <h3 className="text-2xl font-black text-gray-900 tracking-tight">利用規約の確認</h3>
              <p className="text-sm text-muted-foreground">
                現在の利用規約と{PRIVACY_POLICY_EFFECTIVE_DATE_LABEL}改正版のプライバシーポリシーへの同意が必要です。
              </p>
            </div>

            <div className="bg-gray-50 p-4 border rounded-xl text-sm text-gray-700 h-40 overflow-y-auto" style={{ scrollbarWidth: 'thin' }}>
              <p className="font-bold mb-2 text-primary">■ 生徒の皆さんへのお願い</p>
              <ul className="list-disc pl-5 space-y-1">
                <li>Formix は数学・漢字・対戦・記述式イベントを含む学習支援サービスです。</li>
                <li>手書き答案や解答履歴は、採点、OCR、学習分析、不正検知、教員による指導のために利用されます。</li>
                <li>記述式答案は Gemini、漢字の手書き画像は Google Cloud Vision による処理を行うことがあります。</li>
                <li>ランキングでは氏名、アバター、スコア、XP、順位などが他の利用者に表示される場合があります。</li>
                <li>学習データは、個人が特定されない統計情報に加工した上で、研究発表や教育改善資料に利用されることがあります。</li>
                <li><strong>校則を遵守し</strong>、不正行為や他者の学習を妨げる行為は行わないでください。</li>
              </ul>
              <div className="mt-5 text-center flex flex-col gap-2">
                <a href="/terms" target="_blank" className="text-blue-600 hover:text-blue-800 hover:underline font-bold px-2">👉 利用規約 を読む</a>
                <a href="/privacy" target="_blank" className="text-blue-600 hover:text-blue-800 hover:underline font-bold px-2">👉 プライバシーポリシー を読む</a>
              </div>
            </div>

            <label className="flex items-start gap-3 cursor-pointer p-3 rounded-lg hover:bg-gray-50 transition-colors border border-transparent hover:border-gray-200">
              <input
                type="checkbox"
                checked={termsChecked}
                onChange={(e) => setTermsChecked(e.target.checked)}
                className="mt-1 flex-shrink-0 w-6 h-6 text-primary rounded focus:ring-primary focus:ring-offset-2 border-gray-300"
              />
              <span className="text-sm text-gray-800 font-medium leading-relaxed">
                利用規約およびプライバシーポリシーの内容を確認し、すべての条項に同意します。
              </span>
            </label>

            <Button
              onClick={handleAgreeToTerms}
              disabled={!termsChecked || savingTerms}
              className="w-full h-12 text-lg font-bold shadow-md hover:shadow-lg transition-all hover:-translate-y-0.5"
            >
              {savingTerms ? '処理中...' : '同意して学習を始める'}
            </Button>
          </div>
        </div>
      )}

      {isFeedbackModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm animate-in fade-in">
          <div className="bg-white rounded-2xl w-full max-w-xl overflow-hidden shadow-2xl scale-in-center">
            <div className="p-6 border-b bg-gray-50 flex items-start justify-between gap-4">
              <div>
                <h3 className="text-xl font-black text-gray-900 flex items-center gap-2">
                  <MessageSquare className="w-5 h-5 text-primary" />
                  フィードバックを送る
                </h3>
                <p className="text-xs text-muted-foreground mt-1">Formixを少しずつ良くするための入口です。</p>
              </div>
              <Button variant="ghost" size="sm" onClick={() => setIsFeedbackModalOpen(false)} className="hover:bg-gray-200">
                <XCircle className="w-5 h-5" />
              </Button>
            </div>
            <div className="p-6 space-y-4">
              <div className="rounded-xl border border-primary/10 bg-primary/5 p-4 text-sm leading-relaxed text-gray-700 space-y-2">
                <p>些細なことでも送ってください。アプリケーションに対する率直な感想、あったら嬉しい機能、気が付いた不具合やバグなど、小さな一言でも助かります。</p>
                <p>開発コスト、運用負荷、セキュリティなどを考えながら可能な限り実装していきます。</p>
                <p>多くの意見があるほど優先順位を決めやすくなります。どんな内容でも遠慮なく送ってください。</p>
              </div>
              <textarea
                value={feedbackText}
                onChange={(e) => setFeedbackText(e.target.value)}
                maxLength={1000}
                rows={7}
                placeholder={`例:
【ほしい機能・気づいたこと】
○○のような機能が欲しいです。

【どの画面・どの単元で】
ダッシュボード / ○○の単元

【理由】
○○のときに使いやすくなると思ったからです。`}
                className="w-full resize-none rounded-xl border border-gray-200 bg-white p-4 text-sm outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/10"
                autoFocus
              />
              <div className="flex items-center justify-between gap-3">
                <span className="text-[10px] text-muted-foreground">{feedbackText.length}/1000</span>
                <div className="flex items-center gap-2">
                  <Button variant="outline" onClick={() => setIsFeedbackModalOpen(false)} disabled={feedbackSubmitting}>
                    閉じる
                  </Button>
                  <Button
                    onClick={handleSubmitFeedback}
                    disabled={!feedbackText.trim() || feedbackSubmitting}
                    className="font-bold shadow-sm"
                  >
                    {feedbackSubmitting ? '送信中...' : '送信する'}
                    <Send className="w-4 h-4 ml-2" />
                  </Button>
                </div>
              </div>
              {feedbackStatus && (
                <p className="text-xs font-medium text-primary">{feedbackStatus}</p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Footer */}
      <footer className="mt-8 mb-6 text-center text-xs text-muted-foreground flex flex-col items-center gap-2">
        <div className="flex items-center justify-center">
          <a href="/terms" className="hover:underline hover:text-primary transition-colors mx-2">利用規約</a>
          |
          <a href="/privacy" className="hover:underline hover:text-primary transition-colors mx-2">プライバシーポリシー</a>
        </div>
        <div>&copy; {new Date().getFullYear()} Shibaura Institute of Technology Junior and Senior High School K.Ichikawa</div>
      </footer>
    </div>
  );
}
