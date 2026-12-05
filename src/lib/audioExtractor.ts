export interface AudioChunk {
  chunkIndex: number;
  startTime: number;
  endTime: number;
  blob: Blob;
}

export interface ExtractionResult {
  chunks: AudioChunk[];
  /** Downsampled waveform peaks (≈600 points over the full duration),
   *  computed from the same decode — the Timeline reuses these instead of
   *  re-reading the whole file and decoding a second time. */
  peaks: number[];
}

/** Total waveform resolution shared across all chunks. */
const PEAK_POINTS = 600;

/**
 * 16kHz mono is the standard ASR sample rate: preserves consonants and whispers
 * up to 8kHz (double the 4kHz ceiling of 8kHz audio). Paired with 100s silence-
 * aware chunks (~3.2MB WAV per chunk) this stays safely inside Gemini's 1M-token
 * input ceiling while delivering markedly sharper speech recognition.
 */
export const TARGET_SAMPLE_RATE = 16000;
export const DEFAULT_CHUNK_DURATION_SECS = 100;

/**
 * Connects a Web Audio speech-enhancement chain (85Hz high-pass rumble cut,
 * subtle 2.8kHz vocal clarity boost, and dynamics compressor to lift quiet
 * whispers and tame loud BGM). Falls back to direct connection on minimal
 * test mocks that do not implement filter/compressor factories.
 */
function connectSpeechEnhancementChain(
  ctx: OfflineAudioContext,
  source: AudioBufferSourceNode
): void {
  if (
    typeof ctx.createBiquadFilter === 'function' &&
    typeof ctx.createDynamicsCompressor === 'function'
  ) {
    const highpass = ctx.createBiquadFilter();
    highpass.type = 'highpass';
    highpass.frequency.value = 85;
    highpass.Q.value = 0.7;

    const presence = ctx.createBiquadFilter();
    presence.type = 'peaking';
    presence.frequency.value = 2800;
    presence.Q.value = 0.9;
    presence.gain.value = 2.5;

    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -26;
    compressor.knee.value = 18;
    compressor.ratio.value = 4;
    compressor.attack.value = 0.005;
    compressor.release.value = 0.15;

    source.connect(highpass);
    highpass.connect(presence);
    presence.connect(compressor);
    compressor.connect(ctx.destination);
    return;
  }
  source.connect(ctx.destination);
}

/**
 * Normalizes rendered mono speech PCM toward a comfortable RMS target (~0.12)
 * with a soft limiter ceiling (0.95) so quiet whispers become clearly audible
 * without clipping loud peaks. Dead silence (RMS < 1e-4) is left untouched.
 */
export function normalizeSpeechPcm(samples: Float32Array): Float32Array {
  if (samples.length === 0) return samples;

  let sumSq = 0;
  let activeCount = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    const abs = Math.abs(v);
    if (abs > 0.002) {
      sumSq += v * v;
      activeCount++;
    }
  }
  if (activeCount === 0) return samples;

  const rms = Math.sqrt(sumSq / activeCount);
  if (!Number.isFinite(rms) || rms < 1e-4) return samples;

  const targetRms = 0.12;
  const gain = Math.min(6.0, Math.max(0.5, targetRms / rms));
  if (Math.abs(gain - 1) < 0.05) return samples;

  const out = new Float32Array(samples.length);
  const ceiling = 0.95;
  for (let i = 0; i < samples.length; i++) {
    const scaled = samples[i] * gain;
    out[i] = Math.abs(scaled) > ceiling ? Math.tanh(scaled) * ceiling : scaled;
  }
  return out;
}

/**
 * Scans a window [targetSec - windowRadiusSecs, targetSec + windowRadiusSecs]
 * for the quietest speech pause (lowest 250ms RMS energy) so chunks split at
 * natural silences instead of slicing mid-word.
 */
