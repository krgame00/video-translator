'use client';

import React, { useState, useRef, useEffect, useCallback } from 'react';
import { SubtitleItem } from '@/lib/types';
import { generateSRT, generateVTT, sanitizeAndFixOverlaps } from '@/lib/srtFormatter';
import { buildAss } from '@/lib/assBuilder';
import { uploadFileInChunks } from '@/lib/chunkedUploader';
import { COLOR_OPTIONS, type SubtitleStyleSettings } from '@/lib/subtitleStyle';
import { Download, FileText, X, Loader2, Clock, Zap, XCircle, Sparkles } from 'lucide-react';

// Files above this size use 3MB chunked upload instead of a single-stream fetch
// (stays under reverse-proxy / serverless 4.5MB payload ceilings).
const LARGE_FILE_THRESHOLD = 3 * 1024 * 1024;
// Give up polling after 20 minutes so a lost job cannot poll forever.
const POLL_TIMEOUT_MS = 20 * 60 * 1000;

interface ExportModalProps {
  isOpen: boolean;
  onClose: () => void;
  subtitles: SubtitleItem[];
  videoUrl: string | null;
  selectedFile?: File | null;
  /** Media duration in seconds; enables real server-side encode progress. */
  duration?: number;
  /** Real video dimensions (PlayRes) so the burn matches the preview. */
  playResX?: number;
  playResY?: number;
  /** SHARED subtitle style — prefilled from the player and written back. */
  style: SubtitleStyleSettings;
  onStyleChange: (s: SubtitleStyleSettings) => void;
  notify?: (msg: string, type?: 'success' | 'error' | 'info') => void;
  /** Families from the server font registry (public/fonts). */
  fonts?: string[];
}

