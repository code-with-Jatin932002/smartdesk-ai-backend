const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export interface MailContent {
  subject: string;
  text: string;
  html: string;
}

function layout(title: string, body: string, actionUrl: string, actionLabel: string, footnote: string): string {
  return `<!doctype html><html><body style="font-family:Arial,sans-serif;background:#f1f5f9;padding:24px">
<div style="max-width:520px;margin:auto;background:#fff;border-radius:8px;padding:32px">
<h2 style="margin-top:0;color:#0f172a">${escapeHtml(title)}</h2>
<p style="color:#334155">${body}</p>
<p style="margin:28px 0"><a href="${escapeHtml(actionUrl)}" style="background:#2563eb;color:#fff;padding:12px 20px;border-radius:6px;text-decoration:none">${escapeHtml(actionLabel)}</a></p>
<p style="color:#64748b;font-size:13px">${escapeHtml(footnote)}</p>
</div></body></html>`;
}

export function verifyEmailTemplate(firstName: string, url: string, ttlHours: number): MailContent {
  return {
    subject: 'Verify your SmartDesk AI email',
    text: `Hi ${firstName},\n\nConfirm your email address: ${url}\n\nThis link expires in ${ttlHours} hours.`,
    html: layout(
      'Confirm your email',
      `Hi ${escapeHtml(firstName)}, please confirm your email address to finish setting up SmartDesk AI.`,
      url,
      'Verify email',
      `This link expires in ${ttlHours} hours. If you did not create an account, ignore this email.`,
    ),
  };
}

export function resetPasswordTemplate(firstName: string, url: string, ttlMinutes: number): MailContent {
  return {
    subject: 'Reset your SmartDesk AI password',
    text: `Hi ${firstName},\n\nReset your password: ${url}\n\nThis link expires in ${ttlMinutes} minutes. If you did not request it, ignore this email.`,
    html: layout(
      'Reset your password',
      `Hi ${escapeHtml(firstName)}, we received a request to reset your password.`,
      url,
      'Reset password',
      `This link expires in ${ttlMinutes} minutes and can be used once. If you did not request it, you can safely ignore this email.`,
    ),
  };
}

export function invitationTemplate(params: {
  organizationName: string;
  inviterName: string;
  roleLabel: string;
  url: string;
  ttlDays: number;
}): MailContent {
  const { organizationName, inviterName, roleLabel, url, ttlDays } = params;
  return {
    subject: `You're invited to join ${organizationName} on SmartDesk AI`,
    text: `${inviterName} invited you to join ${organizationName} on SmartDesk AI as ${roleLabel}.\n\nAccept the invitation: ${url}\n\nThis invitation expires in ${ttlDays} days.`,
    html: layout(
      `Join ${organizationName}`,
      `${escapeHtml(inviterName)} invited you to join <strong>${escapeHtml(organizationName)}</strong> on SmartDesk AI as <strong>${escapeHtml(roleLabel)}</strong>.`,
      url,
      'Accept invitation',
      `This invitation expires in ${ttlDays} days. If you were not expecting it, you can ignore this email.`,
    ),
  };
}
