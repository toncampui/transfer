declare global {
  interface Window {
    TRANSFER_API_URL?: string;
    API_BASE_URL?: string;
  }
}

export interface UploadResponse {
  shareUrl: string;
  notificationSent?: boolean;
}

export interface UploadProgress {
  percentage: number;
  uploadedBytes: number;
  totalBytes: number;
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
  fetchRequest: typeof fetch = fetch,
  onProgress?: (progress: UploadProgress) => void
): Promise<UploadResponse> {
  const files = Array.from(arxius);
  if (files.length === 0) throw new Error("Cal seleccionar almenys un arxiu.");

  const formData = new FormData();
  if (folderName) formData.append("folderName", folderName);
  for (const file of files) formData.append("files", file);

  const url = `${API_BASE_URL}/upload`;
  const response = typeof XMLHttpRequest === "undefined"
    ? await fetchRequest(url, { method: "POST", body: formData })
    : await sendMultipartWithProgress(url, formData, onProgress);
  if (!response.ok) throw await createApiError(response);

  const result: unknown = await response.json().catch(() => ({}));
  if (isRecord(result) && result.ok === false) {
    throw new Error(typeof result.error === "string" ? result.error : "El servidor no ha confirmat l'enviament.");
  }
  if (!isUploadResponse(result)) {
    throw new Error("El servidor no ha confirmat l'enllaç de la carpeta.");
  }
  return result;
}

function sendMultipartWithProgress(
  url: string,
  formData: FormData,
  onProgress?: (progress: UploadProgress) => void
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("POST", url);
    request.responseType = "text";
    request.upload.addEventListener("progress", (event) => {
      if (!event.lengthComputable || event.total === 0) return;
      onProgress?.({
        percentage: Math.min(100, Math.floor((event.loaded / event.total) * 100)),
        uploadedBytes: event.loaded,
        totalBytes: event.total
      });
    });
    request.addEventListener("load", () => {
      if (request.status === 0) {
        reject(new TypeError("Network request failed."));
        return;
      }

      const body = [204, 205, 304].includes(request.status) ? null : request.responseText;
      const contentType = request.getResponseHeader("Content-Type");
      const responseOptions: ResponseInit = {
        status: request.status,
        statusText: request.statusText,
        ...(contentType ? { headers: { "Content-Type": contentType } } : {})
      };
      try {
        resolve(new Response(body, responseOptions));
      } catch (error) {
        reject(error);
      }
    });
    request.addEventListener("error", () => reject(new TypeError("Network request failed.")));
    request.addEventListener("abort", () => reject(new TypeError("Upload was aborted.")));
    request.send(formData);
  });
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
    (!("notificationSent" in value) || typeof value.notificationSent === "boolean") &&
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