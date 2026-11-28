/** 前后端共用的数据模型。浏览器端只接收脱敏后的设置。 */

import type { SceneId } from './scenes.js';

export type Role = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export interface ChatMessage {
  role: Role;
  content: string;
  reasoning?: string | null;
  toolCalls?: ToolCall[] | null;
  toolCallId?: string | null;
  /** data URL 或服务器图片 id；服务端内部使用 base64 */
  images?: string[] | null;
  /** 阅后即焚：该消息的截图已被模型读过 */
  imageConsumed?: boolean;
  /**
   * 任务首轮保留标记：该消息属于「本次任务的第一轮」，裁剪历史时必须保留，
   * 直到任务输出完成标记为止。仅服务端内部使用，不发进请求体。
   */
  pinned?: boolean;
}

/** 用户随消息一起提交的附件（图片或文本）。 */
export interface Attachment {
  /** 显示用文件名 */
  name: string;
  mime: string;
  size: number;
  kind: 'image' | 'text';
  /** 文本附件的内容（已在服务端截断） */
  text?: string;
  /** 图片附件的 data URL，或服务端图片 id（/api/images/xxx） */
  dataUrl?: string;
  /** 服务端图片 id，用于时间线回放 */
  imageId?: string;
}

/** 界面主题：dark 深色（默认）/ light 白天 */
export type ThemeName = 'dark' | 'light';

/**
 * 一套可切换的模型配置（多模型）。
 * 密钥只保存在服务端，下发给浏览器时换成 hasApiKey 标记。
 *
 * 除 id / name / apiBaseUrl / model 外，其余各项都是**可选覆盖**：
 * 缺省（undefined / 空串）= 沿用全局设置里的同名项，语义与「全局值」完全一致；
 * 一旦填了就只用本模型自己的值。这样每套模型能表达「和全局不同」的思考强度、
 * 采样参数与计价口径，而不填的模型行为与过去零差异。
 */
export interface ModelProfile {
  /** 稳定 id，界面与被选中的记录都用它（形如 m1 / m-abc123） */
  id: string;
  /** 显示名；留空时界面回退显示 model */
  name: string;
  /** API 地址；留空表示沿用上面的全局 apiBaseUrl */
  apiBaseUrl: string;
  /** 模型名称，必填 */
  model: string;

  // ---- 以下为逐项覆盖，缺省 = 沿用全局 ----
  /** 思考强度：auto|minimal|low|medium|high|max（auto = 不发送 reasoning_effort；max 为部分服务商支持的扩展档） */
  reasoningEffort?: string;
  /** Temperature（0~2） */
  temperature?: number;
  /** 最大输出 tokens（256~384000） */
  maxOutputTokens?: number;
  /** true = 关闭模型思考（请求带 chat_template_kwargs.enable_thinking=false） */
  disableThinking?: boolean;
  /** 缓存命中输入单价（每百万 tokens） */
  priceCacheHit?: number;
  /** 缓存未命中输入单价（每百万 tokens） */
  priceInput?: number;
  /** 输出单价（每百万 tokens） */
  priceOutput?: number;
  /** 货币符号（如 ¥ / $） */
  priceCurrency?: string;
}

/** 下发给浏览器的模型配置：不含密钥，只标记是否已保存。 */
export interface PublicModelProfile extends ModelProfile {
  hasApiKey: boolean;
}

export interface AppSettings {
  // API
  apiBaseUrl: string;
  model: string;
  reasoningEffort: string; // auto|minimal|low|medium|high|max
  temperature: number;
  maxOutputTokens: number;
  /**
   * 关闭模型思考（本地小模型加速）：请求里带 chat_template_kwargs.enable_thinking=false。
   * 思考 token 计入输出且按顺序逐字生成，在 10 tok/s 级本地模型上是最大的延迟来源；
   * 关掉后单轮输出量可降约 90%。默认关闭，不影响云端服务商。
   */
  disableThinking: boolean;

