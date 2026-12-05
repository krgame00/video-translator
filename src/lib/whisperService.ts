import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { env } from './env';
import { requestJSON, Type } from './geminiClient';
import { sanitizeForeignNoise } from './languageCheck';
import { sanitizeAndFixOverlaps } from './srtFormatter';
import { SubtitleItem } from './types';
import { distributeWordsByChars, type WordTiming } from './wordTiming';

export interface WhisperAvailability {
  available: boolean;
  device?: 'cuda' | 'cpu';
  computeType?: string;
  model?: string;
  ctranslate2?: string;
  fasterWhisper?: string;
  reason?: string;
}

export interface WhisperRawSegment {
  id: string;
  startTime: number;
  endTime: number;
  originalText: string;
  words?: WordTiming[];
}

export interface WhisperProgressEvent {
  type: 'progress';
  step: string;
  progress?: number;
  message: string;
}

export interface WhisperTranscribeResult {
  segments: WhisperRawSegment[];
  language: string;
  languageProbability: number;
  duration: number;
  device: string;
  model: string;
}

const LANG_MAP: Record<string, { name: string; local: string }> = {
  th: { name: 'Thai', local: 'ภาษาไทย' },
  en: { name: 'English', local: 'English' },
  ja: { name: 'Japanese', local: '日本語' },
  zh: { name: 'Chinese', local: '中文' },
  ko: { name: 'Korean', local: '한국어' },
};

const TRANSLATE_BATCH_SIZE = 60;
const AVAILABILITY_CACHE_TTL_MS = 60_000;

let cachedAvailability: { value: WhisperAvailability; expiresAt: number } | null = null;

/**
 * Resolves the Python executable that hosts faster-whisper.
 * Prefers WHISPER_PYTHON_PATH, then auto-discovers the repo-local `.venv-whisper`.
 */
export function resolveWhisperPython(): string | null {
  if (env.whisperPythonPath && fs.existsSync(env.whisperPythonPath)) {
    return env.whisperPythonPath;
  }

  const cwd = process.cwd();
  const candidates = [
    path.join(cwd, '.venv-whisper', 'Scripts', 'python.exe'),
    path.join(cwd, '.venv-whisper', 'bin', 'python'),
    path.join(cwd, '.venv-whisper', 'bin', 'python3'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function getWhisperScriptPath(): string {
  return path.join(process.cwd(), 'scripts', 'whisper_transcribe.py');
}

/**
 * Parses one NDJSON line emitted by `scripts/whisper_transcribe.py`.
 * Returns null for blank or non-JSON log lines.
 */
export function parseWhisperNdjsonLine(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Probes whether local faster-whisper (GPU or CPU) is installed and runnable.
 * Cached for 60s so header status checks are instant.
 */
export async function checkWhisperAvailability(forceRefresh = false): Promise<WhisperAvailability> {
  if (!forceRefresh && cachedAvailability && Date.now() < cachedAvailability.expiresAt) {
    return cachedAvailability.value;
  }

  const pythonBin = resolveWhisperPython();
  const scriptPath = getWhisperScriptPath();

  if (!pythonBin || !fs.existsSync(scriptPath)) {
    const unavailable: WhisperAvailability = {
      available: false,
      reason: !pythonBin
        ? 'Local Whisper Python venv (.venv-whisper) not found.'
        : 'scripts/whisper_transcribe.py not found.',
    };
    cachedAvailability = { value: unavailable, expiresAt: Date.now() + AVAILABILITY_CACHE_TTL_MS };
    return unavailable;
  }

  const result = await new Promise<WhisperAvailability>((resolve) => {
    const child = spawn(
      pythonBin,
      [scriptPath, '--check', '--model', env.whisperModel, '--device', env.whisperDevice],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      resolve({ available: false, reason: 'Whisper probe timed out.' });
    }, 8000);
    if (typeof timer.unref === 'function') timer.unref();

    child.stdout?.on('data', (d: Buffer | string) => { stdout += d.toString(); });
    child.stderr?.on('data', (d: Buffer | string) => { stderr += d.toString(); });

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ available: false, reason: err.message });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      const lines = stdout.split('\n').map((l) => l.trim()).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        const parsed = parseWhisperNdjsonLine(lines[i]);
        if (parsed && typeof parsed.available === 'boolean') {
          if (parsed.available) {
            resolve({
              available: true,
              device: parsed.device === 'cuda' ? 'cuda' : 'cpu',
              computeType: typeof parsed.computeType === 'string' ? parsed.computeType : undefined,
              model: typeof parsed.model === 'string' ? parsed.model : env.whisperModel,
              ctranslate2: typeof parsed.ctranslate2 === 'string' ? parsed.ctranslate2 : undefined,
              fasterWhisper: typeof parsed.fasterWhisper === 'string' ? parsed.fasterWhisper : undefined,
            });
            return;
          }
          resolve({
            available: false,
            reason: typeof parsed.error === 'string' ? parsed.error : `Check exited ${code}`,
          });
          return;
        }
      }
      resolve({
        available: false,
        reason: stderr.trim().slice(-200) || `Whisper check exited with code ${code}`,
      });
    });
  });

  cachedAvailability = { value: result, expiresAt: Date.now() + AVAILABILITY_CACHE_TTL_MS };
  return result;
}

