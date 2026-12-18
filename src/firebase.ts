import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  GoogleAuthProvider,
  getAuth,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  initializeFirestore,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Firestore,
  type Timestamp,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';
import type {
  UserPersonalizationSettings,
  WorkspaceNoteItem,
} from './desktop/authTypes.ts';
import {
  KALI_FILE_DOC_MAX_CHARS,
  makeKaliFileDocId,
} from './utils/kaliOffloadLogic.ts';

export const ALLOWED_OPERATOR_EMAILS = [
  'husniddinbohodirov22@gmail.com',
  'ismoilovshohjahon750@gmail.com',
] as const;

export function isAllowedOperatorEmail(email?: string | null): boolean {
  const clean = String(email || '').trim().toLowerCase();
  return ALLOWED_OPERATOR_EMAILS.includes(
    clean as (typeof ALLOWED_OPERATOR_EMAILS)[number],
  );
}

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);
export const auth = getAuth(app);

function initFirestoreClient(): Firestore {
  try {
    return initializeFirestore(
      app,
      {
        experimentalForceLongPolling: true,
        experimentalLongPollingOptions: { timeoutSeconds: 20 },
      },
      firebaseConfig.firestoreDatabaseId,
    );
  } catch {
    return getFirestore(app, firebaseConfig.firestoreDatabaseId);
  }
}

export const db = initFirestoreClient();
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection(): Promise<void> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}
void testConnection();

export async function signInWithAllowedGooglePopup(): Promise<{
  idToken: string;
  user: User;
}> {
  const credential = await signInWithPopup(auth, googleProvider);
  const user = credential.user;
  if (!user.email || !user.emailVerified || !isAllowedOperatorEmail(user.email)) {
    await signOut(auth).catch(() => {});
    throw new Error(
      'Ruxsat yo‘q: Bu tizimga faqat ruxsat berilgan ikkita email (husniddinbohodirov22@gmail.com va ismoilovshohjahon750@gmail.com) kirishi mumkin.',
    );
  }
  const idToken = await user.getIdToken();
  return { idToken, user };
}

export async function signOutFirebase(): Promise<void> {
  await signOut(auth).catch(() => {});
}

function timestampToIso(val: unknown): string {
  if (val && typeof val === 'object' && 'toDate' in val && typeof (val as Timestamp).toDate === 'function') {
    return (val as Timestamp).toDate().toISOString();
  }
  if (typeof val === 'string' && val) return val;
  return new Date().toISOString();
}

