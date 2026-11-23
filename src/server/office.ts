import fs from 'node:fs';
import path from 'node:path';

/**
 * 办公协同工具（office_doc / office_todo）的落盘实现。
 *
 * 设计口径：
 * 1. 产物必须「人能直接打开、能转交」，所以一律放在工作空间根的 office/ 下（docs/ 存文档、todos.json 存待办），
 *    而不是藏进数据目录。
 * 2. 覆盖已有文档默认拒绝：办公文档多是别人给的原始材料，误覆盖不可逆，必须显式 overwrite=true。
 * 3. 本模块不碰提示词与工具描述（那些在 src/shared/scenes.ts 与 tools.ts），只负责读写与格式化。
 */

/** 落盘目录名（相对工作空间根）。 */
export const OFFICE_DIR_NAME = 'office';
/** 单篇文档正文上限（字符）。 */
export const DOC_CONTENT_MAX = 200_000;
/** 待办条数上限。 */
export const TODO_MAX_ITEMS = 200;
/** 文档名长度上限（按码点）。 */
export const DOC_NAME_MAX = 60;
/** 文档正文读取默认上限（字符）。 */
export const DOC_READ_DEFAULT = 20_000;

export const DOC_KINDS = ['meeting', 'weekly', 'mail', 'todo', 'general'] as const;
export type DocKind = (typeof DOC_KINDS)[number];

export const TODO_STATUSES = ['todo', 'doing', 'done', 'blocked'] as const;
export type TodoStatus = (typeof TODO_STATUSES)[number];

/** 状态的中文名（工具返回与清单共用一套口径）。 */
export const TODO_STATUS_LABELS: Record<TodoStatus, string> = {
  todo: '待开始',
  doing: '进行中',
  blocked: '阻塞',
  done: '已完成',
};

export function todoStatusLabel(status: unknown): string {
  return isTodoStatus(status) ? TODO_STATUS_LABELS[status] : '待开始';
}

/** 输入不合法（工具层把 message 直接回给模型）。 */
export class OfficeError extends Error {}

export interface DocEntry {
  /** 文档名（不含 .md 扩展名） */
  name: string;
  file: string;
  bytes: number;
  /** YYYY-MM-DD HH:mm:ss */
  updatedAt: string;
  /** 首个 Markdown 标题（取不到则为空） */
  title: string;
}

export interface TodoItem {
  id: string;
  title: string;
  owner: string;
  /** YYYY-MM-DD 或空串（未定截止） */
  due: string;
  status: TodoStatus;
  note: string;
  createdAt: string;
  updatedAt: string;
}

export function isDocKind(v: unknown): v is DocKind {
  return typeof v === 'string' && (DOC_KINDS as readonly string[]).includes(v);
}

export function isTodoStatus(v: unknown): v is TodoStatus {
  return typeof v === 'string' && (TODO_STATUSES as readonly string[]).includes(v);
}

function pad2(n: number): string {
  return n < 10 ? '0' + n : String(n);
}

