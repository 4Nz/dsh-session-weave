import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";

export interface CwdGitInfo {
  repoRoot: string;
  branch?: string;
  isWorktree: boolean;
  worktreeName?: string;
  worktreePath?: string;
}

export interface ExtractedGitRefs {
  branches: string[];
  worktree?: string;
  worktreePath?: string;
}

const CWD_CACHE_TTL_MS = 15_000;
const CWD_CACHE_MAX = 128;
const cwdGitCache = new Map<string, { expiresAt: number; value: CwdGitInfo | null }>();

const BRANCH_STOPWORDS = new Set([
  "head",
  "fetch_head",
  "orig_head",
  "merge_head",
  "origin",
  "upstream",
  "remote",
  "branch",
  "branches",
  "worktree",
  "commit",
  "tag",
  "tags",
  "stash",
  "pull",
  "push",
  "merge",
  "rebase",
  "checkout",
  "switch",
  "add",
  "list",
  "remove",
  "prune",
  "status",
  "diff",
  "log",
  "true",
  "false",
  "null",
  "none",
  "all",
  "force",
  "track",
]);

const FILE_EXT_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|c|cpp|h|hpp|cs|swift|md|txt|json|ya?ml|toml|xml|html|css|scss|sql|sh|bash|zsh|ps1|bat|env|lock|log|png|jpe?g|gif|svg|pdf|zip|tar|gz|sqlite|db)$/i;

function isValidBranchName(raw: string): boolean {
  const s = raw.trim().replace(/^refs\/heads\//i, "").replace(/^origin\//i, "");
  if (!s || s.length < 2 || s.length > 80) return false;
  if (s.startsWith("-") || s.startsWith(".") || s.startsWith("/") || s.endsWith("/") || s.endsWith(".")) {
    return false;
  }
  if (s.includes("..") || s.includes("//") || s.includes("://") || /\s/.test(s)) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(s)) return false;
  if (BRANCH_STOPWORDS.has(s.toLowerCase())) return false;
  if (FILE_EXT_RE.test(s)) return false;
  // 纯数字或 40 位十六进制 SHA 不算分支名
  if (/^\d+$/.test(s) || /^[0-9a-f]{40}$/i.test(s)) return false;
  return true;
}