export const ExportModal: React.FC<ExportModalProps> = ({
  isOpen,
  onClose,
  subtitles,
  videoUrl,
  selectedFile,
  duration,
  playResX,
  playResY,
  style,
  onStyleChange,
  notify,
  fonts = ['Itim'],
}) => {
  const [isFFmpegExporting, setIsFFmpegExporting] = useState(false);
  const [ffmpegStatus, setFfmpegStatus] = useState('');
  // Karaoke burn is opt-in and only meaningful when word timings exist
  const hasWordTimings = subtitles.some((s) => Array.isArray(s.words) && s.words.length > 0);
  const [karaoke, setKaraoke] = useState(false);

  // Polling lifecycle refs (interval, hard timeout, active job id, and a
  // resolver that lets Cancel settle the in-flight polling promise cleanly).
  const pollIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pollTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeJobIdRef = useRef<string | null>(null);
  const cancelPollResolveRef = useRef<(() => void) | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);

  const stopPolling = useCallback(() => {
    if (pollIntervalRef.current) {
      clearInterval(pollIntervalRef.current);
      pollIntervalRef.current = null;
    }
    if (pollTimeoutRef.current) {
      clearTimeout(pollTimeoutRef.current);
      pollTimeoutRef.current = null;
    }
  }, []);

  /** Best-effort server-side cancel: kills the FFmpeg process and cleans temp files. */
  const cancelServerJob = useCallback(() => {
    const jobId = activeJobIdRef.current;
    activeJobIdRef.current = null;
    if (jobId) {
      fetch(`/api/export-hardsub?action=cancel&jobId=${jobId}`, { method: 'POST' }).catch(() => {});
    }
  }, []);

  const handleCancelExport = useCallback(() => {
    if (!isFFmpegExporting) return;
    exportAbortRef.current?.abort();
    exportAbortRef.current = null;
    stopPolling();
    cancelServerJob();
    cancelPollResolveRef.current?.();
    cancelPollResolveRef.current = null;
    setIsFFmpegExporting(false);
    setFfmpegStatus('');
    notify?.('ยกเลิกการ export แล้ว (hardsub export cancelled)', 'info');
  }, [isFFmpegExporting, stopPolling, cancelServerJob, notify]);

  // Leaving/unmounting the page mid-export must not leak the poll loop.
  useEffect(() => {
    return () => {
      exportAbortRef.current?.abort();
      exportAbortRef.current = null;
      stopPolling();
      cancelServerJob();
      cancelPollResolveRef.current?.();
      cancelPollResolveRef.current = null;
    };
  }, [stopPolling, cancelServerJob]);

  const handleClose = useCallback(() => {
    if (isFFmpegExporting) {
      handleCancelExport();
    }
    onClose();
  }, [isFFmpegExporting, handleCancelExport, onClose]);

  if (!isOpen) return null;

  const handleDownloadSRT = () => {
    const content = generateSRT(subtitles);
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'subtitles.srt';
    link.click();
    URL.revokeObjectURL(url);
    notify?.(`Downloaded ${subtitles.length} cues (.srt)`, 'success');
  };

  const handleDownloadVTT = () => {
    const content = generateVTT(subtitles);
    const blob = new Blob([content], { type: 'text/vtt;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'subtitles.vtt';
    link.click();
    URL.revokeObjectURL(url);
    notify?.(`Downloaded ${subtitles.length} cues (.vtt)`, 'success');
  };

  const handleDownloadASS = () => {
    const content = buildAss(sanitizeAndFixOverlaps(subtitles), {
      // PlayRes must match the real frame for WYSIWYG; fall back to 1080p
      // when the browser could not report the video dimensions.
      playResX: playResX || 1920,
      playResY: playResY || 1080,
      style: {
        fontName: style.fontName || 'Itim',
        fontSize: style.fontSize,
        primaryColor: style.primaryColor,
        borderStyle: style.borderStyle,
        marginV: style.marginV,
        position: style.position,
      },
      karaoke,
      highlightColor: karaoke ? style.highlightColor : undefined,
    });
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'subtitles.ass';
    link.click();
    URL.revokeObjectURL(url);
    notify?.(`Downloaded ${subtitles.length} cues (.ass)`, 'success');
  };

  const handleDownloadTXT = () => {
    const content = subtitles
      .map((s) => s.translatedText.trim())
      .filter((t) => t.length > 0)
      .join('\n\n');
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'subtitles.txt';
    link.click();
    URL.revokeObjectURL(url);
    notify?.(`Downloaded transcript (${subtitles.length} cues, .txt)`, 'success');
  };

  // FFmpeg server-side hardsub export: prepare job → upload video → poll
  // status → download. Cancellable and bounded by POLL_TIMEOUT_MS.
  const handleFFmpegExportHardsub = async () => {
    if (!selectedFile && !videoUrl) return;

    const controller = new AbortController();
    exportAbortRef.current = controller;

    setIsFFmpegExporting(true);
    setFfmpegStatus('กำลังเตรียมข้อมูลคำบรรยาย...');
    notify?.('Starting hardsub video export…', 'info');

    try {
      const cleanSubtitles = sanitizeAndFixOverlaps(subtitles);

      // 1. Prepare export job
      const prepRes = await fetch('/api/export-hardsub?action=prepare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          subtitles: cleanSubtitles,
          duration,
          playResX,
          playResY,
          karaoke,
          highlightColor: karaoke ? style.highlightColor : undefined,
          style: {
            fontSize: style.fontSize,
            primaryColor: style.primaryColor,
            borderStyle: style.borderStyle,
            marginV: style.marginV,
            position: style.position,
            fontName: style.fontName || 'Itim'
          }
        }),
      });

      const prepText = await prepRes.text();
      let prepData: { success?: boolean; jobId?: string; error?: string };
      try {
        prepData = JSON.parse(prepText) as { success?: boolean; jobId?: string; error?: string };
      } catch {
        if (prepRes.status === 413 || /request entity too large/i.test(prepText)) {
          throw new Error('ข้อมูลซับไตเติลหรือคำขอใหญ่เกินลิมิตของเซิร์ฟเวอร์ (HTTP 413 Request Entity Too Large)');
        }
        throw new Error(prepText.trim().slice(0, 160) || `Failed to initialize export session (HTTP ${prepRes.status}).`);
      }
      if (!prepData.success || !prepData.jobId) {
        throw new Error(prepData.error || 'Failed to initialize export session.');
      }

      const jobId = prepData.jobId;
      activeJobIdRef.current = jobId;
      setFfmpegStatus('กำลังส่งไฟล์วิดีโอเข้าสู่ FFmpeg Engine...');

      let fileToSend: Blob;
      if (selectedFile) {
        fileToSend = selectedFile;
      } else {
        const resVid = await fetch(videoUrl!, { signal: controller.signal });
        fileToSend = await resVid.blob();
      }

      if (fileToSend.size > LARGE_FILE_THRESHOLD) {
        // 2b. Large file: chunked upload (file.slice) + attach to job
        setFfmpegStatus('กำลังส่งไฟล์วิดีโอขนาดใหญ่ (Chunked Upload)...');

        const { uploadId } = await uploadFileInChunks({
          file: fileToSend,
          fileName: selectedFile?.name || 'video.mp4',
          signal: controller.signal,
          onProgress: (uploaded, total) => {
            const pct = Math.min(100, Math.round((uploaded / total) * 100));
            setFfmpegStatus(`กำลังอัปโหลดวิดีโอแบบแบ่งส่วน... ${pct}% (${(uploaded / 1048576).toFixed(0)}MB / ${(total / 1048576).toFixed(0)}MB)`);
          },
        });

        const attachRes = await fetch(
          `/api/export-hardsub?action=attach&jobId=${jobId}&uploadId=${uploadId}`,
          { method: 'POST', signal: controller.signal }
        );
        if (!attachRes.ok) {
          let errData;
          try { errData = await attachRes.json(); } catch {}
          throw new Error(errData?.error || `Attach failed with HTTP ${attachRes.status}`);
        }
      } else {
        // 2. Stream raw binary video payload directly to server
        const uploadRes = await fetch(`/api/export-hardsub?action=upload&jobId=${jobId}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: fileToSend,
          signal: controller.signal,
        });

        if (!uploadRes.ok) {
          let errData;
          try { errData = await uploadRes.json(); } catch {}
          throw new Error(errData?.error || `Upload failed with HTTP ${uploadRes.status}`);
        }
      }

      if (controller.signal.aborted) return;

      setFfmpegStatus('กำลังเข้ารหัสวิดีโอด้วย FFmpeg (Server-Side)...');

      // 3. Poll job status every 1.5s until complete, with a hard timeout.
      //    Cancel resolves the promise so the async flow ends cleanly.
      let wasCancelled = false;
      await new Promise<void>((resolve, reject) => {
        cancelPollResolveRef.current = () => {
          wasCancelled = true;
          resolve();
        };

        pollIntervalRef.current = setInterval(async () => {
          try {
            const statusRes = await fetch(`/api/export-hardsub?action=status&jobId=${jobId}`);
            if (statusRes.status === 404) {
              // Job vanished (server restart / swept) — fail fast instead of
              // spinning until the 20-minute timeout.
              stopPolling();
              reject(new Error('ไม่พบงาน export บนเซิร์ฟเวอร์ (อาจถูกรีสตาร์ท) — ลองใหม่อีกครั้ง'));
              return;
            }
            if (!statusRes.ok) return;

            const statusData = await statusRes.json();
            if (!statusData.success) return;

            if (statusData.status === 'encoding') {
              setFfmpegStatus(`กำลังเข้ารหัสด้วย FFmpeg... (${statusData.progress ?? 30}%)`);
            } else if (statusData.status === 'completed') {
              stopPolling();
              resolve();
            } else if (statusData.status === 'failed' || statusData.status === 'cancelled') {
              stopPolling();
              reject(new Error(statusData.error || 'FFmpeg encoding failed.'));
            }
          } catch (pollErr) {
            console.warn('Status poll warning:', pollErr);
          }
        }, 1500);

        pollTimeoutRef.current = setTimeout(() => {
          stopPolling();
          reject(new Error('หมดเวลารอผลการเข้ารหัส (20 นาที) — โปรดลองอีกครั้ง'));
        }, POLL_TIMEOUT_MS);
      });

      if (wasCancelled || controller.signal.aborted) return;

      setFfmpegStatus('ประมวลผลเสร็จสิ้น! กำลังเริ่มดาวน์โหลด...');

      // 4. Trigger download
      const downloadUrl = `/api/export-hardsub?action=download&jobId=${jobId}`;
      const link = document.createElement('a');
      link.href = downloadUrl;
      link.download = (selectedFile?.name.replace(/\.[^/.]+$/, "") || "hardsub_video") + "_hardsub.mp4";
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      notify?.(`Hardsub video ready for download`, 'success');

    } catch (err: unknown) {
      if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        return;
      }
      console.error(err);
      const errMessage = err instanceof Error ? err.message : String(err);
      notify?.(`Hardsub export error: ${errMessage}`, 'error');
    } finally {
      exportAbortRef.current = null;
      stopPolling();
      activeJobIdRef.current = null;
      cancelPollResolveRef.current = null;
      setIsFFmpegExporting(false);
      setFfmpegStatus('');
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-zinc-950/85" role="dialog" aria-modal="true" aria-label="Export subtitles">
      <div className="w-full max-w-md max-h-[88svh] overflow-y-auto custom-scrollbar bg-surface-2 border border-border rounded-2xl p-4 sm:p-6 shadow-lg space-y-6">
        <div className="flex items-center justify-between border-b border-border pb-4">
          <h3 className="text-base font-bold text-zinc-100 flex items-center gap-2">
            <Download className="w-5 h-5 text-cyan-400" />
            <span>Export Subtitles</span>
          </h3>
          <button
            onClick={handleClose}
            aria-label="Close export dialog"
            className="p-2.5 sm:p-1.5 min-w-11 min-h-11 sm:min-w-0 sm:min-h-0 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-800 transition-colors flex items-center justify-center"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="space-y-3">
          {/* SRT Export Option */}
          <button
            onClick={handleDownloadSRT}
            className="w-full flex items-center justify-between p-3.5 rounded-xl bg-surface border border-border hover:border-cyan-500/50 hover:bg-zinc-800/40 transition-colors text-left group"
          >
            <div className="flex items-center gap-3">
              <div className="p-2.5 rounded-lg bg-cyan-500/10 text-cyan-400 group-hover:scale-110 transition-transform">
                <FileText className="w-5 h-5" />
              </div>
              <div>
                <p className="text-sm font-medium text-zinc-200">SubRip Subtitle (.srt)</p>
                <p className="text-xs text-zinc-500">Standard subtitle format (Instant download)</p>
              </div>
            </div>
            <Download className="w-4 h-4 text-zinc-500 group-hover:text-cyan-400 transition-colors" />
          </button>

          {/* VTT Export Option */}
          <button
            onClick={handleDownloadVTT}
            className="w-full flex items-center justify-between p-3.5 rounded-xl bg-surface border border-border hover:border-purple-500/50 hover:bg-zinc-800/40 transition-colors text-left group"
          >
            <div className="flex items-center gap-3">
              <div className="p-2.5 rounded-lg bg-purple-500/10 text-purple-400 group-hover:scale-110 transition-transform">
                <FileText className="w-5 h-5" />
              </div>
              <div>
                <p className="text-sm font-medium text-zinc-200">WebVTT Subtitle (.vtt)</p>
                <p className="text-xs text-zinc-500">HTML5 web video format (Instant download)</p>
              </div>
            </div>
            <Download className="w-4 h-4 text-zinc-500 group-hover:text-purple-400 transition-colors" />
          </button>

          {/* ASS + TXT Export Options */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <button
              onClick={handleDownloadASS}
              className="flex items-center justify-between p-3.5 rounded-xl bg-surface border border-border hover:border-amber-500/50 hover:bg-zinc-800/40 transition-colors text-left group"
            >
              <div className="flex items-center gap-3">
                <div className="p-2.5 rounded-lg bg-amber-500/10 text-amber-400 group-hover:scale-110 transition-transform">
                  <FileText className="w-5 h-5" />
                </div>
                <div>
                  <p className="text-sm font-medium text-zinc-200">Advanced SubStation (.ass)</p>
                  <p className="text-xs text-zinc-500">Styling for video players (Instant download)</p>
                </div>
              </div>
              <Download className="w-4 h-4 text-zinc-500 group-hover:text-amber-400 transition-colors" />
            </button>

            <button
              onClick={handleDownloadTXT}
              className="flex items-center justify-between p-3.5 rounded-xl bg-surface border border-border hover:border-zinc-500/50 hover:bg-zinc-800/40 transition-colors text-left group"
            >
              <div className="flex items-center gap-3">
                <div className="p-2.5 rounded-lg bg-zinc-500/10 text-zinc-400 group-hover:scale-110 transition-transform">
                  <FileText className="w-5 h-5" />
                </div>
                <div>
                  <p className="text-sm font-medium text-zinc-200">Plain Text (.txt)</p>
                  <p className="text-xs text-zinc-500">ข้อความแปลล้วน สำหรับนำไปใช้ต่อ (Instant download)</p>
                </div>
              </div>
              <Download className="w-4 h-4 text-zinc-500 group-hover:text-zinc-300 transition-colors" />
            </button>
          </div>

          {/* Dynamic Style Customization Section — SHARED with the player preview */}
          <div className="p-3.5 rounded-xl bg-surface border border-border space-y-3">
            <p className="text-xs font-semibold text-zinc-300 flex items-center justify-between">
              <span>Subtitle Hardsub Style (ตั้งค่าสไตล์ซับ)</span>
              <span className="text-[10px] text-emerald-400 font-normal">synced with preview</span>
            </p>

            <div className="grid grid-cols-3 gap-2 text-xs">
              {/* Font Selector (registry families; ships with the burn) */}
              <div className="col-span-3">
                <label className="text-[10px] text-zinc-400 block mb-1">Font</label>
                <select
                  value={style.fontName || 'Itim'}
                  onChange={(e) => onStyleChange({ ...style, fontName: e.target.value })}
                  style={{ colorScheme: 'dark' }}
                  className="w-full bg-zinc-900 border border-zinc-800 rounded-lg px-2 py-1.5 min-h-11 sm:min-h-0 text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 text-xs"
                >
                  {fonts.map((f) => (
                    <option key={f} value={f}>{f}</option>
                  ))}
                </select>
              </div>

              {/* Size Selector */}
              <div>
                <label className="text-[10px] text-zinc-400 block mb-1">Font Size</label>
                <select
                  value={style.fontSize}
                  onChange={(e) => onStyleChange({ ...style, fontSize: Number(e.target.value) })}
                  style={{ colorScheme: 'dark' }}
                  className="w-full bg-zinc-900 border border-zinc-800 rounded-lg px-2 py-1.5 min-h-11 sm:min-h-0 text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 text-xs"
                >
                  {[18, 22, 26].map((sz) => (
                    <option key={sz} value={sz} className="bg-zinc-900 text-zinc-100">{sz}px</option>
                  ))}
                </select>
              </div>

              {/* Color Selector */}
              <div>
                <label className="text-[10px] text-zinc-400 block mb-1">Text Color</label>
                <select
                  value={style.primaryColor}
                  onChange={(e) => onStyleChange({ ...style, primaryColor: e.target.value })}
                  style={{ colorScheme: 'dark' }}
                  className="w-full bg-zinc-900 border border-zinc-800 rounded-lg px-2 py-1.5 min-h-11 sm:min-h-0 text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 text-xs"
                >
                  {COLOR_OPTIONS.map((col) => (
                    <option key={col} value={col} className="bg-zinc-900 text-zinc-100">#{col}</option>
                  ))}
                </select>
              </div>

              {/* Background Style */}
              <div>
                <label className="text-[10px] text-zinc-400 block mb-1">Background</label>
                <select
                  value={style.borderStyle}
                  onChange={(e) => onStyleChange({ ...style, borderStyle: Number(e.target.value) as 1 | 4 })}
                  style={{ colorScheme: 'dark' }}
                  className="w-full bg-zinc-900 border border-zinc-800 rounded-lg px-2 py-1.5 min-h-11 sm:min-h-0 text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 text-xs"
                >
                  <option value={4} className="bg-zinc-900 text-zinc-100">Black Box (กล่อง)</option>
                  <option value={1} className="bg-zinc-900 text-zinc-100">Outline Only (ขอบ)</option>
                </select>
              </div>
            </div>

            {/* Position + Margin (mirrors the player settings) */}
            <div className="grid grid-cols-2 gap-2 text-xs">
              <div>
                <label className="text-[10px] text-zinc-400 block mb-1">Position</label>
                <select
                  value={style.position}
                  onChange={(e) => onStyleChange({ ...style, position: e.target.value as 'top' | 'middle' | 'bottom' })}
                  style={{ colorScheme: 'dark' }}
                  className="w-full bg-zinc-900 border border-zinc-800 rounded-lg px-2 py-1.5 min-h-11 sm:min-h-0 text-zinc-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 text-xs capitalize"
                >
                  <option value="bottom" className="bg-zinc-900 text-zinc-100">Bottom (ล่าง)</option>
                  <option value="middle" className="bg-zinc-900 text-zinc-100">Middle (กลาง)</option>
                  <option value="top" className="bg-zinc-900 text-zinc-100">Top (บน)</option>
                </select>
              </div>
              <div>
                <label className="text-[10px] text-zinc-400 block mb-1">Margin V: {style.marginV}</label>
                <input
                  type="range"
                  min={10}
                  max={120}
                  step={2}
                  value={style.marginV}
                  onChange={(e) => onStyleChange({ ...style, marginV: Number(e.target.value) })}
                  className="w-full accent-emerald-500"
                />
              </div>
            </div>

            {/* Karaoke (word-fill) burn option */}
            {hasWordTimings && (
              <div className="p-2.5 rounded-lg bg-zinc-950 border border-amber-500/30 space-y-2">
                <label className="flex items-center justify-between cursor-pointer">
                  <span className="text-[11px] font-medium text-amber-300 flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5" />
                    คาราโอเกะ (ไฮไลต์ทีละคำ)
                  </span>
                  <input
                    type="checkbox"
                    checked={karaoke}
                    onChange={(e) => setKaraoke(e.target.checked)}
                    className="w-4 h-4 rounded border-zinc-600 bg-zinc-900 text-amber-500 focus-visible:ring-2 focus-visible:ring-blue-400"
                  />
                </label>
                {karaoke && (
                  <div className="flex items-center gap-1.5">
                    <span className="text-[10px] text-zinc-400 shrink-0">สีคำที่ร้องแล้ว:</span>
                    {COLOR_OPTIONS.map((col) => (
                      <button
                        key={col}
                        onClick={() => onStyleChange({ ...style, highlightColor: col })}
                        style={{ backgroundColor: `#${col}` }}
                        aria-label={`Karaoke highlight color ${col}`}
                        className={`w-6 h-6 rounded-full border border-white/20 transition-transform ${
                          style.highlightColor === col ? 'scale-125 ring-2 ring-amber-400' : 'hover:scale-110'
                        }`}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* FFmpeg Server-Side Hardsub Video Option */}
          <div className="space-y-2">
            <button
              disabled={(!videoUrl && !selectedFile) || isFFmpegExporting}
              onClick={handleFFmpegExportHardsub}
              className="w-full flex items-center justify-between p-3.5 rounded-xl bg-emerald-950/80 border border-emerald-500/40 hover:border-emerald-400 hover:bg-emerald-950/90 transition-colors text-left group disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <div className="flex items-center gap-3">
                <div className="p-2.5 rounded-lg bg-emerald-500/20 text-emerald-400 group-hover:scale-110 transition-transform">
                  {isFFmpegExporting ? (
                    <Loader2 className="w-5 h-5 animate-spin" />
                  ) : (
                    <Zap className="w-5 h-5 fill-current" />
                  )}
                </div>
                <div>
                  <p className="text-sm font-bold text-emerald-300 flex items-center gap-1.5">
                    Hardsub Video (.mp4)
                    <span className="text-[10px] uppercase font-bold px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                      Fast Encode
                    </span>
                  </p>
                  <p className="text-xs text-zinc-400">
                    {isFFmpegExporting ? 'FFmpeg Processing...' : 'FFmpeg Server-Side Encoding (CPU x264 ultrafast)'}
                  </p>
                </div>
              </div>
              <Download className="w-4 h-4 text-emerald-400 group-hover:translate-y-0.5 transition-transform" />
            </button>

            {isFFmpegExporting && (
              <div className="p-3 rounded-xl bg-zinc-950 border border-emerald-500/40 space-y-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-emerald-400 font-medium animate-pulse min-w-0">
                    <Clock className="w-4 h-4 shrink-0" />
                    <span className="truncate">{ffmpegStatus}</span>
                  </div>
                  <button
                    onClick={handleCancelExport}
                    className="px-2.5 py-1 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/30 text-rose-400 font-medium flex items-center gap-1 shrink-0 transition-colors"
                  >
                    <XCircle className="w-3.5 h-3.5" /> ยกเลิก
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
