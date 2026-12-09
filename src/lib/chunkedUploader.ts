export interface ChunkedUploaderOptions {
  file: Blob;
  fileName?: string;
  onProgress?: (uploadedBytes: number, totalBytes: number) => void;
  chunkSize?: number;
  signal?: AbortSignal;
}

export interface ChunkedUploadResult {
  uploadId: string;
}

/**
 * Safely parses JSON responses from upload endpoints. When a reverse proxy or
 * serverless host (e.g. Vercel's 4.5MB cap) returns plain-text "Request Entity
 * Too Large" (HTTP 413) or HTML 502/504, surfaces a readable error instead of
 * crashing with `Unexpected token 'R' ... is not valid JSON`.
 */
async function readUploadJson(res: Response, fallbackLabel: string): Promise<Record<string, unknown>> {
  if (typeof res.text === 'function') {
    const text = await res.text();
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      const status = typeof res.status === 'number' ? res.status : 0;
      if (status === 413 || /request entity too large/i.test(text)) {
        throw new Error(
          'ขนาดคำขอใหญ่เกินลิมิตของเซิร์ฟเวอร์ (HTTP 413 Request Entity Too Large) — หากใช้งานบน Vercel ให้รันบนเครื่อง (localhost:3001) สำหรับการฝังซับ Hardsub'
        );
      }
      throw new Error(text.trim().slice(0, 160) || `${fallbackLabel} (HTTP ${status || 'error'})`);
    }
  }
  return (await res.json()) as Record<string, unknown>;
}

export async function uploadFileInChunks({
  file,
  fileName = 'video.mp4',
  onProgress,
  chunkSize = 3 * 1024 * 1024, // 3MB chunks stay safely under 4.5MB proxy/serverless ceilings
  signal,
}: ChunkedUploaderOptions): Promise<ChunkedUploadResult> {
  const totalSize = file.size;

  // 1. INIT
  const initRes = await fetch('/api/upload?action=init', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileName, totalSize }),
    signal,
  });
  const initData = await readUploadJson(initRes, 'Failed to init upload');
  if (!initData.success) {
    throw new Error(String(initData.error || 'Failed to init upload'));
  }
  const uploadId = String(initData.uploadId);

  // 2. CHUNK
  let uploadedSize = 0;
  while (uploadedSize < totalSize) {
    if (signal?.aborted) {
      throw new DOMException('Upload aborted', 'AbortError');
    }
    const end = Math.min(uploadedSize + chunkSize, totalSize);
    const chunk = file.slice(uploadedSize, end);

    const chunkRes = await fetch(`/api/upload?action=chunk&uploadId=${uploadId}`, {
      method: 'POST',
      body: chunk,
      signal,
    });
    const chunkData = await readUploadJson(chunkRes, 'Failed to upload chunk');
    if (!chunkData.success) {
      throw new Error(String(chunkData.error || 'Failed to upload chunk'));
    }

    uploadedSize = end;
    if (onProgress) {
      onProgress(uploadedSize, totalSize);
    }
  }

  // 3. COMPLETE
  const compRes = await fetch(`/api/upload?action=complete&uploadId=${uploadId}`, {
    method: 'POST',
    signal,
  });
  const compData = await readUploadJson(compRes, 'Failed to complete upload');
  if (!compData.success) {
    throw new Error(String(compData.error || 'Failed to complete upload'));
  }

  return { uploadId };
}
