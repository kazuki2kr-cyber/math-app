'use client';

import React, { useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Trash2, RefreshCw, Save, X, Lock, LockOpen, UserCog } from 'lucide-react';
import { calculateLevelAndProgress, getTitleForLevel } from '@/lib/xp';
import {
  calculateStudentGrade,
  DEFAULT_ACADEMIC_YEAR,
  formatAcademicBadgeLabel,
  resolveEffectiveAcademicProfile,
} from '@/lib/academicGrade';

export type AcademicOverrideMode = 'auto' | 'student' | 'teacher';

interface XpTabProps {
  users: any[];
  loading: boolean;
  academicYear?: number;
  selectedGradeFilter?: number | 'all';
  displayUsersCount: number;
  setDisplayUsersCount: (fn: (prev: number) => number) => void;
  editingXp: Record<string, string>;
  setEditingXp: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  onUpdateXp: (uid: string, xp: string) => void;
  onResetUserData: (uid: string, displayName: string) => void;
  onToggleXpEarningLock: (uid: string, displayName: string, locked: boolean) => void;
  onSetAcademicProfile?: (
    uid: string,
    displayName: string,
    mode: AcademicOverrideMode,
    entryYearCode?: number,
  ) => Promise<void>;
  onRefresh: () => void;
}

export default function XpTab({
  users,
  loading,
  academicYear = DEFAULT_ACADEMIC_YEAR,
  selectedGradeFilter = 'all',
  displayUsersCount,
  setDisplayUsersCount,
  editingXp,
  setEditingXp,
  onUpdateXp,
  onResetUserData,
  onToggleXpEarningLock,
  onSetAcademicProfile,
  onRefresh,
}: XpTabProps) {
  const [roleFilter, setRoleFilter] = useState<'all' | 'student' | 'teacher'>('all');
  const [editingRole, setEditingRole] = useState<
    Record<string, { mode: AcademicOverrideMode; entryYearCode: string }>
  >({});

  const enrichedUsers = useMemo(
    () =>
      users.map((u) => {
        const profile = resolveEffectiveAcademicProfile(u, u.email);
        const badgeLabel = formatAcademicBadgeLabel(profile, academicYear);
        return {
          ...u,
          _academicProfile: profile,
          _academicBadge: badgeLabel,
        };
      }),
    [users, academicYear],
  );

  const studentCount = useMemo(
    () => enrichedUsers.filter((u) => u._academicProfile.roleCategory === 'student').length,
    [enrichedUsers],
  );
  const teacherCount = enrichedUsers.length - studentCount;

  const filteredUsers = useMemo(() => {
    const byGrade =
      selectedGradeFilter === 'all'
        ? enrichedUsers
        : enrichedUsers.filter(
            (u) =>
              u._academicProfile.roleCategory === 'student' &&
              calculateStudentGrade(u._academicProfile.cohortYear, academicYear) === selectedGradeFilter,
          );
    if (roleFilter === 'all') return byGrade;
    return byGrade.filter((u) => u._academicProfile.roleCategory === roleFilter);
  }, [enrichedUsers, roleFilter, selectedGradeFilter, academicYear]);

  const startEditingRole = (u: any) => {
    const profile = u._academicProfile;
    const mode: AcademicOverrideMode = profile.overridden
      ? profile.roleCategory
      : 'auto';
    setEditingRole((prev) => ({
      ...prev,
      [u.docId]: {
        mode,
        entryYearCode:
          profile.entryYearCode !== null ? String(profile.entryYearCode) : '26',
      },
    }));
  };

  const handleSaveRole = async (u: any) => {
    if (!onSetAcademicProfile) return;
    const draft = editingRole[u.docId];
    if (!draft) return;
    const parsedCode =
      draft.mode === 'student' ? Number(draft.entryYearCode) : undefined;
    await onSetAcademicProfile(
      u.docId,
      u.displayName || u.email || u.docId,
      draft.mode,
      parsedCode,
    );
    setEditingRole((prev) => {
      const next = { ...prev };
      delete next[u.docId];
      return next;
    });
  };

  return (
    <div className="space-y-4 mt-4">
      <div className="flex flex-wrap justify-between items-center gap-3 border-b pb-3">
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm text-gray-600">
            登録ユーザー数: <span className="font-bold">{users.length}</span>
            <span className="ml-2 text-xs text-gray-500">
              （生徒 {studentCount}名 / 教員 {teacherCount}名 ・ 現在年度 {academicYear}年度）
            </span>
          </p>
          <select
            value={roleFilter}
            onChange={(e) => setRoleFilter(e.target.value as 'all' | 'student' | 'teacher')}
            className="text-xs border rounded-md px-2.5 py-1.5 bg-white font-medium text-gray-700"
            aria-label="ユーザー区分フィルタ"
          >
            <option value="all">すべて表示 ({users.length})</option>
            <option value="student">生徒のみ ({studentCount})</option>
            <option value="teacher">教員のみ ({teacherCount})</option>
          </select>
        </div>
        <Button variant="outline" size="sm" onClick={onRefresh} disabled={loading}>
          <RefreshCw className="w-4 h-4 mr-2" /> 再読み込み
        </Button>
      </div>

      <div className="bg-white rounded-md shadow overflow-x-auto">
        <table className="w-full text-sm text-left">
          <thead className="bg-gray-50 text-gray-600 border-b">
            <tr>
              <th className="px-4 py-3">#</th>
              <th className="px-4 py-3">ユーザー名</th>
              <th className="px-4 py-3">区分・学年</th>
              <th className="px-4 py-3">メール</th>
              <th className="px-4 py-3">レベル</th>
              <th className="px-4 py-3">称号</th>
              <th className="px-4 py-3">経験値</th>
              <th className="px-4 py-3">アイコン</th>
              <th className="px-4 py-3 text-center">操作</th>
            </tr>
          </thead>
          <tbody className="divide-y text-gray-600">
            {filteredUsers.slice(0, displayUsersCount).map((u, idx) => {
              const lvData = calculateLevelAndProgress(u.xp || 0);
              const title = getTitleForLevel(lvData.level);
              const isEditing = editingXp[u.docId] !== undefined;
              const roleDraft = editingRole[u.docId];
              const isTeacher = u._academicProfile.roleCategory === 'teacher';

              return (
                <tr key={u.docId} className="hover:bg-gray-50/50">
                  <td className="px-4 py-3 text-gray-400 font-mono">{idx + 1}</td>
                  <td className="px-4 py-3 font-medium">{u.displayName || '-'}</td>
                  <td className="px-4 py-3">
                    {roleDraft ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <select
                          value={roleDraft.mode}
                          onChange={(e) =>
                            setEditingRole((prev) => ({
                              ...prev,
                              [u.docId]: {
                                ...prev[u.docId],
                                mode: e.target.value as AcademicOverrideMode,
                              },
                            }))
                          }
                          className="text-xs border rounded px-2 py-1 bg-white"
                        >
                          <option value="auto">自動(メール判定)</option>
                          <option value="student">生徒(期を指定)</option>
                          <option value="teacher">教員</option>
                        </select>
                        {roleDraft.mode === 'student' && (
                          <Input
                            type="number"
                            min="0"
                            max="99"
                            value={roleDraft.entryYearCode}
                            onChange={(e) =>
                              setEditingRole((prev) => ({
                                ...prev,
                                [u.docId]: {
                                  ...prev[u.docId],
                                  entryYearCode: e.target.value,
                                },
                              }))
                            }
                            className="w-16 h-7 text-xs"
                            placeholder="26"
                          />
                        )}
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 px-1.5 text-green-600 hover:text-green-800 hover:bg-green-50"
                          onClick={() => handleSaveRole(u)}
                          disabled={loading}
                          title="区分を保存"
                        >
                          <Save className="w-3.5 h-3.5" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="h-7 px-1.5 text-gray-500 hover:text-gray-700"
                          onClick={() =>
                            setEditingRole((prev) => {
                              const next = { ...prev };
                              delete next[u.docId];
                              return next;
                            })
                          }
                          title="キャンセル"
                        >
                          <X className="w-3.5 h-3.5" />
                        </Button>
                      </div>
                    ) : (
                      <div className="flex items-center gap-1.5">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-bold ${
                            isTeacher
                              ? 'bg-purple-100 text-purple-800'
                              : 'bg-emerald-100 text-emerald-800'
                          }`}
                        >
                          {u._academicBadge}
                        </span>
                        {u._academicProfile.overridden && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-semibold">
                            手動
                          </span>
                        )}
                        {onSetAcademicProfile && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-6 w-6 p-0 text-gray-400 hover:text-gray-700"
                            onClick={() => startEditingRole(u)}
                            title="生徒/教員区分を変更"
                            aria-label={`${u.displayName || u.docId}の区分を変更`}
                          >
                            <UserCog className="w-3.5 h-3.5" />
                          </Button>
                        )}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-3 text-xs text-gray-500">{u.email || '-'}</td>
                  <td className="px-4 py-3">
                    <span className="inline-flex items-center px-2 py-1 rounded-full text-xs font-bold bg-blue-100 text-blue-800">
                      Lv.{lvData.level}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-xs font-medium text-amber-700">{title}</td>
                  <td className="px-4 py-3">
                    {isEditing ? (
                      <Input
                        type="number"
                        min="0"
                        value={editingXp[u.docId]}
                        onChange={(e) => setEditingXp((prev) => ({ ...prev, [u.docId]: e.target.value }))}
                        className="w-24 h-8 text-sm"
                      />
                    ) : (
                      <span className="font-mono font-bold text-primary">{u.xp?.toLocaleString() || 0}</span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-2xl">{u.icon || '📐'}</td>
                  <td className="px-4 py-3">
                    {isEditing ? (
                      <div className="flex gap-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          className="text-green-600 hover:text-green-800 hover:bg-green-50"
                          onClick={() => onUpdateXp(u.docId, editingXp[u.docId])}
                        >
                          <Save className="w-4 h-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="text-gray-500 hover:text-gray-700"
                          onClick={() =>
                            setEditingXp((prev) => {
                              const n = { ...prev };
                              delete n[u.docId];
                              return n;
                            })
                          }
                        >
                          <X className="w-4 h-4" />
                        </Button>
                      </div>
                    ) : (
                      <div className="flex items-center gap-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          className={
                            u.xpEarningLocked
                              ? 'text-amber-700 hover:bg-amber-50'
                              : 'text-slate-500 hover:bg-slate-100'
                          }
                          onClick={() =>
                            onToggleXpEarningLock(u.docId, u.displayName, !u.xpEarningLocked)
                          }
                          disabled={loading}
                          aria-label={u.xpEarningLocked ? 'XP獲得を再開' : 'XP獲得を停止'}
                          title={u.xpEarningLocked ? 'XP獲得を再開' : 'XP獲得を停止'}
                        >
                          {u.xpEarningLocked ? <LockOpen className="w-4 h-4" /> : <Lock className="w-4 h-4" />}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="text-blue-500 hover:text-blue-700 hover:bg-blue-50"
                          onClick={() =>
                            setEditingXp((prev) => ({ ...prev, [u.docId]: String(u.xp || 0) }))
                          }
                        >
                          編集
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="text-red-500 hover:text-white hover:bg-red-500 transition-colors"
                          onClick={() => onResetUserData(u.docId, u.displayName)}
                          disabled={loading}
                          aria-label={`${u.displayName || u.docId}の学習データをリセット`}
                        >
                          <Trash2 className="w-4 h-4" />
                        </Button>
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
            {filteredUsers.length === 0 && (
              <tr>
                <td colSpan={9} className="px-4 py-8 text-center text-gray-500">
                  ユーザーデータがありません
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {filteredUsers.length > displayUsersCount && (
        <Button
          variant="outline"
          className="w-full text-xs h-9 text-muted-foreground border-dashed"
          onClick={() => setDisplayUsersCount((prev) => prev + 100)}
        >
          もっと見る (+100)
        </Button>
      )}
    </div>
  );
}
