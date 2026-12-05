import { describe, it, expect } from 'vitest';
import { buildHybridTranslationPrompt, parseWhisperNdjsonLine } from './whisperService';

describe('whisperService pure helpers', () => {
  it('parseWhisperNdjsonLine parses valid JSON lines and ignores logs/blanks', () => {
    expect(parseWhisperNdjsonLine('')).toBeNull();
    expect(parseWhisperNdjsonLine('   ')).toBeNull();
    expect(parseWhisperNdjsonLine('INFO: downloading model...')).toBeNull();
    expect(parseWhisperNdjsonLine('{not-json')).toBeNull();

    const parsed = parseWhisperNdjsonLine('{"type":"progress","progress":42,"message":"ok"}');
    expect(parsed).toEqual({ type: 'progress', progress: 42, message: 'ok' });
  });

  it('buildHybridTranslationPrompt embeds previous context and target language cleanly', () => {
    const prompt = buildHybridTranslationPrompt({
      batch: [{ id: '10', originalText: 'おはよう' }],
      previousContext: [{ originalText: 'ただいま', translatedText: 'กลับมาแล้ว' }],
      targetLanguage: 'th',
      sourceLanguage: 'ja',
    });

    expect(prompt).toContain('Thai (ภาษาไทย)');
    expect(prompt).toContain('detected source language: ja');
    expect(prompt).toContain('PREVIOUS LINES FOR CONTEXT ONLY');
    expect(prompt).toContain('กลับมาแล้ว');
    expect(prompt).toContain('"id": "10"');
    expect(prompt).toContain('おはよう');
  });
});
