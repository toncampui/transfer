import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { cleanArchiveMetadata, cleanIncompleteUploads, createApp } from "../dist/server/app.js";

const activeServers = [];
const temporaryDirectories = [];

afterEach(async () => {
  await Promise.all(activeServers.splice(0).map((server) => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  })));
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })
  ));
});

async function withApi(options, callback) {
  const storageDirectory = await mkdtemp(path.join(os.tmpdir(), "transfer-api-"));
  temporaryDirectories.push(storageDirectory);
  const app = createApp({
    storageDirectory,
    publicBaseUrl: "https://files.example.test",
    minimumFreeBytes: 0,
    maximumFileBytes: 8,
    chunkSizeBytes: 4,
    getAvailableBytes: async () => 100,
    ...options
  });
  const server = createServer(app);
  activeServers.push(server);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await callback(`http://127.0.0.1:${port}`, storageDirectory);
}

async function createTransfer(baseUrl, files, folderName = "Test folder", headers = {}) {
  return fetch(`${baseUrl}/api/transfers`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ folderName, files })
  });
}

async function uploadChunk(baseUrl, uploadId, fileId, chunkIndex, data) {
  return fetch(`${baseUrl}/api/transfers/${uploadId}/files/${fileId}/chunks/${chunkIndex}`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: data
  });
}