export function findSilenceSplitTime(
  channelData: Float32Array,
  sampleRate: number,
  targetSec: number,
  windowRadiusSecs: number = 15
): number {
  if (channelData.length === 0 || sampleRate <= 0) return targetSec;

  const totalSecs = channelData.length / sampleRate;
  const clampedTarget = Math.max(0, Math.min(totalSecs, targetSec));
  const frameSecs = 0.25;
  const hopSecs = 0.1;
  const frameLen = Math.max(1, Math.floor(frameSecs * sampleRate));
  const hopLen = Math.max(1, Math.floor(hopSecs * sampleRate));

  const searchStart = Math.max(0, Math.floor((clampedTarget - windowRadiusSecs) * sampleRate));
  const searchEnd = Math.min(
    channelData.length - frameLen,
    Math.floor((clampedTarget + windowRadiusSecs) * sampleRate)
  );
  if (searchEnd <= searchStart) return clampedTarget;

  let bestScore = Infinity;
  let bestMidSec = clampedTarget;
  const stride = Math.max(1, Math.floor(frameLen / 128));

  for (let pos = searchStart; pos <= searchEnd; pos += hopLen) {
    let sumSq = 0;
    let count = 0;
    const end = pos + frameLen;
    for (let i = pos; i < end; i += stride) {
      const v = channelData[i];
      sumSq += v * v;
      count++;
    }
    const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
    const midSec = (pos + frameLen / 2) / sampleRate;
    // Slight distance tie-breaker so among equally quiet frames we stay near targetSec
    const distPenalty = (Math.abs(midSec - clampedTarget) / Math.max(1, windowRadiusSecs)) * 0.002;
    const score = rms + distPenalty;
    if (score < bestScore) {
      bestScore = score;
      bestMidSec = midSec;
    }
  }

  return Number(bestMidSec.toFixed(3));
}

/**
 * Checks whether normalized waveform peaks (0..1) contain audible energy
 * inside [startTime, endTime]. Lets auto gap-audit skip pure dead-silence
 * spans and focus quota on gaps where voice energy is actually present.
 */
export function hasAudioEnergyInRange(
  peaks: number[],
  totalDuration: number,
  startTime: number,
  endTime: number,
  threshold: number = 0.06
): boolean {
  if (!peaks || peaks.length === 0 || totalDuration <= 0) return true;
  const startIdx = Math.max(0, Math.floor((startTime / totalDuration) * peaks.length));
  const endIdx = Math.min(peaks.length - 1, Math.ceil((endTime / totalDuration) * peaks.length));
  if (endIdx < startIdx) return false;

  let maxPeak = 0;
  for (let i = startIdx; i <= endIdx; i++) {
    if (peaks[i] > maxPeak) maxPeak = peaks[i];
  }
  return maxPeak >= threshold;
}

/** Resolves the OfflineAudioContext constructor across browser variants. */
function getOfflineAudioContextCtor(): typeof OfflineAudioContext {
  if (typeof window !== 'undefined') {
    const ctor = window.OfflineAudioContext ||
      (window as typeof window & { webkitOfflineAudioContext?: typeof OfflineAudioContext }).webkitOfflineAudioContext;
    if (ctor) return ctor;
  }
  const ctor = (globalThis as typeof globalThis & { OfflineAudioContext?: typeof OfflineAudioContext }).OfflineAudioContext;
  if (!ctor) throw new Error('OfflineAudioContext unavailable in this environment');
  return ctor;
}

/**
 * Decoded-AudioBuffer cache for targeted slicing (gap repair / auto-heal).
 * Decoding a large video's whole audio track costs seconds to minutes, and
 * every gap repair used to repeat it for the same file. Keyed by File
 * reference in a WeakMap, so picking a new file lets the GC release the old
 * buffer. Buffers longer than 2h (≈460MB as 16kHz mono Float32) skip the
 * cache to bound memory on very long media.
 */
const decodedAudioCache = new WeakMap<File, Promise<AudioBuffer>>();
const DECODE_CACHE_MAX_DURATION_SECS = 2 * 60 * 60;

async function decodeFileAudio(file: File): Promise<AudioBuffer> {
  const cached = decodedAudioCache.get(file);
  if (cached) return cached;

  const promise = (async () => {
    const arrayBuffer = await file.arrayBuffer();
    const dummyCtx = new (getOfflineAudioContextCtor())(1, 16000, 16000);
    const audioBuffer = await dummyCtx.decodeAudioData(arrayBuffer);
    // decodeAudioData copies — the raw file copy is released once this scope
    // ends; only the decoded AudioBuffer can stay pinned by the cache.
    if (audioBuffer.duration <= DECODE_CACHE_MAX_DURATION_SECS) {
      decodedAudioCache.set(file, Promise.resolve(audioBuffer));
    } else {
      decodedAudioCache.delete(file);
    }
    return audioBuffer;
  })();
  // In-flight dedupe: a concurrent call must not start a second decode.
  // A failed decode drops the entry so a retry can re-attempt.
  decodedAudioCache.set(file, promise);
  promise.catch(() => decodedAudioCache.delete(file));
  return promise;
}

