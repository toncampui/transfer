import { randomBytes } from "node:crypto";
import { appendFile, copyFile, link, mkdir, open, readFile, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import busboy from "busboy";
import compression from "compression";
import cors from "cors";
import express from "express";
import type { ErrorRequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";
import type { UploadNotification, UploadNotificationSender } from "./email.js";

type Language = "ca" | "es" | "en";

interface UploadFile {
  id: string;
  name: string;
  size: number;
  chunkCount: number;
  receivedChunks: number;
}

interface ShareFile {
  id: string;
  name: string;
  size: number;
  storageName?: string;
}

interface UploadClientMetadata {
  ipAddress: string;
  country: string;
  operatingSystem: string;
  browserLanguage: string;
}

interface UploadMetadata {
  uploadId: string;
  token: string;
  folderName: string;
  createdAt: number;
  updatedAt: number;
  files: UploadFile[];
  clientMetadata?: UploadClientMetadata;
}

interface ShareManifest {
  folderName: string;
  createdAt: number;
  files: ShareFile[];
  token?: string;
}

interface CreatedUploadArchive {
  directory: string;
  files: ShareFile[];
}

interface CreateAppOptions {
  storageDirectory?: string;
  publicBaseUrl?: string;
  shareBaseUrl?: string;
  sendUploadNotification?: UploadNotificationSender;
  corsOrigins?: string[];
  minimumFreeBytes?: number;
  maximumFileBytes?: number;
  chunkSizeBytes?: number;
  getAvailableBytes?: () => Promise<number>;
}

const DEFAULT_CHUNK_SIZE = 8 * 1024 * 1024;
const DEFAULT_MAX_FILE_SIZE = 2 * 1024 * 1024 * 1024;
const DEFAULT_MIN_FREE_BYTES = 1024 * 1024 * 1024;
const MAX_FILES_PER_TRANSFER = 100;
const MAX_FORM_FIELDS = 20;
const INCOMPLETE_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
const CLIENT_METADATA_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const CLIENT_METADATA_HEADING = "Metadades tècniques del client (retenció: 30 dies):";
const FILES_HEADING = "Fitxers:";

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function randomHex(bytes = 16): string {
  return randomBytes(bytes).toString("hex");
}

function isSafeIdentifier(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

function isShortShareToken(value: unknown): value is string {
  return isSafeIdentifier(value, /^[a-f0-9]{16}$/);
}

function isShareToken(value: unknown): value is string {
  return isShortShareToken(value) || isSafeIdentifier(value, /^[A-Za-z0-9_-]{43}$/);
}

function sanitizedFileName(name: string): string {
  const normalized = path.posix.basename(name.replaceAll("\\", "/"));
  const sanitized = normalized.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 255);
  return sanitized && sanitized !== "." && sanitized !== ".." ? sanitized : "file";
}

function sanitizedFolderName(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60);
}

function getOperatingSystem(userAgent: string): string {
  if (/iPhone|iPad|iPod/i.test(userAgent)) return "iOS";
  if (/Android/i.test(userAgent)) return "Android";
  if (/CrOS/i.test(userAgent)) return "ChromeOS";
  if (/Windows NT/i.test(userAgent)) return "Windows";
  if (/Macintosh|Mac OS X/i.test(userAgent)) return "macOS";
  if (/Linux/i.test(userAgent)) return "Linux";
  return "No disponible";
}

function getUploadClientMetadata(request: express.Request): UploadClientMetadata {
  const cloudflareClientIp = request.get("cf-connecting-ip")?.trim();
  const forwardedIp = request.ip || request.socket.remoteAddress || "";
  const countryHeader = request.get("cf-ipcountry")?.trim().toUpperCase();
  const country = countryHeader && /^[A-Z]{2}$/.test(countryHeader) && countryHeader !== "XX"
    ? countryHeader
    : "No disponible";
  const languageHeader = request.get("accept-language")?.split(",")[0]?.split(";")[0]?.trim();
  const browserLanguage = languageHeader && /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(languageHeader)
    ? languageHeader
    : "No disponible";
  return {
    ipAddress: cloudflareClientIp && isIP(cloudflareClientIp)
      ? cloudflareClientIp
      : isIP(forwardedIp) ? forwardedIp : "No disponible",
    country,
    operatingSystem: getOperatingSystem(request.get("user-agent") ?? ""),
    browserLanguage
  };
}

function sanitizedArchiveFolderName(name: string): string {
  const sanitized = name.normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 60);
  return sanitized || "transfer";
}

