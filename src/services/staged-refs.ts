import type { SqliteGraphStore } from "../store/sqlite-store.js";
import { formatNativeSessionMention } from "./mention.js";
import {
  buildL1ReferenceContextMessage,
  type StagedSessionRef,
} from "./reference-context.js";

export interface StagedRefsManagerDeps {
  store: SqliteGraphStore;
  getEffectiveMaxReferences: () => number;
  isSessionOptOut: (sessionId: string) => boolean;
}

/**
 * 输入区左上角已挂载引用卡片的暂存与分层上下文注入管理器：
 * - 带 100 条 LRU 上限，防 abandoned drafts 堆积
 * - 严格过滤 opt-out 隐私会话
 * - 消除 agent/pre-step 异步拼装期间误删新挂载引用的 TOCTOU 竞态
 */
export class StagedRefsManager {
  private readonly deps: StagedRefsManagerDeps;
  private readonly stagedRefs = new Map<string, StagedSessionRef[]>();
  private readonly boundMessageInjections = new Map<
    string,
    {
      l1Message: Record<string, unknown>;
      fullMentionLine: string;
    }
  >();

  constructor(deps: StagedRefsManagerDeps) {
    this.deps = deps;
  }

  setStagedRefs(targetSessionId: string, refs: StagedSessionRef[]): StagedSessionRef[] {
    const sid = targetSessionId.trim();
    if (!sid) return [];
    const cap = this.deps.getEffectiveMaxReferences();
    const seen = new Set<string>();
    const clean: StagedSessionRef[] = [];
    for (const raw of refs) {
      const refId = typeof raw?.sessionId === "string" ? raw.sessionId.trim() : "";
      if (!refId || refId === sid || seen.has(refId)) continue;
      if (this.deps.isSessionOptOut(refId)) continue;
      seen.add(refId);
      clean.push({
        sessionId: refId,
        label: (typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : refId).slice(0, 80),
        workspaceName:
          typeof raw.workspaceName === "string" && raw.workspaceName.trim()
            ? raw.workspaceName.trim().slice(0, 40)
            : undefined,
        mode: raw.mode === "full" ? "full" : "summary",
      });
      if (clean.length >= cap) break;
    }
    if (clean.length === 0) {
      this.stagedRefs.delete(sid);
    } else {
      this.stagedRefs.delete(sid);
      this.stagedRefs.set(sid, clean);
      while (this.stagedRefs.size > 100) {
        const oldest = this.stagedRefs.keys().next().value;
        if (oldest) this.stagedRefs.delete(oldest);
        else break;
      }
    }
    return clean;
  }

  getStagedRefs(targetSessionId: string): StagedSessionRef[] {
    return [...(this.stagedRefs.get(targetSessionId.trim()) ?? [])];
  }

  getAllReferencedSessionIds(): Set<string> {
    const out = new Set<string>();
    for (const refs of this.stagedRefs.values()) {
      for (const r of refs) {
        if (r.sessionId) out.add(r.sessionId);
      }
    }
    return out;
  }

  async applyToStepMessages(
    targetSessionId: string,
    messages: unknown[],
    opts?: { hasReadTool?: boolean },
  ): Promise<unknown[]> {
    const sid = targetSessionId.trim();
    if (!sid || !Array.isArray(messages) || messages.length === 0) return messages;

    let userIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i] as Record<string, unknown> | undefined;
      const src = m?.source as Record<string, unknown> | undefined;
      if (src?.kind === "user" && Array.isArray(m?.content)) {
        userIdx = i;
        break;
      }
    }
    if (userIdx < 0) return messages;

    const userMsg = messages[userIdx] as Record<string, unknown>;
    const msgId = typeof userMsg.id === "string" && userMsg.id ? `${sid}:${userMsg.id}` : "";

    let binding = msgId ? this.boundMessageInjections.get(msgId) : undefined;
    if (!binding) {
      const pending = this.stagedRefs.get(sid);
      if (!pending || pending.length === 0) return messages;
      const safePending = pending.filter((r) => !this.deps.isSessionOptOut(r.sessionId));
      if (safePending.length === 0) {
        if (this.stagedRefs.get(sid) === pending) this.stagedRefs.delete(sid);
        return messages;
      }

      const l1Message = await buildL1ReferenceContextMessage({
        store: this.deps.store,
        targetSessionId: sid,
        refs: safePending,
        hasReadTool: opts?.hasReadTool !== false,
      });
      const fullMentionLine = safePending
        .filter((r) => r.mode === "full")
        .map((r) => formatNativeSessionMention(r.sessionId, r.label))
        .join(" ");

      // 仅当异步期间用户未重新挂载新引用时才清除，避免 TOCTOU 误删新引用
      if (this.stagedRefs.get(sid) === pending) {
        this.stagedRefs.delete(sid);
      }
      binding = { l1Message, fullMentionLine };
      if (msgId) {
        this.boundMessageInjections.delete(msgId);
        this.boundMessageInjections.set(msgId, binding);
        if (this.boundMessageInjections.size > 60) {
          const oldest = this.boundMessageInjections.keys().next().value;
          if (oldest) this.boundMessageInjections.delete(oldest);
        }
      }
    }

    const nextMessages = [...messages];

    // 1. 若有显式切为「全文」模式的卡片，追加规范 mention 给外层官方 dsh-session-reference 解析
    if (binding.fullMentionLine) {
      const content = [...(userMsg.content as Array<Record<string, unknown>>)];
      const existingText = content
        .filter((b) => b?.type === "text" && typeof b.text === "string")
        .map((b) => String(b.text))
        .join("\n");
      if (!existingText.includes(binding.fullMentionLine)) {
        let lastTextIdx = -1;
        for (let i = content.length - 1; i >= 0; i--) {
          if (content[i]?.type === "text" && typeof content[i]?.text === "string") {
            lastTextIdx = i;
            break;
          }
        }
        if (lastTextIdx >= 0) {
          const prevText = String(content[lastTextIdx].text ?? "");
          content[lastTextIdx] = {
            ...content[lastTextIdx],
            text: prevText.trim()
              ? `${prevText}\n${binding.fullMentionLine}`
              : binding.fullMentionLine,
          };
        } else {
          content.push({ type: "text", text: binding.fullMentionLine });
        }
        nextMessages[userIdx] = {
          ...userMsg,
          content,
        };
      }
    }

    // 2. 紧跟在用户消息之后插入 L1 关系与摘要索引消息（不重复插入）
    const alreadyInjected = nextMessages.some((m) => {
      const rec = m as Record<string, unknown> | undefined;
      return rec?.id === binding!.l1Message.id;
    });
    if (!alreadyInjected) {
      nextMessages.splice(userIdx + 1, 0, binding.l1Message);
    }

    return nextMessages;
  }
}
