import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { onAuthStateChanged, type User as FirebaseUser } from 'firebase/auth';
import {
  CheckCircle2,
  Cloud,
  CloudDownload,
  CloudUpload,
  Cpu,
  Database,
  Download,
  HardDrive,
  Link2,
  Play,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  auth,
  deleteKaliFileFromFirestore,
  listKaliFilesFromFirestore,
  saveKaliFileToFirestore,
  signInWithAllowedGooglePopup,
  type KaliCloudFileItem,
} from '../firebase.ts';
import { formatBytesCompact } from '../utils/kaliOffloadLogic.ts';
import {
  DEFAULT_LINUX_OS_ID,
  LINUX_OS_PRESETS,
  computeIsoDownloadPercent,
  type LinuxVmOsId,
  type LinuxVmOsPreset,
} from '../utils/qemuLaunchLogic.ts';
import { authFetch } from '../utils/siteAuthClient.ts';
import {
  LIQUID_CARD,
  LIQUID_MODAL_SHELL,
  LIQUID_PILL_BTN,
} from './liquidGlass.ts';

type CloudProviderId = 'supabase' | 'neon' | 'firebase';

interface KaliLocalCandidate {
  fileName: string;
  originalPath: string;
  sizeBytes: number;
  updatedAt: string;
}

interface ExternalProviderSummary {
  id: 'railway' | 'render' | 'supabase' | 'neon' | 'firebase';
  label: string;
  kind: 'volume' | 'cloud';
  configured: boolean;
  active: boolean;
  detail: string;
}

interface PersistentStoragePayload {
  volumeProvider: 'render' | 'railway' | 'local';
  mountPath: string;
  diskBackedRamEligible?: boolean;
  totalStorageMb: number;
  freeStorageMb: number;
  usedStorageMb: number;
  ramAllocation: {
    ramPercent: number;
    diskPercent: number;
    effectiveStorageMb: number;
    usableFreeStorageMb: number;
    allocatedRamMb: number;
    reservedDiskMb: number;
  };
  osId: LinuxVmOsId;
  activeCloudProvider: CloudProviderId;
  providers: ExternalProviderSummary[];
}

interface KaliOffloadStatusPayload {
  totalRamMb: number;
  availableRamMb: number;
  reclaimableCacheBytes: number;
  legacyCorePlusRunning: boolean;
  kaliVm: {
    osId: LinuxVmOsId;
    osName: string;
    osSizeLabel: string;
    isoFileName: string;
    isoPath: string;
    isoPresent: boolean;
    isoSizeBytes: number;
    expectedIsoBytes: number;
    partSizeBytes?: number;
    downloading?: boolean;
    diskPath?: string;
    diskPresent?: boolean;
    diskSizeBytes?: number;
    diskUrl?: string;
    diskUrlSource?: 'env' | 'file' | 'none';
    diskDownloading?: boolean;
    diskPartSizeBytes?: number;
    diskTotalBytes?: number;
    preinstalledDiskMode?: boolean;
    running: boolean;
    pid: number | null;
  };
  persistentStorage?: PersistentStoragePayload;
  availableOsPresets?: LinuxVmOsPreset[];
  candidates: KaliLocalCandidate[];
}

interface UnifiedCloudFile {
  id: string;
  provider: CloudProviderId;
  fileName: string;
  originalPath: string;
  content: string;
  sizeBytes: number;
  updatedAt: string;
}

interface KaliCloudOffloadModalProps {
  open: boolean;
  operatorEmail: string;
  operatorName: string;
  onVmStarted?: () => void;
  onClose: () => void;
}

const RAM_PERCENT_PRESETS = [50, 60, 70] as const;