/**
 * Uses FFmpeg to extract clean, speech-enhanced 16kHz mono WAV before feeding
 * audio to Whisper (85Hz high-pass rumble cut + FFT noise reduction + dynamic
 * loudness normalization so soft whispers come through cleanly).
 */
export async function preprocessAudioWithFFmpeg(
  inputPath: string,
  outputWavPath: string,
  signal?: AbortSignal
): Promise<boolean> {
  const ffmpegBin = env.ffmpegPath || 'ffmpeg';
  return new Promise<boolean>((resolve) => {
    if (signal?.aborted) return resolve(false);

    const args = [
      '-y',
      '-i', inputPath,
      '-vn',
      '-ac', '1',
      '-ar', '16000',
      '-af', 'highpass=f=85,afftdn=nf=-25,dynaudnorm=f=150:g=15:p=0.95',
      '-c:a', 'pcm_s16le',
      outputWavPath,
    ];

    const child = spawn(ffmpegBin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch {}
      resolve(false);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', () => {
      signal?.removeEventListener('abort', onAbort);
      resolve(false);
    });

    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      resolve(code === 0 && fs.existsSync(outputWavPath) && fs.statSync(outputWavPath).size > 44);
    });
  });
}

/**
 * Runs local GPU/CPU faster-whisper transcription with Silero VAD and
 * real-time NDJSON progress streaming.
 */
