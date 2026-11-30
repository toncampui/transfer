import nodemailer from "nodemailer";

export interface UploadNotification {
  folderName: string;
  shareUrl: string;
  totalSize: string;
  files: { name: string; size: string }[];
}

export type UploadNotificationSender = (notification: UploadNotification) => Promise<void>;

export function createSmtpUploadNotifier(
  environment: NodeJS.ProcessEnv = process.env
): UploadNotificationSender | undefined {
  const host = environment.SMTP_HOST?.trim();
  if (!host) return undefined;

  const port = Number(environment.SMTP_PORT ?? "587");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("SMTP_PORT must be an integer between 1 and 65535.");
  }

  const secureValue = environment.SMTP_SECURE?.trim().toLowerCase();
  if (secureValue && secureValue !== "true" && secureValue !== "false") {
    throw new Error("SMTP_SECURE must be either true or false.");
  }

  const user = environment.SMTP_USER?.trim();
  const pass = environment.SMTP_PASS;
  if (Boolean(user) !== Boolean(pass)) {
    throw new Error("SMTP_USER and SMTP_PASS must be configured together.");
  }
  const from = environment.SMTP_FROM?.trim() || user;
  if (!from) throw new Error("SMTP_FROM or SMTP_USER must be configured.");
  const to = environment.NOTIFICATION_EMAIL?.trim() || "info@tonicamacho.pro";

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: secureValue ? secureValue === "true" : port === 465,
    ...(user && pass ? { auth: { user, pass } } : {}),
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000
  });

  return async (notification) => {
    const fileList = notification.files.map((file) => `- ${file.name} (${file.size})`);
    const text = [
      "S'ha completat una pujada d'arxius.",
      `Carpeta: ${notification.folderName}`,
      `Nombre d'arxius: ${notification.files.length}`,
      `Mida total: ${notification.totalSize}`,
      "",
      "Arxius:",
      ...fileList,
      "",
      `Enllaç per visualitzar i descarregar: ${notification.shareUrl}`
    ].join("\n");

    await transporter.sendMail({
      from,
      to,
      subject: `Nous arxius rebuts: ${notification.folderName}`,
      text
    });
  };
}
