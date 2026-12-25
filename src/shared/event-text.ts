import type { DshSessionEventLike } from "../indexer/session-sync.js";

/**
 * 归一化工作区路径（统一反斜杠为正斜杠、去除尾部多余斜杠、Windows 盘符前缀小写），用于跨平台 opt-out 一致比对
 */
export function normalizeWorkspacePath(wsPath: string): string {
  const clean = wsPath.replace(/\\/g, "/").trim();
  if (!clean) return "";
  if (clean === "/") return "/";
  const trimmed = clean.replace(/\/+$/, "");
  // Windows 盘符路径（如 C:/Users/... 或 C:）统一小写盘符，避免 C:\repo 与 c:\repo 不匹配
  if (/^[A-Za-z]:(?:\/|$)/.test(trimmed)) {
    return `${trimmed[0].toLowerCase()}${trimmed.slice(1)}`;
  }
  return trimmed;
}

/**
 * 跨平台提取路径最后一段（兼容 POSIX `/` 与 Windows `\`）
 */
export function basenameAnyPath(p: string): string {
  if (!p) return "";
  const parts = p.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] || p;
}

/**
 * 归一化协同 Agent 标识（避免 agy 与 antigravity 拆成两个分组）
 */
export function canonicalizeAgentKey(agent: string): string {
  const norm = agent.trim().toLowerCase();
  if (norm === "antigravity") return "agy";
  return norm;
}

/**
 * 统一凭证脱敏：
 * - 覆盖 PEM 私钥、JWT、主流云/平台前缀（AKIA / AIza / sk- / sk_live_ / ghp_ / github_pat_ / glpat- / xoxb- / npm_ / hf_）
 * - 覆盖带认证信息的连接 URL（postgres://user:pass@host）
 * - 覆盖含 +/= 的 Bearer / Basic Token
 * - 覆盖带 token/secret/password/api_key 上下文的十六进制或高熵值（不再误杀普通 Git commit SHA）
 */
export function redactSensitiveTokens(text: string): string {
  if (!text) return "";
  return text
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
      "[已脱敏私钥]",
    )
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[已脱敏JWT]")
    .replace(
      /\b(?:(?:sk|pk|ghp|gho|ghs|ghu|xoxb|xoxp|glpat)-[A-Za-z0-9_-]{16,}|(?:sk_live|sk_test|pk_live|pk_test|github_pat|npm|hf)_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/g,
      "[已脱敏密钥]",
    )
    .replace(
      /(\b(?:https?|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?|amqp|ftp):\/\/[^/\s:@]{1,64}):([^/\s@]{3,128})@/gi,
      "$1:[已脱敏]@",
    )
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._+/=-]{16,}/gi, "$1 [已脱敏]")
    .replace(
      /(\b(?:token|secret|password|passwd|api[_-]?key|access[_-]?key|client[_-]?secret)\b\s*(?:[:=]\s*|\s+)['"]?)([A-Za-z0-9._+/=-]{12,})/gi,
      "$1[已脱敏凭证]",
    );
}

/**
 * 判断一段文本是否属于宿主/插件注入的系统控制或引用导读（避免二次循环抽实体或写摘要）
 */
export function isInjectedMetaText(trimmed: string): boolean {
  const lower = trimmed.toLowerCase();
  return (
    lower.startsWith("the user changed the approval policy") ||
    lower.startsWith("## referenced sessions") ||
    lower.startsWith("<session-weave-references")
  );
}

/**
 * 尝试解包 Conch 外部通知 JSON 信封，仅提取摘要/主题文本，不把指令模板当成会话正文
 */
export function unwrapConchNotificationEnvelope(text: string): string | null {
  if (!text.startsWith("{")) return null;
  if (!text.includes('"instructions"') && !text.includes('"notification"')) return null;
  try {
    const obj = JSON.parse(text) as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of ["topic", "summary", "title", "external_session_title", "message"]) {
      if (typeof obj[key] === "string" && obj[key].trim()) parts.push(obj[key].trim());
    }
    if (obj.notification && typeof obj.notification === "object") {
      const n = obj.notification as Record<string, unknown>;
      for (const key of ["topic", "summary", "title"]) {
        if (typeof n[key] === "string" && n[key].trim()) parts.push(n[key].trim());
      }
    }
    return parts.join(" · ").trim();
  } catch {
    return "";
  }
}

export interface CleanTextOptions {
  collapseCodeBlocks?: boolean;
  collapseWhitespace?: boolean;
}

export function cleanMessageChunk(raw: string, opts: CleanTextOptions = {}): string {
  // 去掉完整及未闭合的 <system-reminder> 块（限制长度防退化）
  let s = raw
    .replace(/<system-reminder(?:\s[^<>]{0,120})?>[\s\S]*?<\/system-reminder>/gi, " ")
    .replace(/<system-reminder(?:\s[^<>]{0,120})?>/gi, " ");
  if (opts.collapseCodeBlocks) {
    s = s.replace(/```[\s\S]*?```/g, " [代码块] ");
  }
  s = opts.collapseWhitespace ? s.replace(/\s+/g, " ").trim() : s.trim();
  if (!s || isInjectedMetaText(s)) return "";

  const unwrapped = unwrapConchNotificationEnvelope(s);
  if (unwrapped !== null) {
    if (!unwrapped) return "";
    const normalized = opts.collapseWhitespace
      ? unwrapped.replace(/\s+/g, " ").trim()
      : unwrapped;
    return redactSensitiveTokens(normalized);
  }
  return redactSensitiveTokens(s);
}

export interface ExtractedEventMessage {
  role: "user" | "assistant";
  chunks: string[];
  text: string;
}

/**
 * 统一解析 DSH 会话事件（兼容 user/message、assistant/message 嵌套 data.message、以及 message 事件）：
 * - 统一拦截 source.kind !== "user"（覆盖 user/message 和 message）
 * - 统一去 <system-reminder>、过滤 ## Referenced Sessions（大小写不敏感）、解包 Conch 信封、脱敏凭证
 */
export function extractSessionEventMessage(
  ev: DshSessionEventLike,
  opts: CleanTextOptions = {},
): ExtractedEventMessage | null {
  if (ev.type !== "user/message" && ev.type !== "assistant/message" && ev.type !== "message") {
    return null;
  }
  const data = ev.data;
  if (!data) return null;

  const msg = (
    ev.type === "assistant/message" && data.message && typeof data.message === "object"
      ? data.message
      : data.message && typeof data.message === "object" && !data.content && !data.text
        ? data.message
        : data
  ) as Record<string, unknown>;

  const role: "user" | "assistant" =
    ev.type === "assistant/message" || msg.role === "assistant" ? "assistant" : "user";

  const source = msg.source as Record<string, unknown> | undefined;
  if (role === "user" && source && typeof source.kind === "string" && source.kind !== "user") {
    return null;
  }

  const rawChunks: string[] = [];
  if (typeof msg.text === "string" && msg.text.trim()) {
    rawChunks.push(msg.text);
  }
  if (Array.isArray(msg.content)) {
    for (const blk of msg.content) {
      if (blk && typeof blk === "object") {
        const b = blk as Record<string, unknown>;
        if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          rawChunks.push(b.text);
        }
      }
    }
  }

  const chunks: string[] = [];
  for (const rc of rawChunks) {
    const clean = cleanMessageChunk(rc, opts);
    if (clean) chunks.push(clean);
  }
  if (chunks.length === 0) return null;

  return {
    role,
    chunks,
    text: chunks.join(opts.collapseWhitespace ? " " : "\n"),
  };
}