/** 本地时间 YYYY-MM-DD HH:mm:ss */
export function nowText(d = new Date()): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 本地日期 YYYY-MM-DD（逾期判断用，字符串比较即日期比较）。 */
export function todayText(d = new Date()): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 是否形如 YYYY-MM-DD 的合法日期（月日范围也校验，避免 2026-13-40 这类脏数据）。 */
export function isDateText(v: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [y, m, d] = v.split('-').map((x) => Number(x));
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

/**
 * 文档名 → 安全文件名（保留中文）：去掉路径分隔符与 Windows 非法字符、空白折叠成 '-'。
 * 返回空串表示名字不可用。
 */
export function slugifyDocName(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return '';
  const cleaned = text
    // 控制字符与 Windows 非法文件名字符
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  const chars = Array.from(cleaned);
  const cut = chars.slice(0, DOC_NAME_MAX).join('').replace(/[-.]+$/g, '');
  // '.' / '..' 与纯点号已被上面的规则吃掉
  return cut;
}

/** 各类文档的默认骨架（用户不给正文时写入，保证「有结构可填」而不是空文件）。 */
export function docTemplate(kind: DocKind, title: string, today: string): string {
  const head = '# ' + (title || '未命名文档');
  if (kind === 'meeting') {
    return `${head}

- 时间：${today}
- 参与人：
- 目标：

## 结论

## 待办

| 事项 | 负责人 | 截止 | 状态 |
| --- | --- | --- | --- |
|  |  |  |  |

## 待确认
`;
  }
  if (kind === 'weekly') {
    return `${head}

- 周期：
- 撰写人：

## 本周完成

## 进行中

## 风险与阻塞

## 下周计划

## 需要协同
`;
  }
  if (kind === 'mail') {
    return `${head}

- 收件人：
- 抄送：
- 主题：

## 正文


## 附件

`;
  }
  if (kind === 'todo') {
    return `${head}

| 事项 | 负责人 | 截止 | 状态 |
| --- | --- | --- | --- |
|  |  |  |  |

## 备注
`;
  }
  return `${head}

`;
}

/** 逾期：未完成且有截止时间，且截止日期早于今天。 */
export function isOverdue(item: TodoItem, today: string): boolean {
  return item.status !== 'done' && !!item.due && item.due < today;
}

/** 待办清单的人读格式（按状态分组，逾期单独标注）。 */
export function formatTodoList(items: TodoItem[], today: string): string {
  if (items.length === 0) return '待办清单为空。用 office_todo {action:"add", title:…} 添加第一条。';
  const order: TodoStatus[] = ['doing', 'todo', 'blocked', 'done'];
  const labels = TODO_STATUS_LABELS;
  const lines: string[] = [];
  const overdue = items.filter((it) => isOverdue(it, today));
  lines.push(`共 ${items.length} 条；逾期 ${overdue.length} 条${overdue.length ? '（' + overdue.map((it) => it.id + ' ' + it.title).join('；') + '）' : ''}。`);
  for (const status of order) {
    const group = items.filter((it) => it.status === status);
    if (group.length === 0) continue;
    lines.push('');
    lines.push(`## ${labels[status]}（${group.length}）`);
    for (const it of group) {
      const meta: string[] = [];
      meta.push(it.owner ? '负责人 ' + it.owner : '负责人未定');
      meta.push(it.due ? (isOverdue(it, today) ? '截止 ' + it.due + ' ⚠逾期' : '截止 ' + it.due) : '截止未定');
      lines.push(`- [${it.id}] ${it.title}（${meta.join(' · ')}）${it.note ? ' — ' + it.note : ''}`);
    }
  }
  return lines.join('\n');
}

function normalizeTodo(raw: unknown, index: number): TodoItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const title = typeof o.title === 'string' ? o.title.trim() : '';
  if (!title) return null;
  const id = typeof o.id === 'string' && o.id.trim() ? o.id.trim() : 't' + (index + 1);
  const status: TodoStatus = isTodoStatus(o.status) ? o.status : 'todo';
  const due = typeof o.due === 'string' && isDateText(o.due.trim()) ? o.due.trim() : '';
  return {
    id,
    title,
    owner: typeof o.owner === 'string' ? o.owner.trim() : '',
    due,
    status,
    note: typeof o.note === 'string' ? o.note.trim() : '',
    createdAt: typeof o.createdAt === 'string' ? o.createdAt : '',
    updatedAt: typeof o.updatedAt === 'string' ? o.updatedAt : '',
  };
}

export class OfficeStore {
  constructor(private readonly workspace: string) {}

  get root(): string {
    return path.join(this.workspace, OFFICE_DIR_NAME);
  }

  get docsDir(): string {
    return path.join(this.root, 'docs');
  }

  get todosFile(): string {
    return path.join(this.root, 'todos.json');
  }

  /** 文档名 → 绝对路径（名字非法直接抛 OfficeError）。 */
  docPath(rawName: unknown): { name: string; file: string } {
    const name = slugifyDocName(rawName);
    if (!name) {
      throw new OfficeError('文档名不可用：给一个简短中文名（如「2026-11-21-周会纪要」），不要带路径或特殊字符。');
    }
    const file = path.join(this.docsDir, name + '.md');
    // 兜底：即便 slug 逻辑将来放宽，也不允许逃出 office/docs
    const base = path.resolve(this.docsDir) + path.sep;
    if (!path.resolve(file).startsWith(base)) throw new OfficeError('文档名不可用：解析后的路径不在 office/docs 内。');
    return { name, file };
  }

