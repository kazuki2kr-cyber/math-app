'use client';

import React, { useEffect, useState, useCallback } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { useAuth } from '@/contexts/AuthContext';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle, CardDescription, CardFooter } from '@/components/ui/card';
import { MathDisplay } from '@/components/MathDisplay';
import { MathRichText } from '@/components/MathRichText';
import { hasUnreadableWrittenFeedback, unreadableOverallFeedback, unreadableRubricComment } from '@/lib/writtenFeedbackPresentation';
import { ScratchPaperReview } from '@/components/ScratchPaperReview';
import { OnDeviceAiAdvisor } from '@/components/OnDeviceAiAdvisor';
import {
  loadScratchAttempt,
  type ScratchPagesByQuestion,
} from '@/lib/scratchPaperStorage';
const fireConfetti = (opts: object) => import('canvas-confetti').then(m => m.default(opts));
import { ArrowLeft, Trophy, CheckCircle2, XCircle, ArrowUpCircle, AlertCircle, RefreshCw, MessageSquare, Send, BookOpen } from 'lucide-react';
import { getAvailableIcons, getTitleForLevel } from '@/lib/xp';
import { UserAvatarIcon } from '@/components/UserAvatarIcon';

// Drill result data saved in sessionStorage. Correctness is recalculated server-side.
interface StoredDrillData {
  type?: 'multiple_choice' | 'written';
  attemptId?: string;
  unitId: string;
  unitTitle: string;
  totalQuestions: number;
  mode?: 'standard' | 'wrong' | 'all';
  time: number;
  answers?: Array<{
    questionId: string;
    answerType?: 'selected' | 'unknown';
    selectedOptionText?: string;
  }>;
  questionId?: string;
  questionText?: string;
  answerImageDataUrl?: string;
}

// Correct questions returned from the server.
interface CorrectQuestion {
  id: string;
  question_text: string;
  correctOptionText: string;
  explanation: string;
}

// Incorrect questions returned from the server.
interface WrongQuestion {
  id: string;
  question_text: string;
  selectedOptionText: string;
  answerType?: 'selected' | 'unknown';
  correctOptionText: string;
  explanation: string;
  options: string[];
}

interface XpDetails {
  base: number;
  combo: number;
  multiplier: number;
  multiplierBonus: number;
  finalXp: number;
  isReviewGrade?: boolean;
}

interface WrittenGrading {
  score: number;
  transcription?: string;
  detectedAnswer: string;
  feedback: string;
  improvementPoints: string[];
  rubricScores: Array<{ label: string; score: number; maxScore: number; comment: string }>;
}

interface IconRewardResult {
  id: string;
  name: string;
  imageUrl: string;
  newlyUnlocked: boolean;
}

const WRITTEN_FEEDBACK_OPTIONS = {
  rating: [
    { value: 'helpful', label: '役に立った' },
    { value: 'partly_helpful', label: '少し役に立った' },
    { value: 'not_helpful', label: '役に立たなかった' },
  ],
  strictness: [
    { value: 'appropriate', label: 'ちょうどよい' },
    { value: 'too_lenient', label: '甘い' },
    { value: 'too_strict', label: '厳しい' },
    { value: 'unsure', label: 'わからない' },
  ],
  usefulness: [
    { value: 'very_useful', label: '改善しやすい' },
    { value: 'somewhat_useful', label: '一部参考になる' },
    { value: 'not_useful', label: '参考になりにくい' },
  ],
  clarity: [
    { value: 'clear', label: 'わかりやすい' },
    { value: 'somewhat_unclear', label: '少しわかりにくい' },
    { value: 'unclear', label: 'わかりにくい' },
  ],
} as const;

