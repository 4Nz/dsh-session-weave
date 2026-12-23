import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  encodeSessionIdBase64Url,
  formatNativeSessionMention,
  planMentionInsertion,
} from "../lib/services/mention.js";

describe("Native @session mention quota & label escaping", () => {
  it("escapes parentheses and brackets in session labels", () => {
    const out = formatNativeSessionMention("sess-1", "查看钉钉文档链接内容 (1) [草稿]");
    assert.equal(
      out,
      `@[查看钉钉文档链接内容 \\(1\\) \\[草稿\\]](dsh-session:${encodeSessionIdBase64Url("sess-1")})`,
    );
  });

  it("counts existing mentions in input text against runtime maxReferences, deduplicates, and excludes current session", () => {
    const existingMention = formatNativeSessionMention("m1", "已有会话");
    const input = `请参考 ${existingMention} 继续`;

    // 已有 1 条，再选 m1（重复）、m_cur（当前）、m2、m3 -> 实际新增 2 条，总计 3 条不超限
    const okPlan = planMentionInsertion({
      currentInputText: input,
      currentSessionId: "m_cur",
      selected: [
        { sessionId: "m1", label: "重复" },
        { sessionId: "m_cur", label: "当前" },
        { sessionId: "m2", label: "课堂整理是否传递 liveId" },
        { sessionId: "m3", label: "查看钉钉文档链接内容 (1)" },
      ],
      maxReferences: 3,
    });
    assert.equal(okPlan.exceeded, false);
    assert.equal(okPlan.toInsert.length, 2);
    assert.equal(okPlan.remainingAfterInsert, 0);
    assert.ok(okPlan.formattedText.includes("\\(1\\)"));

    // 已有 1 条，再选 3 条新会话 -> 总计 4 条 > 3，必须拦截
    const overPlan = planMentionInsertion({
      currentInputText: input,
      currentSessionId: "m_cur",
      selected: [
        { sessionId: "m2", label: "A" },
        { sessionId: "m3", label: "B" },
        { sessionId: "m4", label: "C" },
      ],
      maxReferences: 3,
    });
    assert.equal(overPlan.exceeded, true);
    assert.equal(overPlan.formattedText, "");
  });
});