  /**
   * 多模型：可切换的模型配置列表。列表为空或 activeModelId 为空时，
   * 一律沿用上面的 apiBaseUrl / apiKey / model，行为与没有多模型时完全一致。
   */
  modelProfiles: ModelProfile[];
  /** 当前生效的模型配置 id；空字符串表示不启用多模型 */
  activeModelId: string;

  // 外观：深色（默认）/ 白天
  theme: ThemeName;

  /**
   * 界面语言（BCP-47，如 zh-CN / en-US）。默认中文（历史行为不变）。
   * 欢迎向导第一页选择，之后可在「设置 → 外观 → 语言」里切换；只影响界面文案，不影响发给模型的内容。
   */
  language: string;

  /** 用户昵称（初始化欢迎界面填写；每轮注入运行时上下文，让模型按这个称呼跟用户对话） */
  userName: string;
  /** 是否已完成初始化欢迎界面（false = 首次打开页面自动弹出向导） */
  onboarded: boolean;

  /**
   * WebAuthn 的 RP ID（必须是可注册域名，如 ca.example.com）。
   * 留空 = 自动取当前访问地址的主机名；配了它可以让多个子域共用一个 rp.id，
   * 也能在 IP 地址访问时明确告诉用户「请改用 https://<rpId>」。
   */
  webauthnRpId: string;
  /**
   * Passkey 允许的来源（每行一个 origin，如 https://ca.example.com）。
   * 留空 = 只接受当前访问地址；配了则只接受列表内的 origin（反向代理 / 多域名共用一套凭据）。
   */
  webauthnOrigins: string;

  // 工作空间
  workspacePath: string;
  gameRecordFileName: string;
  gameNotesFileName: string;
  gameSavePath: string;
  /** 工作记录字数上限（字符）；0 表示不限。默认 30000 */
  recordMaxChars: number;
  /** 工作笔记字数上限（字符）；0 表示不限。默认 100000 */
  notesMaxChars: number;

  // 工具权限
  allowShell: boolean;
  shellTimeoutMs: number;
  allowLaunch: boolean;
  /**
   * 删除前需用户确认（delete_path）：默认 false（= 不勾选）。
   * true：每次删除都先在对话中弹卡片等用户确认，没有确认通道时拒绝执行；
   * false：不需要确认，delete_path 直接把目标移入工作空间 .trash。
   * 安全类型选「严格」会自动勾选本项。
   */
  allowDelete: boolean;
  /** 允许模型申请工作空间外的可写目录（每次申请需在对话中确认，确认后本会话有效） */
  allowPathRequests: boolean;
  /** 永久放行的额外可写目录（每行一个绝对路径） */
  extraWritePaths: string;
  /** 读取申请（严格模式）：开启后读取工作空间外的路径需先申请并确认；默认关闭 */
  strictReadMode: boolean;
  /** 严格模式下允许模型调用 request_read_access 申请读取；关掉后只能靠白名单 */
  allowReadRequests: boolean;
  /** 永久放行的可读目录（每行一个绝对路径，仅严格模式生效） */
  extraReadPaths: string;

  /** 插件支持：开启后插件声明的工具才会进入工具清单；默认关闭。每次调用都必须经用户审计。 */
  pluginsEnabled: boolean;
  /** 插件单次执行的超时（毫秒），默认 60000 */
  pluginTimeoutMs: number;

  /** 是否把《全局技巧库》附加到提示词（跨会话共享的工具技巧，写入时自动脱敏）。默认开启。 */
  globalTipsEnabled: boolean;

  /** 工具场景：决定注入哪一套工具指引、以及工具描述按哪一档增强。默认 'general'（不注入、不增强）。 */
  toolScene: SceneId;
  /** 是否注入场景指引（关闭后提示词与没有场景功能时逐字一致）。默认开启。 */
  sceneGuideEnabled: boolean;

