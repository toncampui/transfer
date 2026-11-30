declare global {
  interface Window {
    TRANSFER_API_URL?: string;
    API_BASE_URL?: string;
  }
}

export interface UploadResponse {
  shareUrl: string;
}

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
  fetchRequest: typeof fetch = fetch
): Promise<UploadResponse> {
  const files = Array.from(arxius);
  if (files.length === 0) throw new Error("Cal seleccionar almenys un arxiu.");

  const formData = new FormData();
  if (folderName) formData.append("folderName", folderName);
  for (const file of files) formData.append("files", file);

  const response = await fetchRequest(`${API_BASE_URL}/upload`, {
    method: "POST",
    body: formData
  });
  if (!response.ok) throw await createApiError(response);

  const result: unknown = await response.json().catch(() => ({}));
  if (isRecord(result) && result.ok === false) {
    throw new Error(typeof result.error === "string" ? result.error : "El servidor no ha confirmat l'enviament.");
  }
  if (isUploadResponse(result)) {
    return result;
  }
  if (isRecord(result) && result.ok === true) {
    return {
      shareUrl: `${API_BASE_URL}/upload`
    };
  }
  throw new Error("El servidor no ha confirmat l'enllaç de la carpeta.");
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