export async function transcribeWithWhisper(opts: {
  inputPath: string;
  wordTimestamps?: boolean;
  signal?: AbortSignal;
  onProgress?: (event: WhisperProgressEvent) => void;
}): Promise<WhisperTranscribeResult> {
  const pythonBin = resolveWhisperPython();
  const scriptPath = getWhisperScriptPath();
  if (!pythonBin || !fs.existsSync(scriptPath)) {
    throw new Error('Local Whisper GPU environment is not installed.');
  }

  // Preprocess audio with FFmpeg vocal enhancement when available
  const enhancedWavPath = `${opts.inputPath}_whisper16k.wav`;
  opts.onProgress?.({
    type: 'progress',
    step: 'preprocessing',
    progress: 3,
    message: 'กำลังกรองเสียงรบกวนและดันเสียงพูดให้ชัดด้วย FFmpeg (16kHz Vocal Enhance)...',
  });

  const preprocessed = await preprocessAudioWithFFmpeg(opts.inputPath, enhancedWavPath, opts.signal);
  const audioForWhisper = preprocessed ? enhancedWavPath : opts.inputPath;

  try {
    return await new Promise<WhisperTranscribeResult>((resolve, reject) => {
      if (opts.signal?.aborted) {
        return reject(new DOMException('Transcription aborted', 'AbortError'));
      }

      const args = [
        scriptPath,
        '--input', audioForWhisper,
        '--model', env.whisperModel,
        '--device', env.whisperDevice,
        '--word-timestamps', opts.wordTimestamps ? '1' : '0',
        '--vad', '1',
      ];

      const child = spawn(pythonBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdoutBuf = '';
      let stderrTail = '';
      let finalResult: WhisperTranscribeResult | null = null;
      let workerError: string | null = null;

      const onAbort = () => {
        try { child.kill('SIGKILL'); } catch {}
        reject(new DOMException('Transcription aborted', 'AbortError'));
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        stdoutBuf += chunk;
        let idx: number;
        while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, idx);
          stdoutBuf = stdoutBuf.slice(idx + 1);
          const ev = parseWhisperNdjsonLine(line);
          if (!ev) continue;

          if (ev.type === 'progress') {
            opts.onProgress?.({
              type: 'progress',
              step: String(ev.step || 'whisper_transcribe'),
              progress: typeof ev.progress === 'number' ? ev.progress : undefined,
              message: String(ev.message || 'Whisper กำลังถอดเสียง...'),
            });
          } else if (ev.type === 'result') {
            finalResult = {
              segments: Array.isArray(ev.segments) ? (ev.segments as WhisperRawSegment[]) : [],
              language: String(ev.language || ''),
              languageProbability: Number(ev.languageProbability || 0),
              duration: Number(ev.duration || 0),
              device: String(ev.device || 'cpu'),
              model: String(ev.model || env.whisperModel),
            };
          } else if (ev.type === 'error') {
            workerError = String(ev.message || 'Whisper worker failed.');
          }
        }
      });

      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-1500);
      });

      child.on('error', (err) => {
        opts.signal?.removeEventListener('abort', onAbort);
        reject(err);
      });

      child.on('close', (code) => {
        opts.signal?.removeEventListener('abort', onAbort);
        if (opts.signal?.aborted) return;

        // Flush any trailing line without newline
        if (stdoutBuf.trim()) {
          const ev = parseWhisperNdjsonLine(stdoutBuf);
          if (ev?.type === 'result') {
            finalResult = {
              segments: Array.isArray(ev.segments) ? (ev.segments as WhisperRawSegment[]) : [],
              language: String(ev.language || ''),
              languageProbability: Number(ev.languageProbability || 0),
              duration: Number(ev.duration || 0),
              device: String(ev.device || 'cpu'),
              model: String(ev.model || env.whisperModel),
            };
          } else if (ev?.type === 'error') {
            workerError = String(ev.message || 'Whisper worker failed.');
          }
        }

        if (code !== 0 || !finalResult) {
          reject(
            new Error(
              workerError || stderrTail.trim().slice(-300) || `Whisper exited with code ${code}.`
            )
          );
          return;
        }

        resolve(finalResult);
      });
    });
  } finally {
    if (preprocessed && fs.existsSync(enhancedWavPath)) {
      try { fs.unlinkSync(enhancedWavPath); } catch {}
    }
  }
}

/**
 * Builds the batch translation prompt for Whisper-transcribed segments,
 * carrying read-only context from the previous batch so character names,
 * pronouns, and conversational tone remain consistent across the whole video.
 */
export function buildHybridTranslationPrompt(opts: {
  batch: { id: string; originalText: string }[];
  previousContext: { originalText: string; translatedText: string }[];
  targetLanguage: string;
  sourceLanguage?: string;
}): string {
  const langConfig = LANG_MAP[opts.targetLanguage] || {
    name: opts.targetLanguage,
    local: opts.targetLanguage,
  };
  const srcNote = opts.sourceLanguage ? ` (detected source language: ${opts.sourceLanguage})` : '';
  const contextBlock =
    opts.previousContext.length > 0
      ? `\nPREVIOUS LINES FOR CONTEXT ONLY (DO NOT include these in your output array — keep names, pronouns, and tone consistent with them):\n${JSON.stringify(opts.previousContext, null, 2)}\n`
      : '';

  return `You are a World-Class Subtitle Translator${srcNote}.
Translate every item's 'originalText' into natural, fluent, 100% pure ${langConfig.name} (${langConfig.local}) for 'translatedText'.

CRITICAL RULES:
1. Keep every item's 'id' EXACTLY identical to the input. Return one output item per input item.
2. 'translatedText' MUST be 100% in ${langConfig.name} (${langConfig.local}). Never leave Japanese (Kanji/Kana), Chinese, Korean, or English words untranslated.
3. Transliterate character names, places, and titles phonetically into ${langConfig.name} script.
4. Translate emotional interjections, sighs, gasps, moans, and reactions into natural ${langConfig.name} dialogue.
5. Keep each cue concise and readable as a spoken subtitle matching the flow of adjacent lines.
${contextBlock}
Input Subtitles to Translate:
${JSON.stringify(opts.batch, null, 2)}`;
}

