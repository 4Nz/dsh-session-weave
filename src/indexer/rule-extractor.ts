import type { RawEntityCandidate } from "./entity-resolver.js";

export interface RuleExtractConfig {
  enableL2Identifiers?: boolean;
  maxNaturalEntities?: number; // default 3
  maxTotalEntities?: number; // default 10
  customKeywords?: string[];
  stopWords?: string[];
}

export interface SessionExtractInput {
  sessionId: string;
  workspaceId: string;
  title: string;
  texts: string[]; // 仅传入 fork 点之后的增量用户文本
  files?: string[];
  origin?: string;
}

/**
 * 泛化噪声标识符屏蔽表（系统提示/Skill 常见通用字段，不作为业务实体）
 */
const GENERIC_NOISE_IDENTIFIERS = new Set([
  "userid",
  "nodeid",
  "pageid",
  "sessionid",
  "requestid",
  "messageid",
  "eventid",
  "batchid",
  "workspaceid",
  "threadid",
  "chatid",
  "groupid",
  "traceid",
  "itemid",
  "taskid",
  "clientid",
  "appid",
  "apikey",
  "accesstoken",
  "refreshtoken",
  "partid",
  "docid",
  "fileid",
  "folderid",
  "modelid",
  "providerid",
  "toolid",
]);

