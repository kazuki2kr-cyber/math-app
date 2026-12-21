'use client';

import React, { createContext, useContext, useEffect, useState } from 'react';
import {
  GoogleAuthProvider,
  signInWithPopup,
  signOut as firebaseSignOut,
  onAuthStateChanged,
} from 'firebase/auth';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { auth, db } from '@/lib/firebase';
import {
  AcademicRoleCategory,
  calculateStudentGrade,
  classifyAccountByEmail,
  DEFAULT_ACADEMIC_YEAR,
  normalizeAcademicYear,
  resolveEffectiveAcademicProfile,
} from '@/lib/academicGrade';
import { CURRENT_PRIVACY_POLICY_VERSION, CURRENT_TERMS_VERSION } from '@/lib/legal';
import { clearScratchAttemptsForUser } from '@/lib/scratchPaperStorage';
import { useRouter } from 'next/navigation';

interface UserData {
  uid: string;
  email: string;
  displayName: string;
  createdAt?: string;
  lastLoginAt?: string;
  xp?: number;
  icon?: string;
  hasAgreedToTerms?: boolean;
  termsVersion?: string;
  privacyPolicyVersion?: string;
  legalAgreedAt?: string;
  isAdmin?: boolean;
  appAccess?: boolean;
  roleCategory?: AcademicRoleCategory;
  entryYearCode?: number | null;
  cohortYear?: number | null;
  roleCategoryOverridden?: boolean;
}

interface AuthContextType {
  user: UserData | null;
  loading: boolean;
  isAdmin: boolean;
  academicYear: number;
  studentGrade: number | null;
  isTeacher: boolean;
  loginWithGoogle: () => Promise<void>;
  loginForEmulator?: () => Promise<void>;
  loginForAdminEmulator?: () => Promise<void>;
  logout: () => Promise<void>;
  agreeToTerms: () => Promise<void>;
  error: string | null;
}

const AuthContext = createContext<AuthContextType>({
  user: null,
  loading: true,
  isAdmin: false,
  academicYear: DEFAULT_ACADEMIC_YEAR,
  studentGrade: null,
  isTeacher: false,
  loginWithGoogle: async () => {},
  logout: async () => {},
  agreeToTerms: async () => {},
  error: null,
});

export const useAuth = () => useContext(AuthContext);