export function KaliCloudOffloadModal({
  open,
  operatorEmail,
  operatorName,
  onVmStarted,
  onClose,
}: KaliCloudOffloadModalProps) {
  const [fbUser, setFbUser] = useState<FirebaseUser | null>(() => auth.currentUser);
  const [status, setStatus] = useState<KaliOffloadStatusPayload | null>(null);
  const [cloudTab, setCloudTab] = useState<CloudProviderId>('firebase');
  const cloudTabRef = useRef<CloudProviderId>('firebase');
  cloudTabRef.current = cloudTab;
  const [cloudFiles, setCloudFiles] = useState<UnifiedCloudFile[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [optimizing, setOptimizing] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [linkingGoogle, setLinkingGoogle] = useState(false);
  const [diskUrlInput, setDiskUrlInput] = useState('');
  const [savingDiskUrl, setSavingDiskUrl] = useState(false);
  const [confirmResetDisk, setConfirmResetDisk] = useState(false);
  const diskUrlDirtyRef = useRef(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (u) => {
      setFbUser(u);
    });
    return () => unsub();
  }, []);

  const loadCloudFilesForProvider = useCallback(async (provider: CloudProviderId) => {
    if (provider === 'firebase') {
      if (auth.currentUser?.uid) {
        const items: KaliCloudFileItem[] = await listKaliFilesFromFirestore(auth.currentUser.uid);
        setCloudFiles(
          items.map((item) => ({
            id: item.id,
            provider: 'firebase',
            fileName: item.fileName,
            originalPath: item.originalPath,
            content: item.content,
            sizeBytes: item.sizeBytes,
            updatedAt: item.updatedAt,
          })),
        );
      } else {
        setCloudFiles([]);
      }
      return;
    }

    const res = await authFetch(`/api/storage/cloud/files?provider=${encodeURIComponent(provider)}`, {
      cache: 'no-store',
    });
    const data = (await res.json().catch(() => null)) as {
      files?: UnifiedCloudFile[];
      error?: string;
    } | null;
    if (!res.ok) {
      setCloudFiles([]);
      return;
    }
    setCloudFiles(Array.isArray(data?.files) ? data.files : []);
  }, []);

  const refreshAll = useCallback(
    async (overrideProvider?: CloudProviderId) => {
      setLoading(true);
      setErrorMsg(null);
      try {
        const localRes = await authFetch('/api/linux/offload/status', { cache: 'no-store' });
        const localData = (await localRes.json().catch(() => null)) as KaliOffloadStatusPayload | null;
        let nextProvider: CloudProviderId = overrideProvider || cloudTabRef.current;
        if (localRes.ok && localData) {
          setStatus(localData);
          if (!diskUrlDirtyRef.current) {
            setDiskUrlInput(localData.kaliVm.diskUrl || '');
          }
          if (!overrideProvider && localData.persistentStorage?.activeCloudProvider) {
            nextProvider = localData.persistentStorage.activeCloudProvider;
            setCloudTab(nextProvider);
          }
        }
        await loadCloudFilesForProvider(nextProvider);
      } catch (err) {
        setErrorMsg((err as Error)?.message || 'Ma’lumotlarni yuklashda xatolik.');
      } finally {
        setLoading(false);
      }
    },
    [loadCloudFilesForProvider],
  );

  useEffect(() => {
    if (!open) return;
    diskUrlDirtyRef.current = false;
    setConfirmResetDisk(false);
    setFeedback(null);
    void refreshAll();
  }, [open, refreshAll]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const isAnyDownloadActive = Boolean(
    status?.kaliVm.downloading || status?.kaliVm.diskDownloading,
  );

  useEffect(() => {
    if (!open || !isAnyDownloadActive) return;
    const interval = setInterval(() => {
      void authFetch('/api/linux/offload/status', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((data: KaliOffloadStatusPayload | null) => {
          if (data) setStatus(data);
        })
        .catch(() => {});
    }, 1500);
    return () => clearInterval(interval);
  }, [open, isAnyDownloadActive]);

  if (!open) return null;

  const storage = status?.persistentStorage;
  const activeOsId: LinuxVmOsId =
    storage?.osId || status?.kaliVm.osId || DEFAULT_LINUX_OS_ID;
  const activePreset = LINUX_OS_PRESETS[activeOsId] || LINUX_OS_PRESETS[DEFAULT_LINUX_OS_ID];
  const hasRailwayProvider = Boolean(
    storage?.volumeProvider === 'railway' || storage?.providers.some((p) => p.id === 'railway'),
  );
  const volumeLabelShort = hasRailwayProvider ? 'Railway' : 'Render';
  const activeRamPercent = storage?.ramAllocation.ramPercent ?? 60;
  const activeCloudMeta = storage?.providers.find((p) => p.id === cloudTab);
  const canUseSelectedCloud =
    cloudTab === 'firebase' ? Boolean(fbUser) : Boolean(activeCloudMeta?.configured);

  const handleUpdateStorageConfig = async (patch: {
    osId?: LinuxVmOsId;
    ramPercent?: number;
    activeCloudProvider?: CloudProviderId;
  }) => {
    if (savingConfig) return;
    setSavingConfig(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await authFetch('/api/storage/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = (await res.json().catch(() => null)) as {
        status?: KaliOffloadStatusPayload;
        error?: string;
      } | null;
      if (!res.ok) {
        throw new Error(data?.error || 'Sozlamani saqlab bo‘lmadi.');
      }
      if (data?.status) {
        setStatus(data.status);
      }
      if (patch.activeCloudProvider) {
        setCloudTab(patch.activeCloudProvider);
        await loadCloudFilesForProvider(patch.activeCloudProvider);
      }
      if (patch.osId) {
        const chosen = LINUX_OS_PRESETS[patch.osId];
        setFeedback(`Operatsion tizim ${chosen.name} ga o‘zgartirildi.`);
      } else if (patch.ramPercent) {
        setFeedback(`Doimiy xotiraning ${patch.ramPercent}% qismi VM RAM ga ajratildi.`);
      }
    } catch (err) {
      setErrorMsg((err as Error)?.message || 'Sozlamani yangilashda xatolik.');
    } finally {
      setSavingConfig(false);
    }
  };

  const handleLinkFirebase = async () => {
    if (linkingGoogle) return;
    setLinkingGoogle(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const { user } = await signInWithAllowedGooglePopup();
      setFbUser(user);
      await loadCloudFilesForProvider('firebase');
      setFeedback('Firebase bulut xotirasi ulandi.');
    } catch (err) {
      setErrorMsg((err as Error)?.message || 'Google orqali bulutga ulab bo‘lmadi.');
    } finally {
      setLinkingGoogle(false);
    }
  };

  const handleOffloadFile = async (candidate: KaliLocalCandidate) => {
    if (busyPath || !canUseSelectedCloud) return;
    setBusyPath(candidate.originalPath);
    setErrorMsg(null);
    setFeedback(null);
    try {
      if (cloudTab === 'firebase') {
        if (!fbUser) return;
        const readRes = await authFetch('/api/linux/offload/read', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filePath: candidate.originalPath }),
        });
        const readData = (await readRes.json().catch(() => ({}))) as {
          fileName?: string;
          originalPath?: string;
          content?: string;
          sizeBytes?: number;
          error?: string;
        };
        if (!readRes.ok || !readData.content || !readData.originalPath || !readData.fileName) {
          throw new Error(readData.error || 'Faylni o‘qib bo‘lmadi.');
        }

        await saveKaliFileToFirestore(fbUser.uid, fbUser.email || operatorEmail, operatorName, {
          fileName: readData.fileName,
          originalPath: readData.originalPath,
          content: readData.content,
          sizeBytes: Number(readData.sizeBytes || readData.content.length),
          offloadedFromLocal: true,
        });

        const rmRes = await authFetch('/api/linux/offload/remove-local', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filePath: candidate.originalPath }),
        });
        const rmData = (await rmRes.json().catch(() => ({}))) as {
          status?: KaliOffloadStatusPayload;
          error?: string;
        };
        if (!rmRes.ok) {
          throw new Error(rmData.error || 'Mahalliy nusxani o‘chirishda xatolik.');
        }
        if (rmData.status) setStatus(rmData.status);
      } else {
        const res = await authFetch('/api/storage/cloud/offload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: cloudTab,
            filePath: candidate.originalPath,
            removeLocal: true,
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          status?: KaliOffloadStatusPayload;
          error?: string;
        };
        if (!res.ok) {
          throw new Error(data.error || 'Faylni bulutga saqlab bo‘lmadi.');
        }
        if (data.status) setStatus(data.status);
      }

      await loadCloudFilesForProvider(cloudTab);
      setFeedback(`${candidate.fileName} doimiy bulut xotirasiga ko‘chirildi.`);
    } catch (err) {
      setErrorMsg((err as Error)?.message || 'Faylni bulutga o‘tkazib bo‘lmadi.');
    } finally {
      setBusyPath(null);
    }
  };

  const handleRestoreFile = async (item: UnifiedCloudFile) => {
    if (busyPath) return;
    setBusyPath(item.id);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await authFetch('/api/linux/offload/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          originalPath: item.originalPath,
          content: item.content,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        status?: KaliOffloadStatusPayload;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || 'Faylni qaytarib bo‘lmadi.');
      }
      if (data.status) setStatus(data.status);
      setFeedback(`${item.fileName} tizimga qaytarildi (${item.originalPath}).`);
    } catch (err) {
      setErrorMsg((err as Error)?.message || 'Qaytarishda xatolik.');
    } finally {
      setBusyPath(null);
    }
  };

  const handleDeleteCloudFile = async (item: UnifiedCloudFile) => {
    if (busyPath) return;
    setBusyPath(item.id);
    setErrorMsg(null);
    setFeedback(null);
    try {
      if (item.provider === 'firebase') {
        if (!fbUser) return;
        await deleteKaliFileFromFirestore(fbUser.uid, item.id);
      } else {
        const res = await authFetch('/api/storage/cloud/files', {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider: item.provider, fileId: item.id }),
        });
        const data = (await res.json().catch(() => ({}))) as { error?: string };
        if (!res.ok) {
          throw new Error(data.error || 'Faylni o‘chirib bo‘lmadi.');
        }
      }
      setCloudFiles((prev) => prev.filter((f) => f.id !== item.id));
      setFeedback(`${item.fileName} bulutdan o‘chirildi.`);
    } catch (err) {
      setErrorMsg((err as Error)?.message || 'Bulutdan o‘chirishda xatolik.');
    } finally {
      setBusyPath(null);
    }
  };

  const handleOptimize = async () => {
    if (optimizing) return;
    setOptimizing(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await authFetch('/api/linux/offload/optimize', { method: 'POST' });
      const data = (await res.json().catch(() => ({}))) as {
        freedBytes?: number;
        stoppedLegacyVm?: boolean;
        status?: KaliOffloadStatusPayload;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || 'Keshni tozalab bo‘lmadi.');
      }
      if (data.status) setStatus(data.status);
      const freedTxt = formatBytesCompact(Number(data.freedBytes || 0));
      setFeedback(
        data.stoppedLegacyVm
          ? `Tizim yengillashtirildi: ${freedTxt} kesh tozalandi va eski jarayon to‘xtatildi.`
          : `Tizim yengillashtirildi: ${freedTxt} ortiqcha kesh tozalandi.`,
      );
    } catch (err) {
      setErrorMsg((err as Error)?.message || 'Tozalashda xatolik yuz berdi.');
    } finally {
      setOptimizing(false);
    }
  };

  const handleStartLinuxVm = async (opts?: {
    forceIsoBoot?: boolean;
    resetDisk?: boolean;
    osId?: LinuxVmOsId;
  }) => {
    if (optimizing) return;
    setOptimizing(true);
    setConfirmResetDisk(false);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const targetOs = opts?.osId || activeOsId;
      const res = await authFetch('/api/linux/vm/start-kali', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          forceIsoBoot: Boolean(opts?.forceIsoBoot),
          resetDisk: Boolean(opts?.resetDisk),
          osId: targetOs,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        status?: KaliOffloadStatusPayload;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || 'Linux VM ni ishga tushirib bo‘lmadi.');
      }
      if (data.status) setStatus(data.status);
      const osLabel = LINUX_OS_PRESETS[targetOs].name;
      setFeedback(
        opts?.resetDisk
          ? `Virtual disk tozalandi va ${osLabel} yangidan ishga tushirildi.`
          : `${osLabel} virtual mashinasi ishga tushirildi.`,
      );
      onVmStarted?.();
    } catch (err) {
      setErrorMsg((err as Error)?.message || 'Linux VM ishga tushirishda xatolik.');
    } finally {
      setOptimizing(false);
    }
  };

  const handleDownloadIso = async () => {
    if (optimizing) return;
    setOptimizing(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await authFetch('/api/linux/vm/download-kali', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ osId: activeOsId }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        status?: KaliOffloadStatusPayload;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || 'Linux ISO faylini yuklab bo‘lmadi.');
      }
      if (data.status) setStatus(data.status);
      setFeedback(
        data.status?.kaliVm.isoPresent
          ? `${LINUX_OS_PRESETS[activeOsId].name} ISO tayyor.`
          : `${LINUX_OS_PRESETS[activeOsId].name} ISO fonda yuklab olish boshlandi.`,
      );
    } catch (err) {
      setErrorMsg((err as Error)?.message || 'ISO yuklashda xatolik.');
    } finally {
      setOptimizing(false);
    }
  };

  const handleSaveDiskUrl = async (e: FormEvent) => {
    e.preventDefault();
    if (savingDiskUrl) return;
    const trimmed = diskUrlInput.trim();
    if (!trimmed) {
      setErrorMsg('Iltimos, tayyor .qcow2 yoki .qcow2.gz disk havolasini kiriting.');
      return;
    }
    setSavingDiskUrl(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await authFetch('/api/linux/vm/disk-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: trimmed }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        status?: KaliOffloadStatusPayload;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || 'Disk havolasini saqlab bo‘lmadi.');
      }
      if (data.status) {
        setStatus(data.status);
        setDiskUrlInput(data.status.kaliVm.diskUrl || trimmed);
      }
      diskUrlDirtyRef.current = false;
      setFeedback(
        data.status?.kaliVm.diskPresent
          ? 'Tayyor Linux diski mavjud — to‘g‘ridan-to‘g‘ri ishga tushirishingiz mumkin.'
          : 'Tayyor disk havolasi saqlandi va fonda yuklab olish boshlandi.',
      );
    } catch (err) {
      setErrorMsg((err as Error)?.message || 'Disk havolasini saqlashda xatolik.');
    } finally {
      setSavingDiskUrl(false);
    }
  };

  const handleClearDiskUrl = async () => {
    if (savingDiskUrl) return;
    setSavingDiskUrl(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await authFetch('/api/linux/vm/disk-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: '' }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        status?: KaliOffloadStatusPayload;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || 'Havolani tozalab bo‘lmadi.');
      }
      if (data.status) {
        setStatus(data.status);
        setDiskUrlInput(data.status.kaliVm.diskUrl || '');
      } else {
        setDiskUrlInput('');
      }
      diskUrlDirtyRef.current = false;
      setFeedback('Maxsus disk havolasi tozalandi.');
    } catch (err) {
      setErrorMsg((err as Error)?.message || 'Havolani tozalashda xatolik.');
    } finally {
      setSavingDiskUrl(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cloud-offload-title"
    >
      <div className={`${LIQUID_MODAL_SHELL} max-w-2xl w-full max-h-[88dvh] flex flex-col overflow-hidden`}>
        <div className="px-5 py-4 border-b border-white/10 flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-cyan-500/15 border border-cyan-300/35 flex items-center justify-center shrink-0">
              <Cloud className="w-4.5 h-4.5 text-cyan-200" strokeWidth={1.75} />
            </div>
            <div className="min-w-0">
              <h2 id="cloud-offload-title" className="text-sm font-semibold text-white truncate">
                Doimiy Xotira va {activePreset.shortName} VM Boshqaruvi
              </h2>
              <p className="text-[11px] text-white/60 truncate">
                {activePreset.name} · {activeRamPercent}% xotira → RAM · {volumeLabelShort}, Supabase, Neon va Firebase
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => void refreshAll(cloudTab)}
              disabled={loading}
              aria-label="Yangilash"
              className="p-2 rounded-full bg-white/[0.06] hover:bg-white/[0.12] border border-white/15 text-white/80 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} strokeWidth={1.75} />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Doimiy xotira oynasini yopish"
              className="p-2 rounded-full bg-white/[0.06] hover:bg-white/[0.12] border border-white/15 text-white/80 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" strokeWidth={1.75} />
            </button>
          </div>
        </div>

        <div className="p-5 space-y-4 overflow-y-auto flex-1 min-h-0">
          {errorMsg && (
            <div role="alert" className="p-3 rounded-xl bg-rose-500/20 border border-rose-400/40 text-xs text-rose-100">
              {errorMsg}
            </div>
          )}

          {feedback && (
            <div role="status" className="p-3 rounded-xl bg-emerald-500/15 border border-emerald-400/40 text-xs text-emerald-100">
              {feedback}
            </div>
          )}

          {/* 60% Persistent Storage -> RAM Allocation & Volume Metrics */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <div className={`${LIQUID_CARD} p-3 space-y-1.5`}>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-white/55 flex items-center gap-1.5">
                  <Cpu className="w-3.5 h-3.5 text-cyan-300 shrink-0" strokeWidth={1.75} />
                  <span>RAM (doimiy xotiradan)</span>
                </span>
                <span className="text-[11px] font-semibold text-cyan-200">{activeRamPercent}%</span>
              </div>
              <div className="text-xs font-semibold text-white">
                {storage
                  ? storage.volumeProvider === 'local'
                    ? `Avto konteyner RAM`
                    : `${storage.ramAllocation.allocatedRamMb} MB VM RAM`
                  : 'Yuklanmoqda...'}
              </div>
              <div className="flex items-center gap-1 pt-0.5">
                {RAM_PERCENT_PRESETS.map((pct) => (
                  <button
                    key={pct}
                    type="button"
                    disabled={savingConfig}
                    onClick={() => void handleUpdateStorageConfig({ ramPercent: pct })}
                    className={`px-2 py-0.5 rounded-md text-[10px] font-medium border cursor-pointer disabled:opacity-50 ${
                      activeRamPercent === pct
                        ? 'bg-cyan-500/25 border-cyan-300/60 text-cyan-100'
                        : 'bg-white/[0.05] border-white/12 text-white/65 hover:bg-white/[0.1]'
                    }`}
                  >
                    {pct}%
                  </button>
                ))}
              </div>
            </div>

            <div className={`${LIQUID_CARD} p-3 space-y-1`}>
              <div className="text-[11px] text-white/55 flex items-center gap-1.5">
                <HardDrive className="w-3.5 h-3.5 text-sky-300 shrink-0" strokeWidth={1.75} />
                <span>
                  {storage?.volumeProvider === 'render'
                    ? 'Render Doimiy Disk'
                    : storage?.volumeProvider === 'railway'
                      ? 'Railway Doimiy Volume'
                      : 'Vaqtinchalik Lokal Disk'}
                </span>
              </div>
              <div className="text-xs font-semibold text-white truncate">
                {storage
                  ? `${storage.freeStorageMb} / ${storage.totalStorageMb} MB bo‘sh`
                  : '...'}
              </div>
              <div className="text-[10px] text-white/50 truncate">
                {storage?.mountPath || '/root/VM'} · {100 - activeRamPercent}% disk uchun
              </div>
            </div>

            <div className={`${LIQUID_CARD} p-3 flex flex-col justify-between gap-2`}>
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[11px] text-white/55 truncate">
                    {status?.kaliVm.osName || activePreset.name}
                  </div>
                  <div className="flex flex-wrap items-center gap-1 pt-0.5 pb-1">
                    {(['fossapup', 'slitaz', 'zeqvero', 'xubuntu'] as const).map((choice) => {
                      const p = LINUX_OS_PRESETS[choice];
                      const selected = activeOsId === choice;
                      return (
                        <button
                          key={choice}
                          type="button"
                          disabled={savingConfig || optimizing}
                          onClick={() => void handleUpdateStorageConfig({ osId: choice })}
                          className={`px-1.5 py-0.5 rounded text-[10px] font-medium border cursor-pointer disabled:opacity-50 ${
                            selected
                              ? 'bg-emerald-500/25 border-emerald-300/60 text-emerald-100'
                              : 'bg-white/[0.05] border-white/12 text-white/60 hover:bg-white/[0.1]'
                          }`}
                        >
                          {p.shortName} ({p.sizeLabel})
                        </button>
                      );
                    })}
                  </div>
                  <div className="text-xs font-semibold text-white truncate">
                    {status?.kaliVm.running
                      ? 'Faol (QEMU)'
                      : status?.kaliVm.isoPresent
                        ? `Tayyor (100% · ${formatBytesCompact(status.kaliVm.isoSizeBytes)})`
                        : status?.kaliVm.downloading
                          ? `Yuklanmoqda · ${computeIsoDownloadPercent(
                              status.kaliVm.partSizeBytes || 0,
                              status.kaliVm.expectedIsoBytes || activePreset.expectedBytes,
                              false,
                            )}%`
                          : status?.kaliVm.partSizeBytes
                            ? `To‘xtagan · ${computeIsoDownloadPercent(
                                status.kaliVm.partSizeBytes,
                                status.kaliVm.expectedIsoBytes || activePreset.expectedBytes,
                                false,
                              )}%`
                            : 'Yuklanmagan (0%)'}
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {status && !status.kaliVm.preinstalledDiskMode && !status.kaliVm.isoPresent && (
                    <button
                      type="button"
                      onClick={() => void handleDownloadIso()}
                      disabled={optimizing}
                      aria-label={`${activePreset.name} ISO faylini yuklab qo‘yish`}
                      className="px-2 py-1.5 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 border border-sky-400/40 text-[11px] font-medium text-sky-100 flex items-center gap-1 cursor-pointer disabled:opacity-50"
                    >
                      <Download className="w-3 h-3" strokeWidth={1.75} />
                      <span>ISO</span>
                    </button>
                  )}
                  {!status?.kaliVm.running && (
                    <button
                      type="button"
                      onClick={() => void handleStartLinuxVm()}
                      disabled={optimizing}
                      aria-label="Linux VM ni ishga tushirish"
                      className="px-2 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/40 text-[11px] font-medium text-emerald-100 flex items-center gap-1 cursor-pointer disabled:opacity-50"
                    >
                      <Play className="w-3 h-3" strokeWidth={1.75} />
                      <span>Ishga tushirish</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleOptimize()}
                    disabled={optimizing}
                    title="Ortiqcha ISO va kesh fayllarini tozalash"
                    className="px-2 py-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-300/40 text-[11px] font-medium text-cyan-100 flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <Sparkles className="w-3 h-3" strokeWidth={1.75} />
                    <span>{optimizing ? '...' : 'Tozalash'}</span>
                  </button>
                </div>
              </div>
              {status && !status.kaliVm.isoPresent && (status.kaliVm.downloading || (status.kaliVm.partSizeBytes ?? 0) > 0) && (() => {
                const pct = computeIsoDownloadPercent(
                  status.kaliVm.partSizeBytes || 0,
                  status.kaliVm.expectedIsoBytes || activePreset.expectedBytes,
                  false,
                );
                return (
                  <div className="space-y-1">
                    <div className="w-full h-1.5 rounded-full bg-white/10 overflow-hidden">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-sky-500 to-cyan-300 transition-all duration-300"
                        style={{ width: `${Math.max(pct, pct > 0 ? 2 : 0)}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-[10px] text-white/55 font-mono-tabular">
                      <span>
                        {formatBytesCompact(status.kaliVm.partSizeBytes || 0)} / {status.kaliVm.osSizeLabel}
                      </span>
                      <span className="text-sky-300 font-semibold">{pct}%</span>
                    </div>
                  </div>
                );
              })()}
            </div>
          </div>

          {/* Persistent Storage Providers: Render / Supabase / Neon / Firebase */}
          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-white/90 flex items-center gap-1.5">
                <Database className="w-3.5 h-3.5 text-cyan-300" strokeWidth={1.75} />
                <span>Doimiy Xotira Provayderlari ({volumeLabelShort} · Supabase · Neon · Firebase)</span>
              </h3>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {(storage?.providers || []).map((prov) => (
                <div
                  key={prov.id}
                  className={`${LIQUID_CARD} px-3 py-2.5 flex items-start justify-between gap-2 ${
                    prov.active ? 'border-emerald-400/45' : ''
                  }`}
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="text-xs font-medium text-white flex items-center gap-1.5">
                      <span className="truncate">{prov.label}</span>
                      {prov.configured && (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-300 shrink-0" strokeWidth={2} />
                      )}
                    </div>
                    <p className="text-[10px] text-white/55 leading-snug">{prov.detail}</p>
                  </div>
                  {prov.kind === 'cloud' && (
                    <button
                      type="button"
                      onClick={() => {
                        const next = prov.id as CloudProviderId;
                        setCloudTab(next);
                        void handleUpdateStorageConfig({ activeCloudProvider: next });
                      }}
                      className={`px-2 py-1 rounded-md text-[10px] font-medium border shrink-0 cursor-pointer ${
                        cloudTab === prov.id
                          ? 'bg-cyan-500/25 border-cyan-300/60 text-cyan-100'
                          : 'bg-white/[0.05] border-white/15 text-white/75 hover:bg-white/[0.1]'
                      }`}
                    >
                      {cloudTab === prov.id ? 'Faol' : 'Ochish'}
                    </button>
                  )}
                </div>
              ))}
            </div>
          </section>

          {/* Optional Custom Pre-installed .qcow2 Disk URL */}
          <form
            onSubmit={(e) => void handleSaveDiskUrl(e)}
            className={`${LIQUID_CARD} p-3.5 space-y-2.5 border-sky-400/25`}
          >
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="vm-disk-url-input"
                className="flex items-center gap-1.5 text-xs font-semibold text-white"
              >
                <Link2 className="w-3.5 h-3.5 text-sky-300 shrink-0" strokeWidth={1.75} />
                <span>Tayyor {activePreset.shortName} diski (.qcow2 URL, ixtiyoriy)</span>
              </label>
              <span className="text-[11px] text-white/60 shrink-0">
                {status?.kaliVm.diskPresent
                  ? `Tayyor · ${formatBytesCompact(status.kaliVm.diskSizeBytes || 0)}`
                  : status?.kaliVm.diskDownloading
                    ? 'Yuklanmoqda...'
                    : `${activePreset.shortName} ISO rejimi`}
              </span>
            </div>

            <div className="flex flex-col sm:flex-row gap-2">
              <input
                id="vm-disk-url-input"
                type="url"
                value={diskUrlInput}
                onChange={(e) => {
                  diskUrlDirtyRef.current = true;
                  setDiskUrlInput(e.target.value);
                }}
                placeholder={`https://.../${activePreset.id}-disk.qcow2 yoki .qcow2.gz`}
                className="flex-1 min-w-0 px-3 py-1.5 rounded-lg bg-slate-950/60 border border-white/15 focus:border-sky-400/60 focus:outline-none text-xs text-white placeholder:text-white/35"
              />
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="submit"
                  disabled={savingDiskUrl}
                  className="px-3 py-1.5 rounded-lg bg-sky-500/25 hover:bg-sky-500/35 border border-sky-400/45 text-[11px] font-medium text-sky-100 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Download className="w-3.5 h-3.5" strokeWidth={1.75} />
                  <span>{savingDiskUrl ? 'Saqlanmoqda...' : 'Saqlash'}</span>
                </button>
                {status?.kaliVm.diskUrlSource === 'file' && (
                  <button
                    type="button"
                    onClick={() => void handleClearDiskUrl()}
                    disabled={savingDiskUrl}
                    aria-label="Maxsus disk havolasini tozalash"
                    className="px-2.5 py-1.5 rounded-lg bg-white/[0.06] hover:bg-rose-500/20 border border-white/15 hover:border-rose-400/40 text-[11px] font-medium text-white/80 cursor-pointer disabled:opacity-50"
                  >
                    Tozalash
                  </button>
                )}
              </div>
            </div>
          </form>

          {!status?.kaliVm.preinstalledDiskMode && status?.kaliVm.isoPresent && (
            <div className={`${LIQUID_CARD} px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5`}>
              <div className="min-w-0">
                <div className="text-xs font-medium text-white truncate">
                  {status.kaliVm.isoFileName}
                </div>
                <div className="text-[11px] text-white/55 truncate">
                  {status.kaliVm.isoPath} · {formatBytesCompact(status.kaliVm.isoSizeBytes)}
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {confirmResetDisk ? (
                  <>
                    <button
                      type="button"
                      onClick={() => void handleStartLinuxVm({ forceIsoBoot: true, resetDisk: true })}
                      disabled={optimizing}
                      className="px-2.5 py-1.5 rounded-lg bg-rose-500/25 hover:bg-rose-500/35 border border-rose-400/50 text-[11px] font-medium text-rose-100 cursor-pointer disabled:opacity-50"
                    >
                      Tasdiqlash
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmResetDisk(false)}
                      disabled={optimizing}
                      className="px-2.5 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/[0.12] border border-white/15 text-[11px] font-medium text-white/80 cursor-pointer"
                    >
                      Bekor
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmResetDisk(true)}
                    disabled={optimizing}
                    title="Virtual diskni tozalab yangidan boshlash"
                    className="px-2.5 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/35 text-[11px] font-medium text-amber-100 flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <RotateCcw className="w-3 h-3" strokeWidth={1.75} />
                    <span>Diskni tozalash</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {cloudTab === 'firebase' && !fbUser && (
            <div className={`${LIQUID_CARD} p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-cyan-400/30`}>
              <div className="text-xs text-white/80 leading-relaxed">
                Fayllarni Firebase Firestore bulutiga xavfsiz ko‘chirish uchun Google hisobini ulang.
              </div>
              <button
                type="button"
                onClick={() => void handleLinkFirebase()}
                disabled={linkingGoogle}
                className={`${LIQUID_PILL_BTN} bg-cyan-500/25 border-cyan-300/50 text-xs shrink-0`}
              >
                <Cloud className="w-3.5 h-3.5 relative z-10" strokeWidth={1.75} />
                <span className="relative z-10">
                  {linkingGoogle ? 'Ulanmoqda...' : 'Firebase bulutini ulash'}
                </span>
              </button>
            </div>
          )}

          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-white/90">
                Lokal fayllar ({cloudTab.toUpperCase()} ga o‘tkazish)
              </h3>
              <span className="text-[11px] text-white/50">
                {status?.candidates.length ?? 0} ta fayl
              </span>
            </div>

            {!status || status.candidates.length === 0 ? (
              <div className={`${LIQUID_CARD} p-3.5 text-xs text-white/55`}>
                Hozircha o‘tkazish uchun ortiqcha lokal fayl topilmadi — disk yengil holatda.
              </div>
            ) : (
              <div className="space-y-2">
                {status.candidates.map((item) => (
                  <div
                    key={item.originalPath}
                    className={`${LIQUID_CARD} px-3.5 py-2.5 flex items-center justify-between gap-3`}
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-white truncate">{item.fileName}</div>
                      <div className="text-[11px] text-white/50 truncate">
                        {item.originalPath} · {formatBytesCompact(item.sizeBytes)}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={!canUseSelectedCloud || busyPath === item.originalPath}
                      onClick={() => void handleOffloadFile(item)}
                      aria-label={`${item.fileName} faylini bulutga o‘tkazish`}
                      className="px-3 py-1.5 rounded-lg bg-white/[0.08] hover:bg-cyan-500/25 border border-white/15 hover:border-cyan-300/45 text-[11px] font-medium text-white flex items-center gap-1.5 shrink-0 cursor-pointer disabled:opacity-45"
                    >
                      <CloudUpload className="w-3.5 h-3.5 text-cyan-200" strokeWidth={1.75} />
                      <span>{busyPath === item.originalPath ? 'O‘tkazilmoqda...' : 'Bulutga o‘tkazish'}</span>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="space-y-2">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-white/90">
                {cloudTab === 'supabase'
                  ? 'Supabase Storage fayllari'
                  : cloudTab === 'neon'
                    ? 'Neon PostgreSQL fayllari'
                    : 'Firebase Firestore fayllari'}
              </h3>
              <span className="text-[11px] text-white/50">{cloudFiles.length} ta fayl</span>
            </div>

            {cloudFiles.length === 0 ? (
              <div className={`${LIQUID_CARD} p-3.5 text-xs text-white/55`}>
                {canUseSelectedCloud
                  ? 'Bu provayderga hali fayl o‘tkazilmagan.'
                  : cloudTab === 'firebase'
                    ? 'Bulut fayllarini ko‘rish uchun yuqoridagi Firebase tugmasini bosing.'
                    : `${cloudTab.toUpperCase()} server muhit o‘zgaruvchilari orqali ulanganda fayllar shu yerda ko‘rinadi.`}
              </div>
            ) : (
              <div className="space-y-2">
                {cloudFiles.map((item) => (
                  <div
                    key={item.id}
                    className={`${LIQUID_CARD} px-3.5 py-2.5 flex items-center justify-between gap-3`}
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-white truncate">{item.fileName}</div>
                      <div className="text-[11px] text-white/50 truncate">
                        {item.originalPath} · {formatBytesCompact(item.sizeBytes)}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        disabled={busyPath === item.id}
                        onClick={() => void handleRestoreFile(item)}
                        aria-label={`${item.fileName} faylini tizimga qaytarish`}
                        className="px-2.5 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/40 text-[11px] font-medium text-emerald-100 flex items-center gap-1 cursor-pointer disabled:opacity-45"
                      >
                        <CloudDownload className="w-3.5 h-3.5" strokeWidth={1.75} />
                        <span>Qaytarish</span>
                      </button>
                      <button
                        type="button"
                        disabled={busyPath === item.id}
                        onClick={() => void handleDeleteCloudFile(item)}
                        aria-label={`${item.fileName} faylini bulutdan o‘chirish`}
                        className="p-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/30 border border-rose-400/30 text-rose-200 cursor-pointer disabled:opacity-45"
                      >
                        <Trash2 className="w-3.5 h-3.5" strokeWidth={1.75} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