/**
 * Extracts lightweight waveform peaks from a media file without encoding WAV
 * chunks (used by Hybrid Whisper GPU mode so the Timeline waveform renders).
 */
export async function extractWaveformPeaks(file: File): Promise<number[]> {
  const audioBuffer = await decodeFileAudio(file);
  const channelData = audioBuffer.getChannelData(0);
  const rawPeaks = downsamplePeaks(channelData, Math.max(16, PEAK_POINTS));
  return normalizePeaks(rawPeaks);
}

/**
 * Extracts a specific audio slice [startTime, startTime + durationSecs] from a media file.
 * Applies speech enhancement DSP + RMS normalization so targeted gap repair
 * captures quiet whispers and soft speech reliably.
 */
export async function extractAudioSegment(
  file: File,
  startTime: number,
  durationSecs: number
): Promise<Blob> {
  const audioBuffer = await decodeFileAudio(file);

  const targetSampleRate = TARGET_SAMPLE_RATE;
  const duration = audioBuffer.duration;
  const clampedStart = Math.max(0, Math.min(duration, startTime));
  const clampedDuration = Math.max(0.5, Math.min(duration - clampedStart, durationSecs));
  const targetLength = Math.ceil(clampedDuration * targetSampleRate);

  const offlineCtx = new (getOfflineAudioContextCtor())(1, targetLength, targetSampleRate);
  const source = offlineCtx.createBufferSource();
  source.buffer = audioBuffer;
  connectSpeechEnhancementChain(offlineCtx, source);
  source.start(0, clampedStart, clampedDuration);
  const rendered = await offlineCtx.startRendering();
  const normalized = normalizeSpeechPcm(rendered.getChannelData(0));

  return encodeWAV(normalized, targetSampleRate);
}

// Default chunk length: 100s of 16kHz mono WAV ≈ 3.2MB, safely inside
// Gemini's 1M-token input limit while providing 16kHz ASR clarity and
// silence-aware split boundaries.
export async function extractAudioChunks(
  file: File,
  chunkDurationSecs: number = DEFAULT_CHUNK_DURATION_SECS
): Promise<ExtractionResult> {
  let audioBuffer: AudioBuffer;

  try {
    // Shared decode cache: after this run, gap repairs / auto-heal reuse the
    // decoded buffer instead of re-decoding the whole file per call.
    audioBuffer = await decodeFileAudio(file);
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (errMsg.includes('allocation') || errMsg.includes('buffer') || err instanceof RangeError) {
      throw new Error(`เบราว์เซอร์หน่วยความจำ (RAM) ไม่พอสำหรับอ่านไฟล์ขนาดใหญ่ (${(file.size / 1024 / 1024).toFixed(0)}MB) กรุณาใช้ไฟล์ที่ขนาดเล็กลง หรือแปลงไฟล์วิดีโอนี้เป็น .mp3 หรือ .wav ก่อนอัปโหลดครับ`);
    }
    throw new Error(`Browser failed to decode audio track: ${errMsg}`);
  }

  const targetSampleRate = TARGET_SAMPLE_RATE;
  const duration = audioBuffer.duration;
  const rawPeaks: number[] = [];

  const renderSegment = async (chunkStart: number, chunkLenSecs: number): Promise<Float32Array> => {
    const targetLength = Math.ceil(chunkLenSecs * targetSampleRate);
    const offlineCtx = new (getOfflineAudioContextCtor())(1, targetLength, targetSampleRate);
    const source = offlineCtx.createBufferSource();
    source.buffer = audioBuffer;
    connectSpeechEnhancementChain(offlineCtx, source);
    source.start(0, chunkStart, chunkLenSecs);
    const rendered = await offlineCtx.startRendering();
    return normalizeSpeechPcm(rendered.getChannelData(0));
  };

  // Single short clip: render once in full, reuse this decode (the old path
  // re-loaded and re-decoded the entire file a second time).
  if (duration <= chunkDurationSecs + 25) {
    const samples = await renderSegment(0, duration);
    rawPeaks.push(...downsamplePeaks(samples, Math.max(16, PEAK_POINTS)));
    const blob = encodeWAV(samples, targetSampleRate);
    return {
      chunks: [{ chunkIndex: 0, startTime: 0, endTime: duration, blob }],
      peaks: normalizePeaks(rawPeaks),
    };
  }

  // Silence-aware chunk splitting: look ±15s around each nominal boundary for
  // the quietest pause so sentences are not sliced mid-word.
  const fullChannel = audioBuffer.getChannelData(0);
  const splitBoundaries: number[] = [0];
  let cursor = 0;
  const minAdvance = Math.max(20, chunkDurationSecs * 0.55);
  while (cursor + chunkDurationSecs + 20 < duration) {
    const target = cursor + chunkDurationSecs;
    const rawSplit = findSilenceSplitTime(fullChannel, audioBuffer.sampleRate, target, 15);
    const safeSplit = Math.min(duration - 5, Math.max(cursor + minAdvance, rawSplit));
    splitBoundaries.push(safeSplit);
    cursor = safeSplit;
  }
  splitBoundaries.push(duration);

  const chunks: AudioChunk[] = [];
  const OVERLAP_SECS = 1.0; // 1.0s safety overlap around natural speech pause

  for (let i = 0; i < splitBoundaries.length - 1; i++) {
    const chunkStart = splitBoundaries[i];
    const isLast = i === splitBoundaries.length - 2;
    const chunkEnd = isLast
      ? duration
      : Math.min(duration, splitBoundaries[i + 1] + OVERLAP_SECS);
    const chunkLenSecs = chunkEnd - chunkStart;

    if (chunkLenSecs <= 0) continue;

    const samples = await renderSegment(chunkStart, chunkLenSecs);
    const blob = encodeWAV(samples, targetSampleRate);

    // Peaks for this chunk, proportionally sized to keep ≈600 points overall
    const points = Math.max(4, Math.round(PEAK_POINTS * (chunkLenSecs / duration)));
    rawPeaks.push(...downsamplePeaks(samples, points));

    chunks.push({
      chunkIndex: i,
      startTime: chunkStart,
      endTime: chunkEnd,
      blob,
    });
  }

  return { chunks, peaks: normalizePeaks(rawPeaks) };
}