const HYBRID_TRANSLATE_SCHEMA = {
  type: Type.ARRAY,
  items: {
    type: Type.OBJECT,
    properties: {
      id: { type: Type.STRING },
      translatedText: { type: Type.STRING },
    },
    required: ['id', 'translatedText'],
  },
};

/**
 * Translates Whisper's accurate segments with Gemini in sequential context-aware
 * batches while preserving Whisper's exact millisecond start/end timestamps.
 */
export async function translateWhisperSegments(opts: {
  segments: WhisperRawSegment[];
  targetLanguage: string;
  sourceLanguage?: string;
  wordTiming?: boolean;
  signal?: AbortSignal;
  onProgress?: (event: WhisperProgressEvent) => void;
}): Promise<SubtitleItem[]> {
  if (opts.segments.length === 0) return [];

  // If the detected audio language already matches targetLanguage, skip unnecessary translation
  const sameLanguage =
    Boolean(opts.sourceLanguage) &&
    opts.sourceLanguage!.toLowerCase().startsWith(opts.targetLanguage.toLowerCase());

  const translatedById = new Map<string, string>();
  const totalBatches = Math.ceil(opts.segments.length / TRANSLATE_BATCH_SIZE);

  if (sameLanguage) {
    for (const seg of opts.segments) {
      translatedById.set(String(seg.id), seg.originalText);
    }
  } else {
    let previousContext: { originalText: string; translatedText: string }[] = [];

    for (let batchIdx = 0; batchIdx < totalBatches; batchIdx++) {
      if (opts.signal?.aborted) {
        throw new DOMException('Translation aborted', 'AbortError');
      }

      const start = batchIdx * TRANSLATE_BATCH_SIZE;
      const slice = opts.segments.slice(start, start + TRANSLATE_BATCH_SIZE);
      opts.onProgress?.({
        type: 'progress',
        step: 'translating',
        progress: Math.round(((batchIdx) / totalBatches) * 100),
        message: `กำลังแปลข้อความจาก Whisper ด้วย Gemini (ชุดที่ ${batchIdx + 1}/${totalBatches} · ${opts.segments.length} ประโยค)...`,
      });

      const prompt = buildHybridTranslationPrompt({
        batch: slice.map((s) => ({ id: String(s.id), originalText: s.originalText })),
        previousContext,
        targetLanguage: opts.targetLanguage,
        sourceLanguage: opts.sourceLanguage,
      });

      const raw = await requestJSON<{ id: string | number; translatedText: string }[]>({
        prompt,
        schema: HYBRID_TRANSLATE_SCHEMA,
        signal: opts.signal,
      });

      for (const item of raw || []) {
        const cleaned = sanitizeForeignNoise(
          String(item.translatedText || '').trim(),
          opts.targetLanguage
        );
        if (cleaned.length > 0) {
          translatedById.set(String(item.id), cleaned);
        }
      }

      // Carry the last 3 translated cues as context into the next batch
      previousContext = slice.slice(-3).map((s) => ({
        originalText: s.originalText,
        translatedText: translatedById.get(String(s.id)) || s.originalText,
      }));
    }
  }

  const assembled: SubtitleItem[] = opts.segments.map((seg) => {
    const translatedText = translatedById.get(String(seg.id)) || seg.originalText;
    const item: SubtitleItem = {
      id: String(seg.id),
      startTime: seg.startTime,
      endTime: seg.endTime,
      originalText: seg.originalText,
      translatedText,
      source: 'speech',
    };
    if (opts.wordTiming) {
      // Same-language cues can keep Whisper's exact word timings; translated cues
      // distribute translated words across Whisper's exact cue start/end bounds.
      item.words =
        sameLanguage && seg.words && seg.words.length > 0
          ? seg.words
          : distributeWordsByChars(translatedText, seg.startTime, seg.endTime);
    }
    return item;
  });

  return sanitizeAndFixOverlaps(assembled);
}
