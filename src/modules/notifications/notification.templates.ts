import { config } from '../../config/index.js';
import type { NotificationType } from '../../generated/prisma/enums.js';
import type { MailContent } from '../../services/mail/templates.js';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Link to the ticket in the web app (never contains secrets). */
export const ticketUrl = (ticketId: string) => `${config.clientUrl.replace(/\/$/, '')}/tickets/${ticketId}`;

export function notificationEmail(n: { type: NotificationType; title: string; body: string; ticketId: string | null }, orgName: string): MailContent {
  const link = n.ticketId ? ticketUrl(n.ticketId) : config.clientUrl;
  const subject = `[${orgName}] ${n.title}`.slice(0, 200);
  const text = `${n.title}\n\n${n.body}\n\nOpen in SmartDesk AI: ${link}\n\nYou can change your notification settings in your profile.`;
  const html = `<!doctype html><html><body style="font-family:system-ui,sans-serif;color:#0f172a;line-height:1.5">
<p style="color:#64748b;font-size:12px;margin:0">${esc(orgName)} · SmartDesk AI</p>
<h2 style="margin:8px 0 12px;font-size:18px">${esc(n.title)}</h2>
<p style="white-space:pre-line">${esc(n.body)}</p>
<p><a href="${esc(link)}" style="display:inline-block;background:#4f46e5;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none">Open in SmartDesk AI</a></p>
<p style="color:#94a3b8;font-size:12px">You can change your notification settings in your profile.</p>
</body></html>`;
  return { subject, text, html };
}
