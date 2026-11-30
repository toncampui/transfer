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
      shareUrl: "https://transfer.tonicamacho.pro/share/example"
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
  assert.deepEqual(result, { shareUrl: "https://transfer.tonicamacho.pro/share/example" });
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
