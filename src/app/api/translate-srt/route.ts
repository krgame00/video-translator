import { NextRequest, NextResponse } from 'next/server';
import { SubtitleItem } from '@/lib/types';
import { requestJSON, SUBTITLE_ARRAY_SCHEMA } from '@/lib/geminiClient';
import { triggerBackgroundTempCleanup } from '@/lib/tempCleaner';
import { readJsonBody, HttpError, createRateLimiter, getClientIp } from '@/lib/security';
import { sanitizeAndFixOverlaps } from '@/lib/srtFormatter';
import { sanitizeForeignNoise } from '@/lib/languageCheck';

export const maxDuration = 300; // Allow up to 5 minutes for large SRT batches

const BATCH_SIZE = 100;

const translateLimiter = createRateLimiter({ windowMs: 60_000, max: 5 });

export async function POST(req: NextRequest) {
  triggerBackgroundTempCleanup();

  try {
    translateLimiter(getClientIp(req));

    const body = (await readJsonBody(req)) as {
      subtitles?: SubtitleItem[];
      targetLanguage?: string;
    };
    const subtitles: SubtitleItem[] = body.subtitles || [];
    const targetLanguage = (body.targetLanguage as string) || 'th';

    if (!subtitles || subtitles.length === 0) {
      return NextResponse.json(
        { success: false, error: 'No subtitle items provided for SRT translation.' },
        { status: 400 }
      );
    }

    const langName = targetLanguage === 'th' ? 'Thai' : targetLanguage;
    const translatedById = new Map<string, string>();
    const failedBatches: { from: number; to: number; error: string }[] = [];
    let succeededBatches = 0;
    let firstError: string | null = null;

    // Translate in batches so long subtitle lists never hit prompt/output
    // limits. A failed batch preserves original cues and metadata (words/source/timings)
    // instead of dropping cues or stripping karaoke word timings.
    for (let i = 0; i < subtitles.length; i += BATCH_SIZE) {
      const batch = subtitles.slice(i, i + BATCH_SIZE);

      const prompt = `You are a World-Class Professional Subtitle Translator.
Your task is to translate the originalText of each subtitle item into natural, high-quality, pure ${langName}.

CRITICAL ZERO-LEAKAGE REQUIREMENTS:
1. Preserve exact id, startTime, and endTime for every subtitle item verbatim.
2. Store the original text in originalText and the newly translated text in translatedText.
3. 'translatedText' MUST be 100% in ${langName}. Never leave Japanese (Kanji/Kana), Chinese, Korean, or English words in 'translatedText'.
4. Transliterate all character names, places, and titles phonetically into ${langName} script.
5. Translate all sighs, screams, moans, laughter, and sound effects into natural ${langName} expressions.
6. Keep the output strictly in the requested JSON schema array format.

Input Subtitles to Translate:
${JSON.stringify(batch, null, 2)}`;

      try {
        const raw = await requestJSON<
          { id: string | number; startTime: string | number; endTime: string | number; originalText: string; translatedText: string }[]
        >({
          prompt,
          schema: SUBTITLE_ARRAY_SCHEMA,
          signal: req.signal,
        });

        for (const item of raw || []) {
          const cleanText = sanitizeForeignNoise(String(item.translatedText || '').trim(), targetLanguage);
          if (cleanText.length > 0) {
            translatedById.set(String(item.id), cleanText);
          }
        }
        succeededBatches++;
      } catch (batchError: unknown) {
        const errMessage = batchError instanceof Error ? batchError.message : String(batchError);
        if (!firstError) firstError = errMessage;
        failedBatches.push({ from: i, to: Math.min(i + BATCH_SIZE, subtitles.length), error: errMessage });
        console.error(`SRT translation batch ${i}-${Math.min(i + BATCH_SIZE, subtitles.length)} failed:`, batchError);
      }
    }

    if (succeededBatches === 0) {
      throw new HttpError(502, firstError || 'All translation batches failed.');
    }

    const merged = subtitles.map((sub) =>
      translatedById.has(String(sub.id))
        ? { ...sub, translatedText: translatedById.get(String(sub.id))! }
        : sub
    );

    return NextResponse.json({
      success: true,
      subtitles: sanitizeAndFixOverlaps(merged),
      partial: failedBatches.length > 0,
      failedBatches,
    });
  } catch (error: unknown) {
    console.error('Error translating SRT:', error);
    const status = error instanceof HttpError ? error.status : 500;
    return NextResponse.json(
      {
        success: false,
        error: (error instanceof Error ? error.message : String(error)) || 'An error occurred during SRT translation.',
      },
      { status }
    );
  }
}
