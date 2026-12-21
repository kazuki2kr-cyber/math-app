'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import Image from 'next/image';
import { collection, doc, getDoc, getDocs, limit, query } from 'firebase/firestore';
import { limitToLast, onValue, orderByChild, query as realtimeQuery, ref, startAt } from 'firebase/database';
import {
  BATTLE_RANKS,
  BATTLE_XP_PER_RANK,
  getBattleRank,
  getNextBattleRank,
  kanjiBattleCall,
  kanjiBattleError,
  KanjiRoomListing,
} from '@/lib/kanjiBattle';
import { useBattleClock } from '@/hooks/useBattleClock';
import { ArrowLeft, ArrowRight, ChevronRight, Medal, RotateCcw, ScrollText, Sparkles, Swords, Trophy, Users } from 'lucide-react';
import { useAuth } from '@/contexts/AuthContext';
import { db, getRealtimeDb } from '@/lib/firebase';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { getKanjiSeasonArchiveDocId, getKanjiSeasonBadges, KANJI_SEASONS, KanjiSeasonArchive } from '@/lib/kanjiSeasons';
import {
  formatGradeLabel,
  JUNIOR_HIGH_GRADES,
  kanjiBattleLeaderboardDocId,
  normalizeUnitGrade,
  TEACHER_PREVIEW_GRADE_STORAGE_KEY,
} from '@/lib/academicGrade';
import styles from './battle-home.module.css';


interface BattleUnit {
  id: string;
  title: string;
  category?: string;
  subject?: string;
  baseSubject?: string;
  grade?: number;
  totalQuestions?: number;
  questions?: unknown[];
}

interface BattleProfile {
  wins: number;
  xp: number;
}

interface BattleRankingEntry {
  uid: string;
  name?: string;
  icon?: string;
  xp?: number;
  wins?: number;
  totalBattles?: number;
  badges?: unknown[];
}

