import React, { createContext, useContext, useEffect, useState } from 'react';
import { 
  User, 
  onAuthStateChanged, 
  signInWithPopup, 
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  updateProfile,
  sendPasswordResetEmail,
  signOut as fbSignOut 
} from 'firebase/auth';
import { doc, setDoc, serverTimestamp, getDoc, collection, onSnapshot } from 'firebase/firestore';
import { auth, googleProvider, db } from '../firebase/config';
import { BANGALORE_COLLEGE_DOMAINS, getCollegeName } from '../data/colleges';
import { UserProfile, WhitelistedDomain } from '../types';
import { syncWhitelistedDomains } from '../services/adminService';

interface ValidationResult {
  isValid: boolean;
  domain: string;
  isPersonalProvider: boolean;
  message?: string;
}

interface AuthContextType {
  currentUser: User | null;
  userProfile: UserProfile | null;
  loading: boolean;
  error: string | null;
  whitelistDomains: string[];
  whitelistedEntries: WhitelistedDomain[];
  isAuthorizedDomain: boolean;
  validateCollegeDomain: (email: string | null | undefined) => ValidationResult;
  loginWithGoogle: () => Promise<boolean>;
  signupWithEmail: (email: string, pass: string, name?: string) => Promise<boolean>;
  loginWithEmail: (email: string, pass: string) => Promise<boolean>;
  resetPassword: (email: string) => Promise<boolean>;
  loginAsDemoStudent: (collegeDomain?: string) => void;
  logout: () => Promise<void>;
  clearError: () => void;
  setError: (err: string | null) => void;
}

export const PERSONAL_EMAIL_PROVIDERS = [
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'outlook.com',
  'hotmail.com',
  'icloud.com',
  'protonmail.com',
  'aol.com',
  'zoho.com',
  'ymail.com',
  'mail.com',
  'live.com',
  'msn.com'
];

export const RESTRICTED_ERROR_MESSAGE = 
  "Access Restricted: Please use your official institutional email address (e.g., yourname@cmrit.ac.in). Personal email providers like Gmail are not permitted.";

