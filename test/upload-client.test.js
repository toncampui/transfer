import assert from "node:assert/strict";
import { File } from "node:buffer";
import { test } from "node:test";
import { API_BASE_URL, pujarArxius, UploadError } from "../dist/client/upload.js";

test("creates a transfer, uploads every chunk, and returns the completed share link", async () => {
  const files = [
    new File(["abcdefgh"], "first.txt", { type: "text/plain" }),
    new File(["xy"], "second.txt", { type: "text/plain" })
  ];
  const session = {
    uploadId: "a".repeat(32),
    chunkSize: 4,
    shareUrl: "https://transfer.tonicamacho.pro/share/example",
    files: [
      { id: "b".repeat(32), chunkCount: 2 },
      { id: "c".repeat(32), chunkCount: 1 }
    ]
  };
  const responses = [
    new Response(JSON.stringify(session), { status: 201 }),
    new Response(null, { status: 204 }),
    new Response(null, { status: 204 }),
    new Response(null, { status: 204 }),
    new Response(JSON.stringify({ shareUrl: "https://transfer.tonicamacho.pro/share/example" }), { status: 201 })
  ];
  const requests = [];
  const fetchRequest = async (url, options) => {
    requests.push({ url, options });
    const response = responses.shift();
    assert.ok(response);
    return response;
  };
  const progress = [];

  const result = await pujarArxius(files, "Test folder", fetchRequest, (value) => progress.push(value));

  assert.equal(requests[0].url, `${API_BASE_URL}/api/transfers`);
  assert.equal(requests[0].options.method, "POST");
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    folderName: "Test folder",
    files: [{ name: "first.txt", size: 8 }, { name: "second.txt", size: 2 }]
  });
  assert.deepEqual(requests.slice(1, 4).map(({ url }) => url), [
    `${API_BASE_URL}/api/transfers/${session.uploadId}/files/${session.files[0].id}/chunks/0`,
    `${API_BASE_URL}/api/transfers/${session.uploadId}/files/${session.files[0].id}/chunks/1`,
    `${API_BASE_URL}/api/transfers/${session.uploadId}/files/${session.files[1].id}/chunks/0`
  ]);
  assert.deepEqual(
    await Promise.all(requests.slice(1, 4).map(({ options }) => options.body.text())),
    ["abcd", "efgh", "xy"]
  );
  assert.ok(requests.slice(1, 4).every(({ options }) =>
    options.method === "PUT" && options.headers["Content-Type"] === "application/octet-stream"
  ));
  assert.equal(requests[4].url, `${API_BASE_URL}/api/transfers/${session.uploadId}/complete`);
  assert.equal(requests[4].options.method, "POST");
  assert.deepEqual(result, { shareUrl: "https://transfer.tonicamacho.pro/share/example" });
  assert.deepEqual(progress.map(({ percentage }) => percentage), [40, 80, 100, 100]);
  assert.equal(progress.at(-1).phase, "finalizing");
});

test("uploads an empty file as one empty chunk", async () => {
  const file = new File([], "empty.bin");
  const session = {
    uploadId: "d".repeat(32),
    chunkSize: 4,
    files: [{ id: "e".repeat(32), chunkCount: 1 }]
  };
  const responses = [
    new Response(JSON.stringify(session), { status: 201 }),
    new Response(null, { status: 204 }),
    new Response(JSON.stringify({ shareUrl: "https://transfer.tonicamacho.pro/share/empty" }), { status: 201 })
  ];
  const requests = [];
  const fetchRequest = async (url, options) => {
    requests.push({ url, options });
    return responses.shift();
  };

  await pujarArxius([file], "Empty folder", fetchRequest);

  assert.equal(requests[1].options.body.size, 0);
  assert.match(requests[1].url, /\/chunks\/0$/);
});

test("retries a chunk after a lost response", async () => {
  const file = new File(["data"], "file.txt");
  const session = {
    uploadId: "4".repeat(32),
    chunkSize: 4,
    files: [{ id: "5".repeat(32), chunkCount: 1 }]
  };
  let chunkAttempts = 0;
  const fetchRequest = async (url, options) => {
    if (url.endsWith("/api/transfers")) {
      return new Response(JSON.stringify(session), { status: 201 });
    }
    if (options.method === "PUT") {
      chunkAttempts += 1;
      if (chunkAttempts === 1) throw new TypeError("Connection closed after receiving the chunk.");
      return new Response(null, { status: 204 });
    }
    return new Response(JSON.stringify({ shareUrl: "https://transfer.tonicamacho.pro/share/retried" }), {
      status: 201
    });
  };

  const result = await pujarArxius([file], "Test folder", fetchRequest);

  assert.equal(chunkAttempts, 2);
  assert.equal(result.shareUrl, "https://transfer.tonicamacho.pro/share/retried");
});

test("confirms a published share link when the completion response is lost", async () => {
  const file = new File(["data"], "file.txt");
  const shareUrl = "https://transfer.tonicamacho.pro/share/recovered";
  const session = {
    uploadId: "2".repeat(32),
    chunkSize: 4,
    shareUrl,
    files: [{ id: "3".repeat(32), chunkCount: 1 }]
  };
  let probes = 0;
  const requests = [];
  const fetchRequest = async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith("/api/transfers")) {
      return new Response(JSON.stringify(session), { status: 201 });
    }
    if (options.method === "PUT") return new Response(null, { status: 204 });
    if (url.endsWith("/complete")) throw new TypeError("Connection closed after completion.");
    if (url === shareUrl && options.method === "HEAD") {
      probes += 1;
      return new Response(null, { status: probes === 1 ? 404 : 200 });
    }
    throw new Error(`Unexpected request: ${options.method} ${url}`);
  };

  const result = await pujarArxius([file], "Test folder", fetchRequest);

  assert.deepEqual(result, { shareUrl });
  assert.equal(probes, 2);
  assert.equal(requests.at(-3).options.method, "POST");
  assert.deepEqual(requests.at(-1), {
    url: shareUrl,
    options: { method: "HEAD", cache: "no-store" }
  });
});

test("surfaces API errors and their status when a chunk fails", async () => {
  const file = new File(["data"], "file.txt");
  const session = {
    uploadId: "f".repeat(32),
    chunkSize: 4,
    files: [{ id: "1".repeat(32), chunkCount: 1 }]
  };
  const requests = [];
  const fetchRequest = async (url, options) => {
    requests.push({ url, options });
    if (requests.length === 1) return new Response(JSON.stringify(session), { status: 201 });
    return new Response(JSON.stringify({ error: "Not enough free storage space." }), { status: 507 });
  };

  await assert.rejects(
    () => pujarArxius([file], "Test folder", fetchRequest),
    (error) => error instanceof UploadError &&
      error.status === 507 &&
      error.message === "Not enough free storage space."
  );
  assert.equal(requests.length, 2);
});