const FILE_PATH_RE =
  /(?:^|[\s`"'(])((?:[A-Za-z]:[\\/]|\/)?[a-zA-Z0-9_.-]+(?:[\\/][a-zA-Z0-9_.-]+)+\.[a-zA-Z0-9]{1,8})/g;
const CAMEL_OR_KEY_ID_RE = /\b([a-z][a-zA-Z0-9]{1,24}(?:Id|ID|Key|Token|Service|Worker|Pool))\b/g;
// 仅匹配大写 SQL 关键字，避免英文口语（如 "import x from react" / "update the config"）误抽为数据表
const SQL_TABLE_RE = /\b(?:FROM|JOIN|INTO|UPDATE)\s+`?([a-zA-Z_][a-zA-Z0-9_]{2,40})`?/g;
const SQL_TABLE_STOPWORDS = new Set([
  "the",
  "this",
  "that",
  "our",
  "your",
  "all",
  "new",
  "now",
  "any",
  "some",
  "each",
  "select",
  "where",
  "values",
  "set",
  "react",
  "node",
  "local",
  "remote",
  "main",
  "master",
  "origin",
  "default",
]);
const MIME_PREFIX_RE = /^(?:application|text|image|audio|video|font|multipart)\//i;
const NOISY_APP_OR_BINARY_RE = /\.(?:app|dmg|pkg|exe|msi|dll|so|dylib)$/i;

interface CuratedRule {
  re: RegExp;
  canonical: string;
  kind: "service" | "feature" | "concept";
}

/**
 * 严格三类高信噪比实体词表（服务与系统 / 核心功能 / 业务概念）
 * - 严格排除协同 Agent 名称（Claude/Codex/Antigravity/豆包 归属独立的协同 Agent 层）
 * - 不再从标题随机切碎词，确保每个实体命名正式、分类明确、可跨会话稳定聚簇
 */
const CURATED_ENTITY_RULES: CuratedRule[] = [
  // ============== 1. 服务与系统（service） ==============
  { re: /\bConch\b|agent-relay/gi, canonical: "Conch 协同服务", kind: "service" },
  { re: /\bApollo\b/gi, canonical: "Apollo 配置中心", kind: "service" },
  { re: /\bConfluence\b/gi, canonical: "Confluence", kind: "service" },
  { re: /\bGitLab\b/gi, canonical: "GitLab", kind: "service" },
  { re: /\bGitHub\b/gi, canonical: "GitHub", kind: "service" },
  { re: /\bRedis\b/gi, canonical: "Redis", kind: "service" },
  { re: /\bMySQL\b/gi, canonical: "MySQL", kind: "service" },
  { re: /\bPostgreSQL\b|\bPostgres\b/gi, canonical: "PostgreSQL", kind: "service" },
  { re: /\bSQLite\b/gi, canonical: "SQLite", kind: "service" },
  { re: /\bMongoDB\b/gi, canonical: "MongoDB", kind: "service" },
  { re: /\bClickHouse\b/gi, canonical: "ClickHouse", kind: "service" },
  { re: /\bDocker\b/gi, canonical: "Docker", kind: "service" },
  { re: /\bKubernetes\b|\bK8s\b/gi, canonical: "Kubernetes", kind: "service" },
  { re: /\bNginx\b/gi, canonical: "Nginx", kind: "service" },
  { re: /\bKafka\b/gi, canonical: "Kafka", kind: "service" },
  { re: /\bRabbitMQ\b|\bRocketMQ\b/gi, canonical: "消息队列", kind: "service" },
  { re: /\bElasticsearch\b|\bOpenSearch\b/gi, canonical: "Elasticsearch", kind: "service" },
  { re: /阿里云\s?SLS|\bSLS\b/gi, canonical: "SLS 日志服务", kind: "service" },
  { re: /API\s?网关|网关服务/gi, canonical: "API 网关", kind: "service" },
  { re: /\bDingTalk\b|钉钉/gi, canonical: "钉钉", kind: "service" },
  { re: /\bFeishu\b|\bLark\b|飞书/gi, canonical: "飞书", kind: "service" },
  { re: /\bWeCom\b|企业微信|企微/gi, canonical: "企业微信", kind: "service" },
  { re: /\bBilibili\b|哔哩哔哩|(?<![a-zA-Z0-9_])[Bb]站/g, canonical: "B站", kind: "service" },
  { re: /\bComfyUI\b/gi, canonical: "ComfyUI", kind: "service" },
  { re: /\bWorkBuddy\b/gi, canonical: "WorkBuddy", kind: "service" },
  { re: /\bNotion\b/gi, canonical: "Notion", kind: "service" },
  { re: /\bJira\b/gi, canonical: "Jira", kind: "service" },
  { re: /\bLinear\b/gi, canonical: "Linear", kind: "service" },
  { re: /\bSlack\b/gi, canonical: "Slack", kind: "service" },
  { re: /\bDiscord\b/gi, canonical: "Discord", kind: "service" },
  { re: /\bTelegram\b/gi, canonical: "Telegram", kind: "service" },
  { re: /\bCloudflare\b/gi, canonical: "Cloudflare", kind: "service" },
  { re: /\bVercel\b/gi, canonical: "Vercel", kind: "service" },
  { re: /\bSupabase\b/gi, canonical: "Supabase", kind: "service" },
  { re: /\bVolcengine\b|火山引擎/gi, canonical: "火山引擎", kind: "service" },
  { re: /\bPrometheus\b|\bGrafana\b/gi, canonical: "监控告警", kind: "service" },
  { re: /\bOllama\b|\bvLLM\b/gi, canonical: "本地模型推理", kind: "service" },

  // ============== 2. 核心功能（feature） ==============
  { re: /关系图谱|知识图谱|会话图谱|鲸织|Session\s*Weave/gi, canonical: "会话关系图谱", kind: "feature" },
  { re: /定时任务/g, canonical: "定时任务", kind: "feature" },
  { re: /插件发布|发版/g, canonical: "插件发布", kind: "feature" },
  { re: /插件开发|插件市场|插件架构/g, canonical: "插件开发", kind: "feature" },
  { re: /\bSwarm\b|蜂群/gi, canonical: "Swarm 协同", kind: "feature" },
  { re: /\bPull\s+Request\b|(?<![a-zA-Z0-9_])PR(?:\s*#?\d+)?(?![a-zA-Z0-9_])/g, canonical: "Pull Request", kind: "feature" },
  { re: /权限控制|鉴权|RBAC|OAuth/gi, canonical: "权限与鉴权", kind: "feature" },
  { re: /缓存策略|缓存击穿|缓存穿透/g, canonical: "缓存策略", kind: "feature" },
  { re: /性能优化|性能排查|慢查询/g, canonical: "性能优化", kind: "feature" },
  { re: /\bCI\/CD\b|持续集成|自动化部署/gi, canonical: "CI/CD", kind: "feature" },
  { re: /故障排查|线上排查|告警工单|根因分析/g, canonical: "故障排查", kind: "feature" },
  { re: /数据迁移|数据库迁移|Schema\s*变更/gi, canonical: "数据迁移", kind: "feature" },
  { re: /会话清理|自动归档/g, canonical: "会话清理", kind: "feature" },
  { re: /热重载|\bHot\s*Reload\b|\bHMR\b/gi, canonical: "热重载", kind: "feature" },
  { re: /语音识别|\bASR\b|\bTTS\b|语音合成/gi, canonical: "语音能力", kind: "feature" },
  { re: /图像生成|文生图|图生图/g, canonical: "图像生成", kind: "feature" },
  { re: /爬虫|网页抓取|数据采集/g, canonical: "数据抓取", kind: "feature" },

  // ============== 3. 通用技术概念 / 主题（concept） ==============
  { re: /知识库/g, canonical: "知识库", kind: "concept" },
  { re: /\bRAG\b/gi, canonical: "RAG", kind: "concept" },
  { re: /测试环境|UAT\s?环境|预发环境/gi, canonical: "测试环境", kind: "concept" },
  { re: /\bworktree\b/gi, canonical: "Git Worktree", kind: "concept" },
  { re: /\bDeepSeek\b/gi, canonical: "DeepSeek", kind: "concept" },
  { re: /\bMCP\b/gi, canonical: "MCP 协议", kind: "concept" },
  { re: /\bGraphQL\b/gi, canonical: "GraphQL", kind: "concept" },
  { re: /\bPlaywright\b/gi, canonical: "Playwright", kind: "concept" },
  { re: /\bObsidian\b/gi, canonical: "Obsidian", kind: "concept" },
  { re: /表结构/g, canonical: "表结构", kind: "concept" },
  { re: /代码评审|Code\s*Review/gi, canonical: "代码评审", kind: "concept" },
  { re: /单元测试|集成测试/g, canonical: "自动化测试", kind: "concept" },
  { re: /图数据库|\bNeo4j\b|\bKuzu\b|\bMemgraph\b/gi, canonical: "图数据库", kind: "concept" },
  { re: /\bTypeScript\b/gi, canonical: "TypeScript", kind: "concept" },
  { re: /\bReact\b/gi, canonical: "React", kind: "concept" },
  { re: /\bVue(?:\.?js)?\b/gi, canonical: "Vue", kind: "concept" },
  { re: /\bNext\.?js\b/gi, canonical: "Next.js", kind: "concept" },
  { re: /\bElectron\b/gi, canonical: "Electron", kind: "concept" },
  { re: /\bNode\.?js\b/gi, canonical: "Node.js", kind: "concept" },
  { re: /\bPython\b/gi, canonical: "Python", kind: "concept" },
  { re: /\bRust\b/gi, canonical: "Rust", kind: "concept" },
  { re: /\bGolang\b|Go\s*语言/gi, canonical: "Go", kind: "concept" },
  { re: /\bVite\b|\bWebpack\b|\btsdown\b/gi, canonical: "前端构建", kind: "concept" },
  { re: /\bWebSocket\b|\bSSE\b/gi, canonical: "实时通信", kind: "concept" },
  { re: /\bgRPC\b|\bProtobuf\b/gi, canonical: "gRPC", kind: "concept" },
  { re: /\bWebhook\b/gi, canonical: "Webhook", kind: "concept" },
  { re: /\bPrompt\b|提示词/gi, canonical: "Prompt 工程", kind: "concept" },
  { re: /向量检索|向量库|\bEmbedding\b/gi, canonical: "向量检索", kind: "concept" },
  { re: /\bFTS5\b|全文检索/gi, canonical: "全文检索", kind: "concept" },
];

const MAX_CHUNK_CHARS = 4_096;
const MAX_BODY_CHARS = 32_000;

function stripSystemNoise(text: string): string {
  return text
    .slice(0, MAX_CHUNK_CHARS)
    .replace(/<system-reminder(?:\s[^<>]{0,120})?>[\s\S]*?<\/system-reminder>/gi, " ")
    .replace(/<system-reminder(?:\s[^<>]{0,120})?>/gi, " ")
    .replace(/<\/?[a-z][a-z0-9-]*(?:\s[^<>]{0,64})?\/?>/gi, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, " ")
    .trim();
}

/**
 * 零 LLM 成本精选三类实体提取器（v3）：
 * - 严格按三类体系输出：service（服务与系统）、feature（核心功能）、concept（业务概念）
 * - 默认每会话最多提取 3 个高信噪比自然实体（标题优先、正文兜底），宁缺毋滥，绝不制造碎词垃圾
 * - 开启 enableL2Identifiers 后补充代码文件路径与 SQL 表名（单会话合计 <= 10）
 */
export function extractRuleEntities(
  input: SessionExtractInput,
  config: RuleExtractConfig = {},
): { candidates: RawEntityCandidate[]; files: string[] } {
  const maxNatural = config.maxNaturalEntities ?? 3;
  const maxTotal = Math.min(config.maxTotalEntities ?? 10, 10);
  const stopSet = new Set((config.stopWords ?? []).map((s) => s.trim().toLowerCase()));

  const cleanTitle = stripSystemNoise(input.title);
  const cleanTexts = input.texts.map(stripSystemNoise).filter(Boolean);
  const bodyJoined = cleanTexts.join("\n").slice(0, MAX_BODY_CHARS);
  const titleAndBody = [cleanTitle, bodyJoined].filter(Boolean).join("\n");
  const titleAndBodyLower = titleAndBody.toLowerCase();

  const candidates: RawEntityCandidate[] = [];
  const seen = new Set<string>();
  let naturalCount = 0;

  const pushUnique = (cand: RawEntityCandidate): boolean => {
    const key = `${cand.kindFamily ?? "natural"}:${cand.rawName.toLowerCase()}`;
    if (seen.has(key)) return false;
    if (stopSet.has(cand.rawName.toLowerCase())) return false;
    if ((cand.kindFamily ?? "natural") === "natural" && naturalCount >= maxNatural) return false;
    if (candidates.length >= maxTotal) return false;
    seen.add(key);
    candidates.push(cand);
    if ((cand.kindFamily ?? "natural") === "natural") naturalCount++;
    return true;
  };

  // 1. 优先命中用户自定义关注词（最高优先级，默认归为核心功能 feature）
  for (const kw of config.customKeywords ?? []) {
    if (naturalCount >= maxNatural) break;
    const clean = kw.trim();
    if (!clean) continue;
    if (titleAndBodyLower.includes(clean.toLowerCase())) {
      pushUnique({
        rawName: clean,
        kind: "feature",
        kindFamily: "natural",
        provenance: "rule",
        confidence: 0.92,
        metadata: { customKeyword: true },
      });
    }
  }

  // 2. 严格三类词表匹配（先标题高置信命中，再用户正文补充）
  for (const source of [cleanTitle, bodyJoined]) {
    if (!source || naturalCount >= maxNatural) break;
    for (const rule of CURATED_ENTITY_RULES) {
      if (naturalCount >= maxNatural) break;
      rule.re.lastIndex = 0;
      if (rule.re.test(source)) {
        pushUnique({
          rawName: rule.canonical,
          kind: rule.kind,
          kindFamily: "natural",
          provenance: "rule",
          confidence: source === cleanTitle ? 0.9 : 0.8,
        });
      }
    }
  }

  // 3. 业务关键驼峰标识符（如 orderId、tenantId、traceId），严格屏蔽系统通用 ID
  for (const source of [cleanTitle, bodyJoined]) {
    if (!source || naturalCount >= maxNatural) break;
    for (const match of source.matchAll(CAMEL_OR_KEY_ID_RE)) {
      if (naturalCount >= maxNatural) break;
      const token = match[1];
      if (!token) continue;
      if (GENERIC_NOISE_IDENTIFIERS.has(token.toLowerCase())) continue;
      pushUnique({
        rawName: token,
        kind: "concept",
        kindFamily: "natural",
        provenance: "rule",
        confidence: source === cleanTitle ? 0.86 : 0.78,
      });
    }
  }

  // 4. 文件路径（扫描已去噪文本，支持 POSIX 与 Windows 相对/绝对路径，排除 URL/MIME）
  const foundFiles = new Set<string>(input.files ?? []);
  for (const m of titleAndBody.matchAll(FILE_PATH_RE)) {
    const rawPath = m[1];
    if (!rawPath) continue;
    const p = rawPath.replace(/\\/g, "/");
    if (p.startsWith("http") || MIME_PREFIX_RE.test(p) || NOISY_APP_OR_BINARY_RE.test(p)) continue;
    foundFiles.add(p);
    if (foundFiles.size >= 10) break;
  }
  const files = [...foundFiles].slice(0, 10);

  if (config.enableL2Identifiers) {
    for (const file of files) {
      if (candidates.length >= maxTotal) break;
      pushUnique({
        rawName: file,
        kind: "file",
        kindFamily: "identifier",
        provenance: "rule",
        confidence: 0.9,
      });
    }

    for (const m of titleAndBody.matchAll(SQL_TABLE_RE)) {
      if (candidates.length >= maxTotal) break;
      const tbl = m[1];
      if (!tbl || tbl.length < 3 || SQL_TABLE_STOPWORDS.has(tbl.toLowerCase())) continue;
      pushUnique({
        rawName: tbl,
        kind: "table",
        kindFamily: "identifier",
        provenance: "rule",
        confidence: 0.85,
      });
    }
  }

  return { candidates: candidates.slice(0, maxTotal), files };
}