export const AuthProvider = ({ children }: { children: React.ReactNode }) => {
  const [user, setUser] = useState<UserData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [academicYear, setAcademicYear] = useState<number>(DEFAULT_ACADEMIC_YEAR);
  const router = useRouter();

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (firebaseUser) => {
      if (firebaseUser) {
        // ドメイン制限チェック
        const email = firebaseUser.email || '';
        const isAllowedDomain = email.endsWith('@shibaurafzk.com');
        let tokenResult = await firebaseUser.getIdTokenResult(true);
        let isIndividualAllowed = tokenResult.claims.admin === true || tokenResult.claims.appAccess === true;

        if (!isAllowedDomain && !isIndividualAllowed) {
          try {
            const functions = getFunctions(undefined, 'us-central1');
            const claimAppAccessFromInvite = httpsCallable(functions, 'claimAppAccessFromInvite');
            const result: any = await claimAppAccessFromInvite({});
            if (result.data?.granted === true) {
              tokenResult = await firebaseUser.getIdTokenResult(true);
              isIndividualAllowed = tokenResult.claims.admin === true || tokenResult.claims.appAccess === true;
            }
          } catch (claimErr) {
            console.warn('Failed to claim app access invite:', claimErr);
          }
        }

        if (!isAllowedDomain && !isIndividualAllowed) {
          console.warn('Unauthorized domain. Signing out.');
          await firebaseSignOut(auth);
          setError('@shibaurafzk.com のGoogleアカウント、または管理者が許可したGoogleアカウントでログインしてください。');
          setUser(null);
          setIsAdmin(false);
          setLoading(false);
          return;
        }

        try {
          // Check if user exists in Firestore and read academic year config
          const userRef = doc(db, 'users', firebaseUser.uid);
          const [userSnap, academicSnap] = await Promise.all([
            getDoc(userRef),
            getDoc(doc(db, 'config', 'academic')).catch(() => null),
          ]);
          const resolvedAcademicYear =
            academicSnap && academicSnap.exists()
              ? normalizeAcademicYear(academicSnap.data()?.currentAcademicYear)
              : DEFAULT_ACADEMIC_YEAR;
          setAcademicYear(resolvedAcademicYear);

          const emailClassification = classifyAccountByEmail(firebaseUser.email);
          const userData: UserData = {
            uid: firebaseUser.uid,
            email: firebaseUser.email || '',
            displayName: firebaseUser.displayName || '名無し',
            lastLoginAt: new Date().toISOString(),
          };

          let finalUserData: any;

          if (!userSnap.exists()) {
            // Create new user profile with email-derived academic classification
            finalUserData = {
              ...userData,
              createdAt: new Date().toISOString(),
              xp: 0,
              icon: '📐',
              hasAgreedToTerms: false,
              termsVersion: null,
              privacyPolicyVersion: null,
              legalAgreedAt: null,
              isAdmin: false,
              roleCategory: emailClassification.roleCategory,
              entryYearCode: emailClassification.entryYearCode,
              cohortYear: emailClassification.cohortYear,
            };
            await setDoc(userRef, finalUserData);
          } else {
            // Update last login and backfill academic classification if not yet populated
            const existingData = userSnap.data() || {};
            const effectiveProfile = resolveEffectiveAcademicProfile(existingData, firebaseUser.email);
            const canClientBackfillAcademic =
              (existingData.roleCategory === undefined || existingData.roleCategory === null)
              && existingData.roleCategoryOverridden !== true;

            finalUserData = {
              ...userData,
              ...existingData,
              roleCategory: effectiveProfile.roleCategory,
              entryYearCode: effectiveProfile.entryYearCode,
              cohortYear: effectiveProfile.cohortYear,
              roleCategoryOverridden: effectiveProfile.overridden,
            };
            if (finalUserData.xp === undefined) finalUserData.xp = 0;
            if (finalUserData.icon === undefined) finalUserData.icon = '📐';
            if (finalUserData.hasAgreedToTerms === undefined) finalUserData.hasAgreedToTerms = false;
            const lastLogin = existingData.lastLoginAt ? new Date(existingData.lastLoginAt).getTime() : 0;
            const shouldWriteLastLogin = Date.now() - lastLogin > 3_600_000;
            if (canClientBackfillAcademic || shouldWriteLastLogin) {
              const mergeUpdates: Record<string, unknown> = {
                lastLoginAt: userData.lastLoginAt,
              };
              if (canClientBackfillAcademic) {
                mergeUpdates.roleCategory = emailClassification.roleCategory;
                mergeUpdates.entryYearCode = emailClassification.entryYearCode;
                mergeUpdates.cohortYear = emailClassification.cohortYear;
              }
              await setDoc(userRef, mergeUpdates, { merge: true });
            }
          }

          // Check admin custom claim
          const adminClaim = !!tokenResult.claims.admin;
          setIsAdmin(adminClaim);

          setUser({ ...finalUserData, isAdmin: adminClaim, appAccess: !!tokenResult.claims.appAccess } as UserData);
          setError(null);
        } catch (err) {
          console.error('Firestore user fetch/create error:', err);
          setError(`ユーザー情報の取得に失敗しました。: ${String(err)}`);
        }
      } else {
        setUser(null);
        setIsAdmin(false);
      }
      setLoading(false);
    });

    return () => unsubscribe();
  }, []);

  const loginWithGoogle = async () => {
    setError(null);
    setLoading(true);
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({
      hd: 'shibaurafzk.com', // Hint to Google sign-in to prefer this domain
    });

    try {
      await signInWithPopup(auth, provider);
      router.push('/');
    } catch (err: any) {
      console.error('Login popup error:', err);
      // Ignore user-closed popup error
      if (err.code !== 'auth/popup-closed-by-user') {
        setError(err.message || 'ログインに失敗しました。');
      }
      setLoading(false);
    }
  };

  const loginForEmulator = async () => {
    if (process.env.NEXT_PUBLIC_USE_FIREBASE_EMULATOR !== 'true') return;
    setError(null);
    setLoading(true);
    try {
      const { signInWithEmailAndPassword, createUserWithEmailAndPassword } = await import('firebase/auth');
      const testEmail = 'g26test@shibaurafzk.com';
      const testPass = 'emulator-test-password';
      try {
        await signInWithEmailAndPassword(auth, testEmail, testPass);
      } catch (err: any) {
        if (err.code === 'auth/user-not-found' || err.code === 'auth/invalid-credential') {
          try {
            await createUserWithEmailAndPassword(auth, testEmail, testPass);
          } catch (createErr: any) {
            if (createErr.code !== 'auth/email-already-in-use') {
              throw createErr;
            }
            await signInWithEmailAndPassword(auth, testEmail, testPass);
          }
        } else {
          throw err;
        }
      }
      router.push('/');
    } catch (err: any) {
      console.error('Emulator Login error:', err);
      setError(err.message || 'エミュレータログインに失敗しました。');
      setLoading(false);
    }
  };

  const loginForAdminEmulator = async () => {
    if (process.env.NEXT_PUBLIC_USE_FIREBASE_EMULATOR !== 'true') return;
    setError(null);
    setLoading(true);
    try {
      const { signInWithEmailAndPassword, createUserWithEmailAndPassword } = await import('firebase/auth');
      const adminEmail = 'admin@shibaurafzk.com';
      const adminPass = 'admin-test-password';
      try {
        await signInWithEmailAndPassword(auth, adminEmail, adminPass);
      } catch (err: any) {
        if (err.code === 'auth/user-not-found' || err.code === 'auth/invalid-credential') {
          await createUserWithEmailAndPassword(auth, adminEmail, adminPass);
        } else {
          throw err;
        }
      }
      router.push('/');
    } catch (err: any) {
      console.error('Admin emulator login error:', err);
      setError(err.message || '管理者ログインに失敗しました。');
      setLoading(false);
    }
  };

  const logout = async () => {
    setLoading(true);
    if (user?.uid) await clearScratchAttemptsForUser(user.uid);
    await firebaseSignOut(auth);
    router.push('/login');
    setLoading(false);
  };

  const agreeToTerms = async () => {
    if (user) {
      try {
        const userRef = doc(db, 'users', user.uid);
        const legalAgreedAt = new Date().toISOString();
        const agreement = {
          hasAgreedToTerms: true,
          termsVersion: CURRENT_TERMS_VERSION,
          privacyPolicyVersion: CURRENT_PRIVACY_POLICY_VERSION,
          legalAgreedAt,
        };
        await setDoc(userRef, agreement, { merge: true });
        setUser({ ...user, ...agreement });
      } catch (err) {
        console.error('Failed to update agreement status', err);
      }
    }
  };

  const effectiveAcademicProfile = user
    ? resolveEffectiveAcademicProfile(user as unknown as Record<string, unknown>, user.email)
    : null;
  const isTeacher = effectiveAcademicProfile?.roleCategory === 'teacher';
  const studentGrade =
    effectiveAcademicProfile?.roleCategory === 'student'
      ? calculateStudentGrade(effectiveAcademicProfile.cohortYear, academicYear)
      : null;

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        isAdmin,
        academicYear,
        studentGrade,
        isTeacher,
        loginWithGoogle,
        loginForEmulator,
        loginForAdminEmulator,
        logout,
        agreeToTerms,
        error,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};
