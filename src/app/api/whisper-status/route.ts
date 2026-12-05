import { NextResponse } from 'next/server';
import { checkWhisperAvailability } from '@/lib/whisperService';

export const dynamic = 'force-dynamic';

/** Reports whether local GPU/CPU faster-whisper ASR is available on this host. */
export async function GET() {
  try {
    const status = await checkWhisperAvailability();
    return NextResponse.json({
      success: true,
      ...status,
    });
  } catch (error: unknown) {
    const errMessage = error instanceof Error ? error.message : String(error);
    return NextResponse.json({
      success: true,
      available: false,
      reason: errMessage,
    });
  }
}
