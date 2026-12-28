/**
 * DSH 原生 @session mention 序列化与配额校验工具（v2.1 P0-5）：
 * - 解析输入框中已存在的 `dsh-session:<base64url>` mention，避免总引用数超过宿主 maxReferences 导致已接受的 turn 终止
 * - 严格转义 label 中的 `[` `]` `(` `)` 与换行（如 `排查 API 网关超时问题 (1)`）
 */

const MENTION_ID_RE = /dsh-session:([A-Za-z0-9_-]+)/g;

/**
 * 按 DSH 官方 `@deepseek-ai/dsh-session-reference/src/grammar.ts` 规范编码会话 ID：
 * `base64url(JSON.stringify(sessionId))`（带 JSON 引号，确保宿主 `decodeSessionReferenceUri` 校验通过）
 */
export function encodeSessionIdBase64Url(sessionId: string): string {
  return Buffer.from(JSON.stringify(sessionId), "utf8").toString("base64url");
}

/**
 * 解码 `dsh-session:` URI 中的会话 ID：
 * - 优先按官方规范做 `JSON.parse`（解析 `"session-..."`）
 * - 向后兼容历史旧草稿中未带 JSON 引号的原始 base64url UTF-8 编码
 */
export function decodeSessionIdBase64Url(encoded: string): string {
  try {
    const raw = Buffer.from(encoded, "base64url").toString("utf8");
    if (raw.startsWith('"') && raw.endsWith('"')) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed === "string") return parsed;
      } catch {
        // Fallback to legacy raw UTF-8 decoding
      }
    }
    return raw;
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
  // 先按 Unicode 码点截断到 80 字符，再执行转义：防止把转义序列 `\]` / `\\` 或 emoji 代理对从中间劈断
  const truncated = Array.from(label.replace(/[\r\n]+/g, " ").trim())
    .slice(0, 80)
    .join("");
  return truncated
    .replace(/\\/g, "\\\\")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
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
  const safeMax =
    typeof params.maxReferences === "number" && Number.isFinite(params.maxReferences)
      ? Math.max(1, Math.min(20, Math.floor(params.maxReferences)))
      : 3;
  const existing = extractExistingMentionIds(params.currentInputText);
  const toInsert: Array<{ sessionId: string; label: string }> = [];
  const skippedDuplicates: string[] = [];
  const seenNew = new Set<string>();

  for (const item of params.selected) {
    const sid = typeof item?.sessionId === "string" ? item.sessionId.trim() : "";
    if (!sid || sid === params.currentSessionId) continue;
    if (existing.has(sid) || seenNew.has(sid)) {
      skippedDuplicates.push(sid);
      continue;
    }
    seenNew.add(sid);
    toInsert.push({ sessionId: sid, label: typeof item.label === "string" ? item.label : sid });
  }

  const totalUnique = existing.size + toInsert.length;
  const exceeded = totalUnique > safeMax;
  const remainingAfterInsert = Math.max(0, safeMax - totalUnique);
  const formattedText = exceeded
    ? ""
    : toInsert.map((i) => formatNativeSessionMention(i.sessionId, i.label)).join(" ");

  return {
    maxReferences: safeMax,
    existingIds: [...existing],
    toInsert,
    skippedDuplicates,
    remainingAfterInsert,
    exceeded,
    formattedText,
  };
}