export default function ResultPage() {
  const params = useParams();
  const unitId = decodeURIComponent(params.unitId as string);
  const router = useRouter();
  const { user } = useAuth();

  const [storedData, setStoredData] = useState<StoredDrillData | null>(null);
  const [score, setScore] = useState<number>(0);
  const [xpDetails, setXpDetails] = useState<XpDetails | null>(null);
  const [correctQuestions, setCorrectQuestions] = useState<CorrectQuestion[]>([]);
  const [wrongQuestions, setWrongQuestions] = useState<WrongQuestion[]>([]);
  const [scratchPagesByQuestion, setScratchPagesByQuestion] = useState<ScratchPagesByQuestion>({});
  const [writtenGrading, setWrittenGrading] = useState<WrittenGrading | null>(null);
  const [writtenModelAnswer, setWrittenModelAnswer] = useState('');
  const [remainingAttempts, setRemainingAttempts] = useState<number | null>(null);
  const [writtenAttemptOrdinal, setWrittenAttemptOrdinal] = useState<number | null>(null);
  const [writtenAttemptLimit, setWrittenAttemptLimit] = useState<number | null>(null);
  const [iconReward, setIconReward] = useState<IconRewardResult | null>(null);
  const [writtenFeedbackOpen, setWrittenFeedbackOpen] = useState(false);
  const [writtenFeedback, setWrittenFeedback] = useState({
    rating: 'helpful',
    strictness: 'appropriate',
    usefulness: 'very_useful',
    clarity: 'clear',
    message: '',
  });
  const [writtenFeedbackSubmitting, setWrittenFeedbackSubmitting] = useState(false);
  const [writtenFeedbackSent, setWrittenFeedbackSent] = useState(false);
  const [writtenFeedbackStatus, setWrittenFeedbackStatus] = useState('');

  const [isHighScore, setIsHighScore] = useState(false);
  const [saving, setSaving] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [levelUpData, setLevelUpData] = useState<{ oldLevel: number, newLevel: number, icon: string, title: string } | null>(null);
  const processedRef = React.useRef(false);
  const writtenFeedbackRef = React.useRef<HTMLDivElement | null>(null);
  const writtenModelAnswerRef = React.useRef<HTMLDivElement | null>(null);
  const writtenSummaryRef = React.useRef<HTMLDivElement | null>(null);
  const recordedExposureRef = React.useRef<Set<string>>(new Set());

  const openWrittenFeedbackForm = () => {
    setWrittenFeedbackOpen(true);
    window.setTimeout(() => {
      writtenFeedbackRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 80);
  };

  useEffect(() => {
    if (!user?.uid || !storedData?.attemptId || storedData.type === 'written') return;

    let cancelled = false;
    void loadScratchAttempt(user.uid, storedData.attemptId).then((record) => {
      if (!cancelled && record) setScratchPagesByQuestion(record.pagesByQuestion);
    });
    return () => {
      cancelled = true;
    };
  }, [storedData?.attemptId, storedData?.type, user?.uid]);

  useEffect(() => {
    if (saving || error || storedData?.type !== 'written' || !storedData.attemptId || !writtenGrading) return;
    const attemptId = storedData.attemptId;
    const functions = getFunctions(undefined, 'us-central1');
    const recordExposure = httpsCallable(functions, 'recordWrittenResultExposure');
    const recordKind = (kind: 'feedback' | 'model_answer') => {
      const key = `${attemptId}:${kind}`;
      if (recordedExposureRef.current.has(key)) return;
      recordedExposureRef.current.add(key);
      void recordExposure({
        attemptId,
        feedbackShown: kind === 'feedback',
        modelAnswerShown: kind === 'model_answer',
      }).catch(() => { recordedExposureRef.current.delete(key); });
    };
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting || document.visibilityState !== 'visible') continue;
        const kind = entry.target === writtenModelAnswerRef.current ? 'model_answer' : 'feedback';
        recordKind(kind);
      }
    }, { threshold: 0.25 });
    const recordVisibleOnReturn = () => {
      if (document.visibilityState !== 'visible') return;
      for (const [element, kind] of [
        [writtenModelAnswerRef.current, 'model_answer'],
        [writtenSummaryRef.current, 'feedback'],
      ] as const) {
        if (!element) continue;
        const rect = element.getBoundingClientRect();
        if (rect.top < window.innerHeight && rect.bottom > 0) recordKind(kind);
      }
    };
    if (writtenModelAnswerRef.current) observer.observe(writtenModelAnswerRef.current);
    if (writtenSummaryRef.current) observer.observe(writtenSummaryRef.current);
    document.addEventListener('visibilitychange', recordVisibleOnReturn);
    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', recordVisibleOnReturn);
    };
  }, [saving, error, storedData, writtenGrading, writtenModelAnswer]);

  const processResult = useCallback(async () => {
    if (!user) return;

    const stored = sessionStorage.getItem('drillResult');
    if (!stored) {
      router.push('/');
      return;
    }

    const parsed: StoredDrillData = JSON.parse(stored);

    // Discard stale non-written data that lacks the answers field.
    if (parsed.type === 'written') {
      if (!parsed.questionId || !parsed.answerImageDataUrl) {
        sessionStorage.removeItem('drillResult');
        router.push('/');
        return;
      }
    } else if (!Array.isArray(parsed.answers)) {
      sessionStorage.removeItem('drillResult');
      router.push('/');
      return;
    }

    setStoredData(parsed);
    setError(null);
    setSaving(true);

    // Prevent duplicate submission while preserving sessionStorage for reload handling.
    if (processedRef.current) return;
    processedRef.current = true;

    try {
      const functions = getFunctions(undefined, 'us-central1');
      const process = httpsCallable(functions, parsed.type === 'written' ? 'submitWrittenDrillResult' : 'processDrillResult');

      // Timeout: written grading can take longer because it calls Gemini.
      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('TIMEOUT')), parsed.type === 'written' ? 120000 : 15000)
      );

      const resultResponse = await Promise.race([
        parsed.type === 'written'
          ? process({
              attemptId: parsed.attemptId,
              unitId,
              questionId: parsed.questionId,
              time: parsed.time,
              answerImageDataUrl: parsed.answerImageDataUrl,
            })
          : process({
              attemptId: parsed.attemptId,
              unitId,
              unitTitle: parsed.unitTitle,
              mode: parsed.mode || 'standard',
              time: parsed.time,
              answers: parsed.answers,
            }),
        timeoutPromise
      ]) as any;

      const data = resultResponse.data as {
        success: boolean;
        isHighScore: boolean;
        isLevelUp: boolean;
        newLevel: number;
        oldLevel: number;
        score: number;
        xpDetails: XpDetails;
        correctQuestions: CorrectQuestion[];
        wrongQuestions: WrongQuestion[];
        xpGain?: number;
        grading?: WrittenGrading;
        remainingAttempts?: number;
        attemptOrdinal?: number | null;
        attemptLimit?: number | null;
        modelAnswer?: string;
        iconReward?: IconRewardResult | null;
        isReviewGrade?: boolean;
      };

      if (data.success) {
        setScore(data.score);
        setXpDetails(data.xpDetails || (data.xpGain !== undefined ? {
          base: data.xpGain,
          combo: 0,
          multiplier: data.score / 100,
          multiplierBonus: 0,
          finalXp: data.xpGain,
          isReviewGrade: Boolean(data.isReviewGrade),
        } : null));
        setCorrectQuestions(data.correctQuestions || []);
        setWrongQuestions(data.wrongQuestions || []);
        setWrittenGrading(data.grading || null);
        setWrittenModelAnswer(data.modelAnswer || '');
        setRemainingAttempts(data.remainingAttempts ?? null);
        setWrittenAttemptOrdinal(data.attemptOrdinal ?? null);
        setWrittenAttemptLimit(data.attemptLimit ?? null);
        setIconReward(data.iconReward || null);
        if (parsed.type === 'written') {
          sessionStorage.removeItem('drillResult');
        }

        if (data.isHighScore) {
          setIsHighScore(true);
          if (!data.isLevelUp) {
            fireConfetti({ particleCount: 150, spread: 70, origin: { y: 0.6 }, colors: ['#22c55e', '#3b82f6', '#eab308'] });
          }
        }

        if (data.isLevelUp) {
          const newIcons = getAvailableIcons(data.newLevel);
          const newlyUnlockedIcon = newIcons[newIcons.length - 1] || '🎓';
          setLevelUpData({
            oldLevel: data.oldLevel,
            newLevel: data.newLevel,
            icon: newlyUnlockedIcon,
            title: getTitleForLevel(data.newLevel)
          });
          fireConfetti({ particleCount: 200, spread: 100, origin: { y: 0.5 }, colors: ['#ffd700', '#ff0000', '#00ff00', '#0000ff'] });
        }
      } else {
        setError('データの保存に失敗しました。');
      }

    } catch (err: any) {
      console.error('Failed to process drill result:', err);
      processedRef.current = false; // Allow retry.
      if (err.message === 'TIMEOUT') {
        setError('通信がタイムアウトしました。通信環境を確認して、再試行してください。');
      } else {
        setError('サーバーとの通信中にエラーが発生しました。');
      }
    } finally {
      setSaving(false);
    }
  }, [user, unitId, router, fireConfetti]);

  useEffect(() => {
    processResult();
  }, [processResult]);

  const handleSubmitWrittenFeedback = async () => {
    if (!storedData || !writtenGrading || !storedData.attemptId || !storedData.questionId || writtenFeedbackSubmitting || writtenFeedbackSent) return;

    setWrittenFeedbackSubmitting(true);
    setWrittenFeedbackStatus('');
    try {
      const functions = getFunctions(undefined, 'us-central1');
      const submit = httpsCallable(functions, 'submitWrittenGradingFeedback');
      await submit({
        unitId,
        unitTitle: storedData.unitTitle,
        questionId: storedData.questionId,
        questionText: storedData.questionText || '',
        attemptId: storedData.attemptId,
        score,
        rating: writtenFeedback.rating,
        strictness: writtenFeedback.strictness,
        usefulness: writtenFeedback.usefulness,
        clarity: writtenFeedback.clarity,
        message: writtenFeedback.message,
        rubricScores: writtenGrading.rubricScores.map(item => ({
          label: item.label,
          score: item.score,
          maxScore: item.maxScore,
        })),
      });
      setWrittenFeedbackSent(true);
      setWrittenFeedbackStatus('送信しました。採点基準の改善に活用します。');
    } catch (err) {
      console.error('Failed to submit written grading feedback:', err);
      setWrittenFeedbackStatus('送信に失敗しました。時間をおいてもう一度お試しください。');
    } finally {
      setWrittenFeedbackSubmitting(false);
    }
  };

  if (saving || !storedData) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center bg-gray-50 p-6">
        <div className="animate-spin h-10 w-10 border-4 border-primary border-t-transparent rounded-full mb-4"></div>
        <p className="text-gray-500 font-medium animate-pulse">
          演習結果を保存しています...
        </p>
      </div>
    );
  }

  const unreadableWrittenFeedback = writtenGrading ? hasUnreadableWrittenFeedback(writtenGrading) : false;

  if (error) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50 p-4">
        <Card className="max-w-md w-full border-0 shadow-2xl">
          <CardHeader className="text-center pb-2">
            <div className="flex justify-center mb-4">
              <div className="bg-red-100 p-4 rounded-full">
                <AlertCircle className="w-12 h-12 text-red-600" />
              </div>
            </div>
            <CardTitle className="text-2xl font-black text-gray-900">保存エラー</CardTitle>
            <CardDescription className="text-base mt-2">
              {error}
            </CardDescription>
          </CardHeader>
          <CardFooter className="flex flex-col gap-3 pt-6 pb-8 px-8">
            <Button 
              size="lg"
              className="w-full bg-primary hover:bg-primary/90 font-bold"
              onClick={() => {
                setError(null);
                setSaving(true);
                processedRef.current = false;
                processResult();
              }}
            >
              <RefreshCw className="w-5 h-5 mr-2" /> 再試行する
            </Button>
            <Button 
              variant="outline" 
              size="lg"
              className="w-full font-bold"
              onClick={() => router.push('/')}
            >
              ダッシュボードに戻る
            </Button>
          </CardFooter>
        </Card>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#F8FAEB] flex flex-col p-4 md:py-12 md:px-8">
      <div className="max-w-4xl mx-auto w-full space-y-8">

        <div className="flex items-center justify-between">
          <Button variant="ghost" onClick={() => router.push('/')} className="hover:bg-white/50 text-muted-foreground hover:text-primary transition-colors">
            <ArrowLeft className="w-5 h-5 mr-2" /> ダッシュボードに戻る
          </Button>
        </div>

        {/* Score Header */}
        <Card className={`overflow-hidden border-0 shadow-2xl relative ${isHighScore ? 'bg-gradient-to-br from-yellow-50 to-orange-50 dark:from-card dark:to-card' : 'bg-white'}`}>
          <div className="absolute top-0 left-0 w-full h-2 bg-primary"></div>
          <CardContent className="p-10 text-center flex flex-col items-center">
            {isHighScore && (
              <div className="mb-6 inline-flex items-center gap-2 bg-yellow-400 text-yellow-900 px-6 py-2 rounded-full text-sm font-extrabold shadow-lg animate-bounce uppercase tracking-wider">
                <Trophy className="w-5 h-5" /> New Record!
              </div>
            )}
            <h2 className="text-xl font-bold text-gray-500 mb-6 uppercase tracking-widest">
              {storedData.unitTitle} Result
            </h2>
            <div className="text-7xl font-black text-primary my-4 flex items-baseline justify-center gap-3">
              {score}
              <span className="text-3xl text-primary/40 dark:text-primary/70 font-medium">/ 100</span>
            </div>

            <div className="flex flex-col sm:flex-row items-center justify-center gap-4 mt-2 mb-6">
              <p className="text-lg font-mono text-gray-600 bg-black/5 px-6 py-2 rounded-full">
                Time: {Math.floor(storedData.time / 60)}m {storedData.time % 60}s
              </p>
              {xpDetails && xpDetails.isReviewGrade ? (
                <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2 text-xs font-bold text-amber-900">
                  前学年の復習モードのため、経験値・現在の学年のランキング得点には加算されません。
                </div>
              ) : xpDetails && xpDetails.finalXp > 0 && (
                <div className="text-left bg-blue-50/80 border border-blue-100/50 px-5 py-2.5 rounded-2xl shadow-sm">
                  <p className="font-extrabold text-blue-700 text-lg flex items-center mb-0.5">
                    <ArrowUpCircle className="w-5 h-5 mr-1.5" strokeWidth={2.5} /> +{xpDetails.finalXp} XP 獲得
                  </p>
                  <p className="text-[11px] text-blue-600/80 font-mono tracking-tighter">
                    基礎:{xpDetails.base} コンボ:{xpDetails.combo} 正答率ボーナス:x{xpDetails.multiplier}
                  </p>
                </div>
              )}
            </div>
          </CardContent>
        </Card>

        {iconReward?.newlyUnlocked && (
          <Card className="overflow-hidden border-2 border-amber-300 bg-gradient-to-br from-amber-50 via-white to-cyan-50 shadow-xl">
            <CardContent className="flex flex-col items-center gap-4 p-7 text-center sm:flex-row sm:text-left">
              <div className="h-28 w-28 shrink-0 rounded-3xl bg-white p-2 shadow-lg ring-4 ring-amber-200">
                <UserAvatarIcon icon={iconReward.imageUrl} className="h-full w-full" />
              </div>
              <div>
                <p className="text-sm font-black uppercase tracking-widest text-amber-600">限定アイコン獲得</p>
                <h3 className="mt-1 text-2xl font-black text-slate-900">{iconReward.name}</h3>
                <p className="mt-2 text-sm font-medium text-slate-600">
                  解放条件の達成おめでとうございます。ダッシュボードのアバター設定から選べます。
                </p>
              </div>
            </CardContent>
          </Card>
        )}

        {storedData.type === 'written' && writtenGrading && (
          <Card className="shadow-xl border-0 bg-white overflow-hidden">
            <div className="h-1.5 w-full bg-primary"></div>
            <CardHeader className="px-8 pt-8">
              <CardTitle className="text-2xl font-bold text-gray-900">記述式フィードバック</CardTitle>
              <CardDescription>
                {xpDetails?.isReviewGrade
                  ? '前学年の復習モードのため、経験値・現在の学年のランキング得点には加算されません。'
                  : 'このスコアは総合ランキング用の合計スコアには含まれません。XPのみ得点に応じて反映されます。'}
                {writtenAttemptOrdinal !== null && (
                  <span className="ml-2 font-bold text-primary">
                    第{writtenAttemptOrdinal}回{writtenAttemptLimit !== null ? ` / 全${writtenAttemptLimit}回` : ''}
                  </span>
                )}
                {remainingAttempts !== null && <span className="ml-2 font-bold text-primary">残り提出回数: {remainingAttempts}</span>}
              </CardDescription>
              <div className="mt-5 rounded-2xl border border-blue-200 bg-blue-50 p-5 shadow-sm">
                <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
                  <div>
                    <p className="flex items-center gap-2 text-base font-black text-blue-950">
                      <MessageSquare className="h-5 w-5 text-blue-700" />
                      採点の感想を送ってください
                    </p>
                    <p className="mt-1 text-sm font-medium leading-relaxed text-blue-800">
                      記述式イベントは、みんなの声をもとに採点基準を調整していきます。点が甘い・厳しい・説明が分かりにくいなど、気づいたことがあれば気軽に送ってください。
                    </p>
                  </div>
                  <Button
                    type="button"
                    size="lg"
                    onClick={openWrittenFeedbackForm}
                    disabled={writtenFeedbackSent}
                    className="shrink-0 bg-blue-700 px-6 font-black hover:bg-blue-800"
                  >
                    <Send className="mr-2 h-5 w-5" />
                    {writtenFeedbackSent ? '送信済み' : '採点フィードバックを送る'}
                  </Button>
                </div>
              </div>
            </CardHeader>
            <CardContent className="px-8 pb-8 space-y-6">
              {storedData.questionText && (
                <div className="rounded-2xl border border-primary/20 bg-primary/5 p-5">
                  <div className="mb-3 flex items-center gap-2 text-sm font-black text-primary">
                    <BookOpen className="h-4 w-4" />
                    問題文
                  </div>
                  <div className="text-gray-900 leading-relaxed">
                    <MathDisplay math={storedData.questionText} />
                  </div>
                </div>
              )}

              {storedData.answerImageDataUrl && (
                <div className="rounded-xl border bg-white p-4">
                  <p className="text-xs font-bold text-muted-foreground mb-3">提出した解答画像</p>
                  <img
                    src={storedData.answerImageDataUrl}
                    alt="提出した記述式解答"
                    className="max-h-[520px] w-full object-contain rounded-lg border bg-white"
                  />
                </div>
              )}

              {writtenGrading.detectedAnswer && (
                <div className="rounded-xl border bg-gray-50 p-4">
                  <p className="text-xs font-bold text-muted-foreground mb-2">読み取った答え</p>
                  <MathDisplay math={writtenGrading.detectedAnswer} />
                </div>
              )}

              {writtenGrading.transcription && (
                <div className="rounded-xl border bg-gray-50 p-4">
                  <p className="text-xs font-bold text-muted-foreground mb-2">AIが読み取った答案</p>
                  <div className="text-sm text-gray-800 leading-relaxed whitespace-pre-wrap">
                    <MathRichText className="text-sm">{writtenGrading.transcription}</MathRichText>
                  </div>
                </div>
              )}

              {writtenModelAnswer && (
                <div ref={writtenModelAnswerRef} className="rounded-xl border border-emerald-100 bg-emerald-50/70 p-5">
                  <p className="text-sm font-bold text-emerald-800 mb-3">模範解答</p>
                  <div className="text-gray-900 leading-relaxed">
                    <MathRichText showSymbolGuide>{writtenModelAnswer}</MathRichText>
                  </div>
                </div>
              )}

              <div className="grid gap-3 sm:grid-cols-2">
                {writtenGrading.rubricScores.map((item, index) => (
                  <div key={`${item.label}-${index}`} className="rounded-xl border border-gray-100 bg-gray-50/70 p-4">
                    <div className="flex items-center justify-between gap-3 mb-2">
                      <p className="font-bold text-gray-900">{item.label}</p>
                      <p className="font-mono text-primary font-black">{item.score}/{item.maxScore}</p>
                    </div>
                    <div className="text-sm text-gray-600 leading-relaxed">
                      <MathRichText className="text-sm" showSymbolGuide>{unreadableWrittenFeedback ? unreadableRubricComment : item.comment}</MathRichText>
                    </div>
                  </div>
                ))}
              </div>

              <div ref={writtenSummaryRef} className="rounded-xl border border-primary/10 bg-primary/5 p-5">
                <p className="text-sm font-bold text-primary mb-2">総評</p>
                <div className="text-gray-800 leading-relaxed whitespace-pre-wrap">
                  <MathRichText showSymbolGuide>{unreadableWrittenFeedback ? unreadableOverallFeedback : writtenGrading.feedback}</MathRichText>
                </div>
              </div>

              {!unreadableWrittenFeedback && writtenGrading.improvementPoints.length > 0 && (
                <div className="rounded-xl border border-amber-100 bg-amber-50/70 p-5">
                  <p className="text-sm font-bold text-amber-800 mb-3">改善ポイント</p>
                  <ul className="space-y-2">
                    {writtenGrading.improvementPoints.map((point, index) => (
                      <li key={index} className="flex items-start gap-1 text-sm leading-relaxed text-amber-900">
                        <span className="shrink-0">・</span>
                        <MathRichText className="text-sm" showSymbolGuide>{point}</MathRichText>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <div ref={writtenFeedbackRef} className="scroll-mt-24 rounded-xl border border-blue-100 bg-blue-50/60 p-5">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <p className="flex items-center gap-2 text-sm font-bold text-blue-900">
                      <MessageSquare className="h-4 w-4" />
                      この採点へのフィードバック
                    </p>
                    <p className="mt-1 text-xs text-blue-700/80">
                      送信内容は記述式イベントの採点基準改善用に、通常のアプリ全体フィードバックとは別に保存されます。
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant={writtenFeedbackOpen ? 'default' : 'outline'}
                    size="sm"
                    onClick={() => {
                      if (writtenFeedbackOpen) {
                        setWrittenFeedbackOpen(false);
                      } else {
                        openWrittenFeedbackForm();
                      }
                    }}
                    disabled={writtenFeedbackSent}
                  >
                    {writtenFeedbackSent ? '送信済み' : writtenFeedbackOpen ? '閉じる' : '送る'}
                  </Button>
                </div>

                {writtenFeedbackOpen && !writtenFeedbackSent && (
                  <div className="mt-5 space-y-5">
                    <div className="grid gap-4 sm:grid-cols-2">
                      {([
                        ['rating', '総合評価'],
                        ['strictness', '採点の厳しさ'],
                        ['usefulness', '改善点の参考度'],
                        ['clarity', '説明のわかりやすさ'],
                      ] as const).map(([key, label]) => (
                        <div key={key} className="space-y-2">
                          <p className="text-xs font-bold text-blue-900">{label}</p>
                          <div className="flex flex-wrap gap-2">
                            {WRITTEN_FEEDBACK_OPTIONS[key].map(option => (
                              <button
                                key={option.value}
                                type="button"
                                onClick={() => setWrittenFeedback(prev => ({ ...prev, [key]: option.value }))}
                                className={`rounded-full border px-3 py-1.5 text-xs font-bold transition-colors ${
                                  writtenFeedback[key] === option.value
                                    ? 'border-blue-600 bg-blue-600 text-white shadow-sm'
                                    : 'border-blue-100 bg-white text-blue-800 hover:bg-blue-50'
                                }`}
                              >
                                {option.label}
                              </button>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                    <div className="space-y-2">
                      <label className="text-xs font-bold text-blue-900" htmlFor="written-feedback-message">
                        コメント（任意）
                      </label>
                      <textarea
                        id="written-feedback-message"
                        value={writtenFeedback.message}
                        onChange={(event) => setWrittenFeedback(prev => ({ ...prev, message: event.target.value.slice(0, 1000) }))}
                        placeholder="例: 答えが違うのに点が高い / 変数定義の減点がもっと必要 / 改善点がわかりやすかった など"
                        className="min-h-24 w-full resize-none rounded-xl border border-blue-100 bg-white p-3 text-sm outline-none ring-blue-200 transition focus:ring-2"
                      />
                      <div className="flex items-center justify-between gap-3">
                        <p className="text-[10px] text-blue-700/70">{writtenFeedback.message.length}/1000</p>
                        <Button
                          type="button"
                          onClick={handleSubmitWrittenFeedback}
                          disabled={writtenFeedbackSubmitting}
                          className="font-bold"
                        >
                          <Send className="mr-2 h-4 w-4" />
                          {writtenFeedbackSubmitting ? '送信中...' : 'フィードバックを送信'}
                        </Button>
                      </div>
                    </div>
                  </div>
                )}
                {writtenFeedbackStatus && (
                  <p className={`mt-3 text-xs font-bold ${writtenFeedbackSent ? 'text-blue-800' : 'text-red-600'}`}>
                    {writtenFeedbackStatus}
                  </p>
                )}
              </div>
            </CardContent>
          </Card>
        )}

        {/* On-device AI advisor */}
        {storedData.type !== 'written' && (
          <OnDeviceAiAdvisor
            unitTitle={storedData.unitTitle}
            score={score}
            totalQuestions={storedData.totalQuestions}
            correctQuestions={correctQuestions.map((question) => ({
              id: question.id,
              questionText: question.question_text,
            }))}
            wrongQuestions={wrongQuestions.map((question) => ({
              id: question.id,
              questionText: question.question_text,
              selectedAnswer: question.answerType === 'unknown' ? 'わからない' : question.selectedOptionText,
              correctAnswer: question.correctOptionText,
              explanation: question.explanation,
            }))}
          />
        )}

        {/* Question Review */}
        {storedData.type !== 'written' && (
        <div className="space-y-6 pt-8">
          <h3 className="text-2xl font-extrabold text-gray-900 mb-6 flex items-center">
            <span className="bg-gray-200 w-8 h-8 rounded-full inline-flex items-center justify-center mr-3 text-sm">✓</span>
            問題の振り返り
          </h3>

          <div className="grid gap-6">
            {wrongQuestions.length > 0 && (
              <div className="space-y-4">
                <h4 className="font-bold text-destructive flex items-center text-lg bg-red-50 p-3 rounded-lg border border-red-100">
                  <XCircle className="w-6 h-6 mr-2" />
                  間違えた問題<span className="text-sm font-normal text-destructive/70 ml-2">({wrongQuestions.length}問)</span>
                </h4>
                {wrongQuestions.map((q, i) => (
                  <Card key={`wrong-${i}`} className="border-0 shadow-md overflow-hidden bg-white">
                    <div className="h-1 w-full bg-destructive"></div>
                    <CardHeader className="px-6 py-5 bg-gray-50/50 border-b">
                      <CardTitle className="text-base font-normal leading-relaxed text-gray-900">
                        <MathDisplay math={q.question_text} />
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="bg-red-50/30 px-6 py-5">
                      <div className="mb-6 space-y-3">
                        <div className="flex items-start bg-white p-3 rounded-lg border border-red-100 shadow-sm">
                          <span className="inline-block px-2 py-1 text-xs font-bold rounded bg-red-100 text-red-700 mr-3 mt-0.5 whitespace-nowrap">あなたの回答</span>
                          <div className="text-gray-700 overflow-x-auto">
                            <MathDisplay math={q.answerType === 'unknown' ? 'わからない' : q.selectedOptionText} />
                          </div>
                        </div>
                        <div className="flex items-start bg-white p-3 rounded-lg border border-green-100 shadow-sm">
                          <span className="inline-block px-2 py-1 text-xs font-bold rounded bg-green-100 text-green-700 mr-3 mt-0.5 whitespace-nowrap">正しい答え</span>
                          <div className="font-bold text-gray-900 overflow-x-auto">
                            <MathDisplay math={q.correctOptionText} />
                          </div>
                        </div>
                      </div>
                      <p className="font-bold text-destructive mb-2 flex items-center text-sm">
                        <span className="bg-destructive/10 px-2 py-0.5 rounded text-destructive mr-2">解説</span>
                      </p>
                      <div className="text-gray-800 leading-relaxed">
                        <MathRichText showSymbolGuide>{q.explanation || '解説がありません。'}</MathRichText>
                      </div>
                      <ScratchPaperReview pages={scratchPagesByQuestion[q.id] ?? []} />
                    </CardContent>
                  </Card>
                ))}
              </div>
            )}

            {correctQuestions.length > 0 && (
              <div className="mt-8 space-y-4" data-testid="correct-question-review">
                <h4 className="font-bold text-green-700 flex items-center text-lg bg-green-50 p-3 rounded-lg border border-green-100">
                  <CheckCircle2 className="w-6 h-6 mr-2" />
                  正解した問題<span className="text-sm font-normal text-green-700/70 ml-2">({correctQuestions.length}問)</span>
                </h4>
                {correctQuestions.map((q, i) => (
                  <Card key={`correct-${i}`} className="border-0 shadow-sm overflow-hidden bg-white opacity-90 transition-opacity hover:opacity-100">
                    <div className="h-1 w-full bg-green-400"></div>
                    <CardHeader className="border-b bg-gray-50/50 px-6 py-5">
                      <CardTitle className="text-base font-normal leading-relaxed text-gray-700">
                        <MathDisplay math={q.question_text} />
                      </CardTitle>
                    </CardHeader>
                    <CardContent className="space-y-4 bg-green-50/30 px-6 py-5">
                      <div className="flex items-start rounded-lg border border-green-100 bg-white p-3 shadow-sm">
                        <span className="mr-3 mt-0.5 inline-block whitespace-nowrap rounded bg-green-100 px-2 py-1 text-xs font-bold text-green-700">正しい答え</span>
                        <div className="overflow-x-auto font-bold text-gray-900">
                          <MathDisplay math={q.correctOptionText} />
                        </div>
                      </div>
                      <div>
                        <p className="mb-2 flex items-center text-sm font-bold text-green-800">
                          <span className="mr-2 rounded bg-green-100 px-2 py-0.5 text-green-800">解説</span>
                        </p>
                        <div className="leading-relaxed text-gray-800">
                          <MathRichText showSymbolGuide>{q.explanation || '解説がありません。'}</MathRichText>
                        </div>
                      </div>
                      <ScratchPaperReview pages={scratchPagesByQuestion[q.id] ?? []} />
                    </CardContent>
                  </Card>
                ))}
              </div>
            )}
          </div>
        </div>
        )}

        {/* Level Up Modal */}
        {levelUpData && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 w-full h-full backdrop-blur-sm animate-in fade-in">
            <div className="bg-white rounded-2xl w-full max-w-sm overflow-hidden shadow-2xl scale-in-center">
              <div className="bg-gradient-to-r from-amber-400 to-orange-500 p-6 text-center text-white relative">
                <div className="absolute top-0 left-0 w-full h-full bg-white/20 animate-pulse mix-blend-overlay"></div>
                <h3 className="text-3xl font-black tracking-widest uppercase mb-1 drop-shadow-md">LEVEL UP!</h3>
                <p className="text-orange-100 font-medium tracking-wide">レベルが上がりました</p>
              </div>
              <div className="p-8 text-center bg-[#F8FAEB]">
                <div className="flex justify-center items-center gap-6 mb-8">
                  <div className="text-5xl font-bold text-gray-400">{levelUpData.oldLevel}</div>
                  <div className="text-muted-foreground w-8 h-8 flex items-center justify-center animate-pulse">▶</div>
                  <div className="text-7xl font-black text-amber-500 drop-shadow-sm">{levelUpData.newLevel}</div>
                </div>

                <div className="bg-white p-5 rounded-2xl shadow-sm border border-amber-100">
                  <p className="text-xs text-muted-foreground font-black mb-3 uppercase tracking-wider">New Avatar Unlocked</p>
                  <div className="text-7xl mb-4 filter drop-shadow hover:scale-110 transition-transform">{levelUpData.icon}</div>
                  <p className="text-sm font-medium text-gray-800 leading-relaxed mb-1">
                    新たに<span className="font-bold text-xl mx-1">{levelUpData.icon}</span>のアイコンが使えるようになりました。
                  </p>
                  <p className="text-xs text-muted-foreground mt-2 bg-gray-50 p-2 rounded">ダッシュボードでアイコンを変更できます</p>
                </div>

                <Button
                  onClick={() => setLevelUpData(null)}
                  className="w-full mt-6 bg-amber-500 hover:bg-amber-600 font-bold text-lg h-12 shadow-md transition-transform hover:-translate-y-0.5"
                >
                  確認
                </Button>
              </div>
            </div>
          </div>
        )}

      </div>
    </div>
  );
}
