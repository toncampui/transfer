declare global {
  interface Window {
    TRANSFER_API_URL?: string;
    API_BASE_URL?: string;
  }
}

export interface UploadResponse {
  shareUrl: string;
}

export interface UploadProgress {
  phase: "uploading" | "finalizing";
  percentage: number;
  uploadedBytes: number;
  totalBytes: number;
}

interface UploadSession {
  uploadId: string;
  chunkSize: number;
  shareUrl?: string;
  files: Array<{ id: string; chunkCount: number }>;
}

const MAX_CHUNK_ATTEMPTS = 3;

export class UploadError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "UploadError";
    this.status = status;
  }
}

function getApiBaseUrl(): string {
  const configured = typeof window === "undefined"
    ? undefined
    : [window.TRANSFER_API_URL, window.API_BASE_URL].find((value) => typeof value === "string" && value.trim())?.trim();
  return (configured || "https://api.transfer.tonicamacho.pro").replace(/\/+$/, "");
}

export const API_BASE_URL = getApiBaseUrl();

export async function pujarArxius(
  arxius: FileList | File[],
  folderName: string,
  fetchRequest: typeof fetch = fetch,
  onProgress?: (progress: UploadProgress) => void
): Promise<UploadResponse> {
  const files = Array.from(arxius);
  if (files.length === 0) throw new Error("Cal seleccionar almenys un arxiu.");

  const totalBytes = files.reduce((total, file) => total + file.size, 0);
  let uploadedBytes = 0;
  let completedChunks = 0;

  const reportProgress = (phase: UploadProgress["phase"], totalChunks: number): void => {
    const percentage = totalBytes > 0
      ? Math.floor((uploadedBytes / totalBytes) * 100)
      : Math.floor((completedChunks / totalChunks) * 100);
    onProgress?.({ phase, percentage, uploadedBytes, totalBytes });
  };

  const createResponse = await fetchRequest(`${API_BASE_URL}/api/transfers`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      folderName,
      files: files.map(({ name, size }) => ({ name, size }))
    })
  });
  if (!createResponse.ok) throw await createApiError(createResponse);

  const sessionValue: unknown = await createResponse.json();
  if (!isUploadSession(sessionValue) || sessionValue.files.length !== files.length) {
    throw new Error("El servidor no ha retornat una sessió de pujada vàlida.");
  }

  const session = sessionValue;
  const totalChunks = session.files.reduce((total, file) => total + file.chunkCount, 0);
  for (const [index, file] of files.entries()) {
    const uploadFile = session.files[index];
    if (!uploadFile) throw new Error("El servidor no ha retornat la informació d'un arxiu.");
    const expectedChunks = Math.max(1, Math.ceil(file.size / session.chunkSize));
    if (uploadFile.chunkCount !== expectedChunks) {
      throw new Error("El servidor ha retornat una mida de blocs no vàlida.");
    }

    for (let chunkIndex = 0; chunkIndex < uploadFile.chunkCount; chunkIndex += 1) {
      const start = chunkIndex * session.chunkSize;
      const end = Math.min(start + session.chunkSize, file.size);
      const chunk = file.slice(start, end);
      await uploadChunkWithRetry(
        `${API_BASE_URL}/api/transfers/${session.uploadId}/files/${uploadFile.id}/chunks/${chunkIndex}`,
        chunk,
        fetchRequest
      );

      uploadedBytes += chunk.size;
      completedChunks += 1;
      reportProgress("uploading", totalChunks);
    }
  }

  reportProgress("finalizing", totalChunks);
  const sessionShareUrl = session.shareUrl;
  let completeResponse: Response;
  try {
    completeResponse = await fetchRequest(`${API_BASE_URL}/api/transfers/${session.uploadId}/complete`, {
      method: "POST"
    });
  } catch (error) {
    if (error instanceof TypeError && sessionShareUrl &&
        await isSharePublished(sessionShareUrl, fetchRequest)) {
      return { shareUrl: sessionShareUrl };
    }
    throw error;
  }
  if (!completeResponse.ok) {
    const error = await createApiError(completeResponse);
    if (sessionShareUrl && await isSharePublished(sessionShareUrl, fetchRequest)) {
      return { shareUrl: sessionShareUrl };
    }
    throw error;
  }

  let result: unknown;
  try {
    result = await completeResponse.json();
  } catch (error) {
    if ((error instanceof SyntaxError || error instanceof TypeError) &&
        sessionShareUrl && await isSharePublished(sessionShareUrl, fetchRequest)) {
      return { shareUrl: sessionShareUrl };
    }
    throw error;
  }
  if (!isUploadResponse(result)) {
    if (sessionShareUrl && await isSharePublished(sessionShareUrl, fetchRequest)) {
      return { shareUrl: sessionShareUrl };
    }
    throw new Error("El servidor no ha confirmat l'enllaç de la carpeta.");
  }
  return result;
}

async function uploadChunkWithRetry(
  url: string,
  chunk: Blob,
  fetchRequest: typeof fetch
): Promise<void> {
  for (let attempt = 0; attempt < MAX_CHUNK_ATTEMPTS; attempt += 1) {
    let response: Response;
    try {
      response = await fetchRequest(url, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: chunk
      });
    } catch (error) {
      if (!(error instanceof TypeError) || attempt === MAX_CHUNK_ATTEMPTS - 1) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
      continue;
    }

    if (response.ok) return;
    const error = await createApiError(response);
    if (![500, 502, 503, 504].includes(response.status) || attempt === MAX_CHUNK_ATTEMPTS - 1) {
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
  }
}

async function isSharePublished(
  shareUrl: string | undefined,
  fetchRequest: typeof fetch
): Promise<boolean> {
  if (!shareUrl) return false;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetchRequest(shareUrl, { method: "HEAD", cache: "no-store" });
      if (response.ok) return true;
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
    }

    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

async function createApiError(response: Response): Promise<UploadError> {
  const responseText = await response.text();
  let message = `Error HTTP ${response.status}`;
  if (responseText) {
    try {
      const body: unknown = JSON.parse(responseText);
      if (isRecord(body) && typeof body.error === "string" && body.error.trim()) message = body.error;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return new UploadError(message, response.status);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUploadSession(value: unknown): value is UploadSession {
  return isRecord(value) &&
    typeof value.uploadId === "string" &&
    /^[a-f0-9]{32}$/.test(value.uploadId) &&
    typeof value.chunkSize === "number" &&
    Number.isSafeInteger(value.chunkSize) &&
    value.chunkSize > 0 &&
    (!("shareUrl" in value) ||
      typeof value.shareUrl === "string" && isApiShareUrl(value.shareUrl)) &&
    Array.isArray(value.files) &&
    value.files.every((file) =>
      isRecord(file) &&
      typeof file.id === "string" &&
      /^[a-f0-9]{32}$/.test(file.id) &&
      typeof file.chunkCount === "number" &&
      Number.isSafeInteger(file.chunkCount) &&
      file.chunkCount > 0
    );
}

function isUploadResponse(value: unknown): value is UploadResponse {
  return isRecord(value) &&
    typeof value.shareUrl === "string" &&
    isApiShareUrl(value.shareUrl);
}

function isApiShareUrl(value: string): boolean {
  try {
    const shareUrl = new URL(value);
    return shareUrl.protocol === "https:" ||
      (shareUrl.protocol === "http:" && ["localhost", "127.0.0.1"].includes(shareUrl.hostname));
  } catch {
    return false;
  }
}