  // 运行
  continuousMode: boolean;
  continueDelayMs: number;
  continuePrompt: string;
  maxTurns: number;
  /** 上下文压缩触发阈值：历史消息数达到该条数后，才按 historyMaxMessages 裁剪保留 */
  historyTriggerMessages: number;
  /** 裁剪后保留的历史消息条数（另有首条需求 + 本次任务首轮额外保留） */
  historyMaxMessages: number;
  clickDelayMs: number;
  /** 同时运行的会话数上限（多会话并行；超限时新会话的启动请求回 409） */
  maxConcurrentRuns: number;

  // 价格统计（单价按「每百万 tokens」计；三项都为 0 表示不计费）
  priceCacheHit: number;
  priceInput: number;
  priceOutput: number;
  /** 金额前缀（货币符号），默认 ¥ */
  priceCurrency: string;

  // 文件改动备份（改动前把原文件复制到 <工作空间>/changed_backup）
  /** 是否在改动文件前自动备份原内容 */
  changedBackupEnabled: boolean;
  /** 最多保留多少份备份，超出后按时间从旧到新删除 */
  changedBackupMaxFiles: number;

  // 视觉 / OCR
  sendScreenshots: boolean;
  screenshotBurnAfterRead: boolean;
  /** 一次请求最多携带多少张历史截图（0 = 不携带历史截图，只发本轮新图） */
  imageKeepLast: number;
  maxScreenshotWidth: number;
  ocrLanguage: string;

  // 语音
  ttsEnabled: boolean;
  ttsEngine: 'Browser' | 'Cloud';
  ttsVoice: string;
  ttsRate: number;
  ttsVolume: number;
  cloudTtsBaseUrl: string;
  cloudTtsModel: string;
  cloudTtsVoice: string;
  ttsQueueMode: 'off' | 'latest' | 'limit';
  ttsQueueLimit: number;
}

/** 浏览器拿到的设置：密钥只以“已保存/未保存”呈现。 */
export interface PublicSettings extends Omit<AppSettings, 'modelProfiles'> {
  /** 多模型配置（已去掉各模型自己的密钥） */
  modelProfiles: PublicModelProfile[];
  hasApiKey: boolean;
  hasCloudTtsApiKey: boolean;
  /** 是否已设置访问密码（true = 打开页面要先登录；false = 自动登录）。密码哈希永不下发。 */
  hasPassword: boolean;
}

export interface WindowInfo {
  pid: number;
  hwnd: string;
  title: string;
  processName: string;
  width: number;
  height: number;
  isForeground: boolean;
}

export interface TargetWindow {
  pid: number;
  hwnd: string;
  title: string;
  processName: string;
  width: number;
  height: number;
}

export type ChatItemKind = 'user' | 'assistant' | 'thinking' | 'tool' | 'system' | 'error' | 'access';

export interface SessionInfo {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  running: boolean;
  recordLength: number;
  notesLength: number;
  /** 父会话 id：子会话指向发布它的主会话；主会话为 null */
  parentId: string | null;
}

/** 历史检索范围：chat=标题 + 对话正文；all=再加工具产物与工作记录/笔记。 */
export type SessionSearchScope = 'chat' | 'all';

/** 一条历史检索命中。 */
export interface SessionSearchHit {
  /** 时间线条目 id（记录/笔记/标题命中为空串） */
  itemId: string;
  /** 命中来源：session-title / 各 ChatItemKind / record / notes */
  kind: string;
  /** 条目时间标签（标题与文档命中为空串） */
  time: string;
  /** 命中的关键词（均已小写化） */
  matched: string[];
  /** 命中片段（已折叠空白、两端可能带省略号） */
  snippet: string;
}

/** 按会话分组的历史检索结果。 */
export interface SessionSearchGroup {
  sessionId: string;
  title: string;
  updatedAt: number;
  /** 该会话内命中条目数（可能大于 hits.length） */
  hitCount: number;
  /** 命中的关键词个数（用于排序，越大越相关） */
  score: number;
  hits: SessionSearchHit[];
}

