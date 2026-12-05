import { NextRequest, NextResponse } from 'next/server';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { env } from '@/lib/env';
import {
  assertContentLength,
  createRateLimiter,
  getClientIp,
  getTempRoot,
  HttpError,
  isSafeUploadId,
  readJsonBody,
  resolveTempPath,
} from '@/lib/security';
import { pumpToWriteStream } from '@/lib/streamPump';
import { triggerBackgroundTempCleanup } from '@/lib/tempCleaner';
import {
  checkWhisperAvailability,
  transcribeWithWhisper,
  translateWhisperSegments,
} from '@/lib/whisperService';

export const maxDuration = 300;

const hybridLimiter = createRateLimiter({ windowMs: 60_000, max: 5 });

export async function POST(req: NextRequest) {
  triggerBackgroundTempCleanup();

  try {
    hybridLimiter(getClientIp(req));

    const availability = await checkWhisperAvailability();
    if (!availability.available) {
      throw new HttpError(
        503,
        availability.reason || 'Local Whisper GPU service is not available on this server.'
      );
    }

    const contentType = req.headers.get('content-type') || '';
    let targetLanguage = 'th';
    let wordTiming = false;
    let tempInputPath = '';
    let cleanupPaths: string[] = [];

    if (contentType.includes('application/json')) {
      const body = (await readJsonBody(req)) as {
        uploadId?: string;
        targetLanguage?: string;
        wordTiming?: boolean;
      };
      const uploadId = body.uploadId;
      if (!isSafeUploadId(uploadId)) {
        throw new HttpError(400, 'Invalid or missing uploadId.');
      }

      const sessionPath = resolveTempPath(`${uploadId}_session.json`);
      const rawPath = resolveTempPath(`${uploadId}_raw.tmp`);
      if (!fs.existsSync(rawPath)) {
        throw new HttpError(404, 'Uploaded file not found or expired.');
      }

      // Move upload into a dedicated hybrid job path so it won't collide
      const jobPath = path.join(
        getTempRoot(),
        `video_sub_hybrid_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.media`
      );
      try {
        await fs.promises.rename(rawPath, jobPath);
      } catch {
        await fs.promises.copyFile(rawPath, jobPath);
        try { await fs.promises.unlink(rawPath); } catch {}
      }
      try { await fs.promises.unlink(sessionPath); } catch {}

      tempInputPath = jobPath;
      cleanupPaths = [jobPath];
      targetLanguage = body.targetLanguage || 'th';
      wordTiming = Boolean(body.wordTiming);
    } else {
      assertContentLength(req);

      let formData: FormData;
      try {
        formData = await req.formData();
      } catch {
        throw new HttpError(400, 'Expected multipart/form-data with "file" or JSON with "uploadId".');
      }

      const file = formData.get('file') as File | null;
      if (!file) {
        throw new HttpError(400, 'No media file provided.');
      }

      targetLanguage = (formData.get('targetLanguage') as string) || 'th';
      wordTiming = formData.get('wordTiming') === '1';

      const ext = path.extname(file.name) || '.media';
      tempInputPath = path.join(
        getTempRoot(),
        `video_sub_hybrid_${Date.now()}_${crypto.randomBytes(6).toString('hex')}${ext}`
      );
      cleanupPaths = [tempInputPath];

      const writeStream = fs.createWriteStream(tempInputPath);
      const reader = (file.stream() as unknown as ReadableStream<Uint8Array>).getReader();
      try {
        await pumpToWriteStream(reader, writeStream, env.maxUploadBytes);
      } catch (err) {
        writeStream.destroy();
        try { fs.unlinkSync(tempInputPath); } catch {}
        throw err;
      }
    }

    const encoder = new TextEncoder();
    const transform = new TransformStream<Uint8Array, Uint8Array>();
    const writer = transform.writable.getWriter();

    const emit = async (payload: Record<string, unknown>) => {
      try {
        await writer.write(encoder.encode(JSON.stringify(payload) + '\n'));
      } catch {}
    };

    (async () => {
      try {
        const transcription = await transcribeWithWhisper({
          inputPath: tempInputPath,
          wordTimestamps: wordTiming,
          signal: req.signal,
          onProgress: (ev) => {
            void emit({ ...ev });
          },
        });

        if (transcription.segments.length === 0) {
          await emit({
            type: 'complete',
            subtitles: [],
            detectedLanguage: transcription.language,
            device: transcription.device,
            model: transcription.model,
          });
          return;
        }

        const subtitles = await translateWhisperSegments({
          segments: transcription.segments,
          targetLanguage,
          sourceLanguage: transcription.language,
          wordTiming,
          signal: req.signal,
          onProgress: (ev) => {
            void emit({ ...ev });
          },
        });

        await emit({
          type: 'complete',
          subtitles,
          detectedLanguage: transcription.language,
          device: transcription.device,
          model: transcription.model,
        });
      } catch (err: unknown) {
        const errMessage = err instanceof Error ? err.message : String(err);
        await emit({
          type: 'error',
          message: errMessage || 'Hybrid Whisper transcription failed.',
        });
      } finally {
        for (const p of cleanupPaths) {
          if (fs.existsSync(p)) {
            try { fs.unlinkSync(p); } catch {}
          }
        }
        try { await writer.close(); } catch {}
      }
    })();

    return new Response(transform.readable, {
      headers: {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      },
    });
  } catch (error: unknown) {
    console.error('[Hybrid Whisper API] Error:', error);
    const errMessage = error instanceof Error ? error.message : String(error);
    const status = error instanceof HttpError ? error.status : 500;
    return NextResponse.json(
      { success: false, error: errMessage || 'Hybrid Whisper request failed.' },
      { status }
    );
  }
}
