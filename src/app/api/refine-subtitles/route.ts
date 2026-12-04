import { NextRequest, NextResponse } from 'next/server';
import { SubtitleItem } from '@/lib/types';
import { requestJSON, SUBTITLE_ARRAY_SCHEMA } from '@/lib/geminiClient';
import { triggerBackgroundTempCleanup } from '@/lib/tempCleaner';
import { readJsonBody, HttpError, createRateLimiter, getClientIp } from '@/lib/security';
import { sanitizeAndFixOverlaps } from '@/lib/srtFormatter';
import { sanitizeForeignNoise } from '@/lib/languageCheck';

export const maxDuration = 300; // Allow up to 5 minutes for large refinement batches

const BATCH_SIZE = 100;

const refineLimiter = createRateLimiter({ windowMs: 60_000, max: 5 });

const STYLE_PROMPTS: Record<string, string> = {
  anime: 'Refine the translated subtitles into emotional, expressive Anime/Manga style spoken dialogue (natural, lively, emotional tone).',
  business: 'Refine the translated subtitles into professional, polite, formal business language suitable for presentations and meetings.',
  vlog: 'Refine the translated subtitles into friendly, casual, conversational vlog-style spoken dialogue.',
  academic: 'Refine the translated subtitles into grammatically precise, formal academic written language.',
  shorts: 'Refine and condense the translated subtitles into ultra-concise, punchy, fast-reading short summaries readable in 1-2 seconds for short-form clips (TikTok/Reels/Shorts).',
};

const LANG_MAP: Record<string, { name: string; local: string }> = {
  th: { name: 'Thai', local: 'ภาษาไทย' },
  en: { name: 'English', local: 'English' },
  ja: { name: 'Japanese', local: '日本語' },
  zh: { name: 'Chinese', local: '中文' },
  ko: { name: 'Korean', local: '한국어' },
};

export async function POST(req: NextRequest) {
  triggerBackgroundTempCleanup();
  try {
    refineLimiter(getClientIp(req));

    const body = (await readJsonBody(req)) as {
      subtitles?: SubtitleItem[];
      style?: string;
      targetLanguage?: string;
    };
    const subtitles: SubtitleItem[] = body.subtitles || [];
    const style = (body.style as string) || 'anime';
    const targetLanguage = (body.targetLanguage as string) || 'th';
    const langConfig = LANG_MAP[targetLanguage] || { name: targetLanguage, local: targetLanguage };

    if (!subtitles || subtitles.length === 0) {
      return NextResponse.json(
        { success: false, error: 'No subtitles provided for refinement.' },
        { status: 400 }
      );
    }

    const promptInstruction = STYLE_PROMPTS[style] || STYLE_PROMPTS.anime;
    const refinedById = new Map<string, string>();
    const failedBatches: { from: number; to: number; error: string }[] = [];
    let succeededBatches = 0;
    let firstError: string | null = null;

    // Refine in batches so long subtitle lists never hit prompt/output limits.
    // A failed batch preserves original cues and metadata (words/source/timings)
    // instead of dropping cues or stripping karaoke word timings.
    for (let i = 0; i < subtitles.length; i += BATCH_SIZE) {
      const batch = subtitles.slice(i, i + BATCH_SIZE);

      const prompt = `You are a World-Class Professional Subtitle Proofreader & Editor.
Target Language: ${langConfig.name} (${langConfig.local}).
${promptInstruction}

CRITICAL RULES:
1. Preserve exact id, startTime, endTime, and originalText for every subtitle item verbatim.
2. Improve translatedText to perfectly match the requested style preset in ${langConfig.name} (${langConfig.local}).
3. Every character in translatedText MUST be in 100% pure ${langConfig.name} (${langConfig.local}). Never leave untranslated foreign words from other languages in translatedText.
4. Keep the output strictly in the requested JSON schema array format.

Input Subtitles to Refine:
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
            refinedById.set(String(item.id), cleanText);
          }
        }
        succeededBatches++;
      } catch (batchError: unknown) {
        const errMessage = batchError instanceof Error ? batchError.message : String(batchError);
        if (!firstError) firstError = errMessage;
        failedBatches.push({ from: i, to: Math.min(i + BATCH_SIZE, subtitles.length), error: errMessage });
        console.error(`Refinement batch ${i}-${Math.min(i + BATCH_SIZE, subtitles.length)} failed:`, batchError);
      }
    }

    if (succeededBatches === 0) {
      throw new HttpError(502, firstError || 'All refinement batches failed.');
    }

    const merged = subtitles.map((sub) =>
      refinedById.has(String(sub.id))
        ? { ...sub, translatedText: refinedById.get(String(sub.id))! }
        : sub
    );

    return NextResponse.json({
      success: true,
      subtitles: sanitizeAndFixOverlaps(merged),
      partial: failedBatches.length > 0,
      failedBatches,
    });
  } catch (error: unknown) {
    console.error('Error refining subtitles:', error);
    const errMessage = error instanceof Error ? error.message : String(error);
    const status = error instanceof HttpError ? error.status : 500;
    return NextResponse.json(
      {
        success: false,
        error: errMessage || 'An error occurred during subtitle refinement.',
      },
      { status }
    );
  }
}
