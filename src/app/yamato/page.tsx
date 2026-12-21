'use client';

import { useAuth } from '@/contexts/AuthContext';
import { Button } from '@/components/ui/button';
import { LogOut, Trophy, Medal, BookOpen, PenTool, Swords } from 'lucide-react';
import Image from 'next/image';
import { db } from '@/lib/firebase';
import { collection, getDocs, doc, getDoc } from 'firebase/firestore';
import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Card, CardHeader, CardTitle, CardContent, CardFooter } from '@/components/ui/card';
import { getKanjiSeasonArchiveDocId, getKanjiSeasonBadges, KANJI_SEASONS, KANJI_TOP10_BADGE_IMAGE_URL, KanjiSeasonArchive } from '@/lib/kanjiSeasons';
import {
  formatGradeLabel,
  JUNIOR_HIGH_GRADES,
  kanjiLeaderboardDocId,
  normalizeUnitGrade,
  TEACHER_PREVIEW_GRADE_STORAGE_KEY,
} from '@/lib/academicGrade';
import { ThemeSettingsButton } from '@/components/ThemeSettingsButton';

interface Unit {
  id: string;
  title: string;
  questions?: any[]; 
  totalQuestions?: number;
  category?: string;
  subject?: string;
  grade?: number;
}

export default function KanjiDashboard() {
  const { user, studentGrade, isTeacher, logout } = useAuth();
  const [teacherPreviewGrade, setTeacherPreviewGrade] = useState<number>(1);
  const effectiveGrade = isTeacher ? teacherPreviewGrade : normalizeUnitGrade(studentGrade ?? 1, 1);
  const [units, setUnits] = useState<Unit[]>([]);
  const [loading, setLoading] = useState(true);
  const [userData, setUserData] = useState<any>(null);
  const [overallRanking, setOverallRanking] = useState<any[]>([]);
  const [seasonArchives, setSeasonArchives] = useState<KanjiSeasonArchive[]>([]);
  const [selectedArchiveId, setSelectedArchiveId] = useState('');
  const [rankingLoading, setRankingLoading] = useState(false);
  const [showRanking, setShowRanking] = useState(false);
  const router = useRouter();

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
    setOverallRanking([]);
    if (typeof window !== 'undefined') {
      sessionStorage.setItem(TEACHER_PREVIEW_GRADE_STORAGE_KEY, String(nextGrade));
    }
  };

  useEffect(() => {
    async function fetchData() {
      if (!user) return;
      setLoading(true);
      try {
        const uDoc = await getDoc(doc(db, 'users', user.uid));
        if (uDoc.exists()) {
          setUserData(uDoc.data());
        }

        const archiveSnapshots = await Promise.all(
          KANJI_SEASONS.map((season) => getDoc(doc(db, 'leaderboards', getKanjiSeasonArchiveDocId(season, effectiveGrade))))
        );
        const archives = archiveSnapshots
          .map((snapshot, index) => {
            if (!snapshot.exists()) return null;
            const season = KANJI_SEASONS[index];
            return {
              ...snapshot.data(),
              seasonId: snapshot.data().seasonId || season.id,
              seasonNumber: snapshot.data().seasonNumber || season.number,
              badgeImageUrl: snapshot.data().badgeImageUrl || season.badgeImageUrl,
              certificationLevel: snapshot.data().certificationLevel || season.certificationLevel,
              topBattleRankings: snapshot.data().topBattleRankings || [],
            } as KanjiSeasonArchive;
          })
          .filter((archive): archive is KanjiSeasonArchive => archive !== null)
          .sort((a, b) => b.seasonNumber - a.seasonNumber);
        setSeasonArchives(archives);
        setSelectedArchiveId((current) => archives.some((archive) => archive.seasonId === current)
          ? current
          : archives[0]?.seasonId || '');

        const unitsSnap = await getDocs(collection(db, 'units'));
        const allUnits = unitsSnap.docs.map(doc => ({ id: doc.id, ...doc.data() } as Unit));
        // subject が kanji かつ対象学年のものだけを抽出
        const kanjiUnits = allUnits.filter(
          u => (u.subject === 'kanji' || u.subject === '漢字')
            && normalizeUnitGrade(u.grade, 1) === effectiveGrade,
        );

        kanjiUnits.sort((a, b) => a.title.localeCompare(b.title, 'ja', { numeric: true }));

        setUnits(kanjiUnits);
      } catch (err) {
        console.error("Error fetching kanji data:", err);
      } finally {
        setLoading(false);
      }
    }

    fetchData();
  }, [user, effectiveGrade]);

  const startDrill = (unitId: string, mode?: string) => {
    let url = `/yamato/drill/${unitId}`;
    if (mode) url += `?mode=${mode}`;
    router.push(url);
  };

  const loadRanking = async () => {
    setRankingLoading(true);
    try {
      const lbDoc = await getDoc(doc(db, 'leaderboards', kanjiLeaderboardDocId(effectiveGrade)));
      if (lbDoc.exists() && lbDoc.data().rankings) {
        setOverallRanking(lbDoc.data().rankings.slice(0, 10)); // Top 10 limited
      }
      setShowRanking(true);
    } catch (e) {
      console.error(e);
    }
    setRankingLoading(false);
  };

  const myRankInfo = React.useMemo(() => {
    if (!user || overallRanking.length === 0) return null;
    const index = overallRanking.findIndex(r => r.uid === user.uid);
    if (index === -1) return { rank: 11, data: { totalScore: userData?.kanjiTotalScore || 0 } };
    return { rank: index + 1, data: overallRanking[index] };
  }, [user, overallRanking, userData]);
  const selectedArchive = seasonArchives.find((archive) => archive.seasonId === selectedArchiveId) || seasonArchives[0];

  return (
    <div className="min-h-screen bg-[#FDF6E3] flex flex-col font-serif">
      <header className="bg-white/95 backdrop-blur-md border-b border-orange-900/10 px-3 py-3 sm:px-6 sm:py-4 flex items-center justify-between sticky top-0 z-50 transition-all shadow-sm">
        <div className="flex min-w-0 items-center gap-2 sm:gap-4">
          <div className="w-10 h-10 md:w-12 md:h-12 overflow-hidden rounded-[1rem] shadow-md flex items-center justify-center flex-shrink-0 bg-orange-50">
            <PenTool className="text-orange-900 w-6 h-6" />
          </div>
          <div className="min-w-0 flex flex-col justify-center">
            <h1 className="whitespace-nowrap text-lg sm:text-2xl md:text-3xl font-black text-orange-950 tracking-tight leading-none mb-[2px]">Formix 漢字</h1>
            <p className="hidden md:block text-[10px] text-orange-900/60 uppercase tracking-widest font-semibold leading-none">The Art of Characters.</p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1 sm:gap-3">
          <Button
            variant="outline"
            size="sm"
            onClick={() => router.push('/yamato/battle')}
            className="inline-flex border-orange-200 bg-orange-50/80 text-orange-900 hover:bg-orange-100 font-bold shadow-sm"
          >
            <Swords className="w-4 h-4 mr-2" />
            <span className="hidden sm:inline">対戦モード</span>
            <span className="sm:hidden">対戦</span>
          </Button>
          <ThemeSettingsButton
            className="text-orange-900/70 hover:bg-orange-100 hover:text-orange-900"
            labelClassName="hidden lg:inline"
          />
          <span className="text-sm font-medium text-orange-900 hidden sm:inline-block bg-orange-50 px-3 py-1.5 rounded-full">
            {user?.displayName} <span className="text-xs text-orange-900/60 font-normal ml-1">さん</span>
          </span>
          <Button variant="ghost" size="sm" onClick={logout} className="text-orange-900/70 hover:text-orange-900 hover:bg-orange-100">
            <LogOut className="w-4 h-4 sm:mr-2" />
            <span className="hidden sm:inline">ログアウト</span>
          </Button>
        </div>
      </header>

      <main className="flex-1 p-4 md:p-8 max-w-7xl mx-auto w-full">
        {loading ? (
          <div className="flex justify-center py-20">
            <div className="animate-spin h-10 w-10 border-4 border-orange-900/20 border-t-orange-900 rounded-full"></div>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
            {isTeacher && (
              <div className="lg:col-span-3 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-purple-200 bg-purple-50/80 px-5 py-3 shadow-sm font-sans">
                <div className="text-sm font-bold text-purple-900">
                  教員プレビューモード（生徒ランキングには集計されません）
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
            {/* Units List */}
            <div className="lg:col-span-2 space-y-6">
              <div className="flex flex-col md:flex-row items-stretch md:items-center justify-between gap-4 bg-white p-5 rounded-2xl border border-orange-900/10 shadow-sm">
                <div className="flex items-center gap-3">
                  <BookOpen className="w-8 h-8 text-orange-900 flex-shrink-0" />
                  <div>
                    <h2 className="text-xl md:text-2xl font-black text-orange-950 tracking-tight flex items-center gap-2">
                      漢字ドリル一覧
                      <span className="rounded-full bg-orange-100 px-2.5 py-0.5 text-xs font-bold text-orange-900 font-sans">
                        {formatGradeLabel(effectiveGrade)}
                      </span>
                    </h2>
                    <p className="text-[11px] md:text-xs text-orange-900/60 font-medium tracking-wider">筆順と形を意識して書こう</p>
                  </div>
                </div>
              </div>

              {units.length === 0 ? (
                <Card className="border-dashed border-2 shadow-none bg-white/50 border-orange-900/20">
                  <CardContent className="flex flex-col items-center justify-center p-16 text-center text-orange-900/60">
                    <BookOpen className="mb-4 h-10 w-10 text-orange-900/30" />
                    <p className="text-lg font-bold text-orange-950">問題がありません</p>
                    <p className="mt-2 text-sm leading-relaxed">
                      漢字ドリルの問題が登録されると、ここに単元一覧が表示されます。
                    </p>
                  </CardContent>
                </Card>
              ) : (
                <div className="grid gap-6 sm:grid-cols-2">
                  {units.map((unit) => {
                    const totalQ = unit.totalQuestions !== undefined ? unit.totalQuestions : (unit.questions?.length || 0);
                    const stats = userData?.kanjiUnitStats?.[unit.id] || null;
                    const maxScore = stats?.maxScore || 0;
                    const drillCount = stats?.drillCount || 0;
                    const wrongCount = stats?.wrongQuestionIds?.length || 0;

                    return (
                      <Card key={unit.id} className="flex flex-col overflow-hidden transition-all duration-300 hover:shadow-xl hover:-translate-y-1 group bg-white border-transparent hover:border-orange-900/20">
                        <CardHeader className="pb-4 border-b bg-orange-50/50 group-hover:bg-orange-100/50 transition-colors">
                          <div className="space-y-1">
                            <CardTitle className="text-lg font-bold text-orange-950 leading-tight">
                              {unit.title}
                            </CardTitle>
                          </div>
                        </CardHeader>
                        <CardContent className="flex-1 pt-4 pb-5">
                            <div className="space-y-2 mt-1 bg-orange-50/30 p-4 rounded-xl border border-orange-100 flex items-center justify-between min-h-[110px]">
                              <div className="flex flex-col items-center justify-center flex-1">
                                <span className="text-orange-900/40 text-xs font-bold tracking-widest mb-1">ハイスコア</span>
                                <span className="text-2xl font-black text-orange-950">{maxScore}<span className="text-sm font-medium opacity-60 ml-1">点</span></span>
                              </div>
                              <div className="w-px h-12 bg-orange-900/10 mx-2"></div>
                              <div className="flex flex-col items-center justify-center flex-1">
                                <span className="text-orange-900/40 text-xs font-bold tracking-widest mb-1">演習回数</span>
                                <span className="text-xl font-bold text-orange-950">{drillCount}<span className="text-sm font-medium opacity-60 ml-1">回</span></span>
                              </div>
                            </div>
                        </CardContent>
                        <CardFooter className="flex flex-col gap-2 px-6 pb-6 pt-0">
                          {wrongCount > 0 ? (
                            <div className="flex gap-2 w-full">
                              <Button
                                className="w-1/2 bg-orange-100 hover:bg-orange-200 text-orange-900 font-bold shadow-sm"
                                onClick={() => startDrill(unit.id, 'wrong')}
                              >
                                間違えた {wrongCount}問
                              </Button>
                              <Button
                                className="w-1/2 shadow-md hover:shadow-lg transition-shadow bg-orange-900 hover:bg-orange-950 text-white font-semibold"
                                onClick={() => startDrill(unit.id)}
                              >
                                通常演習
                              </Button>
                            </div>
                          ) : (
                            <Button
                              className="w-full shadow-md hover:shadow-lg transition-shadow bg-orange-900 hover:bg-orange-950 text-white font-semibold"
                              onClick={() => startDrill(unit.id)}
                              disabled={totalQ === 0}
                            >
                              <PenTool className="w-4 h-4 mr-2" />
                              手書き演習開始
                            </Button>
                          )}
                        </CardFooter>
                      </Card>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Overall Ranking / User Card */}
            <div className="space-y-6">
              <div className="bg-white rounded-2xl p-6 shadow-sm border border-orange-900/10 flex flex-col relative overflow-hidden">
                <div className="absolute top-0 right-0 w-32 h-32 bg-orange-900/5 rounded-full blur-3xl -mr-10 -mt-10"></div>
                <h3 className="text-lg font-bold text-orange-950 mb-4 flex items-center gap-2">
                  <Medal className="w-5 h-5 text-orange-600" /> あなたの段位
                </h3>
                
                {userData ? (
                  <div className="flex flex-col gap-3">
                    {getKanjiSeasonBadges(userData).length > 0 && (
                      <div className="rounded-xl border border-amber-200 bg-amber-50/80 p-3">
                        <p className="mb-2 text-[10px] font-black uppercase tracking-widest text-amber-700">Season Certifications</p>
                        <div className="flex flex-wrap gap-3">
                          {getKanjiSeasonBadges(userData).map((badge) => (
                            <div key={badge.seasonId} className="flex items-center gap-2">
                              <div className="relative h-12 w-12 flex-shrink-0 overflow-hidden rounded-full bg-amber-100">
                                <Image src={badge.badgeImageUrl} alt={badge.label} fill sizes="48px" className="object-contain" />
                              </div>
                              <div>
                                <p className="text-xs font-black text-orange-950">{badge.label}</p>
                                <p className="text-[10px] font-bold text-amber-800">Lv.{badge.level} 到達</p>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                    <div className="flex justify-between items-end border-b border-orange-100 pb-2">
                      <span className="text-xs text-orange-900/60 font-bold tracking-wider">称号 / レベル</span>
                      <div className="text-right">
                        <span className="text-lg font-black text-orange-950 mr-2">{userData.kanjiTitle || 'ひらがなユーザー'}</span>
                        <span className="text-xl font-bold text-orange-600">Lv.{userData.kanjiLevel || 1}</span>
                      </div>
                    </div>
                    <div className="flex justify-between items-end">
                      <span className="text-xs text-orange-900/60 font-bold tracking-wider">獲得経験値</span>
                      <span className="text-2xl font-black text-gray-900">{userData.kanjiXp || 0} <span className="text-sm font-medium text-gray-500">XP</span></span>
                    </div>
                  </div>
                ) : (
                  <p className="text-sm text-orange-900/70 leading-relaxed">
                    初回の演習を完了すると、ここに段位と経験値が表示されます。
                  </p>
                )}
              </div>

              {/* Ranking Section */}
              {!showRanking ? (
                <Card className="shadow-sm border-t-4 border-t-orange-400 overflow-hidden bg-white/95 border border-orange-900/10">
                  <CardContent className="p-6 flex flex-col items-center gap-4">
                    <div className="w-16 h-16 bg-orange-50 rounded-full flex items-center justify-center">
                      <Trophy className="w-8 h-8 text-orange-400" />
                    </div>
                    <div className="text-center">
                      <p className="text-xs text-orange-900/60">同点の場合は経験値(XP)が多い方が上位です</p>
                    </div>
                    <Button
                      onClick={loadRanking}
                      disabled={rankingLoading}
                      className="bg-orange-500 hover:bg-orange-600 text-white font-bold shadow-md hover:shadow-lg transition-all w-full"
                    >
                      {rankingLoading ? (
                        <><div className="animate-spin h-4 w-4 border-2 border-white border-t-transparent rounded-full mr-2" /> 読み込み中...</>
                      ) : (
                        <><Medal className="w-4 h-4 mr-2" /> 漢字ランキングを表示 (Top 10)</>
                      )}
                    </Button>
                  </CardContent>
                </Card>
              ) : (
                <Card className="shadow-lg border-t-4 border-t-orange-400 overflow-hidden bg-white/95 border border-orange-900/10">
                  <CardContent className="p-0 flex flex-col">
                    {/* Highlight My Rank if available */}
                    {myRankInfo && (
                      <div className="bg-orange-50 border-b border-orange-100 p-4 flex items-center justify-between">
                        <div className="flex items-center gap-3">
                          <div className="w-10 h-10 bg-orange-500 text-white rounded-full flex items-center justify-center font-black text-sm shadow-sm">
                            {myRankInfo.rank > 10 ? '圏外' : myRankInfo.rank}
                          </div>
                          <div>
                            <p className="text-xs font-bold text-orange-800 tracking-wider">
                              {myRankInfo.rank > 10 ? '11位以下' : 'あなたの現在の順位'}
                            </p>
                            <p className="text-xl font-black text-orange-900 leading-none mt-1 flex items-baseline gap-0.5">
                              {myRankInfo.data.totalScore}
                              <span className="text-xs font-bold opacity-70">点</span>
                            </p>
                          </div>
                        </div>
                      </div>
                    )}

                    {overallRanking.length === 0 ? (
                      <div className="text-center p-8 text-orange-900/60 text-sm">
                        まだ誰のスコアもありません。
                      </div>
                    ) : (
                      <div className="divide-y divide-orange-900/5">
                        {overallRanking.map((rankUser, index) => {
                          const rank = index + 1;
                          const isCurrentUser = rankUser.uid === user?.uid;

                          return (
                            <div
                              key={rankUser.uid}
                              className={`flex items-center px-5 py-4 transition-colors ${isCurrentUser ? 'bg-orange-50/50 relative' : 'hover:bg-gray-50'
                                }`}
                            >
                              {isCurrentUser && <div className="absolute left-0 top-0 bottom-0 w-1 bg-orange-400"></div>}
                              <div className="w-8 flex-shrink-0 text-center font-black mr-3">
                                {rank === 1 ? <Medal className="text-yellow-500 w-6 h-6 mx-auto" /> :
                                  rank === 2 ? <Medal className="text-gray-400 w-5 h-5 mx-auto" /> :
                                    rank === 3 ? <Medal className="text-orange-700 w-5 h-5 mx-auto" /> :
                                      <span className="text-gray-400">{rank}</span>}
                              </div>
                              <div className="flex-1 min-w-0 flex items-center gap-3">
                                <div>
                                  <p className="font-bold text-gray-800 truncate text-sm flex items-center">
                                    {rankUser.name}
                                    {getKanjiSeasonBadges(rankUser).map((badge) => (
                                      <span key={badge.seasonId} className="relative ml-1 inline-block h-5 w-5 flex-shrink-0 overflow-hidden rounded-full align-middle bg-amber-50" title={badge.label}>
                                        <Image src={badge.badgeImageUrl} alt={badge.label} fill sizes="20px" className="object-contain" />
                                      </span>
                                    ))}
                                    {isCurrentUser && <span className="ml-2 text-[10px] bg-orange-100 text-orange-800 px-1.5 py-0.5 rounded-full uppercase">You</span>}
                                  </p>
                                  <p className="text-[10px] text-orange-900/60 font-mono font-semibold">Lv.{rankUser.level || 1} / {rankUser.xp || 0} XP</p>
                                </div>
                              </div>
                              <div className="text-right flex-shrink-0">
                                <p className="font-black text-lg text-orange-950 leading-none">
                                  {rankUser.totalScore}
                                </p>
                                <p className="text-[9px] font-bold text-orange-900/40 uppercase tracking-widest mt-1">Score</p>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </CardContent>
                </Card>
              )}

              {selectedArchive?.topXpRankings?.length > 0 && (
                <Card className="shadow-sm overflow-hidden bg-white/95 border border-amber-200">
                  <CardHeader className="pb-3 bg-amber-50/70 border-b border-amber-100">
                    <CardTitle className="text-base font-black text-orange-950 flex items-center gap-2">
                      <Trophy className="w-5 h-5 text-amber-600" /> Season {selectedArchive.seasonNumber} 獲得XP上位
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
                    <div className="divide-y divide-amber-100/80">
                      {selectedArchive.topXpRankings.slice(0, 10).map((rankUser: any, index: number) => {
                        const certified = rankUser.certified === true;

                        return (
                          <div key={rankUser.uid || index} className="flex items-center gap-3 px-4 py-3">
                            <div className="w-7 text-center text-sm font-black text-amber-700">{index + 1}</div>
                            {certified ? (
                              <div className="relative h-8 w-8 flex-shrink-0 overflow-hidden rounded-full bg-amber-50">
                                <Image src={rankUser.badgeImageUrl || selectedArchive.badgeImageUrl} alt={`Season ${selectedArchive.seasonNumber} 認証`} fill sizes="32px" className="object-contain" />
                              </div>
                            ) : (
                              <div
                                className="relative h-8 w-8 flex-shrink-0 overflow-hidden rounded-full bg-slate-50"
                                title={`Season ${selectedArchive.seasonNumber} Top 10 入賞`}
                              >
                                <Image
                                  src={KANJI_TOP10_BADGE_IMAGE_URL}
                                  alt={`Season ${selectedArchive.seasonNumber} Top 10 入賞`}
                                  fill
                                  sizes="32px"
                                  className="object-contain"
                                />
                              </div>
                            )}
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-sm font-bold text-gray-800">
                                {rankUser.name}
                                {certified && <span className="ml-2 text-[9px] font-black text-amber-700">認証</span>}
                              </p>
                              <p className="text-[10px] font-semibold text-orange-900/60">Lv.{rankUser.level || 1}</p>
                            </div>
                            <div className="text-right">
                              <p className="text-base font-black text-orange-950 leading-none">{(rankUser.xp || 0).toLocaleString()}</p>
                              <p className="text-[9px] font-bold uppercase tracking-widest text-orange-900/40 mt-1">XP</p>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </CardContent>
                </Card>
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
