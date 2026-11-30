import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { cleanIncompleteUploads, createApp } from "../dist/server/app.js";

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

async function createTransfer(baseUrl, files, folderName = "Test folder") {
  return fetch(`${baseUrl}/api/transfers`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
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

test("creates a share link after chunked uploads and serves exact file bytes", async () => {
  await withApi({}, async (baseUrl) => {
    const creation = await createTransfer(baseUrl, [
      { name: "../../<unsafe>.txt", size: 6 },
      { name: "empty.bin", size: 0 }
    ], "<Summer & friends>");
    assert.equal(creation.status, 201);
    const plan = await creation.json();
    assert.equal(plan.chunkSize, 4);
    assert.deepEqual(plan.files.map((file) => file.chunkCount), [2, 1]);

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
    const { shareUrl } = await completion.json();
    assert.match(shareUrl, /^https:\/\/files\.example\.test\/share\/[A-Za-z0-9_-]{43}$/);

    const token = new URL(shareUrl).pathname.split("/").at(-1);
    const sharePage = await fetch(`${baseUrl}/share/${token}`, { headers: { "Accept-Language": "es-ES, en;q=0.8" } });
    const html = await sharePage.text();
    assert.equal(sharePage.status, 200);
    assert.match(html, /<html lang="es">/);
    assert.match(html, /&lt;Summer &amp; friends&gt;/);
    assert.match(html, /2 archivos/);
    assert.match(html, /&lt;unsafe&gt;\.txt/);

    const fileResponse = await fetch(`${baseUrl}/api/transfers/${token}/files/${plan.files[0].id}`);
    assert.equal(fileResponse.status, 200);
    assert.deepEqual(Buffer.from(await fileResponse.arrayBuffer()), Buffer.from("abcdef"));
    assert.ok(fileResponse.headers.get("content-disposition").includes('filename="<unsafe>.txt"'));

    const emptyFile = await fetch(`${baseUrl}/api/transfers/${token}/files/${plan.files[1].id}`);
    assert.equal(emptyFile.status, 200);
    assert.equal((await emptyFile.arrayBuffer()).byteLength, 0);
  });
});

test("accepts multipart files and returns a downloadable share link", async () => {
  await withApi({ maximumFileBytes: 64 }, async (baseUrl, storageDirectory) => {
    const formData = new FormData();
    formData.append("folderName", "Multipart folder");
    formData.append("files", new Blob([Buffer.from("multipart data")]), "../notes.txt");
    formData.append("files", new Blob([Buffer.from("second file")]), "second.txt");

    const response = await fetch(`${baseUrl}/upload`, { method: "POST", body: formData });
    assert.equal(response.status, 201);
    const { shareUrl } = await response.json();
    assert.match(shareUrl, /^https:\/\/files\.example\.test\/share\/[A-Za-z0-9_-]{43}$/);

    const token = new URL(shareUrl).pathname.split("/").at(-1);
    const sharePage = await fetch(`${baseUrl}/share/${token}`);
    const html = await sharePage.text();
    assert.match(html, /Multipart folder/);
    assert.match(html, /notes\.txt/);

    const manifestPath = path.join(storageDirectory, "shares", token, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    assert.deepEqual(manifest.files.map((file) => file.name), ["notes.txt", "second.txt"]);
    const downloaded = await fetch(`${baseUrl}/api/transfers/${token}/files/${manifest.files[0].id}`);
    assert.equal(await downloaded.text(), "multipart data");
  });
});

test("rejects malformed or oversized multipart uploads without keeping partial data", async () => {
  await withApi({}, async (baseUrl, storageDirectory) => {
    const formData = new FormData();
    formData.append("notFiles", new Blob([Buffer.from("unexpected")]), "unexpected.txt");
    const response = await fetch(`${baseUrl}/upload`, { method: "POST", body: formData });
    assert.equal(response.status, 400);
    assert.deepEqual(await readdir(path.join(storageDirectory, ".incoming")), []);
  });

  await withApi({}, async (baseUrl, storageDirectory) => {
    const formData = new FormData();
    formData.append("files", new Blob([Buffer.alloc(9)]), "too-large.bin");
    const response = await fetch(`${baseUrl}/upload`, { method: "POST", body: formData });
    assert.equal(response.status, 413);
    assert.deepEqual(await readdir(path.join(storageDirectory, ".incoming")), []);
  });
});

test("enforces the disk reserve during multipart uploads", async () => {
  await withApi({ minimumFreeBytes: 4, getAvailableBytes: async () => 5 }, async (baseUrl, storageDirectory) => {
    const formData = new FormData();
    formData.append("files", new Blob([Buffer.from("data")]), "file.txt");
    const response = await fetch(`${baseUrl}/upload`, { method: "POST", body: formData });
    assert.equal(response.status, 507);
    assert.deepEqual(await readdir(path.join(storageDirectory, ".incoming")), []);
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
    const creation = await createTransfer(baseUrl, [{ name: "file.bin", size: 0 }]);
    assert.equal(creation.status, 503);

    const formData = new FormData();
    formData.append("files", new Blob([Buffer.from("file")]), "file.txt");
    const multipart = await fetch(`${baseUrl}/upload`, { method: "POST", body: formData });
    assert.equal(multipart.status, 503);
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
