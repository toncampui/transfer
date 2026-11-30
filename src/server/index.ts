import { mkdir } from "node:fs/promises";
import { createApp, cleanArchiveMetadata, cleanIncompleteUploads } from "./app.js";
import { createSmtpUploadNotifier } from "./email.js";

const uploadDirectory: string = process.env.UPLOAD_DIR ?? "./data/uploads";
const host: string = process.env.HOST ?? "127.0.0.1";
const port: number = Number(process.env.PORT ?? 3000);

await mkdir(uploadDirectory, { recursive: true });
await cleanIncompleteUploads(uploadDirectory);
await cleanArchiveMetadata(uploadDirectory);
const cleanupTimer = setInterval(() => {
  cleanIncompleteUploads(uploadDirectory).catch((error) => console.error("Incomplete upload cleanup failed.", error));
  cleanArchiveMetadata(uploadDirectory).catch((error) => console.error("Archive metadata cleanup failed.", error));
}, 60 * 60 * 1000);
cleanupTimer.unref();

const sendUploadNotification = createSmtpUploadNotifier();
if (!sendUploadNotification) {
  console.warn("SMTP_HOST is not configured; upload notification emails are disabled.");
}
const app = createApp(sendUploadNotification ? { sendUploadNotification } : {});
app.listen(port, host, () => {
  console.log(`Transfer API listening on http://${host}:${port}`);
});