test("accepts multipart files and returns a downloadable share link", async () => {
  const notifications = [];
  await withApi({
    sendUploadNotification: async (notification) => {
      notifications.push(notification);
    }
  }, async (baseUrl, storageDirectory) => {
    const formData = new FormData();
    formData.append("folderName", "<Summer & friends>");
    formData.append("name", "Ada Lovelace");
    formData.append("email", "ada@example.test");
    formData.append("message", "The final files are ready.");
    formData.append("reference", "project-42");
    formData.append("files", new Blob(["data"]), "../notes.txt");
    formData.append("files", new Blob([]), "empty.bin");

    const response = await fetch(`${baseUrl}/upload`, {
      method: "POST",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        "Accept-Language": "ca-ES,ca;q=0.9,en;q=0.8",
        "CF-IPCountry": "ES",
        "CF-Connecting-IP": "198.51.100.24",
        "X-Forwarded-For": "192.0.2.65"
      },
      body: formData
    });
    assert.equal(response.status, 201);
    const { shareUrl, notificationSent } = await response.json();
    assert.match(shareUrl, /^https:\/\/files\.example\.test\/[a-f0-9]{16}$/);
    assert.equal(notificationSent, true);
    assert.deepEqual(notifications, [{
      folderName: "<Summer & friends>",
      shareUrl,
      totalSize: "4 B",
      files: [
        { name: "notes.txt", size: "4 B" },
        { name: "empty.bin", size: "0 B" }
      ]
    }]);

    const token = new URL(shareUrl).pathname.slice(1);
    const rootEntries = await readdir(storageDirectory, { withFileTypes: true });
    const archiveEntries = rootEntries.filter((entry) =>
      entry.isDirectory() && /^\d{8}_\d{6}_Summer_friends$/.test(entry.name)
    );
    assert.equal(archiveEntries.length, 1);
    const archiveDirectory = path.join(storageDirectory, archiveEntries[0].name);
    assert.deepEqual(
      (await readdir(archiveDirectory)).sort(),
      ["empty.bin", "info.txt", "manifest.json", "notes.txt"]
    );
    assert.equal(await readFile(path.join(archiveDirectory, "notes.txt"), "utf8"), "data");
    assert.equal((await readFile(path.join(archiveDirectory, "empty.bin"))).byteLength, 0);
    await assert.rejects(readdir(path.join(storageDirectory, token)), { code: "ENOENT" });
    assert.deepEqual(await readdir(path.join(storageDirectory, ".incoming")), []);
    const info = await readFile(path.join(archiveDirectory, "info.txt"), "utf8");
    assert.match(info, new RegExp(`Token: ${token}`));
    assert.match(info, /Data: \d{4}-\d{2}-\d{2}T/);
    assert.match(info, /Adreça IP real del client: 198\.51\.100\.24/);
    assert.match(info, /País \/ ubicació aproximada \(sense GPS\): ES/);
    assert.match(info, /Sistema operatiu: Windows/);
    assert.match(info, /Idioma del navegador: ca-ES/);
    assert.doesNotMatch(info, /Ada Lovelace|ada@example\.test|final files are ready|project-42|Camps del formulari|Enviador/);
    assert.match(info, /- notes\.txt \(4 bytes\)/);
    assert.match(info, /- empty\.bin \(0 bytes\)/);
    await assert.rejects(readdir(path.join(storageDirectory, "shares")), { code: "ENOENT" });
    assert.deepEqual(
      (await readdir(archiveDirectory)).sort(),
      ["empty.bin", "info.txt", "manifest.json", "notes.txt"]
    );

    const sharePage = await fetch(`${baseUrl}/${token}`);
    const html = await sharePage.text();
    assert.equal(sharePage.status, 200);
    assert.match(html, /&lt;Summer &amp; friends&gt;/);
    assert.match(html, /notes\.txt/);
    assert.match(html, /empty\.bin/);

    const catalanPage = await fetch(`${baseUrl}/${token}?lang=ca`, {
      headers: { "Accept-Language": "en-US,en;q=0.9" }
    });
    const catalanHtml = await catalanPage.text();
    assert.equal(catalanPage.status, 200);
    assert.match(catalanHtml, /<html lang="ca">/);
    assert.match(catalanHtml, /LLIURAMENT DE FITXERS/);
    assert.match(catalanHtml, /ALTRES FITXERS/);
    assert.match(catalanHtml, /Descarregar/);
    assert.match(catalanHtml, /Transferència privada/);
    assert.match(catalanHtml, /2 arxius/);
    assert.match(catalanHtml, /2 fitxers preparats per descarregar/);
    assert.match(catalanHtml, /<a class="language-button" href="\?lang=ca" aria-label="Català" aria-current="page">CA<\/a>/);
    assert.match(catalanHtml, /<nav class="language-switch"[^>]*>[\s\S]*?<a class="language-button"[^>]*>CA<\/a>/);
    assert.match(catalanHtml, /<div class="header-actions">[\s\S]*?<nav class="language-switch"/);
    assert.match(catalanHtml, /<\/nav>\s*<span class="private-label">/);
    assert.match(catalanHtml, /&lt;Summer &amp; friends&gt;/);
    assert.match(catalanHtml, /notes\.txt/);
    assert.match(catalanHtml, /empty\.bin/);
    assert.equal(catalanPage.headers.get("content-language"), "ca");

    const spanishPage = await fetch(`${baseUrl}/${token}?lang=es`, {
      headers: { "Accept-Language": "en-US,en;q=0.9" }
    });
    const spanishHtml = await spanishPage.text();
    assert.equal(spanishPage.status, 200);
    assert.match(spanishHtml, /<html lang="es">/);
    assert.match(spanishHtml, /ENTREGA DE ARCHIVOS/);
    assert.match(spanishHtml, /OTROS ARCHIVOS/);
    assert.match(spanishHtml, /Descargar/);
    assert.match(spanishHtml, /Transferencia privada/);
    assert.match(spanishHtml, /<a class="language-button" href="\?lang=es" aria-label="Español" aria-current="page">ES<\/a>/);
    assert.match(spanishHtml, /&lt;Summer &amp; friends&gt;/);
    assert.match(spanishHtml, /notes\.txt/);
    assert.match(spanishHtml, /empty\.bin/);
    assert.equal(spanishPage.headers.get("content-language"), "es");

    const fileId = html.match(new RegExp(`/${token}/arxiu/([a-f0-9]{32})`))?.[1];
    assert.ok(fileId);
    const download = await fetch(`${baseUrl}/${token}/arxiu/${fileId}`);
    assert.equal(download.status, 200);
    assert.equal(await download.text(), "data");
  });
});