function formatAuthError(err: any, mode: 'signin' | 'signup' | 'reset'): string {
  const code = err?.code || '';
  if (code === 'auth/operation-not-allowed') {
    return 'Email/Password Sign-In is not enabled yet in Firebase Console (Authentication > Sign-in method > Enable Email/Password). Please enable it or use Google Sign-In.';
  }
  if (code === 'auth/invalid-email') {
    return 'Please enter a valid college email address (e.g., yourname@cmrit.ac.in), not a plain username.';
  }
  if (code === 'auth/email-already-in-use') {
    return 'This college email is already registered. Switch to the Sign In tab (or use Google Sign-In if you registered with Google).';
  }
  if (code === 'auth/weak-password') {
    return 'Password should be at least 6 characters.';
  }
  if (code === 'auth/user-not-found' || code === 'auth/wrong-password' || code === 'auth/invalid-credential') {
    return mode === 'signin'
      ? 'Incorrect college email or password—or this account has not been registered yet. If this is your first time, switch to "Register Account" (or click Sign In via Google).'
      : 'Invalid credentials provided. Please check your college email and password.';
  }
  if (code === 'auth/too-many-requests') {
    return 'Too many failed attempts. Please wait a minute or reset your password.';
  }
  if (code === 'auth/network-request-failed') {
    return 'Network error while reaching Firebase Authentication. Check your internet connection and retry.';
  }
  return err?.message || 'Authentication failed. Please try again.';
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const [dynamicWhitelist, setDynamicWhitelist] = useState<string[]>(BANGALORE_COLLEGE_DOMAINS);
  const [whitelistedEntries, setWhitelistedEntries] = useState<WhitelistedDomain[]>([]);

  // Dynamic Firestore Listener for 'whitelisted_domains'
  useEffect(() => {
    if (!db) return;
    let isMounted = true;
    try {
      const domainsCol = collection(db, 'whitelisted_domains');
      const unsubscribe = onSnapshot(domainsCol, async (snapshot) => {
        if (!isMounted) return;

        if (snapshot.empty) {
          await syncWhitelistedDomains();
          return;
        }

        const entries: WhitelistedDomain[] = [];
        const activeDomains: string[] = [];

        snapshot.docs.forEach((docSnap) => {
          const data = docSnap.data();
          const dom = (data.domain || docSnap.id).toLowerCase().trim();
          const status = data.status === 'disabled' ? 'disabled' : 'active';
          
          entries.push({
            domain: dom,
            collegeName: data.collegeName || getCollegeName(dom),
            status,
            addedAt: data.addedAt
          });

          if (status === 'active') {
            activeDomains.push(dom);
          }
        });

        if (isMounted) {
          setWhitelistedEntries(entries);
          if (activeDomains.length > 0) {
            setDynamicWhitelist(activeDomains);
          }
        }
      }, (err) => {
        console.warn('whitelisted_domains subscription notice, using fallback list:', err.message);
      });

      return () => {
        isMounted = false;
        unsubscribe();
      };
    } catch {
      console.warn('Firestore whitelisted_domains initialization notice');
    }
  }, []);

  const validateCollegeDomain = (email: string | null | undefined): ValidationResult => {
    if (!email) {
      return { isValid: false, domain: '', isPersonalProvider: false, message: 'Please enter your official college email address.' };
    }

    const lower = email.toLowerCase().trim();
    const parts = lower.split('@');
    if (parts.length !== 2 || !parts[0] || !parts[1].includes('.')) {
      return {
        isValid: false,
        domain: '',
        isPersonalProvider: false,
        message: 'Please enter your full official college email (e.g., yourname@cmrit.ac.in), not a plain username.'
      };
    }

    const domain = parts[1].trim();

    if (PERSONAL_EMAIL_PROVIDERS.includes(domain)) {
      return {
        isValid: false,
        domain,
        isPersonalProvider: true,
        message: RESTRICTED_ERROR_MESSAGE
      };
    }

    const activeList = dynamicWhitelist.length > 0 ? dynamicWhitelist : BANGALORE_COLLEGE_DOMAINS;
    const isApproved = activeList.includes(domain);

    if (!isApproved) {
      return {
        isValid: false,
        domain,
        isPersonalProvider: false,
        message: RESTRICTED_ERROR_MESSAGE
      };
    }

    return { isValid: true, domain, isPersonalProvider: false };
  };

  // Sync user profile with Firestore users collection while preserving saved profile fields
  const syncUserMetadata = async (user: User, domain: string, customName?: string) => {
    try {
      const userRef = doc(db, 'users', user.uid);
      const userDoc = await getDoc(userRef);
      const collegeName = getCollegeName(domain);
      const existingData = userDoc.exists() ? userDoc.data() : null;

      const resolvedName =
        customName?.trim() ||
        user.displayName ||
        existingData?.displayName ||
        `${collegeName} Student`;

      if (!userDoc.exists()) {
        await setDoc(userRef, {
          uid: user.uid,
          email: user.email || '',
          collegeDomain: domain,
          collegeName,
          displayName: resolvedName,
          accountType: 'real',
          isBot: false,
          role: 'student',
          branch: 'Computer Science & Engineering',
          year: 'Final Year (2026 Batch)',
          registeredAt: serverTimestamp(),
          lastLoginAt: serverTimestamp()
        }, { merge: true });
      } else {
        const updateFields: Record<string, any> = {
          lastLoginAt: serverTimestamp(),
          accountType: 'real',
          isBot: false
        };
        if (customName?.trim()) {
          updateFields.displayName = customName.trim();
        }
        await setDoc(userRef, updateFields, { merge: true });
      }

      const activeProfile: UserProfile = {
        uid: user.uid,
        email: user.email || '',
        displayName: resolvedName,
        collegeDomain: domain,
        collegeName,
        branch: existingData?.branch || 'Computer Science & Engineering',
        year: existingData?.year || 'Final Year (2026 Batch)',
        usn: existingData?.usn,
        role: existingData?.role === 'admin' ? 'admin' : 'student',
        accountType: 'real',
        isBot: false,
        submissionsCount: existingData?.submissionsCount ?? 0
      };

      setUserProfile(activeProfile);
    } catch (err) {
      console.warn('Firestore user metadata sync in fallback mode:', err);
    }
  };

  useEffect(() => {
    localStorage.removeItem('gradflow_demo_user');
    if (!auth) {
      setLoading(false);
      return;
    }

    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      if (user) {
        const validation = validateCollegeDomain(user.email);
        if (validation.isValid) {
          setCurrentUser(user);
          await syncUserMetadata(user, validation.domain);
          setError(null);
        } else {
          setError(validation.message || RESTRICTED_ERROR_MESSAGE);
          await fbSignOut(auth);
          setCurrentUser(null);
          setUserProfile(null);
        }
      } else {
        setCurrentUser(null);
        setUserProfile(null);
      }
      setLoading(false);
    });

    return () => unsubscribe();
  }, [dynamicWhitelist]);

  const loginWithGoogle = async (): Promise<boolean> => {
    setError(null);
    if (!auth) {
      setError('Firebase configuration is missing. Ensure firebase-applet-config.json is present or FIREBASE_API_KEY secret is set.');
      return false;
    }
    try {
      localStorage.removeItem('gradflow_demo_user');
      const result = await signInWithPopup(auth, googleProvider);
      const email = result.user.email;
      const validation = validateCollegeDomain(email);

      if (!validation.isValid) {
        setError(validation.message || RESTRICTED_ERROR_MESSAGE);
        await fbSignOut(auth);
        setCurrentUser(null);
        setUserProfile(null);
        return false;
      }

      await syncUserMetadata(result.user, validation.domain);
      return true;
    } catch (err: any) {
      console.error('Google Sign-In Error:', err);
      if (err.code === 'auth/popup-blocked') {
        setError('Popup was blocked by the browser. Please allow popups or use verified student email login.');
      } else if (err.code === 'auth/popup-closed-by-user') {
        setError('Sign-in cancelled. Please sign in with your college account.');
      } else {
        setError(err.message || 'Failed to authenticate via Google.');
      }
      return false;
    }
  };

  const signupWithEmail = async (email: string, pass: string, name?: string): Promise<boolean> => {
    setError(null);
    const cleanEmail = email.trim();
    const cleanName = name?.trim();
    const validation = validateCollegeDomain(cleanEmail);
    if (!validation.isValid) {
      setError(validation.message || RESTRICTED_ERROR_MESSAGE);
      return false;
    }

    if (!auth) {
      setError('Firebase configuration is missing. Ensure firebase-applet-config.json is present or FIREBASE_API_KEY secret is set.');
      return false;
    }

    try {
      localStorage.removeItem('gradflow_demo_user');
      const cred = await createUserWithEmailAndPassword(auth, cleanEmail, pass);
      if (cleanName) {
        await updateProfile(cred.user, { displayName: cleanName });
      }
      await syncUserMetadata(cred.user, validation.domain, cleanName);
      return true;
    } catch (err: any) {
      console.error('Email Signup Error:', err);
      setError(formatAuthError(err, 'signup'));
      return false;
    }
  };

  const loginWithEmail = async (email: string, pass: string): Promise<boolean> => {
    setError(null);
    const cleanEmail = email.trim();
    const validation = validateCollegeDomain(cleanEmail);
    if (!validation.isValid) {
      setError(validation.message || RESTRICTED_ERROR_MESSAGE);
      return false;
    }

    if (!auth) {
      setError('Firebase configuration is missing. Ensure firebase-applet-config.json is present or FIREBASE_API_KEY secret is set.');
      return false;
    }

    try {
      localStorage.removeItem('gradflow_demo_user');
      const cred = await signInWithEmailAndPassword(auth, cleanEmail, pass);
      await syncUserMetadata(cred.user, validation.domain);
      return true;
    } catch (err: any) {
      console.error('Email Login Error:', err);
      setError(formatAuthError(err, 'signin'));
      return false;
    }
  };

  const resetPassword = async (email: string): Promise<boolean> => {
    setError(null);
    const cleanEmail = email.trim();
    const validation = validateCollegeDomain(cleanEmail);
    if (!validation.isValid) {
      setError(validation.message || RESTRICTED_ERROR_MESSAGE);
      return false;
    }

    if (!auth) {
      setError('Firebase configuration is missing. Ensure firebase-applet-config.json is present or FIREBASE_API_KEY secret is set.');
      return false;
    }

    try {
      await sendPasswordResetEmail(auth, cleanEmail);
      return true;
    } catch (err: any) {
      console.error('Password Reset Error:', err);
      setError(formatAuthError(err, 'reset'));
      return false;
    }
  };

  const loginAsDemoStudent = (collegeDomain: string = 'cmrit.ac.in') => {
    const activeList = dynamicWhitelist.length > 0 ? dynamicWhitelist : BANGALORE_COLLEGE_DOMAINS;
    const domain = activeList.includes(collegeDomain) ? collegeDomain : 'cmrit.ac.in';
    const collegeName = getCollegeName(domain);
    const demoProfile: UserProfile = {
      uid: `demo-student-${domain.replace(/[^a-z0-9]/g, '-')}`,
      email: `student@${domain}`,
      displayName: `${collegeName} Student`,
      collegeDomain: domain,
      usn: `1BL22CS${Math.floor(100 + Math.random() * 900)}`,
      branch: 'Computer Science & Engineering',
      year: 'Final Year (2026 Batch)',
      role: 'student'
    };
    setUserProfile(demoProfile);
    localStorage.setItem('gradflow_demo_user', JSON.stringify(demoProfile));
    setError(null);
  };

  const logout = async () => {
    localStorage.removeItem('gradflow_demo_user');
    setUserProfile(null);
    setCurrentUser(null);
    try {
      if (auth) await fbSignOut(auth);
    } catch (err) {
      console.error('Sign-out error:', err);
    }
  };

  const clearError = () => setError(null);

  const isAuthorized = Boolean(
    (currentUser && validateCollegeDomain(currentUser.email).isValid) ||
    (userProfile && validateCollegeDomain(userProfile.email).isValid)
  );

  return (
    <AuthContext.Provider
      value={{
        currentUser,
        userProfile,
        loading,
        error,
        whitelistDomains: dynamicWhitelist,
        whitelistedEntries,
        isAuthorizedDomain: isAuthorized,
        validateCollegeDomain,
        loginWithGoogle,
        signupWithEmail,
        loginWithEmail,
        resetPassword,
        loginAsDemoStudent,
        logout,
        clearError,
        setError
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