function archiveTimestamp(createdAt: number): string {
  const date = new Date(createdAt);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}_` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

function uniqueArchiveFileName(name: string, usedNames: Set<string>): string {
  const key = name.toLowerCase();
  if (!usedNames.has(key)) {
    usedNames.add(key);
    return name;
  }

  const extension = path.extname(name);
  const baseName = name.slice(0, name.length - extension.length);
  let suffix = 2;
  let candidate: string;
  do {
    candidate = `${baseName} (${suffix++})${extension}`;
  } while (usedNames.has(candidate.toLowerCase()));
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

async function createUploadArchive(
  storageDirectory: string,
  sourceFilesDirectory: string,
  folderName: string,
  createdAt: number,
  token: string,
  files: ShareFile[],
  clientMetadata: UploadClientMetadata,
  minimumFreeBytes: number,
  getAvailableBytes: () => Promise<number>
): Promise<CreatedUploadArchive> {
  const requiredBytes = files.reduce((total, file) => total + file.size, 0);
  if (await getAvailableBytes() - requiredBytes < minimumFreeBytes) {
    throw new HttpError(507, "Not enough free storage space to archive this upload.");
  }

  let archiveDirectory: string;
  for (let collisionOffset = 0; ; collisionOffset += 1) {
    const timestamp = createdAt + collisionOffset * 1000;
    archiveDirectory = path.join(
      storageDirectory,
      `${archiveTimestamp(timestamp)}_${sanitizedArchiveFolderName(folderName)}`
    );
    try {
      await mkdir(archiveDirectory);
      break;
    } catch (error) {
      if (!hasErrorCode(error, "EEXIST")) throw error;
    }
  }

  try {
    const usedNames = new Set<string>(["info.txt", "manifest.json"]);
    const archivedFiles = files.map((file): ShareFile & { storageName: string } => ({
      ...file,
      storageName: uniqueArchiveFileName(file.name, usedNames)
    }));
    const copyResults = await Promise.allSettled(archivedFiles.map(async (file) => {
      const sourcePath = path.join(sourceFilesDirectory, `${file.id}.part`);
      const targetPath = path.join(archiveDirectory, file.storageName);
      try {
        await link(sourcePath, targetPath);
      } catch (error) {
        if (hasErrorCode(error, "EXDEV")) {
          await copyFile(sourcePath, targetPath);
        } else {
          throw error;
        }
      }
    }));
    const failedCopy = copyResults.find((result) => result.status === "rejected");
    if (failedCopy?.status === "rejected") throw failedCopy.reason;

    const fileLines = archivedFiles.map((file) =>
      `- ${file.name} (${file.size} bytes)${file.storageName === file.name ? "" : ` [desat com ${file.storageName}]`}`
    );
    const info = [
      `Carpeta: ${folderName}`,
      `Token: ${token}`,
      `Data: ${new Date(createdAt).toISOString()}`,
      "",
      CLIENT_METADATA_HEADING,
      `Adreça IP real del client: ${clientMetadata.ipAddress}`,
      `País / ubicació aproximada (sense GPS): ${clientMetadata.country}`,
      `Sistema operatiu: ${clientMetadata.operatingSystem}`,
      `Idioma del navegador: ${clientMetadata.browserLanguage}`,
      "",
      FILES_HEADING,
      ...fileLines
    ].join("\n");
    await writeFile(path.join(archiveDirectory, "info.txt"), `${info}\n`, { mode: 0o600 });
    return { directory: archiveDirectory, files: archivedFiles };
  } catch (error) {
    await rm(archiveDirectory, { recursive: true, force: true });
    throw error;
  }
}

function escapeHtml(value: string): string {
  const entities: Record<string, string> = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  };
  return value.replace(/[&<>"']/g, (character) => entities[character] ?? character);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function createUploadNotification(
  folderName: string,
  files: ShareFile[],
  shareUrl: string
): UploadNotification {
  return {
    folderName,
    shareUrl,
    totalSize: formatBytes(files.reduce((total, file) => total + file.size, 0)),
    files: files.map((file) => ({ name: file.name, size: formatBytes(file.size) }))
  };
}

async function attemptUploadNotification(
  sender: UploadNotificationSender | undefined,
  notification: UploadNotification
): Promise<boolean> {
  if (!sender) return false;
  try {
    await sender(notification);
    return true;
  } catch (error) {
    console.error("Upload notification email failed.", error);
    return false;
  }
}

const PREVIEW_MEDIA_TYPES: Record<string, { kind: "image" | "video"; contentType: string }> = {
  ".avif": { kind: "image", contentType: "image/avif" },
  ".gif": { kind: "image", contentType: "image/gif" },
  ".jpeg": { kind: "image", contentType: "image/jpeg" },
  ".jpg": { kind: "image", contentType: "image/jpeg" },
  ".png": { kind: "image", contentType: "image/png" },
  ".webp": { kind: "image", contentType: "image/webp" },
  ".mp4": { kind: "video", contentType: "video/mp4" },
  ".webm": { kind: "video", contentType: "video/webm" }
};

function getPreviewMediaType(fileName: string): { kind: "image" | "video"; contentType: string } | undefined {
  return PREVIEW_MEDIA_TYPES[path.extname(fileName).toLowerCase()];
}

function createSharePage(manifest: ShareManifest, token: string, language: Language): string {
  const labels = {
    ca: {
      title: "Carpeta compartida",
      private: "Transferència privada",
      languageLabel: "Idioma",
      eyebrow: "LLIURAMENT DE FITXERS",
      photos: "FOTOGRAFIES",
      videos: "VÍDEOS",
      other: "ALTRES FITXERS",
      file: "arxiu",
      files: "arxius",
      download: "Descarregar",
      delivered: "LLIURAMENT COMPLET",
      readyOne: "fitxer preparat per descarregar",
      readyMany: "fitxers preparats per descarregar",
      notice: "Qualsevol persona amb aquest enllaç pot accedir als fitxers."
    },
    es: {
      title: "Carpeta compartida",
      private: "Transferencia privada",
      languageLabel: "Idioma",
      eyebrow: "ENTREGA DE ARCHIVOS",
      photos: "FOTOGRAFÍAS",
      videos: "VÍDEOS",
      other: "OTROS ARCHIVOS",
      file: "archivo",
      files: "archivos",
      download: "Descargar",
      delivered: "ENTREGA COMPLETADA",
      readyOne: "archivo listo para descargar",
      readyMany: "archivos listos para descargar",
      notice: "Cualquier persona con este enlace puede acceder a los archivos."
    },
    en: {
      title: "Shared folder",
      private: "Private transfer",
      languageLabel: "Language",
      eyebrow: "FILE DELIVERY",
      photos: "PHOTOS",
      videos: "VIDEOS",
      other: "OTHER FILES",
      file: "file",
      files: "files",
      download: "Download",
      delivered: "DELIVERY COMPLETE",
      readyOne: "file ready to download",
      readyMany: "files ready to download",
      notice: "Anyone with this link can access these files."
    }
  }[language];
  const images = manifest.files.filter((file) => getPreviewMediaType(file.name)?.kind === "image");
  const videos = manifest.files.filter((file) => getPreviewMediaType(file.name)?.kind === "video");
  const mediaIds = new Set([...images, ...videos].map((file) => file.id));
  const otherFiles = manifest.files.filter((file) => !mediaIds.has(file.id));
  const totalSize = manifest.files.reduce((total, file) => total + file.size, 0);
  const locale = { ca: "ca-ES", es: "es-ES", en: "en-GB" }[language];
  const formattedDate = new Date(manifest.createdAt).toLocaleDateString(locale, {
    day: "2-digit",
    month: "long",
    year: "numeric"
  });
  const fileCount = `${manifest.files.length} ${manifest.files.length === 1 ? labels.file : labels.files}`;
  const fileUrl = (file: ShareFile, preview = false) => {
    const url = isShortShareToken(token)
      ? `/${token}/arxiu/${file.id}`
      : `/api/transfers/${token}/files/${file.id}`;
    return preview ? `${url}/preview` : url;
  };
  const mediaCards = (files: ShareFile[]) => files.map((file) => {
    const media = getPreviewMediaType(file.name);
    const previewUrl = fileUrl(file, true);
    const extension = path.extname(file.name).slice(1).toUpperCase() || "FILE";
    const preview = media?.kind === "image"
      ? `<img class="preview-image" src="${previewUrl}" alt="${escapeHtml(file.name)}" loading="lazy" decoding="async">`
      : media?.kind === "video"
        ? `<video class="preview-video" src="${previewUrl}" controls preload="metadata" playsinline aria-label="${escapeHtml(file.name)}"></video>`
        : `<div class="file-placeholder" aria-hidden="true"><span>${escapeHtml(extension)}</span></div>`;

    return `
      <article class="file-card">
        <div class="preview">${preview}<span class="file-badge">${escapeHtml(extension)}</span></div>
        <div class="file-details">
          <div class="file-copy">
            <h3 title="${escapeHtml(file.name)}">${escapeHtml(file.name)}</h3>
            <p>${formatBytes(file.size)}</p>
          </div>
          <a class="download-button" href="${fileUrl(file)}" download aria-label="${labels.download} ${escapeHtml(file.name)}">
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3v12m0 0 4-4m-4 4-4-4M5 17v3h14v-3" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
            <span>${labels.download}</span>
          </a>
        </div>
      </article>`;
  }).join("");
  const section = (title: string, files: ShareFile[], className = "") => files.length
    ? `<section class="file-section ${className}">
        <h2 class="section-title"><span aria-hidden="true">[</span> ${title} <span class="section-count">— ${files.length}</span> <span aria-hidden="true">]</span></h2>
        <div class="file-grid">${mediaCards(files)}</div>
      </section>`
    : "";

  return `<!doctype html>