export interface SessionSearchReport {
  query: string;
  /** 拆分后的关键词（小写） */
  terms: string[];
  scope: SessionSearchScope;
  /** 实际扫描的会话数 */
  scanned: number;
  /** 命中条目总数（截断前） */
  totalHits: number;
  groups: SessionSearchGroup[];
  /** 是否因上限被截断 */
  truncated: boolean;
}

/**
 * 选项卡片里的一项候选：
 * - label 是显示与回传的文本（用户看到的就是它）
 * - value 可选，给模型一个更短的代号（缺省用 label）
 * - description 可选，按钮下方的补充说明
 */
export interface ChoiceOption {
  label: string;
  value?: string;
  description?: string;
}

/** 选项卡片的状态：待选择 / 已选择 / 超时未选 / 已取消（运行被中断或服务重启） */
export type ChoiceStatus = 'pending' | 'answered' | 'timeout' | 'canceled';

export interface ChatItem {
  id: string;
  kind: ChatItemKind;
  title?: string;
  text: string;
  detail?: string;
  status?: string;
  meta?: string;
  time: string;
  /** 工具卡片：是否折叠 */
  expanded?: boolean;
  imageUrl?: string | null;
  streaming?: boolean;
  /** 用户消息附带的附件（仅元信息，不含图片数据） */
  attachments?: Attachment[] | null;
  /** 本轮 token 用量（输入/输出），以及其中命中缓存的部分 */
  usage?: {
    promptTokens: number;
    completionTokens: number;
    /** 命中缓存的输入 tokens */
    cachedTokens?: number | null;
    /** 缓存命中数是估算值（服务端未上报） */
    cachedEstimated?: boolean;
  } | null;

  /** 目录授权卡片：申请的可读/可写路径与理由 */
  accessPath?: string;
  accessReason?: string;
  /** 授权类型：read=申请读取，write=申请写入，plugin=插件调用审计，choice=让用户选一个选项（旧数据缺省按 write） */
  accessKind?: 'read' | 'write' | 'delete' | 'plugin' | 'choice';

  /** 插件调用审计卡片：必须让用户看清「这个插件是来干什么的」 */
  pluginId?: string;
  pluginName?: string;
  pluginVersion?: string;
  pluginPurpose?: string;
  pluginTool?: string;
  pluginCommand?: string;
  pluginArgs?: string;
  pluginDir?: string;
  accessStatus?: 'pending' | 'granted' | 'denied';
  accessRequestId?: string;

  /** 选项卡片：候选列表、是否多选、是否允许自定义输入、当前状态 */
  choiceOptions?: ChoiceOption[];
  choiceMultiple?: boolean;
  choiceAllowCustom?: boolean;
  choiceStatus?: ChoiceStatus;
  /** 用户实际选中的选项（label 列表）；自定义输入另存 choiceCustomText */
  choiceSelected?: string[];
  choiceCustomText?: string;
}

export interface PluginToolInfo {
  /** 插件内工具名 */
  name: string;
  /** 全局工具名 plugin__<插件id>__<工具名> */
  globalName: string;
  /** 工具级用途（审计卡片展示） */
  purpose: string;
}

export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  /** 插件用途：审计时必须展示 */
  purpose: string;
  dir: string;
  /** 实际生效的开关（用户独立开关覆盖清单声明后的结果） */
  enabled: boolean;
  /** 清单里声明的开关（作者默认值，只读） */
  manifestEnabled: boolean;
  /** 用户是否显式设置过该插件的开关（true 时 enabled 来自用户） */
  overridden: boolean;
  /** 空串表示正常；否则是加载失败原因（该插件不会提供任何工具） */
  error: string;
  tools: PluginToolInfo[];
}

export interface PluginState {
  /** 设置里的总开关（关闭时插件工具完全不出现在清单里） */
  enabled: boolean;
  /** 插件目录 */
  dir: string;
  /** 已写入审计日志的调用次数 */
  auditCount: number;
  /** 删除插件时的回收站目录（与插件目录同级） */
  trashDir: string;
  items: PluginInfo[];
}