test("preserves files named after generated archive metadata", async () => {
  await withApi({}, async (baseUrl, storageDirectory) => {
    const formData = new FormData();
    formData.append("files", new Blob(["first"]), "info.txt");
    formData.append("files", new Blob(["second"]), "info.txt");
    formData.append("files", new Blob(["data"]), "manifest.json");

    const response = await fetch(`${baseUrl}/upload`, { method: "POST", body: formData });
    assert.equal(response.status, 201);
    const { shareUrl } = await response.json();
    const token = new URL(shareUrl).pathname.slice(1);
    const archiveName = (await readdir(storageDirectory)).find((name) =>
      /^\d{8}_\d{6}_Transfer$/.test(name)
    );
    assert.ok(archiveName);
    const archiveDirectory = path.join(storageDirectory, archiveName);
    const info = await readFile(path.join(archiveDirectory, "info.txt"), "utf8");
    assert.match(info, new RegExp(`Token: ${token}`));
    assert.equal(await readFile(path.join(archiveDirectory, "info (2).txt"), "utf8"), "first");
    assert.equal(await readFile(path.join(archiveDirectory, "info (3).txt"), "utf8"), "second");
    assert.equal(await readFile(path.join(archiveDirectory, "manifest (2).json"), "utf8"), "data");
    assert.equal(JSON.parse(await readFile(path.join(archiveDirectory, "manifest.json"), "utf8")).token, token);
  });
});

test("renders a client-style gallery and previews only supported media", async () => {
  await withApi({ shareBaseUrl: "https://transfer.example.test" }, async (baseUrl) => {
    const formData = new FormData();
    formData.append("folderName", "Project delivery");
    formData.append("files", new Blob(["picture"]), "preview.jpg");
    formData.append("files", new Blob(["movie"]), "clip.mp4");
    formData.append("files", new Blob(["document"]), "notes.html");

    const upload = await fetch(`${baseUrl}/upload`, { method: "POST", body: formData });
    assert.equal(upload.status, 201);
    const { shareUrl, notificationSent } = await upload.json();
    assert.equal(notificationSent, false);
    assert.match(shareUrl, /^https:\/\/transfer\.example\.test\/[a-f0-9]{16}$/);
    const token = new URL(shareUrl).pathname.slice(1);
    const sharePage = await fetch(`${baseUrl}/${token}`);
    const html = await sharePage.text();
    assert.equal(sharePage.status, 200);
    assert.match(html, /<html lang="en">/);
    assert.match(html, /FILE DELIVERY/);
    assert.match(html, /PHOTOS/);
    assert.match(html, /VIDEOS/);
    assert.match(html, /OTHER FILES/);
    assert.match(html, /<a class="language-button" href="\?lang=en" aria-label="English" aria-current="page">EN<\/a>/);
    assert.match(html, /preview\.jpg/);
    assert.match(html, /clip\.mp4/);
    assert.match(html, /notes\.html/);

    const imageId = html.match(new RegExp(`<img[^>]+src="/${token}/arxiu/([a-f0-9]{32})/preview`))?.[1];
    const videoId = html.match(new RegExp(`<video[^>]+src="/${token}/arxiu/([a-f0-9]{32})/preview`))?.[1];
    const otherId = html.match(new RegExp(`title="notes\\.html"[\\s\\S]*?href="/${token}/arxiu/([a-f0-9]{32})" download`))?.[1];
    assert.ok(imageId);
    assert.ok(videoId);
    assert.ok(otherId);

    const imagePreview = await fetch(`${baseUrl}/${token}/arxiu/${imageId}/preview`);
    assert.equal(imagePreview.status, 200);
    assert.match(imagePreview.headers.get("content-type"), /^image\/jpeg/);
    assert.equal(imagePreview.headers.get("content-disposition"), "inline");
    assert.equal(await imagePreview.text(), "picture");

    const videoPreview = await fetch(`${baseUrl}/${token}/arxiu/${videoId}/preview`);
    assert.equal(videoPreview.status, 200);
    assert.match(videoPreview.headers.get("content-type"), /^video\/mp4/);

    const unsupportedPreview = await fetch(`${baseUrl}/${token}/arxiu/${otherId}/preview`);
    assert.equal(unsupportedPreview.status, 415);
  });
});

test("keeps a completed upload successful when email delivery fails", async () => {
  const loggedErrors = [];
  const originalConsoleError = console.error;
  console.error = (...args) => loggedErrors.push(args);
  try {
    await withApi({
      sendUploadNotification: async () => {
        throw new Error("SMTP unavailable");
      }
    }, async (baseUrl) => {
      const formData = new FormData();
      formData.append("files", new Blob(["data"]), "file.txt");
      const response = await fetch(`${baseUrl}/upload`, { method: "POST", body: formData });
      assert.equal(response.status, 201);
      assert.equal((await response.json()).notificationSent, false);
    });
  } finally {
    console.error = originalConsoleError;
  }

  assert.equal(loggedErrors.length, 1);
  assert.equal(loggedErrors[0][0], "Upload notification email failed.");
});

