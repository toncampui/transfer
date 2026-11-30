declare global {
  interface Window {
    TRANSFER_API_URL?: string;
  }
}

export interface UploadResponse {
  shareUrl: string;
}

const configuredApiUrl = typeof window === "undefined" ? "" : window.TRANSFER_API_URL?.trim() ?? "";
export const UPLOAD_ENDPOINT = `${(configuredApiUrl || "https://api.transfer.tonicamacho.pro").replace(/\/+$/, "")}/upload`;

export async function pujarArxius(
  arxius: FileList | File[],
  folderName: string,
  fetchRequest: typeof fetch = fetch
): Promise<UploadResponse> {
  const formData = new FormData();
  formData.append("folderName", folderName);
  Array.from(arxius).forEach((arxiu) => {
    formData.append("files", arxiu);
  });

  const resposta = await fetchRequest(UPLOAD_ENDPOINT, {
    method: "POST",
    body: formData
  });

  if (!resposta.ok) {
    const error = new Error(`Error en la pujada: ${resposta.status}`);
    Object.assign(error, { status: resposta.status });
    throw error;
  }

  const resultat: unknown = await resposta.json();
  if (!isUploadResponse(resultat)) throw new Error("La resposta de l'API no conté un enllaç de carpeta vàlid.");
  return resultat;
}

function isUploadResponse(value: unknown): value is UploadResponse {
  return typeof value === "object" &&
    value !== null &&
    "shareUrl" in value &&
    typeof value.shareUrl === "string" &&
    isApiShareUrl(value.shareUrl);
}

function isApiShareUrl(value: string): boolean {
  try {
    const shareUrl = new URL(value);
    return shareUrl.protocol === "https:" || shareUrl.hostname === "localhost" || shareUrl.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}