export default function KanjiBattlePage() {
  const { user, studentGrade, isTeacher } = useAuth();
  const [teacherPreviewGrade, setTeacherPreviewGrade] = useState<number>(1);
  const effectiveGrade = isTeacher ? teacherPreviewGrade : normalizeUnitGrade(studentGrade ?? 1, 1);
  const router = useRouter();
  const [battleProfile, setBattleProfile] = useState<BattleProfile>({ wins: 0, xp: 0 });
  const [userData, setUserData] = useState<Record<string, unknown> | null>(null);
  const [seasonArchives, setSeasonArchives] = useState<KanjiSeasonArchive[]>([]);
  const [selectedArchiveId, setSelectedArchiveId] = useState<string>('');
  const [battleRanking, setBattleRanking] = useState<BattleRankingEntry[]>([]);
  const [rankingLoading, setRankingLoading] = useState(false);
  const [showRanking, setShowRanking] = useState(false);
  const [units, setUnits] = useState<BattleUnit[]>([]);
  const [allUnitQuestionsAvailable, setAllUnitQuestionsAvailable] = useState(false);
  const [allUnitQuestionsLoading, setAllUnitQuestionsLoading] = useState(true);
  const [selectedSubject, setSelectedSubject] = useState<string>('all');
  const [selectedCategory, setSelectedCategory] = useState<string>('all');
  const [loading, setLoading] = useState(true);
  const [creatingUnitId, setCreatingUnitId] = useState<string | null>(null);
  const [joiningRoom, setJoiningRoom] = useState(false);
  const [mode, setMode] = useState<'create' | 'join' | null>(null);
  const [listings, setListings] = useState<KanjiRoomListing[]>([]);
  const [listingLimit, setListingLimit] = useState(30);
  const [listingLoading, setListingLoading] = useState(false);
  const [listingRefresh, setListingRefresh] = useState(0);
  const modeContentRef = useRef<HTMLDivElement>(null);
  const createRequestRef = useRef<{ unitId: string; requestId: string } | null>(null);
  const { nowMs, synchronized } = useBattleClock();

  useEffect(() => {
    if (!isTeacher || typeof window === 'undefined') return;
    const saved = Number(sessionStorage.getItem(TEACHER_PREVIEW_GRADE_STORAGE_KEY));
    if (Number.isInteger(saved) && saved >= 1 && saved <= 6) {
      setTeacherPreviewGrade(saved);
    }
  }, [isTeacher]);

  const handleTeacherPreviewGradeChange = (nextGrade: number) => {
    setTeacherPreviewGrade(nextGrade);
    setShowRanking(false);
    setBattleRanking([]);
    createRequestRef.current = null;
    if (typeof window !== 'undefined') {
      sessionStorage.setItem(TEACHER_PREVIEW_GRADE_STORAGE_KEY, String(nextGrade));
    }
  };

  useEffect(() => {
    if (!mode) return;
    modeContentRef.current?.focus({ preventScroll: true });
    modeContentRef.current?.scrollIntoView({ block: 'start', behavior: 'instant' });
  }, [mode]);

  useEffect(() => {
    if (mode !== 'join' || !user) return;
    setListingLoading(true);
    return onValue(realtimeQuery(ref(getRealtimeDb(), 'kanjiBattleRoomListings'),
      orderByChild('listedAt'), startAt(1), limitToLast(listingLimit)), snapshot => {
      const rows: KanjiRoomListing[] = [];
      snapshot.forEach(child => { rows.push({ roomId: child.key!, ...child.val() }); });
      setListings(rows.reverse());
      setListingLoading(false);
    }, err => { setError(kanjiBattleError(err)); setListingLoading(false); });
  }, [mode, user, listingLimit, listingRefresh]);
  const [error, setError] = useState<string | null>(null);
  const isCreatingRoomRef = useRef(false);
  const isJoiningRoomRef = useRef(false);

  useEffect(() => {
    async function fetchBattleUnits() {
      setLoading(true);
      setError(null);
      try {
        const unitsSnap = await getDocs(collection(db, 'units'));
        const battleUnits = unitsSnap.docs
          .map(docSnap => ({ id: docSnap.id, ...docSnap.data() } as BattleUnit))
          .filter(unit => (
            (unit.subject === 'kanji' || unit.subject === '漢字' || unit.baseSubject === 'kanji' || unit.baseSubject === '漢字')
            && normalizeUnitGrade(unit.grade, 1) === effectiveGrade
          ))
          .sort((a, b) => {
            const subjectCompare = (a.baseSubject || a.subject || '').localeCompare(b.baseSubject || b.subject || '', 'ja');
            if (subjectCompare !== 0) return subjectCompare;
            const categoryCompare = (a.category || '').localeCompare(b.category || '', 'ja', { numeric: true });
            if (categoryCompare !== 0) return categoryCompare;
            return a.title.localeCompare(b.title, 'ja', { numeric: true });
          });
        setUnits(battleUnits);
        let questionCount = 0;
        for (const unit of battleUnits) {
          const knownCount =
            typeof unit.totalQuestions === 'number' && unit.totalQuestions > 0
              ? unit.totalQuestions
              : Array.isArray(unit.questions)
                ? unit.questions.length
                : 0;
          if (knownCount > 0) {
            questionCount += knownCount;
          } else {
            const questions = await getDocs(query(collection(db, 'units', unit.id, 'questions'), limit(10 - questionCount)));
            questionCount += questions.size;
          }
          if (questionCount >= 10) break;
        }
        setAllUnitQuestionsAvailable(questionCount >= 10);
      } catch (err) {
        console.error('Failed to load kanji battle units:', err);
        setError('漢字の単元を読み込めませんでした。');
        setAllUnitQuestionsAvailable(false);
      } finally {
        setLoading(false);
        setAllUnitQuestionsLoading(false);
      }
    }

    fetchBattleUnits();
  }, [effectiveGrade]);

  useEffect(() => {
    if (!user) return;

    async function fetchBattleProfile() {
      try {
        const userSnap = await getDoc(doc(db, 'users', user!.uid));
        const data = userSnap.exists() ? userSnap.data() : {};
        setUserData(data);
        const stats = data.kanjiBattleStats || {};
        const wins = Number(stats.wins || stats.totalWins || data.kanjiBattleWins || 0);
        const xp = Number(stats.xp || data.kanjiBattleXp || wins * 100 || 0);
        setBattleProfile({ wins: Math.max(0, wins), xp: Math.max(0, xp) });
      } catch (err) {
        console.error('Failed to load kanji battle profile:', err);
        setBattleProfile({ wins: 0, xp: 0 });
      }
    }

    fetchBattleProfile();
  }, [user]);

  useEffect(() => {
    async function fetchSeasonArchive() {
      try {
        const snapshots = await Promise.all(KANJI_SEASONS.map((season) => getDoc(doc(db, 'leaderboards', getKanjiSeasonArchiveDocId(season, effectiveGrade)))));
        const archives = snapshots
          .map((snapshot, index) => snapshot.exists() ? {
            ...snapshot.data(),
            seasonId: snapshot.data().seasonId || KANJI_SEASONS[index].id,
            seasonNumber: snapshot.data().seasonNumber || KANJI_SEASONS[index].number,
          } as KanjiSeasonArchive : null)
          .filter((archive): archive is KanjiSeasonArchive => archive !== null && archive.topBattleRankings?.length > 0)
          .sort((a, b) => b.seasonNumber - a.seasonNumber);
        setSeasonArchives(archives);
        setSelectedArchiveId((current) => archives.some((archive) => archive.seasonId === current) ? current : archives[0]?.seasonId || '');
      } catch (err) {
        console.error('Failed to load kanji battle season archive:', err);
      }
    }
    fetchSeasonArchive();
  }, [effectiveGrade]);

  const selectedArchive = seasonArchives.find((archive) => archive.seasonId === selectedArchiveId) || seasonArchives[0];

  const subjects = useMemo(() => {
    return Array.from(new Set(units.map(unit => unit.baseSubject || unit.subject || '漢字'))).sort();
  }, [units]);

  const categories = useMemo(() => {
    return Array.from(new Set(
      units
        .filter(unit => selectedSubject === 'all' || (unit.baseSubject || unit.subject || '漢字') === selectedSubject)
        .map(unit => unit.category || '漢字対戦')
    )).sort((a, b) => a.localeCompare(b, 'ja', { numeric: true }));
  }, [selectedSubject, units]);

  const filteredUnits = units.filter(unit => {
    const unitSubject = unit.baseSubject || unit.subject || '漢字';
    const unitCategory = unit.category || '漢字対戦';
    return (selectedSubject === 'all' || unitSubject === selectedSubject)
      && (selectedCategory === 'all' || unitCategory === selectedCategory);
  });

  const currentRank = getBattleRank(battleProfile.xp);
  const nextRank = getNextBattleRank(battleProfile.xp);
  const currentRankIndex = BATTLE_RANKS.findIndex(rank => rank.title === currentRank.title);
  const nextRankXp = nextRank?.minXp ?? currentRank.minXp + BATTLE_XP_PER_RANK;
  const rankSpanXp = Math.max(1, nextRankXp - currentRank.minXp);
  const xpInRank = Math.max(0, battleProfile.xp - currentRank.minXp);
  const xpToNextRank = nextRank ? Math.max(0, nextRank.minXp - battleProfile.xp) : 0;
  const rankProgressPercent = nextRank ? Math.min(100, Math.max(0, (xpInRank / rankSpanXp) * 100)) : 100;

  const createRoom = async (unit: BattleUnit) => {
    if (!user || isCreatingRoomRef.current) return;
    if (unit.id === 'kanji-all-random' && !allUnitQuestionsAvailable) {
      setError('出題できる漢字問題が10問未満のため、ルームを作成できません。');
      return;
    }
    isCreatingRoomRef.current = true;
    setCreatingUnitId(unit.id);
    setError(null);
    if (createRequestRef.current?.unitId !== unit.id) {
      createRequestRef.current = { unitId: unit.id, requestId: crypto.randomUUID() };
    }
    try {
      const result = await kanjiBattleCall<{ roomId: string }>('createKanjiBattleRoom', {
        ...createRequestRef.current,
        grade: effectiveGrade,
      });
      sessionStorage.setItem('kanji-battle-current-room', result.roomId);
      router.push('/yamato/battle/room/' + result.roomId);
    } catch (err) { setError(kanjiBattleError(err)); }
    finally { isCreatingRoomRef.current = false; setCreatingUnitId(null); }
  };

  const joinRoom = async (roomId: string) => {
    if (!user || isJoiningRoomRef.current) return;
    isJoiningRoomRef.current = true;
    setJoiningRoom(true);
    setError(null);
    try {
      await kanjiBattleCall('joinKanjiBattleRoom', { roomId });
      sessionStorage.setItem('kanji-battle-current-room', roomId);
      router.push('/yamato/battle/room/' + roomId);
    } catch (err) { setError(kanjiBattleError(err)); setListingRefresh(v => v + 1); }
    finally { isJoiningRoomRef.current = false; setJoiningRoom(false); }
  };

  const loadBattleRanking = async () => {
    setRankingLoading(true);
    try {
      const lbDoc = await getDoc(doc(db, 'leaderboards', kanjiBattleLeaderboardDocId(effectiveGrade)));
      if (lbDoc.exists() && Array.isArray(lbDoc.data().rankings)) {
        setBattleRanking(lbDoc.data().rankings.slice(0, 10));
      } else {
        setBattleRanking([]);
      }
      setShowRanking(true);
    } catch (err) {
      console.error('Failed to load kanji battle ranking:', err);
      setBattleRanking([]);
      setShowRanking(true);
    } finally {
      setRankingLoading(false);
    }
  };

  const myRankInfo = useMemo(() => {
    if (!user || battleRanking.length === 0) return null;
    const index = battleRanking.findIndex(entry => entry.uid === user.uid);
    if (index === -1) return { rank: 11, data: { xp: battleProfile.xp, wins: battleProfile.wins } };
    return { rank: index + 1, data: battleRanking[index] };
  }, [battleProfile, battleRanking, user]);

  const battleRankingPanel = !showRanking ? (
    <Card className="overflow-hidden border border-[#3a5260] border-t-4 border-t-[#efc97c] bg-[#172d3b] shadow-sm">
      <CardContent className="flex flex-col items-center gap-4 p-6">
        <div className="flex h-16 w-16 items-center justify-center rounded-full bg-[#263c46]">
          <Trophy className="h-8 w-8 text-[#efc97c]" />
        </div>
        <div className="text-center">
          <h2 className="text-base font-black text-[#f0f4f7]">対戦スコアランキング</h2>
          <p className="mt-1 text-xs font-semibold text-muted-foreground">対戦XPの上位10名を表示します。</p>
        </div>
        <Button
          onClick={loadBattleRanking}
          disabled={rankingLoading}
          className="w-full bg-[#efc97c] font-bold text-[#291e0d] shadow-sm hover:bg-[#ffdb94]"
        >
          {rankingLoading ? (
            <><div className="mr-2 h-4 w-4 animate-spin rounded-full border-2 border-white border-t-transparent" /> 読み込み中...</>
          ) : (
            <><Medal className="mr-2 h-4 w-4" /> 対戦ランキングを表示 (Top 10)</>
          )}
        </Button>
      </CardContent>
    </Card>
  ) : (
    <Card className="overflow-hidden border border-[#3a5260] border-t-4 border-t-[#efc97c] bg-[#172d3b] shadow-lg">
      <CardContent className="flex flex-col p-0">
        {myRankInfo && (
          <div className="flex items-center justify-between border-b border-[#3a5260] bg-[#263c46] p-4">
            <div className="flex items-center gap-3">
              <div className="flex h-10 w-10 items-center justify-center rounded-full bg-[#efc97c] text-sm font-black text-[#291e0d] shadow-sm">
                {myRankInfo.rank > 10 ? '圏外' : myRankInfo.rank}
              </div>
              <div>
                <p className="text-xs font-bold tracking-wider text-[#f3d593]">
                  {myRankInfo.rank > 10 ? 'Top 10圏外' : 'あなたの現在の順位'}
                </p>
                <p className="mt-1 text-xl font-black leading-none text-[#f3d593]">
                  {Number(myRankInfo.data.xp || 0).toLocaleString()}
                  <span className="ml-1 text-xs font-bold opacity-70">XP</span>
                </p>
                <p className="mt-1 text-[11px] font-black text-[#bacbd7]">
                  {getBattleRank(Number(myRankInfo.data.xp || 0)).icon} {getBattleRank(Number(myRankInfo.data.xp || 0)).title}
                </p>
              </div>
            </div>
          </div>
        )}

        {battleRanking.length === 0 ? (
          <div className="p-8 text-center text-sm font-semibold text-muted-foreground">
            まだ対戦スコアがありません。
          </div>
        ) : (
          <div className="divide-y divide-[#38505f]">
            {battleRanking.map((rankUser, index) => {
              const rank = index + 1;
              const isCurrentUser = rankUser.uid === user?.uid;
              const battleXp = Number(rankUser.xp || 0);
              const battleRank = getBattleRank(battleXp);

              return (
                <div
                  key={rankUser.uid}
                  className={`relative flex items-center px-5 py-4 transition-colors ${isCurrentUser ? 'bg-[#29404a]' : 'hover:bg-[#223e4d]'}`}
                >
                  {isCurrentUser && <div className="absolute bottom-0 left-0 top-0 w-1 bg-[#efc97c]" />}
                  <div className="mr-3 w-8 flex-shrink-0 text-center font-black">
                    {rank === 1 ? <Medal className="mx-auto h-6 w-6 text-[#f3d593]" /> :
                      rank === 2 ? <Medal className="mx-auto h-5 w-5 text-[#bacbd7]" /> :
                        rank === 3 ? <Medal className="mx-auto h-5 w-5 text-[#f3d593]" /> :
                          <span className="text-[#bacbd7]">{rank}</span>}
                  </div>
                  <div className="flex min-w-0 flex-1 items-center gap-3">
                    <div className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full bg-[#263c46] text-lg font-black text-[#f3d593]">
                      {battleRank.icon}
                    </div>
                    <div className="min-w-0">
                      <p className="truncate text-sm font-bold text-[#f0f4f7]">
                        {rankUser.name || 'Player'}
                        {getKanjiSeasonBadges(rankUser).map((badge) => (
                          <span key={badge.seasonId} className="relative ml-1 inline-block h-5 w-5 align-middle" title={badge.label}>
                            <Image src={badge.badgeImageUrl} alt={badge.label} fill sizes="20px" className="object-contain" />
                          </span>
                        ))}
                        {isCurrentUser && <span className="ml-2 rounded-full bg-[#3d3b2e] px-1.5 py-0.5 text-[11px] uppercase text-[#f3d593]">You</span>}
                      </p>
                      <p className="font-mono text-[11px] font-semibold text-[#bacbd7]">
                        {battleRank.title}
                      </p>
                    </div>
                  </div>
                  <div className="flex-shrink-0 text-right">
                    <p className="text-lg font-black leading-none text-[#f3d593]">
                      {battleXp.toLocaleString()}
                    </p>
                    <p className="mt-1 text-[11px] font-bold uppercase tracking-widest text-[#bacbd7]">XP</p>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
  );

  return (
    <div className={styles.home}>
      <main className={styles.container}>
        <header className={styles.header}>
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-[#263c46] text-[#efc97c]">
              <Swords className="h-6 w-6" />
            </div>
            <div>
              <p className={styles.wordmark}>漢字対戦<span>KANJI ARENA</span></p>
            </div>
          </div>
          <Button variant="ghost" onClick={() => router.push('/yamato')} className={styles.backButton}>
            <ArrowLeft className="mr-2 h-4 w-4" />
            漢字モードへ戻る
          </Button>
        </header>

        {isTeacher && (
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-purple-400/40 bg-purple-950/60 px-4 py-3 text-sm text-purple-100">
            <span className="font-bold">教員プレビューモード（対戦ランキングには集計されません）</span>
            <div className="flex items-center gap-2">
              <span className="text-xs font-bold">対象学年:</span>
              {JUNIOR_HIGH_GRADES.map((g) => (
                <Button
                  key={g}
                  type="button"
                  size="sm"
                  variant={teacherPreviewGrade === g ? 'default' : 'outline'}
                  onClick={() => handleTeacherPreviewGradeChange(g)}
                  className={
                    teacherPreviewGrade === g
                      ? 'bg-purple-600 hover:bg-purple-700 text-white font-bold'
                      : 'border-purple-300/40 bg-transparent text-purple-100 font-bold'
                  }
                >
                  {formatGradeLabel(g)}
                </Button>
              ))}
            </div>
          </div>
        )}

        <section className={styles.arena} aria-labelledby="arena-title">
          <Image src="/images/kanji-battle/arena.webp" alt="" fill priority sizes="(max-width: 1280px) 100vw, 1280px" className={styles.arenaImage} />
          <div className={styles.arenaShade} />
          <div className={styles.arenaCopy}>
            <h1 id="arena-title">その一画で、<br /><span>勝利をつかむ。</span></h1>
            <p className={styles.intro}>覚えた漢字を、いまこそ力に。全10問の手書きバトル。</p>
            <div className={styles.ruleChips}>
              <span><Users size={15} aria-hidden="true" />2〜4人対戦</span>
              <span><ScrollText size={15} aria-hidden="true" />全10問</span>
              <span><Sparkles size={15} aria-hidden="true" />手書きで回答</span>
            </div>
          </div>
          <span className={styles.arenaCaption} aria-hidden="true">漢字の力を、解き放て。</span>
        </section>

        <section className={styles.actionSection} aria-label="対戦をはじめる">
          <div className={styles.actionGrid}>
            <Button aria-label="ルームを作る" aria-pressed={mode === 'create'} aria-controls="battle-mode-content" className={`${styles.actionButton} ${styles.createAction}`} onClick={() => { setMode('create'); setError(null); }}>
              <span className={styles.actionIcon}><Swords aria-hidden="true" /></span>
              <span className={styles.actionText}><strong>ルームを作る</strong><span>出題範囲を選んで、仲間を募集</span></span>
              <ArrowRight aria-hidden="true" />
            </Button>
            <Button aria-label="ルームに参加する" aria-pressed={mode === 'join'} aria-controls="battle-mode-content" className={`${styles.actionButton} ${styles.joinAction}`} onClick={() => { setMode('join'); setError(null); }}>
              <span className={styles.actionIcon}><Users aria-hidden="true" /></span>
              <span className={styles.actionText}><strong>ルームに参加する</strong><span>募集中のルームから、対戦へ</span></span>
              <ArrowRight aria-hidden="true" />
            </Button>
          </div>
          <Button variant="ghost" className={styles.resumeButton} onClick={() => {
            const id = sessionStorage.getItem('kanji-battle-current-room');
            if (id) router.push('/yamato/battle/room/' + id);
            else setError('参加中のルームはありません。');
          }}><RotateCcw size={14} aria-hidden="true" />参加中のルームに戻る<ChevronRight size={14} aria-hidden="true" /></Button>
        </section>

        <section className={styles.profile} aria-label="あなたの対戦成績">
          <div className="flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex items-center gap-4">
              <div className="flex h-16 w-16 shrink-0 items-center justify-center rounded-2xl bg-[#263c46] text-4xl font-black text-[#f3d593] shadow-inner">
                {currentRank.icon}
              </div>
              <div className="min-w-0">
                <p className="text-xs font-black tracking-widest text-[#f3d593]">あなたの戦績</p>
                <h2 className="truncate text-2xl font-black text-[#f0f4f7]">
                  {user?.displayName || user?.email || 'ゲスト'} <span className="text-sm font-bold text-muted-foreground">さん</span>
                </h2>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <span className="rounded-full bg-[#3d3b2e] px-3 py-1 text-xs font-black text-[#f3d593]">
                    Rank {currentRankIndex + 1}
                  </span>
                  <span className="rounded-full bg-[#29404e] px-3 py-1 text-xs font-black text-[#ccd9e1]">
                    {currentRank.title}
                  </span>
                  {getKanjiSeasonBadges(userData).map((badge) => (
                    <span key={badge.seasonId} className="inline-flex items-center gap-1.5 rounded-full border border-[#6c6044] bg-[#263c46] px-2 py-1 text-xs font-black text-[#f3d593]">
                      <span className="relative h-6 w-6">
                        <Image src={badge.badgeImageUrl} alt={badge.label} fill sizes="24px" className="object-contain" />
                      </span>
                      Season {badge.seasonNumber} 認証
                    </span>
                  ))}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2 lg:min-w-[440px]">
              <div className="rounded-xl border border-[#38505f] bg-[#132733] p-4">
                <p className="text-xs font-bold text-muted-foreground">通算優勝</p>
                <p className="mt-1 text-2xl font-black text-[#f0f4f7]">{battleProfile.wins.toLocaleString()}回</p>
              </div>
              <div className="rounded-xl border border-[#38505f] bg-[#132733] p-4">
                <p className="text-xs font-bold text-muted-foreground">対戦XP</p>
                <p className="mt-1 text-2xl font-black text-[#f0f4f7]">{battleProfile.xp.toLocaleString()}</p>
              </div>
              <div className="rounded-xl border border-[#38505f] bg-[#132733] p-4">
                <p className="text-xs font-bold text-muted-foreground">次のランクまで</p>
                <p className="mt-1 text-2xl font-black text-[#f0f4f7]">
                  {nextRank ? `${xpToNextRank.toLocaleString()} XP` : '到達済み'}
                </p>
              </div>
            </div>
          </div>

          <div className="mt-5">
            <div className="mb-2 flex items-center justify-between text-xs font-black text-[#bacbd7]">
              <span>{currentRank.title}</span>
              <span>{nextRank ? nextRank.title : '最高ランク'}</span>
            </div>
            <div role="progressbar" aria-label="次のランクへの進捗" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(rankProgressPercent)} className="h-2 overflow-hidden rounded-full bg-[#29404e]">
              <div className="h-full rounded-full bg-[#efc97c] transition-all" style={{ width: `${rankProgressPercent}%` }} />
            </div>
          </div>
        </section>

        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_360px] lg:items-start">
          <div ref={modeContentRef} id="battle-mode-content" tabIndex={-1} role="region" aria-label={mode === 'create' ? '出題範囲を選ぶ' : mode === 'join' ? 'ルームを選ぶ' : '対戦の遊び方'} className={`min-w-0 space-y-6 scroll-mt-6 ${styles.modeContent}`}>
          {mode === null && <section className={styles.guide} aria-labelledby="battle-guide-title">
            <p className={styles.sectionLabel}>HOW TO PLAY</p>
            <h2 id="battle-guide-title">準備ができたら、いざ対戦。</h2>
            <ol>
              <li><span>01</span><div><strong>仲間と集まる</strong><p>ルームを作るか、募集中のルームに参加。</p></div></li>
              <li><span>02</span><div><strong>漢字を書いて回答</strong><p>全員の準備ができたら、全10問の勝負へ。</p></div></li>
              <li><span>03</span><div><strong>結果を見て、次の一戦へ</strong><p>正確さと回答の速さでスコアが決まります。</p></div></li>
            </ol>
          </section>}
          {mode === 'create' && <div className={styles.modeHeading}><p className={styles.sectionLabel}>CREATE ROOM</p><h2>対戦する出題範囲を選ぼう</h2><p>全単元からランダム、または好きな単元で対戦できます。</p></div>}
          {mode === 'join' && (
            <section aria-label="参加できるルーム" className="space-y-3">
              <div className="flex justify-between items-center"><h2 className="text-lg font-bold">参加できるルーム</h2>
                <Button variant="outline" onClick={() => setListingRefresh(v => v + 1)}>再読み込み</Button></div>
              {listingLoading || !synchronized ? <p role="status">ルームを読み込んでいます…</p> : (() => {
                const visibleListings = listings
                  .filter(r => r.expiresAt > nowMs)
                  .filter(r => isTeacher || normalizeUnitGrade(r.grade, 1) === effectiveGrade);
                return (
                <>
                  {visibleListings.length === 0 && <p>参加できるルームはありません。「ルームを作る」から募集できます。</p>}
                  {visibleListings.map(r => (
                    <Card key={r.roomId}><CardHeader><CardTitle className="flex items-center justify-between gap-2"><span>{r.hostName} さんのルーム</span><span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-bold text-amber-900">{formatGradeLabel(normalizeUnitGrade(r.grade, 1))}</span></CardTitle></CardHeader>
                      <CardContent><p>{r.unitTitle}</p><p className="mt-2 font-bold">{r.participantCount}/{r.maxPlayers}人</p></CardContent>
                      <CardFooter><Button disabled={joiningRoom} onClick={() => joinRoom(r.roomId)}>{joiningRoom ? '参加中…' : 'このルームに参加'}</Button></CardFooter>
                    </Card>
                  ))}
                  {listings.length >= listingLimit && <Button variant="outline" onClick={() => setListingLimit(v => v + 30)}>さらに表示</Button>}
                </>
                );
              })()}
            </section>
          )}

          {false && (
          <div className="rounded-2xl border border-[#38505f] bg-[#172d3b] p-4 shadow-sm">
            <div className="flex flex-col gap-3 sm:flex-row">
              <select
                value={selectedSubject}
                onChange={(event) => {
                  setSelectedSubject(event.target.value);
                  setSelectedCategory('all');
                }}
                className="h-14 w-full rounded-xl border border-[#38505f] bg-[#132733] px-4 text-sm font-bold outline-none focus:border-amber-400"
              >
                <option value="all">全教科</option>
                {subjects.map(subject => (
                  <option key={subject} value={subject}>{subject}</option>
                ))}
              </select>
              <select
                value={selectedCategory}
                onChange={(event) => setSelectedCategory(event.target.value)}
                className="h-14 w-full rounded-xl border border-[#38505f] bg-[#132733] px-4 text-sm font-bold outline-none focus:border-amber-400"
              >
                <option value="all">全分野</option>
                {categories.map(category => (
                  <option key={category} value={category}>{category}</option>
                ))}
              </select>
            </div>
          </div>
          )}

        {error && (
          <div role="alert" className="rounded-xl border border-red-100 bg-red-50 p-4 text-sm font-bold text-red-700">
            {error}
          </div>
        )}

        {mode === 'create' && (
          <Card className="border-[#6c6044] bg-[#263c46]">
            <CardHeader>
              <CardTitle>全単元出題（ランダム10問）</CardTitle>
            </CardHeader>
            <CardContent className="text-sm text-[#ccd9e1]">
              全単元をまとめた問題セットから、毎回ランダムに10問出題します。2〜4人で対戦できます。
              {!allUnitQuestionsLoading && !allUnitQuestionsAvailable && <p className="mt-2 font-bold text-[#f3d593]">問題データが10問以上登録されるまで作成できません。</p>}
            </CardContent>
            <CardFooter>
              <Button className="bg-[#efc97c] font-bold text-[#291e0d] hover:bg-[#ffdb94]"
                disabled={creatingUnitId !== null || allUnitQuestionsLoading || !allUnitQuestionsAvailable}
                onClick={() => createRoom({ id: 'kanji-all-random', title: '全単元出題（ランダム10問）' })}>
                {creatingUnitId === 'kanji-all-random' ? '作成中...' : allUnitQuestionsLoading ? '問題を確認中...' : '全単元でルーム作成'}
              </Button>
            </CardFooter>
          </Card>
        )}

        {mode === 'create' && (loading ? (
          <div className="flex justify-center py-20">
            <div className="h-10 w-10 animate-spin rounded-full border-4 border-[#3a5260] border-t-amber-500" />
          </div>
        ) : filteredUnits.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-[#38505f] bg-[#172d3b] p-12 text-center text-sm font-bold text-muted-foreground">
            漢字の単元がありません。
          </div>
        ) : (
          <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {filteredUnits.map(unit => {
              const totalQuestions = unit.totalQuestions || 0;
              const canCreateRoom = totalQuestions >= 10;
              return (
                <Card key={unit.id} className="flex flex-col overflow-hidden border-transparent bg-[#172d3b] shadow-sm transition hover:-translate-y-0.5 hover:border-[#c7a669] hover:shadow-lg">
                  <CardHeader className="border-b bg-[#1d3542]">
                    <div className="text-[11px] font-black uppercase tracking-widest text-[#efc97c]">
                      {unit.baseSubject || unit.subject || '漢字'} / {unit.category || '漢字対戦'}
                    </div>
                    <CardTitle className="text-lg font-black leading-tight text-[#f0f4f7]">
                      {unit.title.replace(/^単元\s*/, '')}
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="flex-1 p-5">
                    <div className="flex items-center gap-2 text-sm font-bold text-[#ccd9e1]">
                      <Users className="h-4 w-4 text-[#efc97c]" />
                      2〜4人 / 10問
                    </div>
                    <div className="mt-3 text-xs font-semibold text-muted-foreground">
                      登録問題数: {totalQuestions}問
                    </div>
                  </CardContent>
                  <CardFooter className="p-5 pt-0">
                    <Button
                      className="w-full bg-[#efc97c] font-bold text-[#291e0d] shadow-sm hover:bg-[#ffdb94]"
                      disabled={!canCreateRoom || creatingUnitId !== null}
                      onClick={() => createRoom(unit)}
                    >
                      {creatingUnitId === unit.id ? '作成中...' : canCreateRoom ? 'ルーム作成' : '10問以上必要'}
                    </Button>
                  </CardFooter>
                </Card>
              );
            })}

          </div>
        ))}
          </div>

          <aside className="space-y-6 lg:sticky lg:top-6">
            {battleRankingPanel}
            {(selectedArchive?.topBattleRankings?.length ?? 0) > 0 && (
              <Card className="overflow-hidden border border-[#6c6044] bg-[#172d3b] shadow-sm">
                <CardHeader className="border-b border-[#3a5260] bg-[#1d3542] pb-3">
                  <CardTitle className="flex items-center gap-2 text-base font-black text-[#f3d593]">
                    <Trophy className="h-5 w-5 text-[#efc97c]" /> Season {selectedArchive.seasonNumber} 対戦XP上位
                  </CardTitle>
                  {seasonArchives.length > 1 && (
                    <div className="flex flex-wrap gap-2 pt-2">
                      {seasonArchives.map((archive) => (
                        <Button key={archive.seasonId} size="sm" variant={archive.seasonId === selectedArchive.seasonId ? 'default' : 'outline'} onClick={() => setSelectedArchiveId(archive.seasonId)} className="h-7 text-xs">
                          Season {archive.seasonNumber}
                        </Button>
                      ))}
                    </div>
                  )}
                </CardHeader>
                <CardContent className="p-0">
                  <div className="divide-y divide-[#38505f]">
                    {selectedArchive.topBattleRankings.slice(0, 10).map((rankUser: BattleRankingEntry, index: number) => {
                      const finalRank = getBattleRank(Number(rankUser.xp || 0));
                      return (
                        <div key={rankUser.uid || index} className="flex items-center gap-3 px-4 py-3">
                          <div className="w-7 text-center text-sm font-black text-[#f3d593]">{index + 1}</div>
                          <div className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full bg-[#263c46] text-lg" title={finalRank.title}>
                            {finalRank.icon}
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-bold text-[#f0f4f7]">{rankUser.name || 'Player'}</p>
                            <p className="truncate text-[11px] font-black text-[#f3d593]">{finalRank.title}</p>
                            <p className="text-[11px] font-semibold text-[#bacbd7]">優勝 {Number(rankUser.wins || 0).toLocaleString()}回</p>
                          </div>
                          <div className="text-right">
                            <p className="text-base font-black leading-none text-[#f3d593]">{Number(rankUser.xp || 0).toLocaleString()}</p>
                            <p className="mt-1 text-[11px] font-bold uppercase tracking-widest text-[#bacbd7]">XP</p>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </CardContent>
              </Card>
            )}
          </aside>
        </div>
      </main>
    </div>
  );
}
