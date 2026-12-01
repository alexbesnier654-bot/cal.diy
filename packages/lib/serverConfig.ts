import type SendmailTransport from "nodemailer/lib/sendmail-transport";
import type SMTPConnection from "nodemailer/lib/smtp-connection";

import { isENVDev } from "@calcom/lib/env";

import { getAdditionalEmailHeaders } from "./getAdditionalEmailHeaders";

/*
 * Klyp patch: send emails through the Resend HTTPS API instead of SMTP.
 * Some hosts (Railway Hobby, for instance) block every outbound SMTP connection.
 * Enabled only when RESEND_API_KEY is set and RESEND_USE_HTTP_API=1.
 * Nodemailer accepts any object exposing a send() method as a transport.
 */
type MailAddress = { name?: string; address: string };
type MailAttachment = { filename?: string; content?: unknown; encoding?: string; contentType?: string };
type NormalizedMail = {
  subject?: string;
  html?: unknown;
  text?: unknown;
  attachments?: MailAttachment[];
  icalEvent?: { filename?: string; content?: unknown; encoding?: string; method?: string };
  normalizedHeaders?: Record<string, unknown>;
  envelope?: unknown;
};
type NodemailerMail = {
  message: { getAddresses: () => Record<string, MailAddress[] | undefined> };
  normalize: (callback: (err: Error | null, data: NormalizedMail) => void) => void;
};
type SendCallback = (err: Error | null, info?: unknown) => void;

function formatAddress(entry: MailAddress): string {
  const name = (entry.name || "").replace(/["\\\r\n]/g, "").trim();
  return name ? `"${name}" <${entry.address}>` : entry.address;
}

function toBase64(content: unknown, encoding?: string): string {
  if (encoding === "base64" && typeof content === "string") return content;
  if (Buffer.isBuffer(content)) return content.toString("base64");
  return Buffer.from(String(content ?? ""), "utf8").toString("base64");
}

function resendHttpTransport(apiKey: string) {
  return {
    name: "resend-http",
    version: "1.0.0",
    send(mail: NodemailerMail, callback: SendCallback) {
      const addresses = mail.message.getAddresses();
      const list = (key: string) => (addresses[key] || []).map(formatAddress);

      mail.normalize(async (normalizeError, data) => {
        if (normalizeError) return callback(normalizeError);
        try {
          const attachments = (data.attachments || [])
            .filter((attachment) => attachment && attachment.content !== undefined)
            .map((attachment) => ({
              filename: attachment.filename || "attachment",
              content: toBase64(attachment.content, attachment.encoding),
              ...(attachment.contentType ? { content_type: attachment.contentType } : {}),
            }));

          const ical = data.icalEvent;
          if (ical && ical.content) {
            const method = String(ical.method || "REQUEST").toUpperCase();
            attachments.push({
              filename: ical.filename || "invite.ics",
              content: toBase64(ical.content, ical.encoding),
              content_type: `text/calendar; charset=utf-8; method=${method}`,
            });
          }

          const headers: Record<string, string> = {};
          Object.entries(data.normalizedHeaders || {}).forEach(([key, value]) => {
            if (value !== undefined && value !== null && value !== "") headers[key] = String(value);
          });

          const to = list("to");
          const cc = list("cc");
          const bcc = list("bcc");
          const replyTo = list("reply-to");
          const body = {
            from: list("from")[0],
            to,
            ...(cc.length ? { cc } : {}),
            ...(bcc.length ? { bcc } : {}),
            ...(replyTo.length ? { reply_to: replyTo } : {}),
            subject: data.subject || "",
            ...(typeof data.html === "string" ? { html: data.html } : {}),
            ...(typeof data.text === "string" ? { text: data.text } : {}),
            ...(Object.keys(headers).length ? { headers } : {}),
            ...(attachments.length ? { attachments } : {}),
          };

          const response = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
            body: JSON.stringify(body),
          });
          const result = (await response.json().catch(() => ({}))) as { id?: string; message?: string };
          if (!response.ok) {
            return callback(new Error(`Resend API error ${response.status}: ${result.message || "unknown"}`));
          }
          return callback(null, {
            messageId: result.id,
            envelope: data.envelope,
            accepted: [...to, ...cc, ...bcc],
            rejected: [],
            response: `resend:${result.id}`,
          });
        } catch (error) {
          return callback(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },
  };
}

function detectTransport(): SendmailTransport.Options | SMTPConnection.Options | string {
  if (process.env.RESEND_API_KEY && process.env.RESEND_USE_HTTP_API === "1") {
    // Cast: nodemailer.createTransport() uses an object with a send() method as the transport itself.
    return resendHttpTransport(process.env.RESEND_API_KEY) as unknown as SMTPConnection.Options;
  }

  if (process.env.RESEND_API_KEY) {
    const transport = {
      host: "smtp.resend.com",
      secure: true,
      port: 465,
      auth: {
        user: "resend",
        pass: process.env.RESEND_API_KEY,
      },
    };

    return transport;
  }

  if (process.env.EMAIL_SERVER) {
    return process.env.EMAIL_SERVER;
  }

  if (process.env.EMAIL_SERVER_HOST) {
    const port = parseInt(process.env.EMAIL_SERVER_PORT || "");
    const auth =
      process.env.EMAIL_SERVER_USER && process.env.EMAIL_SERVER_PASSWORD
        ? {
            user: process.env.EMAIL_SERVER_USER,
            pass: process.env.EMAIL_SERVER_PASSWORD,
          }
        : undefined;

    const transport = {
      host: process.env.EMAIL_SERVER_HOST,
      port,
      auth,
      secure: port === 465,
      tls: {
        rejectUnauthorized: !isENVDev,
      },
    };

    return transport;
  }

  return {
    sendmail: true,
    newline: "unix",
    path: "/usr/sbin/sendmail",
  };
}

export const serverConfig = {
  transport: detectTransport(),
  from: process.env.EMAIL_FROM,
  headers: getAdditionalEmailHeaders()[process.env.EMAIL_SERVER_HOST || ""] || undefined,
};