export interface AgentStatus {
  running: boolean;
  status: string;
  turn: number;
  /** 输入总量（含缓存命中） */
  promptTokens: number;
  completionTokens: number;
  /** 累计命中缓存的输入 tokens（= cacheHitTokens 的旧名） */
  cachedTokens: number;
  /** 累计命中缓存的输入 tokens（服务端未上报时为估算值） */
  cacheHitTokens: number;
  /** 累计缓存未命中的输入 tokens（= promptTokens - cacheHitTokens，按输入价计费） */
  cacheMissTokens: number;
  hasSession: boolean;
}

/** 会话级工具场景的生效值（未单独设置的字段回落全局设置） */
export interface SessionSceneState {
  toolScene: SceneId;
  sceneGuideEnabled: boolean;
  /** 两项都没有会话级覆盖时为真（此时完全跟随全局设置） */
  inherited: boolean;
}

/**
 * 会话级模型选择的生效值。
 * modelId 为 '' 表示用全局字段（也叫「默认模型」，即未启用多模型时的行为）；
 * inherited 为真表示本会话没有单独选择，跟随全局默认模型。
 */
export interface SessionModelState {
  modelId: string;
  inherited: boolean;
}

export type ServerEvent =
  | { type: 'state'; sessionId: string; status: AgentStatus }
  | { type: 'item_add'; sessionId: string; item: ChatItem }
  | { type: 'item_update'; sessionId: string; id: string; patch: Partial<ChatItem> }
  | { type: 'clear'; sessionId: string }
  | { type: 'record'; sessionId: string; markdown: string }
  | { type: 'notes'; sessionId: string; markdown: string; length: number }
  | { type: 'target'; sessionId: string; target: TargetWindow | null }
  | { type: 'native'; available: boolean; detail: string }
  | { type: 'sessions'; sessions: SessionInfo[] }
  | { type: 'grants'; sessionId: string; grants: string[] }
  | { type: 'readGrants'; sessionId: string; readGrants: string[] }
  | { type: 'scene'; sessionId: string; scene: SessionSceneState }
  | { type: 'model'; sessionId: string; model: SessionModelState }
  | { type: 'plugins'; plugins: PluginState };

export interface AppState {
  session: { id: string; title: string };
  /** 本会话已授权的额外可写目录（不含从父会话继承的部分） */
  grants: string[];
  /** 本会话已授权的额外可读目录（仅在严格读取模式下起作用；不含继承部分） */
  readGrants: string[];
  /** 本会话直接批准的授权（与 grants 的差别：仅子会话时有区分，便于界面区分「自己批准 / 继承」） */
  grantsOwn: string[];
  readGrantsOwn: string[];
  /** 从父会话链继承来的可用可写/可读目录（仅子会话非空） */
  grantsInherited: string[];
  readGrantsInherited: string[];
  /** 本会话生效的工具场景（会话级优先，未设置时回落全局默认） */
  scene: SessionSceneState;
  /** 本会话生效的模型（会话级优先，未选择时回落全局默认模型） */
  model: SessionModelState;
  sessions: SessionInfo[];
  settings: PublicSettings;
  status: AgentStatus;
  target: TargetWindow | null;
  record: string;
  notes: string;
  notesLength: number;
  notesMax: number;
  recordMax: number;
  /** 全局技巧库的容量与条目统计（只给界面展示，内容不随状态下发）。 */
  tips: { count: number; chars: number; max: number };
  /** 文件改动备份的统计（只给界面展示，内容不下发）。 */
  backups: { count: number; bytes: number; folder: string; max: number; enabled: boolean };
  /** 插件清单与审计统计（不含可执行细节） */
  plugins: PluginState;
  timeline: ChatItem[];
  platform: string;
  nativeAvailable: boolean;
  nativeDetail: string;
}