export async function syncProfileAndPrefsFromFirestore(
  uid: string,
  email: string,
  fallback: UserPersonalizationSettings,
): Promise<UserPersonalizationSettings> {
  const userPath = `users/${uid}`;
  const prefPath = `users/${uid}/preferences/main`;
  const userRef = doc(db, 'users', uid);
  const prefRef = doc(db, 'users', uid, 'preferences', 'main');

  let mergedFullName = fallback.fullName;
  let mergedTarget = fallback.preferredTarget;
  let mergedLang = fallback.language;

  try {
    const userSnap = await getDoc(userRef);
    if (!userSnap.exists()) {
      await setDoc(userRef, {
        uid,
        email: email.toLowerCase(),
        fullName: (fallback.fullName.trim() || 'Operator').slice(0, 80),
        preferredTarget: fallback.preferredTarget,
        language: fallback.language,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      const data = userSnap.data();
      if (typeof data.fullName === 'string' && data.fullName.trim()) {
        mergedFullName = data.fullName.trim();
      }
      if (data.preferredTarget === 'linux' || data.preferredTarget === 'real-win10') {
        mergedTarget = data.preferredTarget;
      }
      if (data.language === 'uz' || data.language === 'en' || data.language === 'ru') {
        mergedLang = data.language;
      }
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, userPath);
  }

  try {
    const prefSnap = await getDoc(prefRef);
    if (!prefSnap.exists()) {
      await setDoc(prefRef, {
        ownerUid: uid,
        preferredTarget: mergedTarget,
        assistantGreeting: (fallback.assistantGreeting.trim() || 'Salom!').slice(0, 160),
        responseTone: fallback.responseTone,
        themeAccent: fallback.themeAccent,
        autoOpenJarvis: Boolean(fallback.autoOpenJarvis),
        quickPrompts: fallback.quickPrompts.slice(0, 8),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      return {
        ...fallback,
        email: email.toLowerCase(),
        fullName: mergedFullName,
        preferredTarget: mergedTarget,
        language: mergedLang,
      };
    }

    const pData = prefSnap.data();
    return {
      email: email.toLowerCase(),
      fullName: mergedFullName,
      preferredTarget:
        pData.preferredTarget === 'real-win10' || pData.preferredTarget === 'linux'
          ? pData.preferredTarget
          : mergedTarget,
      language: mergedLang,
      assistantGreeting:
        typeof pData.assistantGreeting === 'string' && pData.assistantGreeting.trim()
          ? pData.assistantGreeting.trim()
          : fallback.assistantGreeting,
      responseTone:
        pData.responseTone === 'concise' || pData.responseTone === 'technical' || pData.responseTone === 'jarvis'
          ? pData.responseTone
          : fallback.responseTone,
      themeAccent:
        pData.themeAccent === 'emerald' || pData.themeAccent === 'violet' || pData.themeAccent === 'cyan'
          ? pData.themeAccent
          : fallback.themeAccent,
      autoOpenJarvis:
        typeof pData.autoOpenJarvis === 'boolean' ? pData.autoOpenJarvis : fallback.autoOpenJarvis,
      quickPrompts: Array.isArray(pData.quickPrompts)
        ? pData.quickPrompts.map(String).filter(Boolean).slice(0, 8)
        : fallback.quickPrompts,
      updatedAt: timestampToIso(pData.updatedAt),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, prefPath);
  }
}

export async function savePreferencesToFirestore(
  uid: string,
  email: string,
  settings: UserPersonalizationSettings,
): Promise<void> {
  const userPath = `users/${uid}`;
  const prefPath = `users/${uid}/preferences/main`;
  const userRef = doc(db, 'users', uid);
  const prefRef = doc(db, 'users', uid, 'preferences', 'main');

  try {
    const userSnap = await getDoc(userRef);
    if (!userSnap.exists()) {
      await setDoc(userRef, {
        uid,
        email: email.toLowerCase(),
        fullName: (settings.fullName.trim() || 'Operator').slice(0, 80),
        preferredTarget: settings.preferredTarget,
        language: settings.language,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(userRef, {
        fullName: (settings.fullName.trim() || 'Operator').slice(0, 80),
        preferredTarget: settings.preferredTarget,
        language: settings.language,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, userPath);
  }

  try {
    const prefSnap = await getDoc(prefRef);
    const cleanPrompts = settings.quickPrompts
      .map((q) => q.trim().slice(0, 200))
      .filter(Boolean)
      .slice(0, 8);
    if (!prefSnap.exists()) {
      await setDoc(prefRef, {
        ownerUid: uid,
        preferredTarget: settings.preferredTarget,
        assistantGreeting: (settings.assistantGreeting.trim() || 'Salom!').slice(0, 160),
        responseTone: settings.responseTone,
        themeAccent: settings.themeAccent,
        autoOpenJarvis: Boolean(settings.autoOpenJarvis),
        quickPrompts: cleanPrompts,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(prefRef, {
        preferredTarget: settings.preferredTarget,
        assistantGreeting: (settings.assistantGreeting.trim() || 'Salom!').slice(0, 160),
        responseTone: settings.responseTone,
        themeAccent: settings.themeAccent,
        autoOpenJarvis: Boolean(settings.autoOpenJarvis),
        quickPrompts: cleanPrompts,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, prefPath);
  }
}

export function subscribeToUserNotes(
  uid: string,
  onNotes: (notes: WorkspaceNoteItem[]) => void,
  onError?: (err: Error) => void,
): () => void {
  const notesPath = `users/${uid}/notes`;
  const q = query(
    collection(db, 'users', uid, 'notes'),
    where('ownerUid', '==', uid),
    limit(50),
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const items: WorkspaceNoteItem[] = snapshot.docs.map((d) => {
        const data = d.data();
        return {
          id: d.id,
          title: String(data.title || ''),
          content: String(data.content || ''),
          category:
            data.category === 'task' || data.category === 'command' ? data.category : 'note',
          pinned: Boolean(data.pinned),
          createdAt: timestampToIso(data.createdAt),
          updatedAt: timestampToIso(data.updatedAt),
        };
      });
      items.sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return b.updatedAt.localeCompare(a.updatedAt);
      });
      onNotes(items);
    },
    (error) => {
      try {
        handleFirestoreError(error, OperationType.LIST, notesPath);
      } catch (wrapped) {
        if (onError) onError(wrapped as Error);
      }
    },
  );
}

export async function saveUserNoteToFirestore(
  uid: string,
  note: { id?: string; title: string; content: string; category: 'task' | 'command' | 'note'; pinned: boolean },
): Promise<string> {
  const noteId =
    note.id && /^[a-zA-Z0-9_-]{1,64}$/.test(note.id)
      ? note.id
      : `note-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const notePath = `users/${uid}/notes/${noteId}`;
  const noteRef = doc(db, 'users', uid, 'notes', noteId);
  try {
    const existing = await getDoc(noteRef);
    if (!existing.exists()) {
      await setDoc(noteRef, {
        ownerUid: uid,
        title: note.title.trim().slice(0, 120),
        content: note.content.trim().slice(0, 2000),
        category: note.category,
        pinned: Boolean(note.pinned),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(noteRef, {
        title: note.title.trim().slice(0, 120),
        content: note.content.trim().slice(0, 2000),
        category: note.category,
        pinned: Boolean(note.pinned),
        updatedAt: serverTimestamp(),
      });
    }
    return noteId;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, notePath);
  }
}

export async function deleteUserNoteFromFirestore(uid: string, noteId: string): Promise<void> {
  const notePath = `users/${uid}/notes/${noteId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'notes', noteId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, notePath);
  }
}

export interface KaliCloudFileItem {
  id: string;
  fileName: string;
  originalPath: string;
  content: string;
  sizeBytes: number;
  offloadedFromLocal: boolean;
  createdAt: string;
  updatedAt: string;
}

export async function ensureUserProfileDocForCloud(
  uid: string,
  email: string,
  fullName: string,
): Promise<void> {
  const userPath = `users/${uid}`;
  const userRef = doc(db, 'users', uid);
  try {
    const snap = await getDoc(userRef);
    if (!snap.exists()) {
      await setDoc(userRef, {
        uid,
        email: email.trim().toLowerCase(),
        fullName: (fullName || 'Kali Operator').trim().slice(0, 80),
        preferredTarget: 'linux',
        language: 'uz',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, userPath);
  }
}

export async function listKaliFilesFromFirestore(uid: string): Promise<KaliCloudFileItem[]> {
  const filesPath = `users/${uid}/kaliFiles`;
  try {
    const q = query(
      collection(db, 'users', uid, 'kaliFiles'),
      where('ownerUid', '==', uid),
      limit(50),
    );
    const snap = await getDocs(q);
    const items: KaliCloudFileItem[] = snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        fileName: String(data.fileName || ''),
        originalPath: String(data.originalPath || ''),
        content: String(data.content || ''),
        sizeBytes: Number(data.sizeBytes || 0),
        offloadedFromLocal: Boolean(data.offloadedFromLocal),
        createdAt: timestampToIso(data.createdAt),
        updatedAt: timestampToIso(data.updatedAt),
      };
    });
    items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return items;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, filesPath);
  }
}

export async function saveKaliFileToFirestore(
  uid: string,
  email: string,
  fullName: string,
  file: {
    fileName: string;
    originalPath: string;
    content: string;
    sizeBytes: number;
    offloadedFromLocal: boolean;
  },
): Promise<string> {
  await ensureUserProfileDocForCloud(uid, email, fullName);
  const fileId = makeKaliFileDocId(file.originalPath);
  const filePath = `users/${uid}/kaliFiles/${fileId}`;
  const fileRef = doc(db, 'users', uid, 'kaliFiles', fileId);

  const safeContent = file.content.slice(0, KALI_FILE_DOC_MAX_CHARS);
  const safeSize = Math.max(
    0,
    Math.min(KALI_FILE_DOC_MAX_CHARS, Math.round(file.sizeBytes || safeContent.length)),
  );
  const safeName = file.fileName.trim().slice(0, 120) || 'kali-file';
  const safeOrigPath = file.originalPath.trim().slice(0, 240);

  try {
    const existing = await getDoc(fileRef);
    if (!existing.exists()) {
      await setDoc(fileRef, {
        ownerUid: uid,
        fileName: safeName,
        originalPath: safeOrigPath,
        content: safeContent,
        sizeBytes: safeSize,
        offloadedFromLocal: Boolean(file.offloadedFromLocal),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      await updateDoc(fileRef, {
        fileName: safeName,
        originalPath: safeOrigPath,
        content: safeContent,
        sizeBytes: safeSize,
        offloadedFromLocal: Boolean(file.offloadedFromLocal),
        updatedAt: serverTimestamp(),
      });
    }
    return fileId;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, filePath);
  }
}

export async function deleteKaliFileFromFirestore(uid: string, fileId: string): Promise<void> {
  const filePath = `users/${uid}/kaliFiles/${fileId}`;
  try {
    await deleteDoc(doc(db, 'users', uid, 'kaliFiles', fileId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, filePath);
  }
}