test("keeps previously issued long share links working", async () => {
  await withApi({}, async (baseUrl, storageDirectory) => {
    const token = "A".repeat(43);
    const fileId = "a".repeat(32);
    const shareDirectory = path.join(storageDirectory, "shares", token);
    await mkdir(path.join(shareDirectory, "files"), { recursive: true });
    await writeFile(path.join(shareDirectory, "manifest.json"), JSON.stringify({
      folderName: "Legacy delivery",
      createdAt: Date.now(),
      files: [{ id: fileId, name: "old.txt", size: 3 }]
    }));
    await writeFile(path.join(shareDirectory, "files", `${fileId}.part`), "old");

    const sharePage = await fetch(`${baseUrl}/share/${token}`);
    const html = await sharePage.text();
    assert.equal(sharePage.status, 200);
    assert.match(html, /Legacy delivery/);
    assert.match(html, new RegExp(`/api/transfers/${token}/files/${fileId}`));

    const download = await fetch(`${baseUrl}/api/transfers/${token}/files/${fileId}`);
    assert.equal(download.status, 200);
    assert.equal(await download.text(), "old");
  });
});

test("rejects oversized multipart files and removes partial uploads", async () => {
  await withApi({}, async (baseUrl, storageDirectory) => {
    const formData = new FormData();
    formData.append("files", new Blob(["123456789"]), "large.bin");

    const response = await fetch(`${baseUrl}/upload`, { method: "POST", body: formData });

    assert.equal(response.status, 413);
    assert.deepEqual(await readdir(path.join(storageDirectory, ".incoming")), []);
  });
});

