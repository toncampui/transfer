import { randomBytes } from "node:crypto";
import { appendFile, mkdir, open, readFile, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import busboy from "busboy";
import cors from "cors";
import express from "express";
import type { ErrorRequestHandler } from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";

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
}

interface UploadMetadata {
  uploadId: string;
  token: string;
  folderName: string;
  createdAt: number;
  updatedAt: number;
  files: UploadFile[];
}

interface ShareManifest {
  folderName: string;
  createdAt: number;
  files: ShareFile[];
}

interface CreateAppOptions {
  storageDirectory?: string;
  publicBaseUrl?: string;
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
const INCOMPLETE_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;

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

function sanitizedFileName(name: string): string {
  const normalized = path.posix.basename(name.replaceAll("\\", "/"));
  const sanitized = normalized.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 255);
  return sanitized && sanitized !== "." && sanitized !== ".." ? sanitized : "file";
}

function sanitizedFolderName(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 60);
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

function createSharePage(manifest: ShareManifest, token: string, language: Language): string {
  const labels = {
    ca: { title: "Carpeta compartida", download: "Descarregar", file: "arxiu", files: "arxius" },
    es: { title: "Carpeta compartida", download: "Descargar", file: "archivo", files: "archivos" },
    en: { title: "Shared folder", download: "Download", file: "file", files: "files" }
  }[language] ?? { title: "Shared folder", download: "Download", file: "file", files: "files" };
  const rows = manifest.files.map((file) => `
    <li>
      <div><strong>${escapeHtml(file.name)}</strong><small>${formatBytes(file.size)}</small></div>
      <a href="/api/transfers/${token}/files/${file.id}">${labels.download}</a>
    </li>`).join("");

  return `<!doctype html>
<html lang="${language}">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="dark">
    <title>${escapeHtml(manifest.folderName)} · ${labels.title}</title>
    <style>
      * { box-sizing: border-box; }
      body { margin: 0; min-height: 100vh; padding: 32px 18px; background: #000; color: #fff; font: 16px system-ui, sans-serif; }
      main { width: min(720px, 100%); margin: 8vh auto; padding: clamp(22px, 5vw, 42px); border: 1px solid #302b35; border-radius: 20px; background: #101012; }
      .brand { margin: 0 0 34px; font-size: 15px; font-weight: 900; letter-spacing: -.5px; }
      .brand span { color: #a35ee2; }
      .eyebrow { color: #b278e4; font-size: 11px; font-weight: 800; letter-spacing: 1.4px; text-transform: uppercase; }
      h1 { margin: 10px 0; font-size: clamp(30px, 7vw, 48px); letter-spacing: -1.6px; overflow-wrap: anywhere; }
      .count { color: #aaa6b0; }
      ul { display: grid; gap: 10px; margin: 30px 0 0; padding: 0; list-style: none; }
      li { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 14px; border: 1px solid #302d33; border-radius: 10px; background: #171619; }
      strong { display: block; overflow-wrap: anywhere; }
      small { display: block; margin-top: 5px; color: #a4a0a9; }
      a { flex: 0 0 auto; padding: 10px 13px; border-radius: 8px; background: #863ecc; color: white; font-size: 13px; font-weight: 700; text-decoration: none; }
      a:hover { background: #9c50df; }
    </style>
  </head>
  <body>
    <main>
      <p class="brand">TONICAMACHO<span>.PRO</span></p>
      <p class="eyebrow">${labels.title}</p>
      <h1>${escapeHtml(manifest.folderName)}</h1>
      <p class="count">${manifest.files.length} ${manifest.files.length === 1 ? labels.file : labels.files}</p>
      <ul>${rows}</ul>
    </main>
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

function isUploadMetadata(value: unknown): value is UploadMetadata {
  return isRecord(value) &&
    typeof value.uploadId === "string" &&
    /^[a-f0-9]{32}$/.test(value.uploadId) &&
    typeof value.token === "string" &&
    /^[A-Za-z0-9_-]{43}$/.test(value.token) &&
    typeof value.folderName === "string" &&
    typeof value.createdAt === "number" &&
    Number.isFinite(value.createdAt) &&
    typeof value.updatedAt === "number" &&
    Number.isFinite(value.updatedAt) &&
    Array.isArray(value.files) &&
    value.files.every(isUploadFile);
}

function isShareFile(value: unknown): value is ShareFile {
  return isRecord(value) &&
    typeof value.id === "string" &&
    /^[a-f0-9]{32}$/.test(value.id) &&
    typeof value.name === "string" &&
    typeof value.size === "number" &&
    Number.isSafeInteger(value.size) &&
    value.size >= 0;
}

function isShareManifest(value: unknown): value is ShareManifest {
  return isRecord(value) &&
    typeof value.folderName === "string" &&
    typeof value.createdAt === "number" &&
    Number.isFinite(value.createdAt) &&
    Array.isArray(value.files) &&
    value.files.every(isShareFile);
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

export function createApp(options: CreateAppOptions = {}): express.Express {
  const storageDirectory = path.resolve(options.storageDirectory ?? process.env.UPLOAD_DIR ?? "./data/uploads");
  const incomingDirectory = path.join(storageDirectory, ".incoming");
  const sharesDirectory = path.join(storageDirectory, "shares");
  const publicBaseUrl = (options.publicBaseUrl ?? process.env.PUBLIC_BASE_URL ?? "").replace(/\/+$/, "");
  const corsOrigins = options.corsOrigins ?? (process.env.CORS_ORIGINS ?? "https://toncampui.github.io")
    .split(",").map((origin) => origin.trim()).filter(Boolean);
  const minimumFreeBytes = parseInteger(options.minimumFreeBytes ?? process.env.MIN_FREE_BYTES, DEFAULT_MIN_FREE_BYTES);
  const maximumFileBytes = parseInteger(options.maximumFileBytes ?? process.env.MAX_FILE_BYTES, DEFAULT_MAX_FILE_SIZE);
  const chunkSizeBytes = parseInteger(options.chunkSizeBytes, DEFAULT_CHUNK_SIZE);
  const getAvailableBytes = options.getAvailableBytes ?? (() => availableBytes(storageDirectory));

  if (chunkSizeBytes < 1 || chunkSizeBytes > DEFAULT_CHUNK_SIZE) {
    throw new Error(`Chunk size must be between 1 byte and ${DEFAULT_CHUNK_SIZE} bytes.`);
  }
  if (publicBaseUrl) {
    const publicUrl = new URL(publicBaseUrl);
    if (publicUrl.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(publicUrl.hostname)) {
      throw new Error("PUBLIC_BASE_URL must use HTTPS outside localhost.");
    }
    if (publicUrl.username || publicUrl.password || publicUrl.pathname !== "/" || publicUrl.search || publicUrl.hash) {
      throw new Error("PUBLIC_BASE_URL must be an origin without a path, query, or fragment.");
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

  app.post("/upload", createTransferLimiter, async (request, response, next) => {
    let uploadDirectory: string | undefined;
    try {
      if (!publicBaseUrl) throw new HttpError(503, "PUBLIC_BASE_URL is not configured.");
      if (!request.is("multipart/form-data")) {
        throw new HttpError(400, "Expected a multipart/form-data request.");
      }

      await mkdir(incomingDirectory, { recursive: true });
      await mkdir(sharesDirectory, { recursive: true });
      if (await getAvailableBytes() < minimumFreeBytes) {
        throw new HttpError(507, "The storage device is below its free-space reserve.");
      }

      const uploadId = randomHex();
      const token = randomBytes(32).toString("base64url");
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
          fields: 1,
          files: MAX_FILES_PER_TRANSFER,
          parts: MAX_FILES_PER_TRANSFER + 1,
          fileSize: Math.min(maximumFileBytes + 1, Number.MAX_SAFE_INTEGER)
        }
      });

      const rejectUpload = (error: Error): void => {
        uploadError ??= error;
      };

      parser.on("field", (fieldName, value, info) => {
        if (fieldName !== "folderName" || info.valueTruncated) {
          rejectUpload(new HttpError(400, "Only a folderName field is accepted."));
          return;
        }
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

      const manifest: ShareManifest = {
        folderName,
        createdAt: Date.now(),
        files
      };
      await writeJsonAtomically(path.join(uploadDirectory, "manifest.json"), manifest);
      await rename(uploadDirectory, path.join(sharesDirectory, token));
      response.status(201).json({ shareUrl: `${publicBaseUrl}/share/${token}` });
    } catch (error) {
      if (uploadDirectory) await rm(uploadDirectory, { recursive: true, force: true });
      next(error);
    }
  });

  app.get("/api/health", (_request, response) => {
    response.json({ ok: true, publicUrlConfigured: Boolean(publicBaseUrl) });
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
      await mkdir(sharesDirectory, { recursive: true });
      if (await getAvailableBytes() < minimumFreeBytes) {
        throw new HttpError(507, "The storage device is below its free-space reserve.");
      }

      const uploadId = randomHex();
      const token = randomBytes(32).toString("base64url");
      const uploadDirectory = path.join(incomingDirectory, uploadId);
      await mkdir(path.join(uploadDirectory, "files"), { recursive: true });
      const metadata: UploadMetadata = {
        uploadId,
        token,
        folderName,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        files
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

        const shareDirectory = path.join(sharesDirectory, metadata.token);
        await mkdir(sharesDirectory, { recursive: true });
        const manifest = {
          folderName: metadata.folderName,
          createdAt: Date.now(),
          files: metadata.files.map(({ id, name, size }) => ({ id, name, size }))
        };
        await writeJsonAtomically(path.join(uploadDirectory, "manifest.json"), manifest);
        await rename(uploadDirectory, shareDirectory);

        response.status(201).json({ shareUrl: `${publicBaseUrl}/share/${metadata.token}` });
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/share/:token", async (request, response, next) => {
    try {
      if (!isSafeIdentifier(request.params.token, /^[A-Za-z0-9_-]{43}$/)) {
        throw new HttpError(404, "Folder not found.");
      }
      const manifestPath = path.join(sharesDirectory, request.params.token, "manifest.json");
      let manifest: ShareManifest;
      try {
        manifest = parseShareManifest(await readFile(manifestPath, "utf8"));
      } catch (error) {
        if (hasErrorCode(error, "ENOENT")) throw new HttpError(404, "Folder not found.");
        throw error;
      }

      const acceptedLanguage = request.get("accept-language")
        ?.split(",")[0]
        ?.split("-")[0]
        ?.toLowerCase();
      const language: Language = isLanguage(acceptedLanguage) ? acceptedLanguage : "en";
      response.set("Cache-Control", "no-store");
      response.type("html").send(createSharePage(manifest, request.params.token, language));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/transfers/:token/files/:fileId", async (request, response, next) => {
    try {
      if (!isSafeIdentifier(request.params.token, /^[A-Za-z0-9_-]{43}$/) ||
          !isSafeIdentifier(request.params.fileId, /^[a-f0-9]{32}$/)) {
        throw new HttpError(404, "File not found.");
      }
      const shareDirectory = path.join(sharesDirectory, request.params.token);
      let manifest: ShareManifest;
      try {
        manifest = parseShareManifest(await readFile(path.join(shareDirectory, "manifest.json"), "utf8"));
      } catch (error) {
        if (hasErrorCode(error, "ENOENT")) throw new HttpError(404, "File not found.");
        throw error;
      }

      const file = manifest.files.find((entry) => entry.id === request.params.fileId);
      if (!file) throw new HttpError(404, "File not found.");
      response.set("Cache-Control", "private, no-store");
      response.set("X-Content-Type-Options", "nosniff");
      response.download(path.join(shareDirectory, "files", `${file.id}.part`), file.name, (error) => {
        if (error && !response.headersSent) next(error);
      });
    } catch (error) {
      next(error);
    }
  });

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
