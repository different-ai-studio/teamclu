// services/fc/src/lib/notification-text.ts
//
// Message text as a system notification shows it, for push channels whose
// device cannot rewrite the body itself. iOS has a notification service
// extension (AMUXCore `NotificationPreview.plain`) that turns `preview` into
// plain text on the phone; an Android notification sent through Aliyun EMAS
// is drawn by the OS or a vendor push service exactly as FC sends it, so the
// same cleanup has to happen here.

const LEADING_MENTION_LINE = /^\[Mentioned (?:agents|humans): ([^\]]*)\][ \t]*\r?\n?/;
const INLINE_CHIP = /\[(Mentioned|Skill|Role|Command): ([^\]]+)\]/g;

const at = (name: string) => (name.startsWith('@') ? name : `@${name}`);

function chipName(raw: string): string {
  const trimmed = raw.trim();
  const i = trimmed.indexOf('|instruction:');
  return i < 0 ? trimmed : trimmed.slice(0, i).trim();
}

function splitNames(list: string): string[] {
  return list.split(',').map((n) => n.trim()).filter(Boolean);
}

/**
 * Mention scaffolding read as `@Name` (the desktop composer's tokens — see
 * apps/expo mention-display.ts / iOS MentionDisplayText), `|instruction:`
 * payloads dropped, `[Skill: x]` and friends as `/x`.
 */
export function mentionPlainText(raw: string): string {
  let body = String(raw ?? '');
  const leading: string[] = [];
  for (let m = LEADING_MENTION_LINE.exec(body); m; m = LEADING_MENTION_LINE.exec(body)) {
    leading.push(...splitNames(m[1]));
    body = body.slice(m[0].length);
  }
  body = body.replace(INLINE_CHIP, (_all, label: string, inner: string) => {
    const name = chipName(inner);
    if (!name) return '';
    return label === 'Mentioned' ? splitNames(name).map(at).join(' ') : `/${name}`;
  });
  const prefix = leading.map(at).join(' ');
  return prefix ? `${prefix} ${body.replace(/^\s+/, '')}`.trim() : body;
}

/**
 * Mentions as `@Name`, Markdown marks dropped, whitespace folded onto one line,
 * capped at `limit` characters.
 */
export function notificationPlainText(content: unknown, limit = 80): string {
  let s = mentionPlainText(String(content ?? ''));
  s = s
    // Fenced code: keep the code, lose the fences.
    .replace(/^\s*```[^\n]*\n?/gm, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>)\s*/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '• ')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/(?<![\w*])\*(?=\S)([^*\n]+?)(?<=\S)\*(?![\w*])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > limit ? `${s.slice(0, limit - 1).trimEnd()}…` : s;
}
