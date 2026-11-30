import { mkdir } from "node:fs/promises";
import { createApp, cleanIncompleteUploads } from "./app.js";

const uploadDirectory: string = process.env.UPLOAD_DIR ?? "./data/uploads";
const host: string = process.env.HOST ?? "127.0.0.1";
const port: number = Number(process.env.PORT ?? 3000);

await mkdir(uploadDirectory, { recursive: true });
await cleanIncompleteUploads(uploadDirectory);
const cleanupTimer = setInterval(() => {
  cleanIncompleteUploads(uploadDirectory).catch((error) => console.error("Incomplete upload cleanup failed.", error));
}, 60 * 60 * 1000);
cleanupTimer.unref();

const app = createApp();
app.listen(port, host, () => {
  console.log(`Transfer API listening on http://${host}:${port}`);
});
