/**
 * DSH 原生 @session mention 序列化与配额校验工具（v2.1 P0-5）：
 * - 解析输入框中已存在的 `dsh-session:<base64url>` mention，避免总引用数超过宿主 maxReferences 导致已接受的 turn 终止
 * - 严格转义 label 中的 `[` `]` `(` `)` 与换行（如 `排查 API 网关超时问题 (1)`）
 */

const MENTION_ID_RE = /dsh-session:([A-Za-z0-9_-]+)/g;

export function encodeSessionIdBase64Url(sessionId: string): string {
  return Buffer.from(sessionId, "utf8").toString("base64url");
}

export function decodeSessionIdBase64Url(encoded: string): string {
  try {
    return Buffer.from(encoded, "base64url").toString("utf8");
  } catch {
    return encoded;
  }
}

/**
 * 提取当前输入框文本中已存在的所有原生 @session mention（返回去重后的 sessionId 集合）
 */
export function extractExistingMentionIds(inputText: string): Set<string> {
  const ids = new Set<string>();
  if (!inputText) return ids;
  for (const match of inputText.matchAll(MENTION_ID_RE)) {
    if (match[1]) ids.add(decodeSessionIdBase64Url(match[1]));
  }
  return ids;
}

/**
 * 安全转义 mention 显示标签，防止破坏 Markdown 链接结构
 */
export function escapeMentionLabel(label: string): string {
  return label
    .replace(/[\r\n]+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)")
    .trim()
    .slice(0, 80);
}

/**
 * 生成 DSH 原生规范 mention 字符串：`@[label](dsh-session:<base64url-id>)`
 */
export function formatNativeSessionMention(sessionId: string, label: string): string {
  const safeLabel = escapeMentionLabel(label || sessionId);
  const encoded = encodeSessionIdBase64Url(sessionId);
  return `@[${safeLabel}](dsh-session:${encoded})`;
}

export interface MentionQuotaCheck {
  maxReferences: number;
  existingIds: string[];
  toInsert: Array<{ sessionId: string; label: string }>;
  skippedDuplicates: string[];
  remainingAfterInsert: number;
  exceeded: boolean;
  formattedText: string;
}

/**
 * 在插入输入框之前严格检查剩余额度，过滤重复项与当前会话
 */
export function planMentionInsertion(params: {
  currentInputText: string;
  currentSessionId: string;
  selected: Array<{ sessionId: string; label: string }>;
  maxReferences: number;
}): MentionQuotaCheck {
  const existing = extractExistingMentionIds(params.currentInputText);
  const toInsert: Array<{ sessionId: string; label: string }> = [];
  const skippedDuplicates: string[] = [];
  const seenNew = new Set<string>();

  for (const item of params.selected) {
    if (item.sessionId === params.currentSessionId) continue;
    if (existing.has(item.sessionId) || seenNew.has(item.sessionId)) {
      skippedDuplicates.push(item.sessionId);
      continue;
    }
    seenNew.add(item.sessionId);
    toInsert.push(item);
  }

  const totalUnique = existing.size + toInsert.length;
  const exceeded = totalUnique > params.maxReferences;
  const remainingAfterInsert = Math.max(0, params.maxReferences - totalUnique);
  const formattedText = exceeded
    ? ""
    : toInsert.map((i) => formatNativeSessionMention(i.sessionId, i.label)).join(" ");

  return {
    maxReferences: params.maxReferences,
    existingIds: [...existing],
    toInsert,
    skippedDuplicates,
    remainingAfterInsert,
    exceeded,
    formattedText,
  };
}
