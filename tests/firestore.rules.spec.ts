import {
  initializeTestEnvironment,
  RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { deleteDoc, deleteField, doc, FieldPath, getDoc, setDoc, updateDoc } from 'firebase/firestore';
import * as fs from 'fs';
const { buildLiteralDottedFieldDeleteUpdateArgs } = require('../scripts/lib/unitStatsRepair');

let testEnv: RulesTestEnvironment;

beforeAll(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: 'math-app-26c77',
    firestore: {
      rules: fs.readFileSync('firestore.rules', 'utf8'),
      host: 'localhost',
      port: 8080,
    },
  });
}, 30000);

afterAll(async () => {
  await testEnv?.cleanup();
});

beforeEach(async () => {
  await testEnv.clearFirestore();
});

describe('Firestore Security Rules', () => {
  test('記述式結果の表示記録はクライアントから直接読み書きできない', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'written_result_exposures', 'sample'), { attemptId: 'a1' });
    });
    for (const context of [testEnv.unauthenticatedContext(), testEnv.authenticatedContext('student'), testEnv.authenticatedContext('admin', { admin: true })]) {
      const ref = doc(context.firestore(), 'written_result_exposures', 'sample');
      await expect(getDoc(ref)).rejects.toThrow();
      await expect(setDoc(ref, { attemptId: 'a2' })).rejects.toThrow();
    }
  });
  test('全単元セットの本文・正解と有効版はクライアントから読み書きできない', async () => {
    for (const context of [testEnv.unauthenticatedContext(), testEnv.authenticatedContext('student', { email: 'student@shibaurafzk.com' }), testEnv.authenticatedContext('admin-pool', { admin: true })]) {
      for (const path of ['kanji_battle_pools/active', 'kanji_battle_pools/version/questions/0']) {
        await expect(getDoc(doc(context.firestore(), path))).rejects.toThrow();
        await expect(setDoc(doc(context.firestore(), path), { answer: '山' })).rejects.toThrow();
      }
    }
  });
  const aliceId = 'alice';
  const bobId = 'bob';
  const adminId = 'admin';

  // ─────────────────────────────────────────────────────
  // users コレクション
  // ─────────────────────────────────────────────────────

  test('ユーザーは自分のプロフィールを読み取れる', async () => {
    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const aliceRef = doc(aliceContext.firestore(), 'users', aliceId);

    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'users', aliceId), {
        uid: aliceId,
        displayName: 'Alice',
        xp: 0,
        isAdmin: false,
      });
    });

    await expect(getDoc(aliceRef)).resolves.toBeDefined();
  });

  test('ユーザーは他ユーザーのプロフィールを読み取れない', async () => {
    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const bobRef = doc(aliceContext.firestore(), 'users', bobId);

    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'users', bobId), {
        uid: bobId,
        displayName: 'Bob',
        xp: 100,
      });
    });

    await expect(getDoc(bobRef)).rejects.toThrow();
  });

  test('未認証ユーザーはユーザープロフィールを読み取れない', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'users', aliceId), {
        uid: aliceId,
        displayName: 'Alice',
      });
    });

    const anonContext = testEnv.unauthenticatedContext();
    const ref = doc(anonContext.firestore(), 'users', aliceId);
    await expect(getDoc(ref)).rejects.toThrow();
  });

  test('ユーザーは同意情報 / lastLoginAt のみ更新できる', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'users', aliceId), {
        uid: aliceId,
        displayName: 'Alice',
        icon: '📐',
        xp: 10,
        isAdmin: false,
        hasAgreedToTerms: false,
        termsVersion: null,
        privacyPolicyVersion: null,
        legalAgreedAt: null,
        lastLoginAt: new Date().toISOString(),
      });
    });

    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const aliceRef = doc(aliceContext.firestore(), 'users', aliceId);

    // 許可フィールドのみ → 成功
    await expect(updateDoc(aliceRef, {
      hasAgreedToTerms: true,
      termsVersion: '2026-06-06',
      privacyPolicyVersion: '2026-07-18',
      legalAgreedAt: new Date().toISOString(),
    })).resolves.toBeUndefined();
  });

  test('新規ユーザーは解放済みアイコンを自己申告できない', async () => {
    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const aliceRef = doc(aliceContext.firestore(), 'users', aliceId);

    await expect(setDoc(aliceRef, {
      uid: aliceId,
      email: 'alice@shibaurafzk.com',
      displayName: 'Alice',
      lastLoginAt: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      xp: 0,
      icon: '📐',
      hasAgreedToTerms: false,
      termsVersion: null,
      privacyPolicyVersion: null,
      legalAgreedAt: null,
      isAdmin: false,
      unlockedIcons: {
        forged: { imageUrl: '/images/reward-icons/equation-writing-master.webp' },
      },
    })).rejects.toThrow();
  });

  test('ユーザーは icon を直接更新できない', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'users', aliceId), {
        uid: aliceId,
        displayName: 'Alice',
        icon: '📐',
        xp: 10,
      });
    });

    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const aliceRef = doc(aliceContext.firestore(), 'users', aliceId);
    await expect(updateDoc(aliceRef, { icon: '🚀' })).rejects.toThrow();
  });

  test('ユーザーは displayName を直接更新できない（許可フィールド外）', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'users', aliceId), {
        uid: aliceId,
        displayName: 'Alice',
        icon: '📐',
        xp: 10,
        isAdmin: false,
      });
    });

    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const aliceRef = doc(aliceContext.firestore(), 'users', aliceId);

    // displayName は許可リストにない → 失敗
    await expect(updateDoc(aliceRef, { displayName: 'Hacked' })).rejects.toThrow();
  });

  test('ユーザーは自分の XP を直接更新できない', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'users', aliceId), {
        uid: aliceId,
        xp: 10,
      });
    });

    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const aliceRef = doc(aliceContext.firestore(), 'users', aliceId);
    await expect(updateDoc(aliceRef, { xp: 9999 })).rejects.toThrow();
  });

  // ─────────────────────────────────────────────────────
  // users サブコレクション（attempts / wrong_answers）
  // ─────────────────────────────────────────────────────

  test('クライアントは attempts サブコレクションに書き込めない（Cloud Functions のみ）', async () => {
    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const attemptRef = doc(
      aliceContext.firestore(),
      'users',
      aliceId,
      'attempts',
      'attempt1'
    );

    await expect(
      setDoc(attemptRef, { score: 100, unitId: 'test' })
    ).rejects.toThrow();
  });

  test('クライアントは wrong_answers サブコレクションに書き込めない（Cloud Functions のみ）', async () => {
    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const wrongRef = doc(
      aliceContext.firestore(),
      'users',
      aliceId,
      'wrong_answers',
      'unit1'
    );

    await expect(
      setDoc(wrongRef, { ids: ['q1', 'q2'] })
    ).rejects.toThrow();
  });

  test('ユーザーは自分の attempts を読み取れる', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(
        doc(context.firestore(), 'users', aliceId, 'attempts', 'attempt1'),
        { score: 80, unitId: 'test' }
      );
    });

    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const attemptRef = doc(
      aliceContext.firestore(),
      'users',
      aliceId,
      'attempts',
      'attempt1'
    );

    await expect(getDoc(attemptRef)).resolves.toBeDefined();
  });

  // ─────────────────────────────────────────────────────
  // leaderboards
  // ─────────────────────────────────────────────────────

  test('認証済みユーザーはリーダーボードを読み取れる', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'leaderboards', 'overall'), {
        rankings: [],
      });
    });

    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const ref = doc(aliceContext.firestore(), 'leaderboards', 'overall');
    await expect(getDoc(ref)).resolves.toBeDefined();
  });

  test('未認証ユーザーはリーダーボードを読み取れない', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'leaderboards', 'overall'), {
        rankings: [],
      });
    });

    const anonContext = testEnv.unauthenticatedContext();
    const ref = doc(anonContext.firestore(), 'leaderboards', 'overall');
    await expect(getDoc(ref)).rejects.toThrow();
  });

  test('外部アカウントは appAccess なしではリーダーボードを読み取れない', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'leaderboards', 'overall'), {
        rankings: [],
      });
    });

    const externalContext = testEnv.authenticatedContext('external', { email: 'external@example.com' });
    const ref = doc(externalContext.firestore(), 'leaderboards', 'overall');
    await expect(getDoc(ref)).rejects.toThrow();
  });

  test('外部アカウントは appAccess があればリーダーボードを読み取れる', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'leaderboards', 'overall'), {
        rankings: [],
      });
    });

    const externalContext = testEnv.authenticatedContext('external', {
      email: 'external@example.com',
      appAccess: true,
    });
    const ref = doc(externalContext.firestore(), 'leaderboards', 'overall');
    await expect(getDoc(ref)).resolves.toBeDefined();
  });

  test('クライアントはリーダーボードに書き込めない（Cloud Functions のみ）', async () => {
    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const ref = doc(aliceContext.firestore(), 'leaderboards', 'overall');
    await expect(setDoc(ref, { rankings: [] })).rejects.toThrow();
  });

  // ─────────────────────────────────────────────────────
  // scores コレクション（認証済みユーザーは読み取り可）
  // ─────────────────────────────────────────────────────

  test('認証済みユーザーはスコアを読み取れる（ランキング表示用）', async () => {
    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const scoreRef = doc(aliceContext.firestore(), 'scores', 'score123');
    await expect(getDoc(scoreRef)).resolves.toBeDefined();
  });

  test('クライアントはスコアに直接書き込めない', async () => {
    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const scoreRef = doc(aliceContext.firestore(), 'scores', 'newScore');
    await expect(
      setDoc(scoreRef, { uid: aliceId, score: 100 })
    ).rejects.toThrow();
  });

  // ─────────────────────────────────────────────────────
  // units コレクション
  // ─────────────────────────────────────────────────────

  test('認証済みユーザーは units を読み取れる', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'units', 'unit1'), {
        title: 'テスト単元',
      });
    });

    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const ref = doc(aliceContext.firestore(), 'units', 'unit1');
    await expect(getDoc(ref)).resolves.toBeDefined();
  });

  test('外部アカウントは appAccess なしでは units を読み取れない', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'units', 'unit1'), {
        title: 'unit',
      });
    });

    const externalContext = testEnv.authenticatedContext('external', { email: 'external@example.com' });
    const ref = doc(externalContext.firestore(), 'units', 'unit1');
    await expect(getDoc(ref)).rejects.toThrow();
  });

  test('一般ユーザーは units に書き込めない', async () => {
    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const ref = doc(aliceContext.firestore(), 'units', 'unit1');
    await expect(setDoc(ref, { title: 'ハック' })).rejects.toThrow();
  });

  test('管理者は units に書き込める', async () => {
    const adminContext = testEnv.authenticatedContext(adminId, { admin: true });
    const ref = doc(adminContext.firestore(), 'units', 'unit1');
    await expect(
      setDoc(ref, { title: '管理者が作成したユニット' })
    ).resolves.toBeUndefined();
  });

  test('ユーザーは不正対策のロック・世代・判定状態を改変できない', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'users', aliceId), {
        uid: aliceId,
        xp: 10,
        xpEarningLocked: false,
        learningGeneration: 1,
        integrityGuardV1: {
          logicalDate: '2026-09-24',
          acceptedAttempts: 1,
          earnedXp: 10,
        },
      });
    });

    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const aliceRef = doc(aliceContext.firestore(), 'users', aliceId);

    await expect(updateDoc(aliceRef, { xpEarningLocked: true })).rejects.toThrow();
    await expect(updateDoc(aliceRef, { learningGeneration: 999 })).rejects.toThrow();
    await expect(updateDoc(aliceRef, {
      integrityGuardV1: {
        logicalDate: '2026-09-24',
        acceptedAttempts: 0,
        earnedXp: 0,
      },
    })).rejects.toThrow();
  });

  test('管理者は不正対策のロックと世代を更新できる', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'users', aliceId), {
        uid: aliceId,
        xpEarningLocked: false,
        learningGeneration: 1,
      });
    });

    const adminContext = testEnv.authenticatedContext(adminId, { admin: true });
    await expect(updateDoc(doc(adminContext.firestore(), 'users', aliceId), {
      xpEarningLocked: true,
      learningGeneration: 2,
    })).resolves.toBeUndefined();
  });

  test('問題の公開状態は管理者だけが更新できる', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'units', 'unit1'), {
        title: 'テスト単元',
        activeQuestionCount: 1,
      });
      await setDoc(doc(context.firestore(), 'units', 'unit1', 'questions', 'q1'), {
        question_text: '1+1',
        active: true,
      });
    });

    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    await expect(
      updateDoc(doc(aliceContext.firestore(), 'units', 'unit1', 'questions', 'q1'), { active: false })
    ).rejects.toThrow();

    const adminContext = testEnv.authenticatedContext(adminId, { admin: true });
    await expect(
      updateDoc(doc(adminContext.firestore(), 'units', 'unit1', 'questions', 'q1'), { active: false })
    ).resolves.toBeUndefined();
    await expect(
      updateDoc(doc(adminContext.firestore(), 'units', 'unit1'), { activeQuestionCount: 0 })
    ).resolves.toBeUndefined();
  });

  // ─────────────────────────────────────────────────────
  // suspicious_activities
  // ─────────────────────────────────────────────────────

  test('一般ユーザーは suspicious_activities を読み取れない', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'suspicious_activities', 'act1'), {
        uid: aliceId,
        reasons: ['高速回答'],
      });
    });

    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const ref = doc(aliceContext.firestore(), 'suspicious_activities', 'act1');
    await expect(getDoc(ref)).rejects.toThrow();
  });

  test('管理者は suspicious_activities を読み取れる', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'suspicious_activities', 'act1'), {
        uid: aliceId,
        reasons: ['高速回答'],
      });
    });

    const adminContext = testEnv.authenticatedContext(adminId, { admin: true });
    const ref = doc(adminContext.firestore(), 'suspicious_activities', 'act1');
    await expect(getDoc(ref)).resolves.toBeDefined();
  });

  test('クライアントは suspicious_activities に直接書き込めない', async () => {
    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const ref = doc(aliceContext.firestore(), 'suspicious_activities', 'act1');
    await expect(setDoc(ref, { uid: aliceId })).rejects.toThrow();
  });

  test('一般ユーザーはインテグリティサマリーと詳細イベントを読み取れない', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'integrity_user_summaries', aliceId), {
        uid: aliceId,
        riskScore: 80,
      });
      await setDoc(doc(context.firestore(), 'integrity_events', 'event1'), {
        uid: aliceId,
        reasons: ['高速回答'],
      });
    });

    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    await expect(
      getDoc(doc(aliceContext.firestore(), 'integrity_user_summaries', aliceId))
    ).rejects.toThrow();
    await expect(
      getDoc(doc(aliceContext.firestore(), 'integrity_events', 'event1'))
    ).rejects.toThrow();
  });

  test('管理者はインテグリティデータを読み取れる', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'integrity_user_summaries', aliceId), {
        uid: aliceId,
        riskScore: 80,
      });
      await setDoc(doc(context.firestore(), 'integrity_events', 'event1'), {
        uid: aliceId,
        reasons: ['高速回答'],
      });
    });

    const adminContext = testEnv.authenticatedContext(adminId, { admin: true });
    await expect(
      getDoc(doc(adminContext.firestore(), 'integrity_user_summaries', aliceId))
    ).resolves.toBeDefined();
    await expect(
      getDoc(doc(adminContext.firestore(), 'integrity_events', 'event1'))
    ).resolves.toBeDefined();
  });

  test('管理者はレビュー状態だけを更新でき、検知値は変更できない', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'integrity_user_summaries', aliceId), {
        uid: aliceId,
        riskScore: 80,
        newEventCount: 3,
      });
    });

    const adminContext = testEnv.authenticatedContext(adminId, { admin: true });
    const summaryRef = doc(adminContext.firestore(), 'integrity_user_summaries', aliceId);

    await expect(updateDoc(summaryRef, {
      reviewStatus: 'monitoring',
      reviewedAt: new Date().toISOString(),
      reviewedBy: adminId,
      newEventCount: 0,
    })).resolves.toBeUndefined();

    await expect(updateDoc(summaryRef, {
      riskScore: 0,
    })).rejects.toThrow();
  });

  test('管理者を含むクライアントはインテグリティデータを作成・削除できない', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'integrity_events', 'event1'), {
        uid: aliceId,
      });
    });

    const adminContext = testEnv.authenticatedContext(adminId, { admin: true });
    await expect(setDoc(
      doc(adminContext.firestore(), 'integrity_user_summaries', 'new-user'),
      { uid: 'new-user' }
    )).rejects.toThrow();
    await expect(deleteDoc(
      doc(adminContext.firestore(), 'integrity_events', 'event1')
    )).rejects.toThrow();
  });

  // ─────────────────────────────────────────────────────
  // user_feedback
  // ─────────────────────────────────────────────────────

  test('一般ユーザーは user_feedback を読み取れない', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'user_feedback', 'fb1'), {
        uid: aliceId,
        message: '改善要望',
      });
    });

    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const ref = doc(aliceContext.firestore(), 'user_feedback', 'fb1');
    await expect(getDoc(ref)).rejects.toThrow();
  });

  test('一般ユーザーは user_feedback に直接書き込めない', async () => {
    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const ref = doc(aliceContext.firestore(), 'user_feedback', 'fb1');
    await expect(setDoc(ref, { message: '直接投稿' })).rejects.toThrow();
  });

  test('管理者は user_feedback を読み取れる', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'user_feedback', 'fb1'), {
        uid: aliceId,
        message: '改善要望',
      });
    });

    const adminContext = testEnv.authenticatedContext(adminId, { admin: true });
    const ref = doc(adminContext.firestore(), 'user_feedback', 'fb1');
    await expect(getDoc(ref)).resolves.toBeDefined();
  });

  // ─────────────────────────────────────────────────────
  // config/maintenance（全ユーザー読み取り可）
  // ─────────────────────────────────────────────────────

  test('未認証ユーザーも config/maintenance を読み取れる', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'config', 'maintenance'), {
        enabled: false,
      });
    });

    const anonContext = testEnv.unauthenticatedContext();
    const ref = doc(anonContext.firestore(), 'config', 'maintenance');
    await expect(getDoc(ref)).resolves.toBeDefined();
  });

  test('未認証ユーザーも単元一覧の改訂番号を読み取れるが書き込めない', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'config', 'unit_catalog'), { revision: 1 });
    });

    const anonContext = testEnv.unauthenticatedContext();
    const ref = doc(anonContext.firestore(), 'config', 'unit_catalog');
    await expect(getDoc(ref)).resolves.toBeDefined();
    await expect(setDoc(ref, { revision: 999 })).rejects.toThrow();
  });

  test('一般ユーザーは config/maintenance に書き込めない', async () => {
    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const ref = doc(aliceContext.firestore(), 'config', 'maintenance');
    await expect(setDoc(ref, { enabled: true })).rejects.toThrow();
  });

  test('管理者は config/maintenance に書き込める', async () => {
    const adminContext = testEnv.authenticatedContext(adminId, { admin: true });
    const ref = doc(adminContext.firestore(), 'config', 'maintenance');
    await expect(
      setDoc(ref, { enabled: false, message: '' })
    ).resolves.toBeUndefined();
  });

  // ─────────────────────────────────────────────────────
  // 管理者横断権限テスト
  // ─────────────────────────────────────────────────────

  test('管理者は任意のユーザープロフィールを読み取れる', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'users', aliceId), {
        uid: aliceId,
        displayName: 'Alice',
      });
    });

    const adminContext = testEnv.authenticatedContext(adminId, { admin: true });
    const aliceRef = doc(adminContext.firestore(), 'users', aliceId);
    await expect(getDoc(aliceRef)).resolves.toBeDefined();
  });

  test('未認証ユーザーも config/maintenance_kanji を読み取れる', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'config', 'maintenance_kanji'), {
        enabled: false,
      });
    });

    const anonContext = testEnv.unauthenticatedContext();
    const ref = doc(anonContext.firestore(), 'config', 'maintenance_kanji');
    await expect(getDoc(ref)).resolves.toBeDefined();
  });

  test('一般ユーザーは config/maintenance_kanji に書き込めない', async () => {
    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const ref = doc(aliceContext.firestore(), 'config', 'maintenance_kanji');
    await expect(setDoc(ref, { enabled: true })).rejects.toThrow();
  });

  test('管理者は config/maintenance_kanji に書き込める', async () => {
    const adminContext = testEnv.authenticatedContext(adminId, { admin: true });
    const ref = doc(adminContext.firestore(), 'config', 'maintenance_kanji');
    await expect(
      setDoc(ref, { enabled: false, message: '' })
    ).resolves.toBeUndefined();
  });

  test('一般ユーザーは漢字対戦履歴を読み取れない', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'kanji_battle_results', '1234'), {
        roomId: '1234',
        playerCount: 2,
      });
    });

    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const ref = doc(aliceContext.firestore(), 'kanji_battle_results', '1234');
    await expect(getDoc(ref)).rejects.toThrow();
  });

  test('管理者は漢字対戦履歴を読み取れる', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'kanji_battle_results', '1234'), {
        roomId: '1234',
        playerCount: 2,
      });
    });

    const adminContext = testEnv.authenticatedContext(adminId, { admin: true });
    const ref = doc(adminContext.firestore(), 'kanji_battle_results', '1234');
    await expect(getDoc(ref)).resolves.toBeDefined();
  });

  test('管理者は漢字XPとスコアを更新でき、一般ユーザーは更新できない', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'users', aliceId), {
        uid: aliceId,
        displayName: 'Alice',
        kanjiXp: 100,
        kanjiTotalScore: 80,
      });
    });

    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const aliceRef = doc(aliceContext.firestore(), 'users', aliceId);
    await expect(updateDoc(aliceRef, { kanjiXp: 9999, kanjiTotalScore: 500 })).rejects.toThrow();

    const adminContext = testEnv.authenticatedContext(adminId, { admin: true });
    const adminRef = doc(adminContext.firestore(), 'users', aliceId);
    await expect(updateDoc(adminRef, { kanjiXp: 9999, kanjiTotalScore: 500 })).resolves.toBeUndefined();
  });

  test('通知トークンと配信履歴はクライアントから直接読み書きできない', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'push_subscriptions', 'subscription-1'), {
        uid: aliceId,
        token: 'server-only-token',
      });
      await setDoc(doc(context.firestore(), 'notification_campaigns', 'campaign-1'), {
        title: 'お知らせ',
      });
      await setDoc(doc(context.firestore(), 'notification_inbox_state', 'current'), {
        campaigns: [],
      });
    });

    const aliceContext = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const adminContext = testEnv.authenticatedContext(adminId, { admin: true });

    for (const context of [aliceContext, adminContext]) {
      const subscriptionRef = doc(context.firestore(), 'push_subscriptions', 'subscription-1');
      const campaignRef = doc(context.firestore(), 'notification_campaigns', 'campaign-1');
      const inboxStateRef = doc(context.firestore(), 'notification_inbox_state', 'current');

      await expect(getDoc(subscriptionRef)).rejects.toThrow();
      await expect(setDoc(subscriptionRef, { uid: aliceId, token: 'client-token' })).rejects.toThrow();
      await expect(getDoc(campaignRef)).rejects.toThrow();
      await expect(setDoc(campaignRef, { title: 'client-title' })).rejects.toThrow();
      await expect(deleteDoc(campaignRef)).rejects.toThrow();
      await expect(getDoc(inboxStateRef)).rejects.toThrow();
      await expect(setDoc(inboxStateRef, { campaigns: ['client-data'] })).rejects.toThrow();
      await expect(deleteDoc(inboxStateRef)).rejects.toThrow();
    }
  });

  test('ドットを含む汚染トップレベルキーの削除で正規の unitStats が残る', async () => {
    const adminContext = testEnv.authenticatedContext(adminId, { admin: true });
    const userRef = doc(adminContext.firestore(), 'users', aliceId);

    await setDoc(userRef, {
      uid: aliceId,
      displayName: 'Alice',
      unitStats: {
        '1.正負の数の加減': { maxScore: 90, drillCount: 2 },
      },
      'unitStats.1.正負の数の加減': { maxScore: 40, drillCount: 1 },
      'lastAttemptTimes.1.正負の数の加減': '2026-10-01T00:00:00.000Z',
    });

    const beforeSnap = await getDoc(userRef);
    const { updateArgs } = buildLiteralDottedFieldDeleteUpdateArgs(
      beforeSnap.data(),
      FieldPath,
      { delete: deleteField },
      { totalScore: 90 }
    );

    await (updateDoc as unknown as (ref: unknown, ...args: unknown[]) => Promise<void>)(
      userRef,
      ...updateArgs
    );

    const afterSnap = await getDoc(userRef);
    const afterData = afterSnap.data() || {};
    expect(afterData['unitStats.1.正負の数の加減']).toBeUndefined();
    expect(afterData['lastAttemptTimes.1.正負の数の加減']).toBeUndefined();
    expect(afterData.unitStats).toEqual({
      '1.正負の数の加減': { maxScore: 90, drillCount: 2 },
    });
    expect(afterData.totalScore).toBe(90);
  });

  test('記述式の採点設定 (grading_configs) は生徒が読み書きできず、管理者のみ読み書きできる', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'units', 'written_1'), {
        id: 'written_1',
        drillType: 'written',
        subject: '数学甲',
        title: '記述式テスト',
      });
      await setDoc(doc(context.firestore(), 'units', 'written_1', 'questions', 'q_0'), {
        id: 'q_0',
        order: 0,
        question_text: '面積を求めよ。',
        questionType: 'written',
      });
      await setDoc(doc(context.firestore(), 'units', 'written_1', 'grading_configs', 'q_0'), {
        modelAnswer: '24 cm^2',
        gradingRubric: [{ label: '式', maxScore: 60 }, { label: '答え', maxScore: 40 }],
      });
    });

    const schoolStudent = testEnv.authenticatedContext(aliceId, { email: 'alice@shibaurafzk.com' });
    const invitedStudent = testEnv.authenticatedContext(bobId, { email: 'bob@example.com', appAccess: true });
    const adminContext = testEnv.authenticatedContext(adminId, { admin: true });

    for (const ctx of [schoolStudent, invitedStudent]) {
      const publicQuestionRef = doc(ctx.firestore(), 'units', 'written_1', 'questions', 'q_0');
      const secretConfigRef = doc(ctx.firestore(), 'units', 'written_1', 'grading_configs', 'q_0');
      await expect(getDoc(publicQuestionRef)).resolves.toBeDefined();
      await expect(getDoc(secretConfigRef)).rejects.toThrow();
      await expect(setDoc(secretConfigRef, { modelAnswer: 'hacked' })).rejects.toThrow();
    }

    const adminConfigRef = doc(adminContext.firestore(), 'units', 'written_1', 'grading_configs', 'q_0');
    const adminSnap = await getDoc(adminConfigRef);
    expect(adminSnap.data()?.modelAnswer).toBe('24 cm^2');
    await expect(
      setDoc(adminConfigRef, { modelAnswer: 'updated', gradingRubric: [] }, { merge: true })
    ).resolves.toBeUndefined();
  });

  // ─────────────────────────────────────────────────────
  // config/academic & users 学年・教員自動分類ルール
  // ─────────────────────────────────────────────────────

  const buildBaseSelfCreateUserPayload = (uid: string, email: string) => ({
    uid,
    email,
    displayName: 'Test User',
    lastLoginAt: '2026-04-01T00:00:00.000Z',
    createdAt: '2026-04-01T00:00:00.000Z',
    xp: 0,
    icon: '📐',
    hasAgreedToTerms: false,
    termsVersion: null,
    privacyPolicyVersion: null,
    legalAgreedAt: null,
    isAdmin: false,
  });

  test('config/academic はアプリ利用権限のある認証ユーザーのみ読み取れ、管理者のみ書き込める', async () => {
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'config', 'academic'), {
        currentAcademicYear: 2026,
      });
    });

    const anonCtx = testEnv.unauthenticatedContext();
    const unauthorizedExternalCtx = testEnv.authenticatedContext('ext-denied', {
      email: 'stranger@example.com',
    });
    const studentCtx = testEnv.authenticatedContext('stu-26', {
      email: 'g260001@shibaurafzk.com',
    });
    const teacherCtx = testEnv.authenticatedContext('tea-1', {
      email: 'teacher@shibaurafzk.com',
    });
    const invitedCtx = testEnv.authenticatedContext('ext-allowed', {
      email: 'bob@example.com',
      appAccess: true,
    });
    const adminCtx = testEnv.authenticatedContext(adminId, { admin: true });

    await expect(getDoc(doc(anonCtx.firestore(), 'config', 'academic'))).rejects.toThrow();
    await expect(
      getDoc(doc(unauthorizedExternalCtx.firestore(), 'config', 'academic'))
    ).rejects.toThrow();

    for (const ctx of [studentCtx, teacherCtx, invitedCtx, adminCtx]) {
      const ref = doc(ctx.firestore(), 'config', 'academic');
      const snap = await getDoc(ref);
      expect(snap.data()?.currentAcademicYear).toBe(2026);
    }

    for (const ctx of [anonCtx, unauthorizedExternalCtx, studentCtx, teacherCtx, invitedCtx]) {
      await expect(
        setDoc(doc(ctx.firestore(), 'config', 'academic'), { currentAcademicYear: 2027 })
      ).rejects.toThrow();
    }

    await expect(
      setDoc(doc(adminCtx.firestore(), 'config', 'academic'), { currentAcademicYear: 2027 })
    ).resolves.toBeUndefined();
  });

  test('生徒メール (g26 / 大文字 G27 / 先頭ゼロ g09) はメール一致の生徒属性のみで自己作成でき、偽装・部分指定・上書きフラグは拒否される', async () => {
    const validCases = [
      { uid: 'stu-g26', email: 'g260123@shibaurafzk.com', entryYearCode: 26, cohortYear: 2026 },
      { uid: 'stu-G27', email: 'G270456@shibaurafzk.com', entryYearCode: 27, cohortYear: 2027 },
      { uid: 'stu-g09', email: 'g090007@shibaurafzk.com', entryYearCode: 9, cohortYear: 2009 },
    ];

    for (const c of validCases) {
      const ctx = testEnv.authenticatedContext(c.uid, { email: c.email });
      const ref = doc(ctx.firestore(), 'users', c.uid);
      await expect(
        setDoc(ref, {
          ...buildBaseSelfCreateUserPayload(c.uid, c.email),
          roleCategory: 'student',
          entryYearCode: c.entryYearCode,
          cohortYear: c.cohortYear,
        })
      ).resolves.toBeUndefined();
    }

    // 年度偽装 (g26 が 25 期や不整合 cohortYear を申告)
    const forgeYearCtx = testEnv.authenticatedContext('forge-year', {
      email: 'g260999@shibaurafzk.com',
    });
    const forgeYearRef = doc(forgeYearCtx.firestore(), 'users', 'forge-year');
    await expect(
      setDoc(forgeYearRef, {
        ...buildBaseSelfCreateUserPayload('forge-year', 'g260999@shibaurafzk.com'),
        roleCategory: 'student',
        entryYearCode: 25,
        cohortYear: 2025,
      })
    ).rejects.toThrow();
    await expect(
      setDoc(forgeYearRef, {
        ...buildBaseSelfCreateUserPayload('forge-year', 'g260999@shibaurafzk.com'),
        roleCategory: 'student',
        entryYearCode: 26,
        cohortYear: 2025,
      })
    ).rejects.toThrow();

    // 教員ロール偽装 (ドキュメント内 email を偽装してもトークン基準で拒否)
    await expect(
      setDoc(forgeYearRef, {
        ...buildBaseSelfCreateUserPayload('forge-year', 'teacher@shibaurafzk.com'),
        roleCategory: 'teacher',
        entryYearCode: null,
        cohortYear: null,
      })
    ).rejects.toThrow();

    // 部分指定 (1個または2個のみ) は拒否
    await expect(
      setDoc(forgeYearRef, {
        ...buildBaseSelfCreateUserPayload('forge-year', 'g260999@shibaurafzk.com'),
        roleCategory: 'student',
      })
    ).rejects.toThrow();
    await expect(
      setDoc(forgeYearRef, {
        ...buildBaseSelfCreateUserPayload('forge-year', 'g260999@shibaurafzk.com'),
        roleCategory: 'student',
        entryYearCode: 26,
      })
    ).rejects.toThrow();

    // roleCategoryOverridden の自己申告は値に関わらず拒否
    for (const overriddenValue of [true, false]) {
      await expect(
        setDoc(forgeYearRef, {
          ...buildBaseSelfCreateUserPayload('forge-year', 'g260999@shibaurafzk.com'),
          roleCategory: 'student',
          entryYearCode: 26,
          cohortYear: 2026,
          roleCategoryOverridden: overriddenValue,
        })
      ).rejects.toThrow();
    }
  });

  test('非 gYY 学校メールおよび appAccess 外部メールは教員属性のみで自己作成でき、生徒偽装は拒否される', async () => {
    const teacherAccounts = [
      { uid: 'school-teacher', token: { email: 'teacher@shibaurafzk.com' } },
      { uid: 'external-invited', token: { email: 'bob@example.com', appAccess: true } },
      { uid: 'external-g26-like', token: { email: 'g26external@example.com', appAccess: true } },
    ];

    for (const account of teacherAccounts) {
      const ctx = testEnv.authenticatedContext(account.uid, account.token);
      const ref = doc(ctx.firestore(), 'users', account.uid);

      // 生徒偽装は拒否
      await expect(
        setDoc(ref, {
          ...buildBaseSelfCreateUserPayload(account.uid, account.token.email),
          roleCategory: 'student',
          entryYearCode: 26,
          cohortYear: 2026,
        })
      ).rejects.toThrow();

      // 非 null 年度の混入は拒否
      await expect(
        setDoc(ref, {
          ...buildBaseSelfCreateUserPayload(account.uid, account.token.email),
          roleCategory: 'teacher',
          entryYearCode: 26,
          cohortYear: null,
        })
      ).rejects.toThrow();

      // 正規の教員属性で成功
      await expect(
        setDoc(ref, {
          ...buildBaseSelfCreateUserPayload(account.uid, account.token.email),
          roleCategory: 'teacher',
          entryYearCode: null,
          cohortYear: null,
        })
      ).resolves.toBeUndefined();
    }
  });

  test('旧形式での自己作成互換・初回1回限りの自己バックフィル・再変更禁止・管理者上書き保護が機能する', async () => {
    const legacyStudentId = 'legacy-g26';
    const legacyStudentEmail = 'g261111@shibaurafzk.com';
    const studentCtx = testEnv.authenticatedContext(legacyStudentId, {
      email: legacyStudentEmail,
    });
    const studentRef = doc(studentCtx.firestore(), 'users', legacyStudentId);

    // 1. 学年属性3フィールドなしの旧形式自己作成は引き続き成功
    await expect(
      setDoc(studentRef, buildBaseSelfCreateUserPayload(legacyStudentId, legacyStudentEmail))
    ).resolves.toBeUndefined();

    // 2. 不正値や部分フィールドでの自己バックフィルは拒否
    await expect(
      updateDoc(studentRef, {
        roleCategory: 'teacher',
        entryYearCode: null,
        cohortYear: null,
      })
    ).rejects.toThrow();
    await expect(
      updateDoc(studentRef, {
        roleCategory: 'student',
        entryYearCode: 26,
      })
    ).rejects.toThrow();

    // 3. 初回1回の正規自己バックフィル（lastLoginAt 同時更新を含む）は成功
    await expect(
      setDoc(
        studentRef,
        {
          lastLoginAt: '2026-04-02T00:00:00.000Z',
          roleCategory: 'student',
          entryYearCode: 26,
          cohortYear: 2026,
        },
        { merge: true }
      )
    ).resolves.toBeUndefined();

    // 4. バックフィル完了後は roleCategory / entryYearCode / cohortYear / roleCategoryOverridden を変更不可
    await expect(
      updateDoc(studentRef, {
        roleCategory: 'teacher',
        entryYearCode: null,
        cohortYear: null,
      })
    ).rejects.toThrow();
    await expect(
      updateDoc(studentRef, {
        entryYearCode: 25,
        cohortYear: 2025,
      })
    ).rejects.toThrow();
    await expect(
      updateDoc(studentRef, {
        roleCategoryOverridden: true,
      })
    ).rejects.toThrow();

    // 通常の lastLoginAt / 利用規約同意更新は引き続き可能
    await expect(
      updateDoc(studentRef, {
        lastLoginAt: '2026-04-03T00:00:00.000Z',
        hasAgreedToTerms: true,
      })
    ).resolves.toBeUndefined();

    // 教員アカウントでも旧形式自己作成 → 初回1回の自己バックフィルが成功し、以後の変更は拒否される
    const legacyTeacherId = 'legacy-teacher';
    const legacyTeacherEmail = 'teacher2@shibaurafzk.com';
    const teacherCtx = testEnv.authenticatedContext(legacyTeacherId, {
      email: legacyTeacherEmail,
    });
    const teacherRef = doc(teacherCtx.firestore(), 'users', legacyTeacherId);
    await expect(
      setDoc(teacherRef, buildBaseSelfCreateUserPayload(legacyTeacherId, legacyTeacherEmail))
    ).resolves.toBeUndefined();
    await expect(
      setDoc(
        teacherRef,
        {
          lastLoginAt: '2026-04-02T00:00:00.000Z',
          roleCategory: 'teacher',
          entryYearCode: null,
          cohortYear: null,
        },
        { merge: true }
      )
    ).resolves.toBeUndefined();
    await expect(
      updateDoc(teacherRef, {
        roleCategory: 'student',
        entryYearCode: 26,
        cohortYear: 2026,
      })
    ).rejects.toThrow();

    // 5. 管理者が roleCategoryOverridden: true を設定している場合、roleCategory 未設定でも初回バックフィル不可
    const overriddenId = 'overridden-g26';
    const overriddenEmail = 'g262222@shibaurafzk.com';
    await testEnv.withSecurityRulesDisabled(async (context) => {
      await setDoc(doc(context.firestore(), 'users', overriddenId), {
        ...buildBaseSelfCreateUserPayload(overriddenId, overriddenEmail),
        roleCategoryOverridden: true,
      });
    });

    const overriddenCtx = testEnv.authenticatedContext(overriddenId, {
      email: overriddenEmail,
    });
    const overriddenRef = doc(overriddenCtx.firestore(), 'users', overriddenId);
    await expect(
      setDoc(
        overriddenRef,
        {
          lastLoginAt: '2026-04-02T00:00:00.000Z',
          roleCategory: 'student',
          entryYearCode: 26,
          cohortYear: 2026,
        },
        { merge: true }
      )
    ).rejects.toThrow();

    // 管理者は roleCategory / entryYearCode / cohortYear / roleCategoryOverridden を自由に更新可能
    const adminCtx = testEnv.authenticatedContext(adminId, { admin: true });
    await expect(
      updateDoc(doc(adminCtx.firestore(), 'users', overriddenId), {
        roleCategory: 'teacher',
        entryYearCode: null,
        cohortYear: null,
        roleCategoryOverridden: true,
      })
    ).resolves.toBeUndefined();
  });
});