  listDocs(): DocEntry[] {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.docsDir);
    } catch {
      return [];
    }
    const out: DocEntry[] = [];
    for (const file of names) {
      if (!file.toLowerCase().endsWith('.md')) continue;
      const full = path.join(this.docsDir, file);
      let bytes = 0;
      let updatedAt = '';
      let title = '';
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        bytes = st.size;
        updatedAt = nowText(st.mtime);
        const head = fs.readFileSync(full, 'utf8').slice(0, 2000);
        const m = /^#\s+(.+)$/m.exec(head);
        title = m ? m[1].trim() : '';
      } catch {
        continue;
      }
      out.push({ name: file.replace(/\.md$/i, ''), file: full, bytes, updatedAt, title });
    }
    out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.name.localeCompare(b.name)));
    return out;
  }

  readDoc(rawName: unknown, maxChars = DOC_READ_DEFAULT): { name: string; file: string; text: string; bytes: number; truncated: boolean } {
    const { name, file } = this.docPath(rawName);
    if (!fs.existsSync(file)) {
      throw new OfficeError(`文档不存在：${name}。先用 office_doc {action:"write", name:…} 创建，或用 action:"list" 看看有哪些。`);
    }
    const raw = fs.readFileSync(file, 'utf8');
    const limit = Math.max(200, Math.min(Number.isFinite(maxChars) ? Math.floor(maxChars) : DOC_READ_DEFAULT, DOC_CONTENT_MAX));
    const truncated = raw.length > limit;
    return { name, file, text: truncated ? raw.slice(0, limit) : raw, bytes: Buffer.byteLength(raw, 'utf8'), truncated };
  }

  /** 写文档：已存在且未显式 overwrite 时抛错（办公原文误覆盖不可逆）。 */
  writeDoc(rawName: unknown, kind: DocKind | undefined, content: string | undefined, overwrite: boolean): { name: string; file: string; bytes: number; created: boolean } {
    const { name, file } = this.docPath(rawName);
    const body = (content ?? '').trim() ? (content as string) : docTemplate(kind ?? 'general', name, todayText());
    if (body.length > DOC_CONTENT_MAX) throw new OfficeError(`正文超过 ${DOC_CONTENT_MAX} 字符上限，请拆成多篇或用 write_file 落盘。`);
    const exists = fs.existsSync(file);
    if (exists && !overwrite) {
      throw new OfficeError(`文档已存在：${name}。要追加用 action:"append"；确实要整篇替换请传 overwrite=true（会先备份原件）。`);
    }
    fs.mkdirSync(this.docsDir, { recursive: true });
    if (exists) {
      // 覆盖前留底：原件另存到 office/docs/.history，避免误覆盖无法回退
      try {
        const hist = path.join(this.docsDir, '.history');
        fs.mkdirSync(hist, { recursive: true });
        const stamp = nowText().replace(/[-: ]/g, '').replace(/^(\d{8})/, '$1_');
        fs.copyFileSync(file, path.join(hist, name + '__' + stamp + '.md'));
      } catch {
        /* 备份失败不阻断（原件内容通常还能从版本库或别处拿到） */
      }
    }
    const text = body.endsWith('\n') ? body : body + '\n';
    fs.writeFileSync(file, text, 'utf8');
    return { name, file, bytes: Buffer.byteLength(text, 'utf8'), created: !exists };
  }

  /** 追加正文：文档不存在时按模板创建（meeting 之外用 general 骨架）。 */
  appendDoc(rawName: unknown, content: string, kind: DocKind | undefined): { name: string; file: string; bytes: number; created: boolean } {
    const { name, file } = this.docPath(rawName);
    const add = (content ?? '').trim();
    if (!add) throw new OfficeError('append 需要 content（要追加的正文）。');
    if (fs.existsSync(file)) {
      const old = fs.readFileSync(file, 'utf8');
      const text = (old.endsWith('\n') ? old : old + '\n') + '\n' + add + '\n';
      if (text.length > DOC_CONTENT_MAX) throw new OfficeError(`追加后超过 ${DOC_CONTENT_MAX} 字符上限。`);
      fs.writeFileSync(file, text, 'utf8');
      return { name, file, bytes: Buffer.byteLength(text, 'utf8'), created: false };
    }
    fs.mkdirSync(this.docsDir, { recursive: true });
    const text = docTemplate(kind ?? 'general', name, todayText()) + '\n' + add + '\n';
    fs.writeFileSync(file, text, 'utf8');
    return { name, file, bytes: Buffer.byteLength(text, 'utf8'), created: true };
  }

  listTodos(): TodoItem[] {
    let raw = '';
    try {
      raw = fs.readFileSync(this.todosFile, 'utf8');
    } catch {
      return [];
    }
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      return [];
    }
    const arr = Array.isArray(data)
      ? data
      : Array.isArray((data as { items?: unknown })?.items)
        ? ((data as { items: unknown[] }).items)
        : [];
    const out: TodoItem[] = [];
    arr.forEach((item, i) => {
      const t = normalizeTodo(item, i);
      if (t) out.push(t);
    });
    return out;
  }

  saveTodos(items: TodoItem[]): void {
    fs.mkdirSync(this.root, { recursive: true });
    const tmp = this.todosFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, items }, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, this.todosFile);
  }

  addTodo(input: { title?: string; owner?: string; due?: string; status?: string; note?: string }): TodoItem {
    const title = (input.title ?? '').trim();
    if (!title) throw new OfficeError('add 需要 title（要做的事）。');
    const due = (input.due ?? '').trim();
    if (due && !isDateText(due)) throw new OfficeError('due 格式应为 YYYY-MM-DD（或留空表示未定截止）。');
    const status: TodoStatus = isTodoStatus(input.status) ? input.status : 'todo';
    const items = this.listTodos();
    if (items.length >= TODO_MAX_ITEMS) throw new OfficeError(`待办已达 ${TODO_MAX_ITEMS} 条上限，先清理已完成的条目。`);
    let maxN = 0;
    for (const it of items) {
      const m = /^t(\d+)$/.exec(it.id);
      if (m) maxN = Math.max(maxN, Number(m[1]));
    }
    const now = nowText();
    const item: TodoItem = {
      id: 't' + (maxN + 1),
      title,
      owner: (input.owner ?? '').trim(),
      due,
      status,
      note: (input.note ?? '').trim(),
      createdAt: now,
      updatedAt: now,
    };
    items.push(item);
    this.saveTodos(items);
    return item;
  }

  updateTodo(id: string, patch: { title?: string; owner?: string; due?: string; status?: string; note?: string }): TodoItem {
    const key = (id ?? '').trim();
    if (!key) throw new OfficeError('update 需要 id（见 list 输出的 [t1] 这类标记）。');
    const items = this.listTodos();
    const idx = items.findIndex((it) => it.id === key);
    if (idx < 0) throw new OfficeError(`没有 id 为 ${key} 的待办，先用 action:"list" 看现有条目。`);
    const cur = items[idx];
    const next: TodoItem = { ...cur };
    if (typeof patch.title === 'string' && patch.title.trim()) next.title = patch.title.trim();
    if (typeof patch.owner === 'string') next.owner = patch.owner.trim();
    if (typeof patch.note === 'string') next.note = patch.note.trim();
    if (typeof patch.due === 'string') {
      const due = patch.due.trim();
      if (due && !isDateText(due)) throw new OfficeError('due 格式应为 YYYY-MM-DD（或传空串表示清掉截止时间）。');
      next.due = due;
    }
    if (typeof patch.status === 'string') {
      if (!isTodoStatus(patch.status)) throw new OfficeError('status 只能是 todo / doing / done / blocked。');
      next.status = patch.status;
    }
    next.updatedAt = nowText();
    items[idx] = next;
    this.saveTodos(items);
    return next;
  }

  removeTodo(id: string): TodoItem {
    const key = (id ?? '').trim();
    if (!key) throw new OfficeError('remove 需要 id（见 list 输出的 [t1] 这类标记）。');
    const items = this.listTodos();
    const idx = items.findIndex((it) => it.id === key);
    if (idx < 0) throw new OfficeError(`没有 id 为 ${key} 的待办，先用 action:"list" 看现有条目。`);
    const [removed] = items.splice(idx, 1);
    this.saveTodos(items);
    return removed;
  }
}
