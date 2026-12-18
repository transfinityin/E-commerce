import { AppError } from '@transfinity/shared';

/**
 * Speech-to-text through any Whisper-compatible `/audio/transcriptions` endpoint.
 * Used by the Windows desktop companion (Electron has no built-in speech recognition).
 * The browser assistant uses the Web Speech API instead and does not need this.
 */
export function sttConfigured(): boolean {
  return Boolean(process.env.STT_BASE_URL);
}

export async function transcribeAudio(audio: Buffer, mimeType: string, language?: string): Promise<{ text: string }> {
  const base = process.env.STT_BASE_URL;
  if (!base) throw new AppError('stt_not_configured', 'Voice transcription is not configured on this server (set STT_BASE_URL). Type your question instead.', 501);
  const form = new FormData();
  const ext = mimeType.includes('wav') ? 'wav' : mimeType.includes('mp4') ? 'mp4' : mimeType.includes('ogg') ? 'ogg' : 'webm';
  form.append('file', new Blob([new Uint8Array(audio)], { type: mimeType }), `speech.${ext}`);
  form.append('model', process.env.STT_MODEL ?? 'whisper-1');
  if (language) form.append('language', language);
  const res = await fetch(`${base.replace(/\/$/, '')}/audio/transcriptions`, {
    method: 'POST',
    headers: process.env.STT_API_KEY ? { Authorization: `Bearer ${process.env.STT_API_KEY}` } : {},
    body: form,
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new AppError('stt_failed', `Transcription service answered HTTP ${res.status}`, 502);
  const data = (await res.json()) as { text?: string };
  return { text: (data.text ?? '').trim() };
}
