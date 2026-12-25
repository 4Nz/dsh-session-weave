import type { DshSessionEventLike, DshSessionQueryLike } from "../indexer/session-sync.js";
import { extractSessionEventMessage, redactSensitiveTokens } from "../shared/event-text.js";
import { extractGitRefsFromTexts, inspectCwdGitInfo } from "../shared/git-context.js";
import type {
  SessionDetailDto,
  SessionDetailGitDto,
  SessionDetailIdentifierDto,
  SessionDetailLinkDto,
} from "../shared/rpc-protocol.js";
import type { SqliteGraphStore } from "../store/sqlite-store.js";

const MAX_ITEMS_PER_GROUP = 5;

const URL_RE = /\b(https?:\/\/[^\s<>"{}|\\^`[\]()]{6,240})/gi;
const BARE_REPO_RE = /\b((?:github\.com|gitlab\.com)\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/gi;
const GITHUB_REPO_URL_RE = /^https?:\/\/(?:github\.com|gitlab\.com)\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/i;
const DOC_HOST_RE = /(?:wiki|confluence|docs\.|notion\.so|feishu\.cn|alidocs\.dingtalk\.com|yuque\.com|github\.io|developer\.)/i;
const IGNORED_URL_HOST_RE = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?$/i;
const IGNORED_URL_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|mp4|mp3|zip|tar|gz|dmg|exe)$/i;

const SQL_TABLE_RE = /\b(?:FROM|JOIN|INTO|UPDATE)\s+`?([a-zA-Z_][a-zA-Z0-9_]{2,40})`?/g;
const SQL_STOPWORDS = new Set([
  "the", "this", "that", "our", "your", "all", "new", "now", "any", "some",
  "each", "select", "where", "values", "set", "react", "node", "local",
  "remote", "main", "master", "origin", "default", "table", "index",
]);
const API_PATH_RE = /(?:^|[\s`"'(:])(\/(?:api|v[1-9]|rpc|graphql|webhook)[a-zA-Z0-9_./:-]{2,64})/g;
const TICKET_OR_CVE_RE = /\b(CVE-\d{4}-\d{4,7}|(?:JIRA|BUG|REQ|INC|OPS|DSH|TICKET)-[A-Z0-9-]{2,14})\b/g;
const PR_OR_ISSUE_RE = /\b(?:PR|MR|Issue)\s*#(\d{1,6})\b/gi;
const COMMIT_EXPLICIT_RE = /\b(?:commit|sha|提交)\s*[:：#]?\s*([0-9a-f]{7,40})\b/gi;

const NOISY_FILE_EXT_RE = /\.(?:app|dmg|pkg|exe|msi|dll|so|dylib|png|jpe?g|gif|webp|ico)$/i;
const VALID_FILE_BASENAME_RE = /^[^\\/]+\.[a-zA-Z0-9]{1,10}$/;
const KNOWN_EXTENSIONLESS_FILES = new Set([
  "dockerfile",
  "makefile",
  "jenkinsfile",
  "procfile",
  "license",
  "readme",
  "changelog",
  "gemfile",
  "rakefile",
]);

function dedupeAndFilterFiles(rawFiles: string[], limit: number): string[] {
  const byBase = new Map<string, string>();
  for (const raw of rawFiles) {
    const cleaned = raw.trim().replace(/\\/g, "/");
    if (!cleaned || NOISY_FILE_EXT_RE.test(cleaned)) continue;
    const base = cleaned.split("/").filter(Boolean).pop() ?? "";
    if (!base) continue;
    const baseLower = base.toLowerCase();
    if (!VALID_FILE_BASENAME_RE.test(base) && !KNOWN_EXTENSIONLESS_FILES.has(baseLower)) {
      continue;
    }
    const existing = byBase.get(baseLower);
    // 同文件名优先保留更完整的路径（便于悬停 tooltip 展示完整路径）
    if (!existing || cleaned.length > existing.length) {
      byBase.set(baseLower, cleaned);
    }
  }
  return [...byBase.values()].slice(0, limit);
}

interface ExtractedArtifacts {
  links: SessionDetailLinkDto[];
  identifiers: SessionDetailIdentifierDto[];
  gitBranches: string[];
  gitWorktree?: string;
  gitWorktreePath?: string;
}

const artifactCache = new Map<string, ExtractedArtifacts>();
const ARTIFACT_CACHE_MAX = 40;

function trimUrlTrailingPunct(raw: string): string {
  return raw.replace(/[.,;:!?'"，。；：！？）》】]+$/, "");
}

function classifyAndLabelUrl(rawUrl: string): SessionDetailLinkDto | null {
  const cleaned = trimUrlTrailingPunct(redactSensitiveTokens(rawUrl));
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (IGNORED_URL_HOST_RE.test(parsed.host)) return null;
  if (IGNORED_URL_EXT_RE.test(parsed.pathname)) return null;
  // 去掉已脱敏或带密码的 URL 认证段
  if (parsed.username || parsed.password) {
    parsed.username = "";
    parsed.password = "";
  }
  const safeUrl = parsed.toString();

  const repoMatch = safeUrl.match(GITHUB_REPO_URL_RE);
  if (repoMatch?.[1]) {
    const repoPath = repoMatch[1].replace(/\.git$/i, "");
    const segs = repoPath.split("/");
    if (
      segs.length === 2 &&
      !["issues", "pulls", "settings", "orgs", "topics", "search", "explore"].includes(
        segs[0].toLowerCase(),
      )
    ) {
      return {
        label: repoPath,
        url: safeUrl,
        kind: "repo",
      };
    }
  }

  const host = parsed.hostname.replace(/^www\./i, "");
  const pathSegs = parsed.pathname.split("/").filter(Boolean);
  const tail = pathSegs.slice(0, 2).join("/");
  const shortLabel = tail ? `${host}/${tail}` : host;
  const label = shortLabel.length > 42 ? `${shortLabel.slice(0, 41)}…` : shortLabel;
  return {
    label,
    url: safeUrl,
    kind: DOC_HOST_RE.test(host) || DOC_HOST_RE.test(parsed.pathname) ? "doc" : "url",
  };
}

export function extractSessionArtifactsFromTexts(texts: string[]): ExtractedArtifacts {
  const combined = texts
    .filter(Boolean)
    .map((t) => t.slice(0, 4000))
    .join("\n")
    .slice(0, 40000);

  const links: SessionDetailLinkDto[] = [];
  const seenUrlKeys = new Set<string>();
  for (const m of combined.matchAll(URL_RE)) {
    if (links.length >= MAX_ITEMS_PER_GROUP) break;
    const raw = m[1];
    if (!raw) continue;
    const item = classifyAndLabelUrl(raw);
    if (!item) continue;
    const dedupKey = item.kind === "repo" ? `repo:${item.label.toLowerCase()}` : item.url.toLowerCase();
    if (seenUrlKeys.has(dedupKey)) continue;
    seenUrlKeys.add(dedupKey);
    links.push(item);
  }
  for (const m of combined.matchAll(BARE_REPO_RE)) {
    if (links.length >= MAX_ITEMS_PER_GROUP) break;
    const raw = m[1];
    if (!raw) continue;
    const item = classifyAndLabelUrl(`https://${raw}`);
    if (!item) continue;
    const dedupKey = item.kind === "repo" ? `repo:${item.label.toLowerCase()}` : item.url.toLowerCase();
    if (seenUrlKeys.has(dedupKey)) continue;
    seenUrlKeys.add(dedupKey);
    links.push(item);
  }

  const identifiers: SessionDetailIdentifierDto[] = [];
  const seenIds = new Set<string>();
  const pushId = (label: string, kind: SessionDetailIdentifierDto["kind"]) => {
    if (identifiers.length >= MAX_ITEMS_PER_GROUP) return;
    const norm = `${kind}:${label.toLowerCase()}`;
    if (seenIds.has(norm)) return;
    seenIds.add(norm);
    identifiers.push({ label, kind });
  };

  for (const m of combined.matchAll(SQL_TABLE_RE)) {
    if (identifiers.length >= MAX_ITEMS_PER_GROUP) break;
    const tbl = m[1];
    if (!tbl || tbl.length < 3 || SQL_STOPWORDS.has(tbl.toLowerCase())) continue;
    pushId(tbl, "table");
  }

  for (const m of combined.matchAll(API_PATH_RE)) {
    if (identifiers.length >= MAX_ITEMS_PER_GROUP) break;
    const route = m[1]?.replace(/[.,;:!?'"`]+$/, "");
    if (!route || route.length < 5) continue;
    pushId(route, "api");
  }

  for (const m of combined.matchAll(TICKET_OR_CVE_RE)) {
    if (identifiers.length >= MAX_ITEMS_PER_GROUP) break;
    if (m[1]) pushId(m[1], "issue");
  }

  for (const m of combined.matchAll(PR_OR_ISSUE_RE)) {
    if (identifiers.length >= MAX_ITEMS_PER_GROUP) break;
    if (m[1]) pushId(`#${m[1]}`, "issue");
  }

  for (const m of combined.matchAll(COMMIT_EXPLICIT_RE)) {
    if (identifiers.length >= MAX_ITEMS_PER_GROUP) break;
    if (m[1]) pushId(m[1].slice(0, 7), "commit");
  }

  const gitRefs = extractGitRefsFromTexts(texts, MAX_ITEMS_PER_GROUP);

  return {
    links,
    identifiers,
    gitBranches: gitRefs.branches,
    gitWorktree: gitRefs.worktree,
    gitWorktreePath: gitRefs.worktreePath,
  };
}

function collectGitCommandFromEvent(ev: DshSessionEventLike): string | null {
  const data = ev.data;
  if (!data || typeof data !== "object") return null;
  const candidates: unknown[] = [data.command, data.cmd, data.arguments, data.input, data.args];
  for (const cand of candidates) {
    if (typeof cand === "string" && /\bgit\s+/i.test(cand)) {
      return cand.slice(0, 600);
    }
    if (cand && typeof cand === "object") {
      const obj = cand as Record<string, unknown>;
      for (const k of ["command", "cmd", "CommandLine", "script"]) {
        const v = obj[k];
        if (typeof v === "string" && /\bgit\s+/i.test(v)) {
          return v.slice(0, 600);
        }
      }
    }
  }
  return null;
}

function collectTextsFromEvents(events: DshSessionEventLike[]): string[] {
  const texts: string[] = [];
  // 先遍历消息事件，避免大量 tool/call、step 事件把早期对话里的链接/仓库顶出窗口；同时保留含 git 命令的调用
  for (const ev of events) {
    const parsed = extractSessionEventMessage(ev);
    if (parsed?.text) {
      texts.push(parsed.text);
      continue;
    }
    const gitCmd = collectGitCommandFromEvent(ev);
    if (gitCmd) texts.push(gitCmd);
  }
  return texts.slice(-100);
}

export async function buildSessionDetail(params: {
  store: SqliteGraphStore;
  sessionQuery?: DshSessionQueryLike;
  sessionId: string;
}): Promise<SessionDetailDto | null> {
  const sid = params.sessionId.trim();
  if (!sid) return null;

  const meta = params.store.getSessionMeta(sid);
  if (meta?.optOut || meta?.deleted) return null;

  const sum = params.store.getSessionSummaries([sid])[sid];
  const allTags = params.store.listSessionTags(sid);
  const entityMap = await params.store.getSessionEntities([sid], { limitPerSession: 24 });
  const ents = entityMap[sid] ?? [];

  // 1. 标签（手动标签优先，按名称去重，最多 5 个）
  const sortedTags = [...allTags].sort((a, b) => Number(b.manual) - Number(a.manual));
  const tags: typeof sortedTags = [];
  const seenTagNames = new Set<string>();
  for (const t of sortedTags) {
    const k = t.name.trim().toLowerCase();
    if (!k || seenTagNames.has(k)) continue;
    seenTagNames.add(k);
    tags.push(t);
    if (tags.length >= MAX_ITEMS_PER_GROUP) break;
  }

  // 2. 协同 Agent（按 entityId 与 agent+externalSessionId/title 去重，最多 5 个）
  const agents: SessionDetailDto["agents"] = [];
  const seenAgentKeys = new Set<string>();
  for (const e of ents) {
    if (e.kind !== "external_session") continue;
    const agent = String(e.metadata?.agent ?? "external").trim().toLowerCase();
    const displayName = String(e.metadata?.agentDisplayName ?? e.metadata?.agent ?? "外部 Agent").trim();
    const extId =
      typeof e.metadata?.externalSessionId === "string"
        ? e.metadata.externalSessionId.trim()
        : undefined;
    const dedupKey = `${agent}:${(extId || e.canonicalName).toLowerCase()}`;
    if (seenAgentKeys.has(dedupKey)) continue;
    seenAgentKeys.add(dedupKey);
    agents.push({
      entityId: e.id,
      agent,
      displayName,
      title: e.canonicalName,
      externalSessionId: extId,
    });
    if (agents.length >= MAX_ITEMS_PER_GROUP) break;
  }

  // 3. 会话谱系（父/子，最多 5 个）
  const lineage = params.store.getSessionLineage(sid, MAX_ITEMS_PER_GROUP);

  // 4. 涉及文件（过滤目录/二进制噪音并按文件名去重，最多 5 个）
  const files = dedupeAndFilterFiles(sum?.files ?? [], MAX_ITEMS_PER_GROUP);

  // 5. 提及链接/仓库 + 数据表/接口/关键标识（带内存缓存，零额外 LLM 成本）
  const updatedAt = sum?.updatedAt ?? meta?.updatedAt ?? 0;
  const cacheKey = `${sid}:${updatedAt}:${sum?.capturedThroughSeq ?? 0}`;
  let artifacts = artifactCache.get(cacheKey);
  if (!artifacts) {
    const texts: string[] = [];
    if (sum?.title) texts.push(sum.title);
    if (sum?.summary) texts.push(sum.summary);
    if (sum?.decision) texts.push(sum.decision);
    if (params.sessionQuery?.readSession) {
      try {
        const loaded = await params.sessionQuery.readSession(sid);
        if (loaded?.events?.length) {
          texts.push(...collectTextsFromEvents(loaded.events));
        }
      } catch {
        // 读盘失败时降级仅从已有摘要提取
      }
    }
    artifacts = extractSessionArtifactsFromTexts(texts);
    // 合并图库已提取的 table 实体（L2 开启时）
    const existingTables = new Set(
      artifacts.identifiers.filter((i) => i.kind === "table").map((i) => i.label.toLowerCase()),
    );
    for (const e of ents) {
      if (artifacts.identifiers.length >= MAX_ITEMS_PER_GROUP) break;
      if (e.kind === "table" && !existingTables.has(e.canonicalName.toLowerCase())) {
        existingTables.add(e.canonicalName.toLowerCase());
        artifacts.identifiers.push({ label: e.canonicalName, kind: "table" });
      }
    }
    artifactCache.delete(cacheKey);
    artifactCache.set(cacheKey, artifacts);
    while (artifactCache.size > ARTIFACT_CACHE_MAX) {
      const oldest = artifactCache.keys().next().value;
      if (oldest) artifactCache.delete(oldest);
      else break;
    }
  }

  // 6. Git 分支与 Worktree（结合当前目录 .git 只读探测与会话历史命令/文本提及，去重 ≤ 5）
  const cwdGit = inspectCwdGitInfo(meta?.cwd || sum?.workspaceId);
  const mergedBranches: string[] = [];
  const seenBranchKeys = new Set<string>();
  const pushBranch = (b?: string) => {
    const v = (b ?? "").trim();
    if (!v || mergedBranches.length >= MAX_ITEMS_PER_GROUP) return;
    const k = v.toLowerCase();
    if (seenBranchKeys.has(k)) return;
    seenBranchKeys.add(k);
    mergedBranches.push(v);
  };
  if (cwdGit?.isWorktree && cwdGit.branch) {
    pushBranch(cwdGit.branch);
  }
  for (const b of artifacts.gitBranches) pushBranch(b);
  if (cwdGit?.branch) pushBranch(cwdGit.branch);

  const worktreeName = cwdGit?.worktreeName || artifacts.gitWorktree;
  const worktreePath = cwdGit?.worktreePath || artifacts.gitWorktreePath;
  const isWorktree = Boolean(cwdGit?.isWorktree);
  const primaryBranch = mergedBranches[0] || cwdGit?.branch;
  const git: SessionDetailGitDto | undefined =
    primaryBranch || mergedBranches.length > 0 || worktreeName || isWorktree
      ? {
          branch: primaryBranch,
          branches: mergedBranches,
          worktree: worktreeName,
          worktreePath,
          isWorktree,
        }
      : undefined;

  return {
    sessionId: sid,
    workspaceId: sum?.workspaceId ?? meta?.workspaceId ?? "",
    title: sum?.title ?? sid,
    summary: sum?.summary ?? "",
    decision: sum?.decision ?? "",
    summarySource: sum?.summarySource ?? "rule",
    updatedAt,
    archived: Boolean(meta?.archived ?? sum?.archived),
    tags,
    files,
    links: artifacts.links,
    identifiers: artifacts.identifiers,
    agents,
    lineage,
    git,
  };
}
