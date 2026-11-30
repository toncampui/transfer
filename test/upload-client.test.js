import assert from "node:assert/strict";
import { File } from "node:buffer";
import { test } from "node:test";
import { API_BASE_URL, pujarArxius, UploadError } from "../dist/client/upload.js";

test("sends selected files as multipart form data and returns the share link", async () => {
  const files = [
    new File(["abcdefgh"], "first.txt", { type: "text/plain" }),
    new File(["xy"], "second.txt", { type: "text/plain" })
  ];
  const requests = [];
  const fetchRequest = async (url, options) => {
    requests.push({ url, options });
    return new Response(JSON.stringify({
      shareUrl: "https://transfer.tonicamacho.pro/share/example",
      notificationSent: true
    }), { status: 201 });
  };

  const result = await pujarArxius(files, "Test folder", fetchRequest);

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, `${API_BASE_URL}/upload`);
  assert.equal(requests[0].options.method, "POST");
  assert.ok(requests[0].options.body instanceof FormData);
  assert.equal(requests[0].options.body.get("folderName"), "Test folder");
  const uploadedFiles = requests[0].options.body.getAll("files");
  assert.equal(uploadedFiles.length, 2);
  assert.ok(uploadedFiles.every((file) => file instanceof File));
  assert.deepEqual(uploadedFiles.map(({ name }) => name), ["first.txt", "second.txt"]);
  assert.deepEqual(await Promise.all(uploadedFiles.map((file) => file.text())), ["abcdefgh", "xy"]);
  assert.deepEqual(result, {
    shareUrl: "https://transfer.tonicamacho.pro/share/example",
    notificationSent: true
  });
});

test("reports multipart upload progress", async () => {
  const previousXhr = globalThis.XMLHttpRequest;
  const progress = [];
  const requests = [];

  class MockXMLHttpRequest {
    upload = {
      listeners: new Map(),
      addEventListener: (type, listener) => this.upload.listeners.set(type, listener)
    };
    listeners = new Map();
    status = 201;
    statusText = "Created";
    responseText = JSON.stringify({ shareUrl: "https://transfer.tonicamacho.pro/share/progress" });
    responseType = "";

    addEventListener(type, listener) {
      this.listeners.set(type, listener);
    }

    open(method, url) {
      this.method = method;
      this.url = url;
    }

    getResponseHeader() {
      return "application/json";
    }

    send(body) {
      this.body = body;
      requests.push(this);
      this.upload.listeners.get("progress")({ lengthComputable: true, loaded: 25, total: 100 });
      this.listeners.get("load")();
    }
  }

  globalThis.XMLHttpRequest = MockXMLHttpRequest;
  try {
    const result = await pujarArxius(
      [new File(["data"], "file.txt")],
      "Test folder",
      fetch,
      (value) => progress.push(value)
    );

    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, "POST");
    assert.equal(requests[0].url, `${API_BASE_URL}/upload`);
    assert.ok(requests[0].body instanceof FormData);
    assert.deepEqual(progress, [{ percentage: 25, uploadedBytes: 25, totalBytes: 100 }]);
    assert.equal(result.shareUrl, "https://transfer.tonicamacho.pro/share/progress");
  } finally {
    if (previousXhr) globalThis.XMLHttpRequest = previousXhr;
    else delete globalThis.XMLHttpRequest;
  }
});

test("surfaces API errors and their status", async () => {
  const fetchRequest = async () => new Response(JSON.stringify({
    error: "Not enough free storage space."
  }), { status: 507 });

  await assert.rejects(
    () => pujarArxius([new File(["data"], "file.txt")], "Test folder", fetchRequest),
    (error) => error instanceof UploadError &&
      error.status === 507 &&
      error.message === "Not enough free storage space."
  );
});

test("rejects a successful response without a share URL", async () => {
  const fetchRequest = async () => new Response(JSON.stringify({ ok: true }), { status: 201 });

  await assert.rejects(
    () => pujarArxius([new File(["data"], "file.txt")], "Test folder", fetchRequest),
    /no ha confirmat l'enllaç/
  );
});
