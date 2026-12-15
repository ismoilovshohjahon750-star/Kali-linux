import { useCallback, useEffect, useState } from 'react';
import { onAuthStateChanged, type User as FirebaseUser } from 'firebase/auth';
import {
  Cloud,
  CloudDownload,
  CloudUpload,
  Cpu,
  Download,
  HardDrive,
  Play,
  RefreshCw,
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
import { authFetch } from '../utils/siteAuthClient.ts';
import {
  LIQUID_CARD,
  LIQUID_MODAL_SHELL,
  LIQUID_PILL_BTN,
} from './liquidGlass.ts';

interface KaliLocalCandidate {
  fileName: string;
  originalPath: string;
  sizeBytes: number;
  updatedAt: string;
}

interface KaliOffloadStatusPayload {
  totalRamMb: number;
  availableRamMb: number;
  reclaimableCacheBytes: number;
  legacyCorePlusRunning: boolean;
  kaliVm: {
    isoPath: string;
    isoPresent: boolean;
    isoSizeBytes: number;
    partSizeBytes?: number;
    downloading?: boolean;
    running: boolean;
    pid: number | null;
  };
  candidates: KaliLocalCandidate[];
}

interface KaliCloudOffloadModalProps {
  open: boolean;
  operatorEmail: string;
  operatorName: string;
  onVmStarted?: () => void;
  onClose: () => void;
}

export function KaliCloudOffloadModal({
  open,
  operatorEmail,
  operatorName,
  onVmStarted,
  onClose,
}: KaliCloudOffloadModalProps) {
  const [fbUser, setFbUser] = useState<FirebaseUser | null>(() => auth.currentUser);
  const [status, setStatus] = useState<KaliOffloadStatusPayload | null>(null);
  const [cloudFiles, setCloudFiles] = useState<KaliCloudFileItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [optimizing, setOptimizing] = useState(false);
  const [linkingGoogle, setLinkingGoogle] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (u) => {
      setFbUser(u);
    });
    return () => unsub();
  }, []);

  const refreshAll = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const localRes = await authFetch('/api/linux/offload/status', { cache: 'no-store' });
      const localData = (await localRes.json().catch(() => null)) as KaliOffloadStatusPayload | null;
      if (localRes.ok && localData) {
        setStatus(localData);
      }
      if (auth.currentUser?.uid) {
        const items = await listKaliFilesFromFirestore(auth.currentUser.uid);
        setCloudFiles(items);
      } else {
        setCloudFiles([]);
      }
    } catch (err) {
      setErrorMsg((err as Error)?.message || 'Ma’lumotlarni yuklashda xatolik.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setFeedback(null);
    void refreshAll();
  }, [open, refreshAll]);

  useEffect(() => {
    if (!open || !status?.kaliVm.downloading) return;
    const interval = setInterval(() => {
      void authFetch('/api/linux/offload/status', { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((data: KaliOffloadStatusPayload | null) => {
          if (data) setStatus(data);
        })
        .catch(() => {});
    }, 3000);
    return () => clearInterval(interval);
  }, [open, status?.kaliVm.downloading]);

  if (!open) return null;

  const handleLinkFirebase = async () => {
    if (linkingGoogle) return;
    setLinkingGoogle(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const { user } = await signInWithAllowedGooglePopup();
      setFbUser(user);
      const items = await listKaliFilesFromFirestore(user.uid);
      setCloudFiles(items);
      setFeedback('Firebase bulut xotirasi ulandi.');
    } catch (err) {
      setErrorMsg((err as Error)?.message || 'Google orqali bulutga ulab bo‘lmadi.');
    } finally {
      setLinkingGoogle(false);
    }
  };

  const handleOffloadFile = async (candidate: KaliLocalCandidate) => {
    if (busyPath || !fbUser) return;
    setBusyPath(candidate.originalPath);
    setErrorMsg(null);
    setFeedback(null);
    try {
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
      const items = await listKaliFilesFromFirestore(fbUser.uid);
      setCloudFiles(items);
      setFeedback(`${candidate.fileName} bulutga o‘tkazildi va diskdan tozalandi.`);
    } catch (err) {
      setErrorMsg((err as Error)?.message || 'Faylni bulutga o‘tkazib bo‘lmadi.');
    } finally {
      setBusyPath(null);
    }
  };

  const handleRestoreFile = async (item: KaliCloudFileItem) => {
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

  const handleDeleteCloudFile = async (item: KaliCloudFileItem) => {
    if (busyPath || !fbUser) return;
    setBusyPath(item.id);
    setErrorMsg(null);
    setFeedback(null);
    try {
      await deleteKaliFileFromFirestore(fbUser.uid, item.id);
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

  const handleStartKaliVm = async () => {
    if (optimizing) return;
    setOptimizing(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await authFetch('/api/linux/vm/start-kali', { method: 'POST' });
      const data = (await res.json().catch(() => ({}))) as {
        status?: KaliOffloadStatusPayload;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || 'Windows 8 VM ni ishga tushirib bo‘lmadi.');
      }
      if (data.status) setStatus(data.status);
      setFeedback('Windows 8.1 x64 virtual mashinasi ishga tushirildi.');
      onVmStarted?.();
    } catch (err) {
      setErrorMsg((err as Error)?.message || 'Windows 8 VM ishga tushirishda xatolik.');
    } finally {
      setOptimizing(false);
    }
  };

  const handleDownloadKaliIso = async () => {
    if (optimizing) return;
    setOptimizing(true);
    setErrorMsg(null);
    setFeedback(null);
    try {
      const res = await authFetch('/api/linux/vm/download-kali', { method: 'POST' });
      const data = (await res.json().catch(() => ({}))) as {
        status?: KaliOffloadStatusPayload;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(data.error || 'Windows 8 ISO faylini yuklab bo‘lmadi.');
      }
      if (data.status) setStatus(data.status);
      setFeedback('Windows 8.1 x64 ISO (/root/Downloads) ga yuklandi.');
    } catch (err) {
      setErrorMsg((err as Error)?.message || 'ISO yuklashda xatolik.');
    } finally {
      setOptimizing(false);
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
                Kali Bulut Xotirasi va Yengillashtirish
              </h2>
              <p className="text-[11px] text-white/60 truncate">
                Fayllarni Firestore bazasiga ko‘chirish va keshni tozalash
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => void refreshAll()}
              disabled={loading}
              aria-label="Yangilash"
              className="p-2 rounded-full bg-white/[0.06] hover:bg-white/[0.12] border border-white/15 text-white/80 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} strokeWidth={1.75} />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Bulut oynasini yopish"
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

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <div className={`${LIQUID_CARD} p-3 flex items-center gap-2.5`}>
              <Cpu className="w-4 h-4 text-cyan-300 shrink-0" strokeWidth={1.75} />
              <div className="min-w-0">
                <div className="text-[11px] text-white/55">Bo‘sh xotira (RAM)</div>
                <div className="text-xs font-semibold text-white">
                  {status ? `${status.availableRamMb} / ${status.totalRamMb} MB` : 'Yuklanmoqda...'}
                </div>
              </div>
            </div>

            <div className={`${LIQUID_CARD} p-3 flex items-center gap-2.5`}>
              <HardDrive className="w-4 h-4 text-sky-300 shrink-0" strokeWidth={1.75} />
              <div className="min-w-0">
                <div className="text-[11px] text-white/55">Ortiqcha kesh</div>
                <div className="text-xs font-semibold text-white">
                  {status ? formatBytesCompact(status.reclaimableCacheBytes) : '...'}
                </div>
              </div>
            </div>

            <div className={`${LIQUID_CARD} p-3 flex items-center justify-between gap-2`}>
              <div className="min-w-0">
                <div className="text-[11px] text-white/55">Windows 8.1 x64 ISO</div>
                <div className="text-xs font-semibold text-white truncate">
                  {status?.kaliVm.running
                    ? 'Faol (QEMU)'
                    : status?.kaliVm.isoPresent
                      ? `Tayyor (${formatBytesCompact(status.kaliVm.isoSizeBytes)})`
                      : status?.kaliVm.partSizeBytes
                        ? `Yuklanmoqda (${formatBytesCompact(status.kaliVm.partSizeBytes)} / 4.02 GB)`
                        : 'Yuklanmoqda...'}
                </div>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {status && !status.kaliVm.isoPresent && (
                  <button
                    type="button"
                    onClick={() => void handleDownloadKaliIso()}
                    disabled={optimizing}
                    aria-label="Windows 8 ISO faylini yuklab qo‘yish"
                    className="px-2 py-1.5 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 border border-sky-400/40 text-[11px] font-medium text-sky-100 flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <Download className="w-3 h-3" strokeWidth={1.75} />
                    <span>ISO</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleOptimize()}
                  disabled={optimizing}
                  className="px-2.5 py-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-300/40 text-[11px] font-medium text-cyan-100 flex items-center gap-1 cursor-pointer disabled:opacity-50"
                >
                  <Sparkles className="w-3 h-3" strokeWidth={1.75} />
                  <span>{optimizing ? 'Tozalanmoqda...' : 'Tozalash'}</span>
                </button>
              </div>
            </div>
          </div>

          {status?.kaliVm.isoPresent && (
            <div className={`${LIQUID_CARD} px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5`}>
              <div className="min-w-0">
                <div className="text-xs font-medium text-white truncate">
                  windows8.iso
                </div>
                <div className="text-[11px] text-white/55 truncate">
                  {status.kaliVm.isoPath} · {formatBytesCompact(status.kaliVm.isoSizeBytes)} (16 GB virtual disk)
                </div>
              </div>
              {!status.kaliVm.running && (
                <button
                  type="button"
                  onClick={() => void handleStartKaliVm()}
                  disabled={optimizing}
                  className="px-3 py-1.5 rounded-lg bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/40 text-[11px] font-medium text-emerald-100 flex items-center gap-1.5 shrink-0 cursor-pointer disabled:opacity-50"
                >
                  <Play className="w-3.5 h-3.5" strokeWidth={1.75} />
                  <span>Ishga tushirish</span>
                </button>
              )}
            </div>
          )}

          {!fbUser && (
            <div className={`${LIQUID_CARD} p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-cyan-400/30`}>
              <div className="text-xs text-white/80 leading-relaxed">
                Fayllarni Firestore bazasiga xavfsiz ko‘chirish uchun Google hisobini bulutga ulang.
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
                Lokal fayllar (Bulutga o‘tkazish)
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
                      disabled={!fbUser || busyPath === item.originalPath}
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
                Firestore bulutidagi fayllar
              </h3>
              <span className="text-[11px] text-white/50">{cloudFiles.length} ta fayl</span>
            </div>

            {cloudFiles.length === 0 ? (
              <div className={`${LIQUID_CARD} p-3.5 text-xs text-white/55`}>
                {fbUser
                  ? 'Bulutga hali fayl o‘tkazilmagan.'
                  : 'Bulut fayllarini ko‘rish uchun yuqoridagi Firebase tugmasini bosing.'}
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