<html lang="${language}">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="dark">
    <meta name="robots" content="noindex, nofollow">
    <meta name="description" content="${escapeHtml(labels.readyMany)}">
    <title>${escapeHtml(manifest.folderName)} · ${labels.title}</title>
    <style>
      * { box-sizing: border-box; }
      :root { color-scheme: dark; font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #fff; background: #050506; font-synthesis: none; text-rendering: optimizeLegibility; -webkit-font-smoothing: antialiased; }
      body { position: relative; min-height: 100vh; margin: 0; overflow-x: hidden; background: #050506; }
      body::before, body::after { position: fixed; z-index: 0; width: 70vw; height: 70vw; border-radius: 50%; background: #863ecc; content: ""; filter: blur(130px); opacity: .07; pointer-events: none; }
      body::before { top: 8%; right: -40vw; }
      body::after { bottom: -45vw; left: -40vw; opacity: .09; }
      a { color: inherit; }
      .site-header, main, footer { position: relative; z-index: 1; width: min(1120px, calc(100% - 48px)); margin-inline: auto; }
      .site-header { display: flex; align-items: center; justify-content: space-between; min-height: 92px; border-bottom: 1px solid rgba(255,255,255,.08); }
      .brand { color: #fff; font-size: 19px; font-weight: 850; letter-spacing: -1px; text-decoration: none; }
      .brand span { color: #a35ee2; }
      .header-actions { display: flex; align-items: center; gap: 24px; }
      .language-switch { display: flex; align-items: center; gap: 5px; }
      .language-button { padding: 4px 3px; border: 0; border-bottom: 1px solid transparent; background: transparent; color: #aaa6b0; font-family: inherit; font-size: 11px; font-weight: 750; letter-spacing: .5px; text-decoration: none; transition: color 150ms ease, border-color 150ms ease; }
      .language-button:hover, .language-button[aria-current="page"] { border-bottom-color: #863ecc; color: #b278e4; }
      .language-button:focus-visible { outline: 2px solid #c99af1; outline-offset: 3px; }
      .private-label { display: inline-flex; align-items: center; gap: 9px; color: #aaa6b0; font-size: 11px; font-weight: 650; letter-spacing: .12em; text-transform: uppercase; }
      .private-label svg { width: 15px; color: #a35ee2; }
      main { padding: clamp(54px, 9vh, 105px) 0 76px; }
      .intro { padding-bottom: 34px; border-bottom: 1px solid rgba(255,255,255,.12); }
      .eyebrow, .section-title, .delivery-label { color: #b278e4; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10px; font-weight: 700; letter-spacing: .24em; text-transform: uppercase; }
      .eyebrow { margin: 0 0 17px; }
      h1 { max-width: 100%; margin: 0 0 25px; overflow-wrap: anywhere; font-size: clamp(34px, 6vw, 62px); font-weight: 850; letter-spacing: -.055em; line-height: 1.05; }
      .metadata { display: flex; flex-wrap: wrap; gap: 14px 32px; color: #d3d0d6; font-size: 13px; }
      .metadata-item { display: flex; align-items: center; gap: 9px; }
      .metadata-item svg { width: 15px; height: 15px; color: #a35ee2; }
      .metadata-label { color: #77727f; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 9px; font-weight: 700; letter-spacing: .14em; text-transform: uppercase; }
      .file-section { margin-top: 42px; }
      .section-title { display: flex; align-items: center; gap: 8px; margin: 0 0 19px; }
      .section-count { color: #77727f; }
      .file-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 17px; }
      .file-card { min-width: 0; overflow: hidden; border: 1px solid rgba(255,255,255,.1); border-radius: 15px; background: rgba(255,255,255,.025); content-visibility: auto; contain-intrinsic-size: 280px; transition: border-color .2s ease, transform .2s ease, box-shadow .2s ease; }
      .file-card:hover { transform: translateY(-3px); border-color: rgba(134,62,204,.48); box-shadow: 0 14px 38px rgba(134,62,204,.08); }
      .preview { position: relative; display: grid; aspect-ratio: 16 / 10; overflow: hidden; place-items: center; background: #111014; }
      .preview-image, .preview-video { width: 100%; height: 100%; object-fit: cover; }
      .preview-video { background: #080709; object-fit: contain; }
      .file-placeholder { display: grid; width: 76px; height: 88px; place-items: center; border: 1px solid rgba(178,120,228,.32); border-radius: 12px; background: rgba(134,62,204,.12); color: #c9a0ee; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; font-weight: 700; letter-spacing: .1em; }
      .file-badge { position: absolute; top: 12px; left: 12px; padding: 6px 9px; border: 1px solid rgba(255,255,255,.12); border-radius: 99px; background: rgba(0,0,0,.68); color: #ddd8e2; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 9px; letter-spacing: .1em; }
      .file-details { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px; }
      .file-copy { min-width: 0; }
      .file-copy h3 { margin: 0; overflow: hidden; color: #f6f3f8; font-size: 13px; font-weight: 700; text-overflow: ellipsis; white-space: nowrap; }
      .file-copy p { margin: 5px 0 0; color: #77727f; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10px; }
      .download-button { display: inline-flex; flex: 0 0 auto; align-items: center; justify-content: center; gap: 7px; min-height: 37px; padding: 0 12px; border-radius: 99px; background: #863ecc; color: #fff; font-size: 9px; font-weight: 800; letter-spacing: .1em; text-decoration: none; text-transform: uppercase; transition: background .2s ease, color .2s ease; }
      .download-button:hover { background: #fff; color: #151019; }
      .download-button:focus-visible { outline: 2px solid #c99af1; outline-offset: 3px; }
      .download-button svg { width: 13px; height: 13px; }
      footer { padding: 29px 0 46px; border-top: 1px solid rgba(255,255,255,.1); text-align: center; }
      .delivery-label { margin: 0 0 12px; }
      .delivery-ready { margin: 0; color: #d3d0d6; font-size: 16px; font-weight: 350; }
      .delivery-notice { margin: 16px 0 0; color: #77727f; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 9px; letter-spacing: .12em; line-height: 1.7; text-transform: uppercase; }
      @media (max-width: 760px) { .file-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
      @media (max-width: 520px) { .site-header, main, footer { width: min(100% - 32px, 1120px); } .site-header { min-height: 72px; } .brand { font-size: 16px; } .header-actions { gap: 10px; } .language-switch { gap: 2px; } .language-button { padding: 4px 2px; font-size: 10px; } .private-label { display: none; } main { padding-top: 54px; } .metadata { gap: 12px 18px; } .metadata-item { gap: 6px; } .metadata-label { font-size: 8px; } .file-grid { grid-template-columns: 1fr; gap: 12px; } .preview { aspect-ratio: 16 / 9; } }
      @media (prefers-reduced-motion: reduce) { *, *::before, *::after { scroll-behavior: auto !important; transition-duration: .01ms !important; } }
    </style>
  </head>
  <body>
    <header class="site-header">
      <a class="brand" href="https://tonicamacho.pro/" aria-label="TONICAMACHO.PRO">TONICAMACHO<span>.PRO</span></a>
      <div class="header-actions">
        <nav class="language-switch" aria-label="${escapeHtml(labels.languageLabel)}">
          <a class="language-button" href="?lang=ca" aria-label="Català" ${language === "ca" ? 'aria-current="page"' : ""}>CA</a>
          <a class="language-button" href="?lang=es" aria-label="Español" ${language === "es" ? 'aria-current="page"' : ""}>ES</a>
          <a class="language-button" href="?lang=en" aria-label="English" ${language === "en" ? 'aria-current="page"' : ""}>EN</a>
        </nav>
        <span class="private-label">
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="5" y="10" width="14" height="11" rx="2" stroke="currentColor" stroke-width="1.7"/><path d="M8 10V7a4 4 0 1 1 8 0v3" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>
          ${labels.private}
        </span>
      </div>
    </header>
    <main>
      <section class="intro" aria-labelledby="folder-title">
        <p class="eyebrow">[ ${labels.eyebrow} ]</p>
        <h1 id="folder-title">${escapeHtml(manifest.folderName)}</h1>
        <div class="metadata">
          <div class="metadata-item"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="3.5" y="5" width="17" height="16" rx="2" stroke="currentColor" stroke-width="1.7"/><path d="M7.5 3v4m9-4v4M3.5 10h17" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg><span class="metadata-label">${formattedDate}</span></div>
          <div class="metadata-item"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 7.5A2.5 2.5 0 0 1 6.5 5H10l2 2h5.5A2.5 2.5 0 0 1 20 9.5v8a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 17.5v-10Z" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg><span class="metadata-label">${fileCount}</span></div>
          <div class="metadata-item"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3v18m-6-6 6 6 6-6M6 7l6-4 6 4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg><span class="metadata-label">${formatBytes(totalSize)}</span></div>
        </div>
      </section>
      ${section(labels.photos, images)}
      ${section(labels.videos, videos)}
      ${section(labels.other, otherFiles, "other-files")}
    </main>
    <footer>
      <p class="delivery-label">[ ${labels.delivered} ]</p>
      <p class="delivery-ready">${manifest.files.length} ${manifest.files.length === 1 ? labels.readyOne : labels.readyMany}</p>
      <p class="delivery-notice">${labels.notice}</p>
    </footer>
  </body>
</html>`;
}

async function availableBytes(directory: string): Promise<number> {
  const disk = await statfs(directory, { bigint: true });
  return Number(disk.bavail * disk.bsize);
}

async function writeJsonAtomically(filePath: string, value: unknown): Promise<void> {
  const temporaryPath = `${filePath}.${randomHex(6)}.tmp`;
  await writeFile(temporaryPath, JSON.stringify(value), { mode: 0o600 });
  await rename(temporaryPath, filePath);
}

async function writeTextAtomically(filePath: string, value: string): Promise<void> {
  const temporaryPath = `${filePath}.${randomHex(6)}.tmp`;
  await writeFile(temporaryPath, value, { mode: 0o600 });
  await rename(temporaryPath, filePath);
}

function parseInteger(value: string | number | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUploadFile(value: unknown): value is UploadFile {
  return isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    typeof value.size === "number" &&
    Number.isSafeInteger(value.size) &&
    value.size >= 0 &&
    typeof value.chunkCount === "number" &&
    Number.isSafeInteger(value.chunkCount) &&
    value.chunkCount >= 1 &&
    typeof value.receivedChunks === "number" &&
    Number.isSafeInteger(value.receivedChunks) &&
    value.receivedChunks >= 0 &&
    value.receivedChunks <= value.chunkCount;
}

function isUploadClientMetadata(value: unknown): value is UploadClientMetadata {
  return isRecord(value) &&
    typeof value.ipAddress === "string" &&
    typeof value.country === "string" &&
    typeof value.operatingSystem === "string" &&
    typeof value.browserLanguage === "string";
}

function isUploadMetadata(value: unknown): value is UploadMetadata {
  return isRecord(value) &&
    typeof value.uploadId === "string" &&
    /^[a-f0-9]{32}$/.test(value.uploadId) &&
    isShareToken(value.token) &&
    typeof value.folderName === "string" &&
    typeof value.createdAt === "number" &&
    Number.isFinite(value.createdAt) &&
    typeof value.updatedAt === "number" &&
    Number.isFinite(value.updatedAt) &&
    Array.isArray(value.files) &&
    value.files.every(isUploadFile) &&
    (!("clientMetadata" in value) || isUploadClientMetadata(value.clientMetadata));
}

function isShareFile(value: unknown): value is ShareFile {
  return isRecord(value) &&
    typeof value.id === "string" &&
    /^[a-f0-9]{32}$/.test(value.id) &&
    typeof value.name === "string" &&
    typeof value.size === "number" &&
    Number.isSafeInteger(value.size) &&
    value.size >= 0 &&
    (!("storageName" in value) ||
      typeof value.storageName === "string" && sanitizedFileName(value.storageName) === value.storageName);
}

function isShareManifest(value: unknown): value is ShareManifest {
  return isRecord(value) &&
    typeof value.folderName === "string" &&
    typeof value.createdAt === "number" &&
    Number.isFinite(value.createdAt) &&
    Array.isArray(value.files) &&
    value.files.every(isShareFile) &&
    (!("token" in value) || isShareToken(value.token));
}

function parseUploadMetadata(serialized: string): UploadMetadata {
  const metadata: unknown = JSON.parse(serialized);
  if (!isUploadMetadata(metadata)) throw new Error("Stored upload metadata is invalid.");
  return metadata;
}

function parseShareManifest(serialized: string): ShareManifest {
  const manifest: unknown = JSON.parse(serialized);
  if (!isShareManifest(manifest)) throw new Error("Stored share manifest is invalid.");
  return manifest;
}

async function resolveShareManifest(
  storageDirectory: string,
  legacySharesDirectory: string,
  token: unknown
): Promise<{ shareDirectory: string; manifest: ShareManifest }> {
  if (!isShareToken(token)) throw new HttpError(404, "Folder not found.");

  for (const baseDirectory of [storageDirectory, legacySharesDirectory]) {
    const shareDirectory = path.join(baseDirectory, token);
    try {
      const manifest = parseShareManifest(await readFile(path.join(shareDirectory, "manifest.json"), "utf8"));
      return { shareDirectory, manifest };
    } catch (error) {
      if (!hasErrorCode(error, "ENOENT")) throw error;
    }
  }

  let entries;
  try {
    entries = await readdir(storageDirectory, { withFileTypes: true });
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) throw new HttpError(404, "Folder not found.");
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === "shares" || entry.name.startsWith(".")) continue;
    const shareDirectory = path.join(storageDirectory, entry.name);
    let info: string;
    try {
      info = await readFile(path.join(shareDirectory, "info.txt"), "utf8");
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) continue;
      throw error;
    }
    if (!info.split(/\r?\n/).some((line) => line === `Token: ${token}`)) continue;

    try {
      const manifest = parseShareManifest(await readFile(path.join(shareDirectory, "manifest.json"), "utf8"));
      if (manifest.token && manifest.token !== token) {
        throw new Error("Stored share token does not match the archive metadata.");
      }
      return { shareDirectory, manifest };
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) throw new HttpError(404, "Folder not found.");
      throw error;
    }
  }
  throw new HttpError(404, "Folder not found.");
}

async function resolveShareFile(
  storageDirectory: string,
  legacySharesDirectory: string,
  token: unknown,
  fileId: unknown
): Promise<{ shareDirectory: string; file: ShareFile }> {
  if (!isShareToken(token) || !isSafeIdentifier(fileId, /^[a-f0-9]{32}$/)) {
    throw new HttpError(404, "File not found.");
  }

  const { shareDirectory, manifest } = await resolveShareManifest(storageDirectory, legacySharesDirectory, token);
  const file = manifest.files.find((entry) => entry.id === fileId);
  if (!file) throw new HttpError(404, "File not found.");
  return { shareDirectory, file };
}

function getShareFilePath(shareDirectory: string, file: ShareFile): string {
  return file.storageName
    ? path.join(shareDirectory, file.storageName)
    : path.join(shareDirectory, "files", `${file.id}.part`);
}

function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function getErrorStatus(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined;
  return typeof error.status === "number" ? error.status : undefined;
}

function isLanguage(value: string | undefined): value is Language {
  return value === "ca" || value === "es" || value === "en";
}

export async function cleanIncompleteUploads(storageDirectory: string, now = Date.now()): Promise<void> {
  const incomingDirectory = path.join(storageDirectory, ".incoming");
  await mkdir(incomingDirectory, { recursive: true });
  const entries = await readdir(incomingDirectory, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-f0-9]{32}$/.test(entry.name)) continue;
    const uploadDirectory = path.join(incomingDirectory, entry.name);
    let metadata: unknown;
    try {
      metadata = JSON.parse(await readFile(path.join(uploadDirectory, "upload.json"), "utf8"));
    } catch (error) {
      if (hasErrorCode(error, "ENOENT") || error instanceof SyntaxError) {
        await rm(uploadDirectory, { recursive: true, force: true });
      } else {
        throw error;
      }
      continue;
    }

    const updatedAt = isRecord(metadata) ? metadata.updatedAt : undefined;
    if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt) || now - updatedAt > INCOMPLETE_UPLOAD_TTL_MS) {
      await rm(uploadDirectory, { recursive: true, force: true });
    }
  }
}

export async function cleanArchiveMetadata(storageDirectory: string, now = Date.now()): Promise<void> {
  const entries = await readdir(storageDirectory, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === "shares" || entry.name.startsWith(".")) continue;
    const infoPath = path.join(storageDirectory, entry.name, "info.txt");
    let info: string;
    try {
      info = await readFile(infoPath, "utf8");
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) continue;
      throw error;
    }

    let updatedInfo = info;
    const legacySenderStart = updatedInfo.indexOf("\nEnviador:\n");
    const filesHeading = updatedInfo.indexOf(`\n${FILES_HEADING}\n`, legacySenderStart);
    if (legacySenderStart !== -1 && filesHeading > legacySenderStart) {
      updatedInfo = `${updatedInfo.slice(0, legacySenderStart)}\nDades identificatives de l'enviador: no recollides.${updatedInfo.slice(filesHeading)}`;
    }

    const metadataHeading = `\n${CLIENT_METADATA_HEADING}\n`;
    const metadataStart = updatedInfo.indexOf(metadataHeading);
    if (metadataStart !== -1) {
      const metadataFilesHeading = updatedInfo.indexOf(`\n${FILES_HEADING}\n`, metadataStart);
      const createdAtValue = /^Data: ([^\r\n]+)$/m.exec(updatedInfo)?.[1];
      const createdAt = createdAtValue ? Date.parse(createdAtValue) : Number.NaN;
      if (metadataFilesHeading === -1 || !Number.isFinite(createdAt)) {
        throw new Error(`Archive metadata in ${entry.name} is malformed.`);
      }
      if (now - createdAt >= CLIENT_METADATA_RETENTION_MS) {
        updatedInfo = `${updatedInfo.slice(0, metadataStart)}${updatedInfo.slice(metadataFilesHeading)}`;
      }
    }

    if (updatedInfo !== info) await writeTextAtomically(infoPath, updatedInfo);
  }
}

export function createApp(options: CreateAppOptions = {}): express.Express {
  const storageDirectory = path.resolve(options.storageDirectory ?? process.env.UPLOAD_DIR ?? "./data/uploads");
  const incomingDirectory = path.join(storageDirectory, ".incoming");
  const legacySharesDirectory = path.join(storageDirectory, "shares");
  const publicBaseUrl = (options.publicBaseUrl ?? process.env.PUBLIC_BASE_URL ?? "").replace(/\/+$/, "");
  const shareBaseUrl = (options.shareBaseUrl ?? process.env.SHARE_BASE_URL ?? publicBaseUrl).replace(/\/+$/, "");
  const corsOrigins = options.corsOrigins ?? (process.env.CORS_ORIGINS ?? "https://toncampui.github.io")
    .split(",").map((origin) => origin.trim()).filter(Boolean);
  const minimumFreeBytes = parseInteger(options.minimumFreeBytes ?? process.env.MIN_FREE_BYTES, DEFAULT_MIN_FREE_BYTES);
  const maximumFileBytes = parseInteger(options.maximumFileBytes ?? process.env.MAX_FILE_BYTES, DEFAULT_MAX_FILE_SIZE);
  const chunkSizeBytes = parseInteger(options.chunkSizeBytes, DEFAULT_CHUNK_SIZE);
  const getAvailableBytes = options.getAvailableBytes ?? (() => availableBytes(storageDirectory));
  const sendUploadNotification = options.sendUploadNotification;

  if (chunkSizeBytes < 1 || chunkSizeBytes > DEFAULT_CHUNK_SIZE) {
    throw new Error(`Chunk size must be between 1 byte and ${DEFAULT_CHUNK_SIZE} bytes.`);
  }

  if (publicBaseUrl && !shareBaseUrl) {
    throw new Error("SHARE_BASE_URL must be configured when PUBLIC_BASE_URL is set.");
  }
  for (const [name, url] of [["PUBLIC_BASE_URL", publicBaseUrl], ["SHARE_BASE_URL", shareBaseUrl]] as const) {
    if (!url) continue;
    const publicUrl = new URL(url);
    if (publicUrl.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(publicUrl.hostname)) {
      throw new Error(`${name} must use HTTPS outside localhost.`);
    }
    if (publicUrl.username || publicUrl.password || publicUrl.pathname !== "/" || publicUrl.search || publicUrl.hash) {
      throw new Error(`${name} must be an origin without a path, query, or fragment.`);
    }
  }

  let diskWriteQueue: Promise<void> = Promise.resolve();
  async function withDiskWriteLock<T>(operation: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const previous = diskWriteQueue;
    diskWriteQueue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  async function writeMultipartFile(
    fileStream: Readable & { truncated?: boolean },
    filePath: string,
    touchUpload: () => Promise<void>
  ): Promise<number> {
    let handle;
    try {
      handle = await open(filePath, "wx", 0o600);
    } catch (error) {
      fileStream.resume();
      throw error;
    }

    let size = 0;
    let uploadError: Error | undefined;
    try {
      for await (const chunk of fileStream) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buffer.length;
        if (uploadError) continue;
        if (size > maximumFileBytes) {
          uploadError = new HttpError(413, "A file exceeds the configured size limit.");
          continue;
        }

        try {
          await withDiskWriteLock(async () => {
            const freeBytes = await getAvailableBytes();
            if (freeBytes - buffer.length < minimumFreeBytes) {
              throw new HttpError(507, "Not enough free storage space for this upload.");
            }
            await touchUpload();
            let written = 0;
            while (written < buffer.length) {
              const result = await handle.write(buffer, written, buffer.length - written, null);
              if (result.bytesWritten === 0) throw new Error("Could not write the complete upload chunk.");
              written += result.bytesWritten;
            }
          });
        } catch (error) {
          uploadError = error instanceof Error ? error : new Error("File upload failed.");
        }
      }

      if (fileStream.truncated) uploadError ??= new HttpError(413, "A file exceeds the configured size limit.");
      if (uploadError) throw uploadError;
      return size;
    } finally {
      await handle.close();
    }
  }

  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use(compression({ threshold: 1024 }));
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        styleSrc: ["'unsafe-inline'"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
        frameAncestors: ["'none'"]
      }
    }
  }));
  app.use(cors({
    origin(origin, callback) {
      callback(null, !origin || corsOrigins.includes(origin));
    },
    methods: ["GET", "POST", "PUT", "OPTIONS"],
    allowedHeaders: ["Content-Type"],
    maxAge: 86400
  }));
  app.use(express.json({ limit: "256kb" }));
  app.use("/api", rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30000,
    standardHeaders: "draft-8",
    legacyHeaders: false
  }));

  const createTransferLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: "draft-8",
    legacyHeaders: false
  });

  const shareAccessLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 1000,
    standardHeaders: "draft-8",
    legacyHeaders: false
  });

  app.post("/upload", createTransferLimiter, async (request, response, next) => {
    let uploadDirectory: string | undefined;
    try {
      if (!publicBaseUrl) throw new HttpError(503, "PUBLIC_BASE_URL is not configured.");
      if (!request.is("multipart/form-data")) {
        throw new HttpError(400, "Expected a multipart/form-data request.");
      }

      await mkdir(incomingDirectory, { recursive: true });
      if (await getAvailableBytes() < minimumFreeBytes) {
        throw new HttpError(507, "The storage device is below its free-space reserve.");
      }

      const uploadId = randomHex();
      const token = randomHex(8);
      uploadDirectory = path.join(incomingDirectory, uploadId);
      const filesDirectory = path.join(uploadDirectory, "files");
      const markerPath = path.join(uploadDirectory, "upload.json");
      await mkdir(filesDirectory, { recursive: true });

      let lastTouched = Date.now();
      const touchUpload = async (): Promise<void> => {
        if (Date.now() - lastTouched < 60_000) return;
        lastTouched = Date.now();
        await writeJsonAtomically(markerPath, { updatedAt: lastTouched });
      };
      await writeJsonAtomically(markerPath, { updatedAt: lastTouched });

      const files: ShareFile[] = [];
      const fileTasks: Promise<void>[] = [];
      let folderName = "Transfer";
      let uploadError: Error | undefined;
      const parser = busboy({
        headers: request.headers,
        limits: {
          fields: MAX_FORM_FIELDS,
          files: MAX_FILES_PER_TRANSFER,
          parts: MAX_FILES_PER_TRANSFER + MAX_FORM_FIELDS,
          fieldSize: 16 * 1024,
          fileSize: Math.min(maximumFileBytes + 1, Number.MAX_SAFE_INTEGER)
        }
      });

      const rejectUpload = (error: Error): void => {
        uploadError ??= error;
      };

      parser.on("field", (fieldName, value, info) => {
        if (info.nameTruncated || info.valueTruncated) {
          rejectUpload(new HttpError(400, "A multipart field exceeds the configured size limit."));
          return;
        }
        if (fieldName !== "folderName") return;
        folderName = sanitizedFolderName(value) || "Transfer";
      });
      parser.on("file", (fieldName, fileStream, info) => {
        if (uploadError) {
          fileStream.resume();
          return;
        }
        if (fieldName !== "files") {
          fileStream.resume();
          rejectUpload(new HttpError(400, "Files must be submitted in the 'files' field."));
          return;
        }

        const file: ShareFile = {
          id: randomHex(),
          name: sanitizedFileName(info.filename ?? "file"),
          size: 0
        };
        files.push(file);
        const task = writeMultipartFile(fileStream, path.join(filesDirectory, `${file.id}.part`), touchUpload)
          .then((size) => { file.size = size; })
          .catch((error: unknown) => {
            uploadError ??= error instanceof Error ? error : new Error("File upload failed.");
          });
        fileTasks.push(task);
      });
      parser.on("fieldsLimit", () => rejectUpload(new HttpError(400, "Too many multipart fields.")));
      parser.on("filesLimit", () => rejectUpload(new HttpError(400, "Too many files in one upload.")));
      parser.on("partsLimit", () => rejectUpload(new HttpError(400, "Too many multipart parts.")));

      try {
        await pipeline(request, parser);
      } catch (error) {
        uploadError ??= error instanceof Error ? error : new Error("Multipart upload failed.");
      }
      await Promise.all(fileTasks);
      if (uploadError) throw uploadError;
      if (files.length === 0) throw new HttpError(400, "At least one file is required.");

      const createdAt = Date.now();
      const archive = await withDiskWriteLock(() => createUploadArchive(
        storageDirectory,
        filesDirectory,
        folderName,
        createdAt,
        token,
        files,
        getUploadClientMetadata(request),
        minimumFreeBytes,
        getAvailableBytes
      ));
      try {
        const manifest: ShareManifest = {
          folderName,
          createdAt,
          files: archive.files,
          token
        };
        await writeJsonAtomically(path.join(archive.directory, "manifest.json"), manifest);
        await rm(uploadDirectory, { recursive: true });
      } catch (error) {
        await rm(archive.directory, { recursive: true, force: true });
        throw error;
      }
      const shareUrl = `${shareBaseUrl}/${token}`;
      const notificationSent = await attemptUploadNotification(
        sendUploadNotification,
        createUploadNotification(folderName, files, shareUrl)
      );
      response.status(201).json({ shareUrl, notificationSent });
    } catch (error) {
      if (uploadDirectory) await rm(uploadDirectory, { recursive: true, force: true });
      next(error);
    }
  });

  app.get("/api/health", (_request, response) => {
    response.json({
      ok: true,
      publicUrlConfigured: Boolean(publicBaseUrl),
      smtpConfigured: Boolean(sendUploadNotification)
    });
  });

  app.post("/api/transfers", createTransferLimiter, async (request, response, next) => {
    try {
      if (!publicBaseUrl) throw new HttpError(503, "PUBLIC_BASE_URL is not configured.");
      const folderName = typeof request.body?.folderName === "string"
        ? sanitizedFolderName(request.body.folderName)
        : "";
      const requestedFiles: unknown = request.body?.files;
      if (!folderName) throw new HttpError(400, "A folder name is required.");
      if (!Array.isArray(requestedFiles) || requestedFiles.length < 1 || requestedFiles.length > MAX_FILES_PER_TRANSFER) {
        throw new HttpError(400, `A transfer must contain between 1 and ${MAX_FILES_PER_TRANSFER} files.`);
      }

      const files = requestedFiles.map((file: unknown): UploadFile => {
        if (!isRecord(file) || typeof file.name !== "string" ||
            typeof file.size !== "number" || !Number.isSafeInteger(file.size) ||
            file.size < 0 || file.size > maximumFileBytes) {
          throw new HttpError(413, "A file exceeds the configured size limit.");
        }
        return {
          id: randomHex(),
          name: sanitizedFileName(file.name),
          size: file.size,
          chunkCount: Math.max(1, Math.ceil(file.size / chunkSizeBytes)),
          receivedChunks: 0
        };
      });

      await mkdir(incomingDirectory, { recursive: true });
      if (await getAvailableBytes() < minimumFreeBytes) {
        throw new HttpError(507, "The storage device is below its free-space reserve.");
      }

      const uploadId = randomHex();
      const token = randomHex(8);
      const uploadDirectory = path.join(incomingDirectory, uploadId);
      await mkdir(path.join(uploadDirectory, "files"), { recursive: true });
      const metadata: UploadMetadata = {
        uploadId,
        token,
        folderName,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        files,
        clientMetadata: getUploadClientMetadata(request)
      };
      for (const file of files) {
        if (file.size === 0) {
          await writeFile(path.join(uploadDirectory, "files", `${file.id}.part`), Buffer.alloc(0), { mode: 0o600 });
        }
      }
      await writeJsonAtomically(path.join(uploadDirectory, "upload.json"), metadata);
      response.status(201).json({
        uploadId,
        chunkSize: chunkSizeBytes,
        files: files.map(({ id, chunkCount }) => ({ id, chunkCount }))
      });
    } catch (error) {
      next(error);
    }
  });

  app.put(
    "/api/transfers/:uploadId/files/:fileId/chunks/:chunkIndex",
    express.raw({ type: "application/octet-stream", limit: chunkSizeBytes }),
    async (request, response, next) => {
      try {
        if (!isSafeIdentifier(request.params.uploadId, /^[a-f0-9]{32}$/) ||
            !isSafeIdentifier(request.params.fileId, /^[a-f0-9]{32}$/)) {
          throw new HttpError(404, "Upload not found.");
        }
        const uploadDirectory = path.join(incomingDirectory, request.params.uploadId);
        const metadataPath = path.join(uploadDirectory, "upload.json");
        await withDiskWriteLock(async () => {
          let metadata: UploadMetadata;
          try {
            metadata = parseUploadMetadata(await readFile(metadataPath, "utf8"));
          } catch (error) {
            if (hasErrorCode(error, "ENOENT")) throw new HttpError(404, "Upload not found.");
            throw error;
          }

          const file = metadata.files.find((entry) => entry.id === request.params.fileId);
          const chunkIndex = Number(request.params.chunkIndex);
          if (!file || !Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= file.chunkCount) {
            throw new HttpError(404, "Upload chunk not found.");
          }
          if (!Buffer.isBuffer(request.body)) throw new HttpError(400, "Expected an octet-stream chunk.");

          const offset = chunkIndex * chunkSizeBytes;
          const expectedSize = Math.max(0, Math.min(chunkSizeBytes, file.size - offset));
          if (request.body.length !== expectedSize) throw new HttpError(400, "Chunk size does not match the upload manifest.");
          const partPath = path.join(uploadDirectory, "files", `${file.id}.part`);
          const matchesExistingChunk = async () => {
            const handle = await open(partPath, "r");
            try {
              const existingChunk = Buffer.alloc(expectedSize);
              const { bytesRead } = await handle.read(existingChunk, 0, expectedSize, offset);
              return bytesRead === expectedSize && existingChunk.equals(request.body);
            } finally {
              await handle.close();
            }
          };

          if (chunkIndex < file.receivedChunks) {
            if (!await matchesExistingChunk()) throw new HttpError(409, "The uploaded chunk does not match the stored data.");
            return response.sendStatus(204);
          }
          if (chunkIndex !== file.receivedChunks) throw new HttpError(409, "Chunks must be uploaded in order.");

          let existingSize = 0;
          try {
            existingSize = (await stat(partPath)).size;
          } catch (error) {
            if (!hasErrorCode(error, "ENOENT")) throw error;
          }
          const expectedOffset = Math.min(file.receivedChunks * chunkSizeBytes, file.size);
          if (existingSize !== expectedOffset) {
            if (existingSize !== expectedOffset + expectedSize || !await matchesExistingChunk()) {
              throw new HttpError(409, "Upload state is inconsistent; restart the transfer.");
            }
          } else {
            const freeBytes = await getAvailableBytes();
            if (freeBytes - request.body.length < minimumFreeBytes) {
              throw new HttpError(507, "Not enough free storage space for this chunk.");
            }
            await appendFile(partPath, request.body, { mode: 0o600 });
          }

          file.receivedChunks += 1;
          metadata.updatedAt = Date.now();
          await writeJsonAtomically(metadataPath, metadata);
          response.sendStatus(204);
        });
      } catch (error) {
        next(error);
      }
    }
  );

  app.post("/api/transfers/:uploadId/complete", async (request, response, next) => {
    try {
      if (!isSafeIdentifier(request.params.uploadId, /^[a-f0-9]{32}$/)) {
        throw new HttpError(404, "Upload not found.");
      }
      if (!publicBaseUrl) throw new HttpError(503, "PUBLIC_BASE_URL is not configured.");

      const uploadDirectory = path.join(incomingDirectory, request.params.uploadId);
      const metadataPath = path.join(uploadDirectory, "upload.json");
      let completedShareUrl: string | undefined;
      let notification: UploadNotification | undefined;
      await withDiskWriteLock(async () => {
        let metadata: UploadMetadata;
        try {
          metadata = parseUploadMetadata(await readFile(metadataPath, "utf8"));
        } catch (error) {
          if (hasErrorCode(error, "ENOENT")) throw new HttpError(404, "Upload not found.");
          throw error;
        }

        for (const file of metadata.files) {
          if (file.receivedChunks !== file.chunkCount) throw new HttpError(409, "The transfer is missing file chunks.");
          const partPath = path.join(uploadDirectory, "files", `${file.id}.part`);
          if ((await stat(partPath)).size !== file.size) throw new HttpError(409, "A file is incomplete.");
        }

        const shareToken = isShortShareToken(metadata.token) ? metadata.token : randomHex(8);
        const createdAt = Date.now();
        const clientMetadata = metadata.clientMetadata ?? getUploadClientMetadata(request);
        const archive = await createUploadArchive(
          storageDirectory,
          path.join(uploadDirectory, "files"),
          metadata.folderName,
          createdAt,
          shareToken,
          metadata.files.map(({ id, name, size }) => ({ id, name, size })),
          clientMetadata,
          minimumFreeBytes,
          getAvailableBytes
        );
        const manifest: ShareManifest = {
          folderName: metadata.folderName,
          createdAt,
          files: archive.files,
          token: shareToken
        };
        try {
          await writeJsonAtomically(path.join(archive.directory, "manifest.json"), manifest);
          await rm(uploadDirectory, { recursive: true });
        } catch (error) {
          await rm(archive.directory, { recursive: true, force: true });
          throw error;
        }
        completedShareUrl = `${shareBaseUrl}/${shareToken}`;
        notification = createUploadNotification(metadata.folderName, manifest.files, completedShareUrl);
      });
      if (!completedShareUrl || !notification) throw new Error("Completed transfer details were not created.");
      const notificationSent = await attemptUploadNotification(sendUploadNotification, notification);
      response.status(201).json({ shareUrl: completedShareUrl, notificationSent });
    } catch (error) {
      next(error);
    }
  });

  const sendSharePage: express.RequestHandler = async (request, response, next) => {
    try {
      const token = request.params.token;
      if (!isShareToken(token)) throw new HttpError(404, "Folder not found.");
      const { manifest } = await resolveShareManifest(storageDirectory, legacySharesDirectory, token);
      const queryLanguage = typeof request.query.lang === "string"
        ? request.query.lang.toLowerCase()
        : undefined;
      const acceptedLanguage = request.get("accept-language")
        ?.split(",")[0]
        ?.split("-")[0]
        ?.toLowerCase();
      const language: Language = isLanguage(queryLanguage)
        ? queryLanguage
        : isLanguage(acceptedLanguage)
          ? acceptedLanguage
          : "en";
      response.set("Cache-Control", "private, max-age=300");
      response.set("Content-Language", language);
      response.vary("Accept-Language");
      response.type("html").send(createSharePage(manifest, token, language));
    } catch (error) {
      next(error);
    }
  };

  app.get("/share/:token", shareAccessLimiter, sendSharePage);
  app.get("/:token", shareAccessLimiter, (request, response, next) => {
    if (!isShortShareToken(request.params.token)) return next();
    return sendSharePage(request, response, next);
  });

  const sendSharePreview: express.RequestHandler = async (request, response, next) => {
    try {
      const { shareDirectory, file } = await resolveShareFile(
        storageDirectory,
        legacySharesDirectory,
        request.params.token,
        request.params.fileId
      );
      const mediaType = getPreviewMediaType(file.name);
      if (!mediaType) throw new HttpError(415, "Preview is not available for this file type.");

      response.set("Cache-Control", "private, max-age=86400");
      response.set("X-Content-Type-Options", "nosniff");
      response.set("Content-Disposition", "inline");
      response.type(mediaType.contentType);
      response.sendFile(getShareFilePath(shareDirectory, file), (error) => {
        if (error && !response.headersSent) next(error);
      });
    } catch (error) {
      next(error);
    }
  };

  app.get("/api/transfers/:token/files/:fileId/preview", shareAccessLimiter, sendSharePreview);
  app.get("/:token/arxiu/:fileId/preview", shareAccessLimiter, sendSharePreview);

  const sendShareFile: express.RequestHandler = async (request, response, next) => {
    try {
      const { shareDirectory, file } = await resolveShareFile(
        storageDirectory,
        legacySharesDirectory,
        request.params.token,
        request.params.fileId
      );
      response.set("Cache-Control", "private, max-age=3600");
      response.set("X-Content-Type-Options", "nosniff");
      response.download(getShareFilePath(shareDirectory, file), file.name, (error) => {
        if (error && !response.headersSent) next(error);
      });
    } catch (error) {
      next(error);
    }
  };

  app.get("/api/transfers/:token/files/:fileId", shareAccessLimiter, sendShareFile);
  app.get("/:token/arxiu/:fileId", shareAccessLimiter, sendShareFile);

  const errorHandler: ErrorRequestHandler = (error, _request, response, next) => {
    if (response.headersSent) return next(error);
    const status = error instanceof HttpError ? error.status : getErrorStatus(error) === 413 ? 413 : 500;
    if (status >= 500 && !(error instanceof HttpError)) console.error(error);
    response.status(status).json({
      error: error instanceof HttpError ? error.message : status === 413 ? "Request body is too large." : "Internal server error."
    });
  };
  app.use(errorHandler);

  return app;
}