/** Reduces PCM data to `points` absolute-amplitude peaks. */
function downsamplePeaks(samples: Float32Array, points: number): number[] {
  if (samples.length === 0) return new Array(points).fill(0);
  const blockSize = Math.max(1, Math.floor(samples.length / points));
  const peaks: number[] = [];
  for (let i = 0; i < points; i++) {
    const start = i * blockSize;
    if (start >= samples.length) break;
    let max = 0;
    const end = Math.min(samples.length, start + blockSize);
    const stride = Math.max(1, Math.floor(blockSize / 64));
    for (let j = start; j < end; j += stride) {
      const v = Math.abs(samples[j]);
      if (v > max) max = v;
    }
    peaks.push(max);
  }
  return peaks;
}

/** Normalizes peaks to a 0..1 range against the global maximum. */
function normalizePeaks(raw: number[]): number[] {
  const max = Math.max(...raw, 0.0001);
  return raw.map((p) => p / max);
}

function encodeWAV(samples: Float32Array, sampleRate: number): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);

  /* RIFF identifier */
  writeString(view, 0, 'RIFF');
  /* RIFF chunk length */
  view.setUint32(4, 36 + samples.length * 2, true);
  /* RIFF type */
  writeString(view, 8, 'WAVE');
  /* format chunk identifier */
  writeString(view, 12, 'fmt ');
  /* format chunk length */
  view.setUint32(16, 16, true);
  /* sample format (pcm) */
  view.setUint16(20, 1, true);
  /* channel count */
  view.setUint16(22, 1, true);
  /* sample rate */
  view.setUint32(24, sampleRate, true);
  /* byte rate (sample rate * block align) */
  view.setUint32(28, sampleRate * 2, true);
  /* block align (channel count * bytes per sample) */
  view.setUint16(32, 2, true);
  /* bits per sample */
  view.setUint16(34, 16, true);
  /* data chunk identifier */
  writeString(view, 36, 'data');
  /* data chunk length */
  view.setUint32(40, samples.length * 2, true);

  // Float32 to Int16 PCM conversion
  let offset = 44;
  for (let i = 0; i < samples.length; i++, offset += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

function writeString(view: DataView, offset: number, string: string) {
  for (let i = 0; i < string.length; i++) {
    view.setUint8(offset + i, string.charCodeAt(i));
  }
}