test("creates a share link after chunked uploads and serves exact file bytes", async () => {
  const notifications = [];
  await withApi({
    corsOrigins: ["https://toncampui.github.io"],
    sendUploadNotification: async (notification) => {
      notifications.push(notification);
    }
  }, async (baseUrl, storageDirectory) => {
    const health = await fetch(`${baseUrl}/api/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, publicUrlConfigured: true, smtpConfigured: true });

    const creation = await createTransfer(baseUrl, [
      { name: "../../<unsafe>.txt", size: 6 },
      { name: "empty.bin", size: 0 }
    ], "<Summer & friends>", {
      "User-Agent": "Mozilla/5.0 (Android 13; Mobile)",
      "Accept-Language": "es-ES,es;q=0.9",
      "CF-IPCountry": "FR",
      "X-Forwarded-For": "203.0.113.8"
    });
    assert.equal(creation.status, 201);
    await assert.rejects(readdir(path.join(storageDirectory, "shares")), { code: "ENOENT" });
    const plan = await creation.json();
    assert.equal(plan.chunkSize, 4);
    assert.equal("shareUrl" in plan, false);
    assert.deepEqual(plan.files.map((file) => file.chunkCount), [2, 1]);

    const metadataPath = path.join(storageDirectory, ".incoming", plan.uploadId, "upload.json");
    const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
    metadata.token = "A".repeat(43);
    await writeFile(metadataPath, JSON.stringify(metadata));

    const incomplete = await fetch(`${baseUrl}/api/transfers/${plan.uploadId}/complete`, { method: "POST" });
    assert.equal(incomplete.status, 409);

    assert.equal((await uploadChunk(baseUrl, plan.uploadId, plan.files[0].id, 1, Buffer.from("ef"))).status, 409);
    assert.equal((await uploadChunk(baseUrl, plan.uploadId, plan.files[0].id, 0, Buffer.from("abcd"))).status, 204);
    assert.equal((await uploadChunk(baseUrl, plan.uploadId, plan.files[0].id, 0, Buffer.from("nope"))).status, 409);
    assert.equal((await uploadChunk(baseUrl, plan.uploadId, plan.files[0].id, 0, Buffer.from("abcd"))).status, 204);
    assert.equal((await uploadChunk(baseUrl, plan.uploadId, plan.files[0].id, 1, Buffer.from("ef"))).status, 204);
    assert.equal((await uploadChunk(baseUrl, plan.uploadId, plan.files[1].id, 0, Buffer.alloc(0))).status, 204);

    const completion = await fetch(`${baseUrl}/api/transfers/${plan.uploadId}/complete`, { method: "POST" });
    assert.equal(completion.status, 201);
    const { shareUrl, notificationSent } = await completion.json();
    assert.match(shareUrl, /^https:\/\/files\.example\.test\/[a-f0-9]{16}$/);
    assert.equal(notificationSent, true);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].folderName, "<Summer & friends>");
    assert.equal(notifications[0].files.length, 2);
    await assert.rejects(readdir(path.join(storageDirectory, "shares")), { code: "ENOENT" });
    const token = new URL(shareUrl).pathname.slice(1);
    const archiveEntries = (await readdir(storageDirectory, { withFileTypes: true })).filter((entry) =>
      entry.isDirectory() && /^\d{8}_\d{6}_Summer_friends$/.test(entry.name)
    );
    assert.equal(archiveEntries.length, 1);
    const archiveDirectory = path.join(storageDirectory, archiveEntries[0].name);
    assert.deepEqual(
      (await readdir(archiveDirectory)).sort(),
      ["<unsafe>.txt", "empty.bin", "info.txt", "manifest.json"]
    );
    assert.equal(
      (await readdir(storageDirectory)).some((name) => name === token),
      false
    );
    await assert.rejects(
      readdir(path.join(storageDirectory, ".incoming", plan.uploadId)),
      { code: "ENOENT" }
    );
    assert.equal(await readFile(path.join(archiveDirectory, "<unsafe>.txt"), "utf8"), "abcdef");
    assert.equal(await readFile(path.join(archiveDirectory, "empty.bin"), "utf8"), "");
    const info = await readFile(path.join(archiveDirectory, "info.txt"), "utf8");
    assert.match(info, new RegExp(`Token: ${token}`));
    assert.match(info, /Adreça IP real del client: 203\.0\.113\.8/);
    assert.match(info, /País \/ ubicació aproximada \(sense GPS\): FR/);
    assert.match(info, /Sistema operatiu: Android/);
    assert.match(info, /Idioma del navegador: es-ES/);
    assert.match(info, /- <unsafe>\.txt \(6 bytes\)/);

    const sharePage = await fetch(`${baseUrl}/${token}`, { headers: { "Accept-Language": "es-ES, en;q=0.8" } });
    const html = await sharePage.text();
    assert.equal(sharePage.status, 200);
    assert.match(html, /<html lang="es">/);
    assert.match(html, /&lt;Summer &amp; friends&gt;/);
    assert.match(html, /2 archivos/);
    assert.match(html, /&lt;unsafe&gt;\.txt/);

    const fileResponse = await fetch(`${baseUrl}/${token}/arxiu/${plan.files[0].id}`);
    assert.equal(fileResponse.status, 200);
    assert.deepEqual(Buffer.from(await fileResponse.arrayBuffer()), Buffer.from("abcdef"));
    assert.ok(fileResponse.headers.get("content-disposition").includes('filename="<unsafe>.txt"'));

    const emptyFile = await fetch(`${baseUrl}/${token}/arxiu/${plan.files[1].id}`);
    assert.equal(emptyFile.status, 200);
    assert.equal((await emptyFile.arrayBuffer()).byteLength, 0);
  });
});

test("rejects file sizes above the configured limit", async () => {
  await withApi({}, async (baseUrl) => {
    const response = await createTransfer(baseUrl, [{ name: "large.bin", size: 9 }]);
    assert.equal(response.status, 413);
  });
});

test("enforces the free-space reserve before creating transfers and accepting chunks", async () => {
  await withApi({ minimumFreeBytes: 10, getAvailableBytes: async () => 5 }, async (baseUrl) => {
    const response = await createTransfer(baseUrl, [{ name: "file.bin", size: 4 }]);
    assert.equal(response.status, 507);
  });

  await withApi({ minimumFreeBytes: 4, getAvailableBytes: async () => 5 }, async (baseUrl) => {
    const creation = await createTransfer(baseUrl, [{ name: "file.bin", size: 4 }]);
    const plan = await creation.json();
    const response = await uploadChunk(baseUrl, plan.uploadId, plan.files[0].id, 0, Buffer.from("data"));
    assert.equal(response.status, 507);
  });
});

test("refuses to create transfers until a public URL is configured", async () => {
  await withApi({ publicBaseUrl: "" }, async (baseUrl) => {
    const health = await fetch(`${baseUrl}/api/health`);
    assert.deepEqual(await health.json(), { ok: true, publicUrlConfigured: false, smtpConfigured: false });

    const creation = await createTransfer(baseUrl, [{ name: "file.bin", size: 0 }]);
    assert.equal(creation.status, 503);
  });
});

test("removes stale and malformed incomplete upload directories", async () => {
  const storageDirectory = await mkdtemp(path.join(os.tmpdir(), "transfer-cleanup-"));
  temporaryDirectories.push(storageDirectory);
  const incomingDirectory = path.join(storageDirectory, ".incoming");
  const staleId = "a".repeat(32);
  const activeId = "b".repeat(32);
  const malformedId = "c".repeat(32);
  await Promise.all([staleId, activeId, malformedId].map((id) =>
    mkdir(path.join(incomingDirectory, id), { recursive: true })
  ));
  await writeFile(path.join(incomingDirectory, staleId, "upload.json"), JSON.stringify({ updatedAt: 0 }));
  await writeFile(path.join(incomingDirectory, activeId, "upload.json"), JSON.stringify({ updatedAt: 1000 }));
  await writeFile(path.join(incomingDirectory, malformedId, "upload.json"), "{");

  await cleanIncompleteUploads(storageDirectory, 24 * 60 * 60 * 1000 + 1);
  const remaining = await readdir(incomingDirectory);
  assert.deepEqual(remaining, [activeId]);
  assert.equal(JSON.parse(await readFile(path.join(incomingDirectory, activeId, "upload.json"), "utf8")).updatedAt, 1000);
});

test("redacts sender fields and expires technical metadata after 30 days", async () => {
  const storageDirectory = await mkdtemp(path.join(os.tmpdir(), "transfer-archive-cleanup-"));
  temporaryDirectories.push(storageDirectory);
  const now = Date.now();
  const oldDirectory = path.join(storageDirectory, "old-archive");
  const recentDirectory = path.join(storageDirectory, "recent-archive");
  const legacyDirectory = path.join(storageDirectory, "legacy-archive");
  await Promise.all([oldDirectory, recentDirectory, legacyDirectory].map((directory) =>
    mkdir(directory, { recursive: true })
  ));

  const createInfo = (createdAt) => [
    "Carpeta: Test",
    "Token: aaaaaaaaaaaaaaaa",
    `Data: ${new Date(createdAt).toISOString()}`,
    "",
    "Metadades tècniques del client (retenció: 30 dies):",
    "Adreça IP real del client: 198.51.100.24",
    "País / ubicació aproximada (sense GPS): ES",
    "Sistema operatiu: Windows",
    "Idioma del navegador: ca-ES",
    "",
    "Fitxers:",
    "- file.txt (4 bytes)",
    ""
  ].join("\n");
  await writeFile(path.join(oldDirectory, "info.txt"), createInfo(now - 30 * 24 * 60 * 60 * 1000));
  await writeFile(path.join(recentDirectory, "info.txt"), createInfo(now - 29 * 24 * 60 * 60 * 1000));
  await writeFile(path.join(legacyDirectory, "info.txt"), [
    "Carpeta: Legacy",
    "Token: bbbbbbbbbbbbbbbb",
    `Data: ${new Date(now).toISOString()}`,
    "",
    "Enviador:",
    "Nom: Ada Lovelace",
    "Correu: ada@example.test",
    "Missatge: private message",
    "",
    "Camps del formulari:",
    "- email: ada@example.test",
    "",
    "Fitxers:",
    "- old.txt (3 bytes)",
    ""
  ].join("\n"));

  await cleanArchiveMetadata(storageDirectory, now);

  const expiredInfo = await readFile(path.join(oldDirectory, "info.txt"), "utf8");
  assert.doesNotMatch(expiredInfo, /198\.51\.100\.24|País \/ ubicació aproximada|Sistema operatiu|Idioma del navegador/);
  assert.match(expiredInfo, /- file\.txt \(4 bytes\)/);
  const recentInfo = await readFile(path.join(recentDirectory, "info.txt"), "utf8");
  assert.match(recentInfo, /Adreça IP real del client: 198\.51\.100\.24/);
  const legacyInfo = await readFile(path.join(legacyDirectory, "info.txt"), "utf8");
  assert.doesNotMatch(legacyInfo, /Ada Lovelace|ada@example\.test|private message|Enviador|Camps del formulari/);
  assert.match(legacyInfo, /- old\.txt \(3 bytes\)/);
});
