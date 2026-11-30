import assert from "node:assert/strict";
import { File } from "node:buffer";
import { test } from "node:test";
import { pujarArxius, UPLOAD_ENDPOINT } from "../dist/client/upload.js";

test("posts every selected file as multipart FormData under the files field", async () => {
  const files = [
    new File(["first"], "first.txt", { type: "text/plain" }),
    new File(["second"], "second.txt", { type: "text/plain" })
  ];
  let capturedUrl;
  let capturedOptions;
  const fetchRequest = async (url, options) => {
    capturedUrl = url;
    capturedOptions = options;
    return new Response(JSON.stringify({ shareUrl: "https://api.transfer.tonicamacho.pro/share/example" }), {
      status: 201,
      headers: { "Content-Type": "application/json" }
    });
  };

  const result = await pujarArxius(files, "Test folder", fetchRequest);

  assert.equal(capturedUrl, UPLOAD_ENDPOINT);
  assert.equal(capturedOptions.method, "POST");
  assert.ok(capturedOptions.body instanceof FormData);
  assert.equal(capturedOptions.body.get("folderName"), "Test folder");
  const uploadedFiles = capturedOptions.body.getAll("files");
  assert.deepEqual(uploadedFiles.map((file) => file.name), ["first.txt", "second.txt"]);
  assert.deepEqual(await Promise.all(uploadedFiles.map((file) => file.text())), ["first", "second"]);
  assert.deepEqual(result, { shareUrl: "https://api.transfer.tonicamacho.pro/share/example" });
});

test("reports the HTTP status when the upload API rejects a form", async () => {
  const file = new File(["content"], "file.txt");
  const fetchRequest = async () => new Response(null, { status: 413 });

  await assert.rejects(
    () => pujarArxius([file], "Test folder", fetchRequest),
    /Error en la pujada: 413/
  );
});
