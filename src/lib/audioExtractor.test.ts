import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  extractAudioSegment,
  normalizeSpeechPcm,
  findSilenceSplitTime,
  hasAudioEnergyInRange,
} from './audioExtractor';

function makeFakeBuffer(durationSecs: number) {
  const sampleRate = 16000;
  const length = Math.ceil(durationSecs * sampleRate);
  return {
    duration: durationSecs,
    sampleRate,
    length,
    getChannelData: () => new Float32Array(length),
  } as unknown as AudioBuffer;
}

/** One shared decode spy per constructor, like one real audio decoder. */
function makeFakeCtor(decodedDurationSecs = 300) {
  const decodeSpy = vi.fn(async () => makeFakeBuffer(decodedDurationSecs));
  const renderSpy = vi.fn(async () => makeFakeBuffer(1));
  class FakeOfflineAudioContext {
    decodeAudioData = decodeSpy;
    destination = {};
    createBufferSource() {
      return { buffer: null as AudioBuffer | null, connect: () => {}, start: () => {} };
    }
    async startRendering() {
      await renderSpy();
      return makeFakeBuffer(1);
    }
  }
  return { FakeOfflineAudioContext, decodeSpy, renderSpy };
}

describe('audioExtractor decoded-buffer cache', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('decodes the same File once across repeated gap-repair calls', async () => {
    const { FakeOfflineAudioContext, decodeSpy } = makeFakeCtor();
    vi.stubGlobal('OfflineAudioContext', FakeOfflineAudioContext);

    const file = new File(['dummy'], 'video.mp4', { type: 'video/mp4' });
    const blob1 = await extractAudioSegment(file, 10, 2);
    const blob2 = await extractAudioSegment(file, 20, 2);

    expect(decodeSpy).toHaveBeenCalledTimes(1); // second call must hit the cache
    expect(blob1).toBeInstanceOf(Blob);
    expect(blob2).toBeInstanceOf(Blob);
    expect(blob2.size).toBeGreaterThan(44); // WAV header plus rendered samples
  });

  it('decodes a different File separately (cache keyed per File)', async () => {
    const { FakeOfflineAudioContext, decodeSpy } = makeFakeCtor();
    vi.stubGlobal('OfflineAudioContext', FakeOfflineAudioContext);

    const fileA = new File(['a'], 'a.mp4', { type: 'video/mp4' });
    const fileB = new File(['b'], 'b.mp4', { type: 'video/mp4' });
    await extractAudioSegment(fileA, 0, 1);
    await extractAudioSegment(fileB, 0, 1);
    await extractAudioSegment(fileA, 1, 1); // cached — no third decode

    expect(decodeSpy).toHaveBeenCalledTimes(2);
  });

  it('does not cache buffers longer than the 2h cap', async () => {
    // 8000s > 7200s cap: every call must re-decode instead of pinning memory.
    const { FakeOfflineAudioContext, decodeSpy } = makeFakeCtor(8000);
    vi.stubGlobal('OfflineAudioContext', FakeOfflineAudioContext);

    const file = new File(['dummy'], 'huge.mp4', { type: 'video/mp4' });
    await extractAudioSegment(file, 0, 1);
    await extractAudioSegment(file, 10, 1);

    expect(decodeSpy).toHaveBeenCalledTimes(2);
  });
});

describe('Level 1 speech DSP, silence-aware VAD, and gap energy helpers', () => {
  it('normalizeSpeechPcm boosts quiet whisper audio without clipping and leaves silence untouched', () => {
    const quiet = new Float32Array(1600);
    for (let i = 0; i < quiet.length; i++) {
      quiet[i] = Math.sin(i * 0.1) * 0.02;
    }
    const boosted = normalizeSpeechPcm(quiet);
    let maxQuiet = 0;
    let maxBoosted = 0;
    for (let i = 0; i < quiet.length; i++) {
      maxQuiet = Math.max(maxQuiet, Math.abs(quiet[i]));
      maxBoosted = Math.max(maxBoosted, Math.abs(boosted[i]));
    }
    expect(maxBoosted).toBeGreaterThan(maxQuiet * 3);
    expect(maxBoosted).toBeLessThanOrEqual(0.95);

    const silence = new Float32Array(1600);
    const outSilence = normalizeSpeechPcm(silence);
    expect(outSilence.every((v) => v === 0)).toBe(true);
  });

  it('findSilenceSplitTime picks the quiet valley instead of cutting through speech', () => {
    const sampleRate = 1000;
    const totalSecs = 130;
    const pcm = new Float32Array(totalSecs * sampleRate);
    // Loud speech everywhere EXCEPT a 1.5s natural pause from 106.0s to 107.5s
    for (let i = 0; i < pcm.length; i++) {
      const t = i / sampleRate;
      const inPause = t >= 106.0 && t <= 107.5;
      pcm[i] = inPause ? 0.001 : Math.sin(i * 0.2) * 0.4;
    }

    const split = findSilenceSplitTime(pcm, sampleRate, 100, 15);
    expect(split).toBeGreaterThanOrEqual(106.0);
    expect(split).toBeLessThanOrEqual(107.5);
  });

  it('hasAudioEnergyInRange distinguishes dead silence from audible gaps', () => {
    const peaks = new Array(100).fill(0.01);
    peaks[50] = 0.35;
    peaks[51] = 0.42;

    expect(hasAudioEnergyInRange(peaks, 100, 10, 30)).toBe(false);
    expect(hasAudioEnergyInRange(peaks, 100, 48, 55)).toBe(true);
  });
});