function normalizeBranchName(raw: string): string | null {
  const cleaned = raw
    .trim()
    .replace(/^[`"'([<]+/, "")
    .replace(/[`"'\])>,.;:!?]+$/, "")
    .replace(/^refs\/heads\//i, "")
    .replace(/^origin\//i, "");
  return isValidBranchName(cleaned) ? cleaned : null;
}

function parseHeadContent(headText: string): string | undefined {
  const line = headText.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (!line) return undefined;
  const refMatch = line.match(/^ref:\s*refs\/heads\/(.+)$/i);
  if (refMatch?.[1]) {
    return refMatch[1].trim();
  }
  if (/^[0-9a-f]{7,40}$/i.test(line)) {
    return `detached@${line.slice(0, 7)}`;
  }
  return undefined;
}

function resolveGitDirFromDotGitFile(dir: string, dotGitPath: string): string | null {
  try {
    const content = readFileSync(dotGitPath, "utf8").slice(0, 2048);
    const m = content.match(/^gitdir:\s*(.+)$/im);
    if (!m?.[1]) return null;
    const rawTarget = m[1].trim();
    if (!rawTarget) return null;
    return isAbsolute(rawTarget) ? rawTarget : resolve(dir, rawTarget);
  } catch {
    return null;
  }
}

/**
 * 纯文件系统只读探测目录所属的 Git 分支与 Worktree 状态（不 spawn 子进程，跨 macOS / Windows / Linux）。
 */
export function inspectCwdGitInfo(cwd?: string, opts?: { bypassCache?: boolean }): CwdGitInfo | null {
  const rawCwd = (cwd ?? "").trim();
  if (!rawCwd) return null;

  const cacheKey = rawCwd.replace(/\\/g, "/");
  const now = Date.now();
  if (!opts?.bypassCache) {
    const cached = cwdGitCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }
  }

  let result: CwdGitInfo | null = null;
  try {
    let dir = rawCwd;
    for (let depth = 0; depth < 6; depth++) {
      if (!dir || !existsSync(dir)) break;
      const dotGit = resolve(dir, ".git");
      if (existsSync(dotGit)) {
        const st = statSync(dotGit);
        if (st.isDirectory()) {
          let branch: string | undefined;
          const headFile = resolve(dotGit, "HEAD");
          if (existsSync(headFile)) {
            branch = parseHeadContent(readFileSync(headFile, "utf8").slice(0, 512));
          }
          result = {
            repoRoot: dir,
            branch,
            isWorktree: false,
          };
          break;
        }
        if (st.isFile()) {
          const gitDir = resolveGitDirFromDotGitFile(dir, dotGit);
          let branch: string | undefined;
          let isWorktree = false;
          let worktreeName: string | undefined;
          let worktreePath: string | undefined;
          if (gitDir) {
            const normGitDir = gitDir.replace(/\\/g, "/");
            const wtMatch = normGitDir.match(/\/worktrees\/([^/]+)\/?$/i);
            if (wtMatch) {
              isWorktree = true;
              worktreeName = basename(dir) || wtMatch[1];
              worktreePath = dir;
            }
            const headFile = resolve(gitDir, "HEAD");
            if (existsSync(headFile)) {
              branch = parseHeadContent(readFileSync(headFile, "utf8").slice(0, 512));
            }
          }
          result = {
            repoRoot: dir,
            branch,
            isWorktree,
            worktreeName,
            worktreePath,
          };
          break;
        }
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    result = null;
  }

  cwdGitCache.delete(cacheKey);
  cwdGitCache.set(cacheKey, { expiresAt: now + CWD_CACHE_TTL_MS, value: result });
  while (cwdGitCache.size > CWD_CACHE_MAX) {
    const oldest = cwdGitCache.keys().next().value;
    if (oldest !== undefined) cwdGitCache.delete(oldest);
    else break;
  }
  return result;
}

const GIT_CHECKOUT_RE =
  /\bgit\s+(?:checkout|switch)\s+(?:(?:-[bBcCt]|--track|--create|--force-create)\s+)*([A-Za-z0-9._/-]{2,80})/g;
const GIT_WORKTREE_ADD_RE =
  /\bgit\s+worktree\s+add\s+(?:(?:-b|-B)\s+([A-Za-z0-9._/-]{2,80})\s+)?["']?([^\s"'`]+)["']?(?:\s+(?:(?:-b|-B)\s+)?([A-Za-z0-9._/-]{2,80}))?/g;
const GIT_PUSH_PULL_RE =
  /\bgit\s+(?:push|pull)\s+(?:--?[A-Za-z0-9-]+\s+)*origin\s+(?:HEAD:)?([A-Za-z0-9._/-]{2,80})/g;
const GIT_MERGE_REBASE_RE =
  /\bgit\s+(?:merge|rebase)\s+(?:--?[A-Za-z0-9-]+\s+)*(?:origin\/)?([A-Za-z0-9._/-]{2,80})/g;
const EXPLICIT_BRANCH_LABEL_RE =
  /(?:git\s+branch|当前分支|所在分支|目标分支|新建分支|切到分支|切换分支|分支)\s*[:：=]?\s*[`'"“「]?([A-Za-z0-9][A-Za-z0-9._/-]{1,63})[`'"”」]?/gi;

/**
 * 从会话文本与命令记录中提取历史涉及的 Git 分支与 Worktree 路径（带去重与上限控制）。
 */
export function extractGitRefsFromTexts(texts: string[], limit = 5): ExtractedGitRefs {
  const combined = texts
    .filter(Boolean)
    .map((t) => t.slice(0, 4000))
    .join("\n")
    .slice(0, 40_000);

  const branches: string[] = [];
  const seen = new Set<string>();
  const pushBranch = (raw?: string) => {
    if (!raw || branches.length >= limit) return;
    const norm = normalizeBranchName(raw);
    if (!norm) return;
    const key = norm.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    branches.push(norm);
  };

  let worktree: string | undefined;
  let worktreePath: string | undefined;

  for (const m of combined.matchAll(GIT_WORKTREE_ADD_RE)) {
    const branchFromFlag = m[1];
    const wtRawPath = m[2]?.trim();
    const branchFromArg = m[3];
    if (wtRawPath && !wtRawPath.startsWith("-") && !worktreePath) {
      worktreePath = wtRawPath;
      const parts = wtRawPath.replace(/\\/g, "/").split("/").filter(Boolean);
      worktree = parts[parts.length - 1] || wtRawPath;
    }
    pushBranch(branchFromFlag);
    pushBranch(branchFromArg);
  }

  for (const m of combined.matchAll(GIT_CHECKOUT_RE)) {
    pushBranch(m[1]);
  }
  for (const m of combined.matchAll(GIT_PUSH_PULL_RE)) {
    pushBranch(m[1]);
  }
  for (const m of combined.matchAll(GIT_MERGE_REBASE_RE)) {
    pushBranch(m[1]);
  }
  for (const m of combined.matchAll(EXPLICIT_BRANCH_LABEL_RE)) {
    pushBranch(m[1]);
  }

  return { branches, worktree, worktreePath };
}

export function clearCwdGitCache(): void {
  cwdGitCache.clear();
}
