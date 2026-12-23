import nodemailer, { type Transporter } from 'nodemailer';
import { config } from '../../config/index.js';
import { logger } from '../../config/logger.js';
import type { MailContent } from './templates.js';

export interface SentMail extends MailContent {
  to: string;
}

/** In the test environment emails are captured here instead of being sent. */
export const testOutbox: SentMail[] = [];
/** Test-only: number of upcoming sends that fail (to exercise retry handling). No effect outside tests. */
export const testMailControl = { failNext: 0 };

let transporter: Transporter | null = null;
if (!config.isTest && config.mail.host) {
  transporter = nodemailer.createTransport({
    host: config.mail.host,
    port: config.mail.port,
    secure: config.mail.port === 465,
    ...(config.mail.user && config.mail.password ? { auth: { user: config.mail.user, pass: config.mail.password } } : {}),
  });
}

export async function sendMail(to: string, content: MailContent): Promise<void> {
  if (config.isTest) {
    if (testMailControl.failNext > 0) {
      testMailControl.failNext--;
      throw new Error('SMTP unavailable (simulated)');
    }
    testOutbox.push({ to, ...content });
    return;
  }
  if (!transporter) {
    // Development without SMTP_HOST: show the email in the log so flows can still be tested.
    logger.warn({ to, subject: content.subject }, 'SMTP_HOST not configured – email not sent');
    if (config.isDev) logger.info(`[dev mail] ${content.subject}\n${content.text}`);
    return;
  }
  await transporter.sendMail({ from: config.mail.from, to, subject: content.subject, text: content.text, html: content.html });
}

/** Fire-and-forget: mail failures are logged but never break (or slow down) the request. */
export function queueMail(to: string, content: MailContent): void {
  sendMail(to, content).catch((err: unknown) => logger.error({ err, subject: content.subject }, 'failed to send email'));
}
